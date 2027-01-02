// SPDX-License-Identifier: AGPL-3.0-only
// Customer Loyalty Tiers and Repeat-Buyer LTV Recognition (#12391, Wave F5):
// - Zero-setup default tier thresholds for Vietnam (VND) and Global orgs, customizable by owner/admin.
// - Deterministic LTV & order-count rollups from confirmed, non-cancelled ludy_crm.sales_order rows in the org's
//   primary currency using Decimal (@ludy/l10n-vn), respecting merged canonical parties (COALESCE(p.duplicate_of, p.id)).
// - Optional owner/admin manual VIP override (refused to member and viewer).
// - Zero-N+1 batch org recomputation, Email Marketing segment party lookup, zero-PII Dy wake/MCP reads, and
//   AI kill-switch gated suggestion sources for Dy (message) & Uy (VIP retention campaign).
import { randomUUID } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  LOYALTY_NEAR_TIER_RATIO,
  LOYALTY_REPEAT_BUYER_MIN_ORDERS,
  LOYALTY_SEGMENT_MAX_PARTIES,
  defaultLoyaltyTiersForCurrency,
  zCrmSegmentLoyaltyPartiesInput,
  zCrmSegmentLoyaltyPartiesResult,
  zEngageWakeCrmLoyalty,
  zEngageWakeOffsetInput,
  zLoyaltyCampaignSuggestInput,
  zLoyaltyMessageSuggestInput,
  zLoyaltyRecomputeInput,
  zLoyaltyRecomputeResult,
  zLoyaltyTierListResult,
  zLoyaltyTierSaveInput,
  zMcpLoyaltyStatusInput,
  zMcpLoyaltyStatusOutput,
  zPartyLoyaltyGetInput,
  zPartyLoyaltyOverrideInput,
  type CrmSegmentLoyaltyPartiesResult,
  type EngageWakeCrmLoyalty,
  type LoyaltyAccentColor,
  type LoyaltyMessageKind,
  type LoyaltyTierListResult,
  type LoyaltyTierView,
  type LoyaltyWindowMode,
  type McpLoyaltyStatusOutput,
  type PartyLoyaltyCompact,
  type PartyLoyaltySummary,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { loadOrgBaseCurrency } from './org-currency.ts';
import {
  resolveCanonicalPartyClusterIds,
  resolveCanonicalPartyClusters,
  type PartyClusterMember,
} from './party-cluster.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const ROLLING_WINDOW_DAYS = 365;
const NEAR_TIER_ACTIVE_DAYS = 30;
const ORG_RECOMPUTE_BATCH_MAX = 10_000;
const LOYALTY_SEGMENT_EXPANDED_MAX_PARTIES = LOYALTY_SEGMENT_MAX_PARTIES * 5;

type DbReader = Pick<QueryContext, 'trx' | 'orgId'> | Pick<CommandContext, 'trx' | 'orgId'>;

export interface EffectiveLoyaltyTier {
  id: string | null;
  code: string;
  name: string;
  minSpend: string;
  currency: string;
  windowMode: LoyaltyWindowMode;
  accentColor: LoyaltyAccentColor;
  position: number;
  priceListId: string | null;
  priceListName: string | null;
}

export interface EffectiveLoyaltyConfig {
  currency: string;
  windowMode: LoyaltyWindowMode;
  isDefault: boolean;
  tiers: EffectiveLoyaltyTier[];
}

export function trimDecimalString(value: ReturnType<typeof money> | string): string {
  const d = value instanceof Decimal ? value : money(value);
  if (d.isZero()) return '0';
  const fixed = d.toFixed(4);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

function orgLoyaltyLockKey(orgId: string): string {
  return `ludy_crm:loyalty:org:${orgId}`;
}

function partyLoyaltyLockKey(orgId: string, canonicalPartyId: string): string {
  return `ludy_crm:loyalty:party:${orgId}:${canonicalPartyId}`;
}

/**
 * Selects a single-currency slice from saved loyalty tier rows, preferring the org's base_currency
 * only when that currency slice includes a zero-spend base tier (preventing 0-spend buyers from
 * defaulting to a positive-threshold tier). When org base_currency changed after tiers were saved
 * (or lacks a zero-spend base tier), keeps the dominant saved currency slice with a zero-spend base tier.
 */
export function selectHomogeneousLoyaltyTiers<
  T extends { currency: string; position: number; code: string; minSpend: string },
>(rows: readonly T[], orgBaseCurrency: string): { currency: string; rows: T[] } {
  const normalizedBase = orgBaseCurrency.trim().toUpperCase();
  if (rows.length === 0) {
    return { currency: normalizedBase, rows: [] };
  }
  const hasZeroBase = (slice: readonly T[]): boolean => slice.some((r) => money(r.minSpend).eq(0));
  const matchingBase = rows.filter((r) => r.currency.trim().toUpperCase() === normalizedBase);
  if (matchingBase.length > 0 && hasZeroBase(matchingBase)) {
    return { currency: normalizedBase, rows: matchingBase };
  }
  const byCurrency = new Map<string, { rows: T[]; minPos: number; minCode: string; hasBase: boolean }>();
  for (const r of rows) {
    const c = r.currency.trim().toUpperCase();
    const isZero = money(r.minSpend).eq(0);
    const prev = byCurrency.get(c);
    if (!prev) {
      byCurrency.set(c, { rows: [r], minPos: r.position, minCode: r.code, hasBase: isZero });
    } else {
      prev.rows.push(r);
      prev.hasBase = prev.hasBase || isZero;
      if (r.position < prev.minPos || (r.position === prev.minPos && r.code < prev.minCode)) {
        prev.minPos = r.position;
        prev.minCode = r.code;
      }
    }
  }
  const eligible = [...byCurrency.entries()].filter(([, stats]) => stats.hasBase);
  if (eligible.length === 0) {
    throw new Error('selectHomogeneousLoyaltyTiers: no saved currency slice includes a 0-spend base tier');
  }
  let [chosen, best] = eligible[0]!;
  for (const [curr, stats] of eligible.slice(1)) {
    if (
      stats.rows.length > best.rows.length ||
      (stats.rows.length === best.rows.length && stats.minPos < best.minPos) ||
      (stats.rows.length === best.rows.length && stats.minPos === best.minPos && stats.minCode < best.minCode)
    ) {
      chosen = curr;
      best = stats;
    }
  }
  return {
    currency: chosen,
    rows: best.rows,
  };
}

/**
 * Builds a deterministic SQL expression resolving effective tier code from live qualifying spend and optional
 * manual override tier code, evaluating tiers from highest minSpend down to the base tier.
 * Enforces single-currency consistency, a 0-spend base tier, and scopes manual override codes to valid tiers.
 */
export function buildEffectiveTierSql(
  tiers: readonly EffectiveLoyaltyTier[],
  qualifyingSpendExpr: RawBuilder<unknown>,
  manualTierCodeExpr: RawBuilder<unknown>,
  expectedCurrency?: string,
): RawBuilder<string> {
  const normalizedExpected = expectedCurrency?.trim().toUpperCase();
  const scoped = normalizedExpected
    ? tiers.filter((t) => t.currency.trim().toUpperCase() === normalizedExpected)
    : tiers;
  if (scoped.length === 0) {
    throw new Error(
      normalizedExpected
        ? `buildEffectiveTierSql: no loyalty tiers match currency ${normalizedExpected}`
        : 'buildEffectiveTierSql: requires at least one loyalty tier',
    );
  }
  const currencies = new Set(scoped.map((t) => t.currency.trim().toUpperCase()));
  if (currencies.size > 1) {
    throw new Error(
      `buildEffectiveTierSql: mixed loyalty tier currencies (${[...currencies].sort().join(', ')})`,
    );
  }
  if (!scoped.some((t) => money(t.minSpend).eq(0))) {
    throw new Error('buildEffectiveTierSql: loyalty tiers must include a 0-spend base tier');
  }
  const desc = [...scoped].sort((a, b) => compareTiersBySpend(b, a));
  const baseCode = desc.at(-1)?.code ?? 'member';
  const validCodes = desc.map((t) => t.code);
  const safeManualExpr = sql`CASE WHEN ${manualTierCodeExpr} = ANY(${validCodes}::text[]) THEN ${manualTierCodeExpr} ELSE NULL END`;
  const branches = desc
    .slice(0, -1)
    .map((t) => sql`WHEN ${qualifyingSpendExpr} >= ${money(t.minSpend).toFixed(4)}::numeric(28,4) THEN ${t.code}`);
  if (branches.length === 0) {
    return sql<string>`COALESCE(${safeManualExpr}, ${baseCode})`;
  }
  return sql<string>`COALESCE(${safeManualExpr}, CASE ${sql.join(branches, sql` `)} ELSE ${baseCode} END)`;
}

/**
 * Builds the cluster-indexed compact loyalty SQL query used by `loadCompactLoyaltyByPartyIds`
 * (exported for EXPLAIN plan verification in DB tests, #12652).
 */
export function buildCompactLoyaltyQuery(
  orgId: string,
  config: Pick<EffectiveLoyaltyConfig, 'currency' | 'windowMode'>,
  uniqueIds: readonly string[],
  clusterMembers: readonly PartyClusterMember[],
  windowCutoff: Date,
) {
  const memberIds = clusterMembers.map((m) => m.memberId);
  const memberCanonicalIds = clusterMembers.map((m) => m.canonicalId);
  return sql<{
    party_id: string;
    ltv_total: string;
    window_spend: string;
    order_count: number;
    window_order_count: number;
    manual_tier_id: string | null;
    manual_tier_code: string | null;
  }>`
    WITH target_ids AS (
      SELECT id FROM pg_catalog.unnest(${uniqueIds}::uuid[]) AS u(id)
    ),
    order_agg AS (
      SELECT
        cm.canonical_id AS party_id,
        COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
        COALESCE(
          pg_catalog.sum(so.total) FILTER (
            WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
          ),
          0
        )::text AS window_spend,
        pg_catalog.count(*)::int AS order_count,
        pg_catalog.count(*) FILTER (
          WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
        )::int AS window_order_count
      FROM ludy_crm.sales_order so
      JOIN ROWS FROM (
        pg_catalog.unnest(${memberIds}::uuid[]),
        pg_catalog.unnest(${memberCanonicalIds}::uuid[])
      ) AS cm(member_id, canonical_id)
        ON cm.member_id = so.party_id
      WHERE so.org_id = ${orgId}::uuid
        AND so.party_id = ANY(${memberIds}::uuid[])
        AND so.status = 'confirmed'
        AND so.cancelled_at IS NULL
        AND so.total > 0
        AND so.currency = ${config.currency}
      GROUP BY cm.canonical_id
    )
    SELECT
      t.id AS party_id,
      COALESCE(oa.ltv_total, '0') AS ltv_total,
      COALESCE(oa.window_spend, '0') AS window_spend,
      COALESCE(oa.order_count, 0) AS order_count,
      COALESCE(oa.window_order_count, 0) AS window_order_count,
      pl.manual_tier_id,
      mlt.code AS manual_tier_code
    FROM target_ids t
    LEFT JOIN order_agg oa ON oa.party_id = t.id
    LEFT JOIN ludy_crm.party_loyalty pl
      ON pl.org_id = ${orgId}::uuid
     AND pl.party_id = t.id
    LEFT JOIN ludy_crm.loyalty_tier mlt
      ON mlt.org_id = pl.org_id
     AND mlt.id = pl.manual_tier_id
     AND mlt.currency = ${config.currency}
  `;
}

/**
 * Batch-loads live compact loyalty badges for a page of canonical party IDs (zero N+1),
 * respecting rolling_12m window cutoffs, merged duplicates (duplicate_of), and manual VIP overrides.
 * Resolves the duplicate cluster first via party indexes so `sales_order` uses `sales_order_party_idx`.
 */
export async function loadCompactLoyaltyByPartyIds(
  ctx: DbReader,
  config: EffectiveLoyaltyConfig,
  partyIds: readonly string[],
  now: Date = new Date(),
): Promise<Map<string, PartyLoyaltyCompact>> {
  const result = new Map<string, PartyLoyaltyCompact>();
  if (partyIds.length === 0) return result;

  const uniqueIds = [...new Set(partyIds)];
  const windowCutoff = new Date(now.getTime() - ROLLING_WINDOW_DAYS * DAY_MS);
  const clusterMembers = await resolveCanonicalPartyClusters(ctx, uniqueIds);
  const rowsRes = await buildCompactLoyaltyQuery(ctx.orgId, config, uniqueIds, clusterMembers, windowCutoff).execute(
    ctx.trx,
  );

  for (const r of rowsRes.rows) {
    result.set(
      r.party_id,
      buildPartyLoyaltyCompact(config, {
        ltv_total: r.ltv_total,
        window_spend: r.window_spend,
        order_count: r.order_count,
        window_order_count: r.window_order_count,
        currency: config.currency,
        manual_tier_id: r.manual_tier_id,
        effective_tier_code: r.manual_tier_code,
      }),
    );
  }
  return result;
}

function compareTiersBySpend(a: { minSpend: string; position: number }, b: { minSpend: string; position: number }): number {
  const diff = money(a.minSpend).comparedTo(money(b.minSpend));
  if (diff !== 0) return diff;
  return a.position - b.position;
}

function userIdOf(actor: CommandContext['actor']): string | null {
  return actor.type === 'user' ? actor.userId : null;
}

function assertHumanManager(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thực hiện được thao tác này');
  }
  return actor.userId;
}

/** Loads the org's configured tiers, or virtual zero-setup defaults matching the org's primary currency. */
export async function loadEffectiveLoyaltyConfig(ctx: DbReader): Promise<EffectiveLoyaltyConfig> {
  const [currency, rows] = await Promise.all([
    loadOrgBaseCurrency(ctx),
    ctx.trx
      .selectFrom('ludy_crm.loyalty_tier as lt')
      .leftJoin('ludy_crm.price_list as pl', (join) =>
        join.onRef('pl.org_id', '=', 'lt.org_id').onRef('pl.id', '=', 'lt.price_list_id'),
      )
      .select([
        'lt.id',
        'lt.code',
        'lt.name',
        'lt.min_spend',
        'lt.currency',
        'lt.window_mode',
        'lt.accent_color',
        'lt.position',
        'lt.price_list_id',
        'pl.name as price_list_name',
      ])
      .where('lt.org_id', '=', ctx.orgId)
      .orderBy('lt.min_spend', 'asc')
      .orderBy('lt.position', 'asc')
      .execute(),
  ]);

  if (rows.length === 0) {
    const defaults = defaultLoyaltyTiersForCurrency(currency);
    return {
      currency,
      windowMode: 'rolling_12m',
      isDefault: true,
      tiers: defaults.map((t) => ({
        id: null,
        code: t.code,
        name: t.name,
        minSpend: trimDecimalString(t.minSpend),
        currency,
        windowMode: 'rolling_12m',
        accentColor: t.accentColor,
        position: t.position,
        priceListId: null,
        priceListName: null,
      })),
    };
  }

  const selected = selectHomogeneousLoyaltyTiers(
    rows.map((r) => ({ ...r, minSpend: trimDecimalString(r.min_spend) })),
    currency,
  );
  const tierCurrency = selected.currency;
  const windowMode = (selected.rows[0]?.window_mode === 'lifetime' ? 'lifetime' : 'rolling_12m') as LoyaltyWindowMode;
  const tiers: EffectiveLoyaltyTier[] = selected.rows
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      minSpend: r.minSpend,
      currency: tierCurrency,
      windowMode: (r.window_mode === 'lifetime' ? 'lifetime' : 'rolling_12m') as LoyaltyWindowMode,
      accentColor: r.accent_color as LoyaltyAccentColor,
      position: r.position,
      priceListId: r.price_list_id ?? null,
      priceListName: r.price_list_name ?? null,
    }))
    .sort(compareTiersBySpend);

  return {
    currency: tierCurrency,
    windowMode,
    isDefault: false,
    tiers,
  };
}

/** Lazily persists zero-setup default tiers for the org inside a write transaction if none exist yet. */
export async function ensureLoyaltyTiersSeeded(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string | null,
): Promise<Array<EffectiveLoyaltyTier & { id: string }>> {
  const existing = await ctx.trx
    .selectFrom('ludy_crm.loyalty_tier')
    .select(['id', 'code', 'name', 'min_spend', 'currency', 'window_mode', 'accent_color', 'position'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('min_spend', 'asc')
    .orderBy('position', 'asc')
    .execute();

  if (existing.length > 0) {
    return existing
      .map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        minSpend: trimDecimalString(r.min_spend),
        currency: r.currency,
        windowMode: (r.window_mode === 'lifetime' ? 'lifetime' : 'rolling_12m') as LoyaltyWindowMode,
        accentColor: r.accent_color as LoyaltyAccentColor,
        position: r.position,
        priceListId: null,
        priceListName: null,
      }))
      .sort(compareTiersBySpend);
  }

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.loyalty.tiers:${ctx.orgId}`}, 0))`.execute(ctx.trx);

  const recheck = await ctx.trx
    .selectFrom('ludy_crm.loyalty_tier')
    .select(['id', 'code', 'name', 'min_spend', 'currency', 'window_mode', 'accent_color', 'position'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('min_spend', 'asc')
    .orderBy('position', 'asc')
    .execute();

  if (recheck.length > 0) {
    return recheck
      .map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        minSpend: trimDecimalString(r.min_spend),
        currency: r.currency,
        windowMode: (r.window_mode === 'lifetime' ? 'lifetime' : 'rolling_12m') as LoyaltyWindowMode,
        accentColor: r.accent_color as LoyaltyAccentColor,
        position: r.position,
        priceListId: null,
        priceListName: null,
      }))
      .sort(compareTiersBySpend);
  }

  const currency = await loadOrgBaseCurrency(ctx);
  const defaults = defaultLoyaltyTiersForCurrency(currency);
  for (const t of defaults) {
    await ctx.trx
      .insertInto('ludy_crm.loyalty_tier')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        code: t.code,
        name: t.name,
        min_spend: money(t.minSpend).toFixed(4),
        currency,
        window_mode: 'rolling_12m',
        accent_color: t.accentColor,
        position: t.position,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .onConflict((oc) => oc.columns(['org_id', 'code']).doNothing())
      .execute();
  }

  const seeded = await ctx.trx
    .selectFrom('ludy_crm.loyalty_tier')
    .select(['id', 'code', 'name', 'min_spend', 'currency', 'window_mode', 'accent_color', 'position'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('min_spend', 'asc')
    .orderBy('position', 'asc')
    .execute();

  return seeded
    .map((r) => ({
      id: r.id,
      code: r.code,
      name: r.name,
      minSpend: trimDecimalString(r.min_spend),
      currency: r.currency,
      windowMode: (r.window_mode === 'lifetime' ? 'lifetime' : 'rolling_12m') as LoyaltyWindowMode,
      accentColor: r.accent_color as LoyaltyAccentColor,
      position: r.position,
      priceListId: null,
      priceListName: null,
    }))
    .sort(compareTiersBySpend);
}

export interface ComputedTierResolution {
  computedTier: EffectiveLoyaltyTier;
  effectiveTier: EffectiveLoyaltyTier;
  nextTier: EffectiveLoyaltyTier | null;
  amountToNextTier: string | null;
  progressPct: number;
  computedIndex: number;
  effectiveIndex: number;
}

/** Deterministically resolves computed tier, effective tier (honoring manual override), next tier, and progress % using Decimal. */
export function resolveLoyaltyTierProgress(
  tiers: readonly EffectiveLoyaltyTier[],
  qualifyingSpendRaw: string,
  manualTierCode: string | null,
): ComputedTierResolution {
  if (tiers.length === 0) {
    throw new Error('resolveLoyaltyTierProgress requires at least one tier');
  }
  const sorted = [...tiers].sort(compareTiersBySpend);
  const spend = money(qualifyingSpendRaw);

  let computedIdx = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    if (spend.gte(money(sorted[i]!.minSpend))) {
      computedIdx = i;
    }
  }

  let effectiveIdx = computedIdx;
  if (manualTierCode !== null) {
    const manualIdx = sorted.findIndex((t) => t.code === manualTierCode);
    if (manualIdx >= 0) {
      effectiveIdx = manualIdx;
    }
  }

  const computedTier = sorted[computedIdx]!;
  const effectiveTier = sorted[effectiveIdx]!;
  const nextTier = effectiveIdx + 1 < sorted.length ? sorted[effectiveIdx + 1]! : null;

  if (!nextTier) {
    return {
      computedTier,
      effectiveTier,
      nextTier: null,
      amountToNextTier: null,
      progressPct: 100,
      computedIndex: computedIdx,
      effectiveIndex: effectiveIdx,
    };
  }

  const nextMin = money(nextTier.minSpend);
  const currentMin = money(effectiveTier.minSpend);
  const remaining = nextMin.minus(spend);
  const amountToNextTier = remaining.gt(0) ? trimDecimalString(remaining) : '0';

  let progressPct = 0;
  if (spend.gte(nextMin)) {
    progressPct = 100;
  } else {
    const span = nextMin.minus(currentMin);
    if (span.gt(0)) {
      const earnedInBand = spend.minus(currentMin);
      if (earnedInBand.gt(0)) {
        const pct = earnedInBand.dividedBy(span).times(100).floor().toNumber();
        progressPct = Math.max(0, Math.min(100, pct));
      }
    }
  }

  return {
    computedTier,
    effectiveTier,
    nextTier,
    amountToNextTier,
    progressPct,
    computedIndex: computedIdx,
    effectiveIndex: effectiveIdx,
  };
}

/** Builds a compact loyalty badge object for Contacts list / Inbox sidebar with zero extra DB queries. */
export function buildPartyLoyaltyCompact(
  config: EffectiveLoyaltyConfig,
  row: {
    ltv_total: string | null;
    window_spend: string | null;
    order_count: number | null;
    window_order_count: number | null;
    currency: string | null;
    manual_tier_id: string | null;
    effective_tier_code: string | null;
  } | null,
): PartyLoyaltyCompact {
  const ltvTotal = trimDecimalString(row?.ltv_total ?? '0');
  const windowSpend = trimDecimalString(row?.window_spend ?? '0');
  const orderCount = row?.order_count ?? 0;
  const windowOrderCount = row?.window_order_count ?? 0;
  const currency = row?.currency ?? config.currency;
  const qualifyingSpend = config.windowMode === 'rolling_12m' ? windowSpend : ltvTotal;
  const manualTierCode =
    row?.manual_tier_id !== null && row?.manual_tier_id !== undefined
      ? (config.tiers.find((t) => t.id === row.manual_tier_id)?.code ?? row.effective_tier_code ?? null)
      : null;

  const resolved = resolveLoyaltyTierProgress(config.tiers, qualifyingSpend, manualTierCode);
  return {
    tierCode: resolved.effectiveTier.code,
    tierName: resolved.effectiveTier.name,
    accentColor: resolved.effectiveTier.accentColor,
    ltvTotal,
    windowSpend,
    orderCount,
    windowOrderCount,
    currency,
    isManualOverride: manualTierCode !== null && resolved.effectiveTier.code === manualTierCode,
    isRepeatBuyer: orderCount >= LOYALTY_REPEAT_BUYER_MIN_ORDERS,
    nextTierCode: resolved.nextTier?.code ?? null,
    nextTierName: resolved.nextTier?.name ?? null,
    amountToNextTier: resolved.amountToNextTier,
    progressPct: resolved.progressPct,
  };
}

function tierMinSpendMap(tiers: readonly EffectiveLoyaltyTier[]): Map<string, ReturnType<typeof money>> {
  return new Map(tiers.map((t) => [t.code, money(t.minSpend)]));
}

/**
 * Deterministically recomputes and persists ludy_crm.party_loyalty for one canonical party inside an active
 * write transaction. Safe to call after sales_order creation, acceptance, or cancellation.
 */
export async function recomputePartyLoyaltyInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  partyId: string,
  opts: {
    userId?: string | null;
    manualOverride?: { tierCode: string | null; reason: string | null };
    adoptDuplicatePartyId?: string;
    adoptedPriceListIdRef?: { value: string | null };
    newOrderId?: string;
    recordUpgrades?: boolean;
  } = {},
): Promise<PartyLoyaltySummary | null> {
  const partyRes = await sql<{ canonical_id: string }>`
    SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${partyId}::uuid
  `.execute(ctx.trx);
  const canonicalId = partyRes.rows[0]?.canonical_id;
  if (!canonicalId) return null;

  // Strict global lock order across all loyalty paths: org -> party -> tiers -> party row lock -> party_loyalty row lock.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${orgLoyaltyLockKey(ctx.orgId)}, 0))`.execute(ctx.trx);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${partyLoyaltyLockKey(ctx.orgId, canonicalId)}, 0))`.execute(ctx.trx);

  // Refuse writing manual override free-text onto any PDPL-erased party (or its erased canonical keeper),
  // holding FOR SHARE on party rows (ordered by id) strictly BEFORE any party_loyalty row lock so a concurrent
  // personal_data.erase cannot slip past or deadlock on party <-> party_loyalty.
  let canAdoptDuplicateOverride = false;
  if (opts.manualOverride !== undefined) {
    const partyIdsToLock = partyId === canonicalId ? [canonicalId] : [partyId, canonicalId].sort();
    const lockedParties = await sql<{ id: string; erased_at: Date | null }>`
      SELECT p.id, p.erased_at
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${partyIdsToLock}::uuid[])
      ORDER BY p.id
      FOR SHARE
    `.execute(ctx.trx);
    if (
      lockedParties.rows.length !== partyIdsToLock.length ||
      lockedParties.rows.some((r) => r.erased_at !== null)
    ) {
      return null;
    }
  } else if (opts.adoptDuplicatePartyId && opts.adoptDuplicatePartyId !== canonicalId) {
    const partyIdsToLock = [canonicalId, opts.adoptDuplicatePartyId].sort();
    const lockedParties = await sql<{ id: string; duplicate_of: string | null; erased_at: Date | null }>`
      SELECT p.id, p.duplicate_of, p.erased_at
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${partyIdsToLock}::uuid[])
      ORDER BY p.id
      FOR SHARE
    `.execute(ctx.trx);
    const keepRow = lockedParties.rows.find((r) => r.id === canonicalId);
    const dupPartyRow = lockedParties.rows.find((r) => r.id === opts.adoptDuplicatePartyId);
    canAdoptDuplicateOverride =
      keepRow !== undefined &&
      keepRow.erased_at === null &&
      dupPartyRow !== undefined &&
      dupPartyRow.erased_at === null &&
      dupPartyRow.duplicate_of === canonicalId;
  }

  const [orgBaseCurrency, rawTiers] = await Promise.all([
    loadOrgBaseCurrency(ctx),
    ensureLoyaltyTiersSeeded(ctx, opts.userId ?? null),
  ]);
  const selectedTiers = selectHomogeneousLoyaltyTiers(rawTiers, orgBaseCurrency);
  const tiers = selectedTiers.rows.sort(compareTiersBySpend);
  let resolvedOverrideTierId: string | null = null;
  if (opts.manualOverride !== undefined && opts.manualOverride.tierCode !== null) {
    const matched = tiers.find((t) => t.code === opts.manualOverride!.tierCode);
    if (!matched || !matched.id) {
      throw new DomainError('VALIDATION', 422, 'Không tìm thấy hạng thành viên đã chọn');
    }
    resolvedOverrideTierId = matched.id;
  }
  const windowMode = tiers[0]?.windowMode ?? 'rolling_12m';
  const currency = selectedTiers.currency;
  const windowCutoff = new Date(ctx.now.getTime() - ROLLING_WINDOW_DAYS * DAY_MS);

  const clusterIds = await resolveCanonicalPartyClusterIds(ctx, canonicalId);
  const [aggRes, existing] = await Promise.all([
    sql<{
      ltv_total: string;
      window_spend: string;
      prev_ltv_total: string;
      prev_window_spend: string;
      order_count: number;
      window_order_count: number;
      last_order_at: Date | null;
    }>`
      SELECT
        COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
        COALESCE(
          pg_catalog.sum(so.total) FILTER (
            WHERE ${windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
          ),
          0
        )::text AS window_spend,
        COALESCE(
          pg_catalog.sum(so.total) FILTER (
            WHERE ${opts.newOrderId === undefined} OR so.id <> ${opts.newOrderId ?? '00000000-0000-0000-0000-000000000000'}::uuid
          ),
          0
        )::text AS prev_ltv_total,
        COALESCE(
          pg_catalog.sum(so.total) FILTER (
            WHERE (${windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz)
              AND (${opts.newOrderId === undefined} OR so.id <> ${opts.newOrderId ?? '00000000-0000-0000-0000-000000000000'}::uuid)
          ),
          0
        )::text AS prev_window_spend,
        pg_catalog.count(*)::int AS order_count,
        pg_catalog.count(*) FILTER (
          WHERE ${windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
        )::int AS window_order_count,
        pg_catalog.max(so.confirmed_at) AS last_order_at
      FROM ludy_crm.sales_order so
      WHERE so.org_id = ${ctx.orgId}::uuid
        AND so.party_id = ANY(${clusterIds}::uuid[])
        AND so.status = 'confirmed'
        AND so.cancelled_at IS NULL
        AND so.total > 0
        AND so.currency = ${currency}
    `.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_crm.party_loyalty')
      .select([
        'id',
        'currency',
        'manual_tier_id',
        'manual_override_reason',
        'effective_tier_code',
        'previous_tier_code',
        'tier_upgraded_at',
        'updated_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', canonicalId)
      .forUpdate()
      .executeTakeFirst(),
  ]);

  const agg = aggRes.rows[0];
  const ltvTotal = trimDecimalString(agg?.ltv_total ?? '0');
  const windowSpend = trimDecimalString(agg?.window_spend ?? '0');
  const orderCount = agg?.order_count ?? 0;
  const windowOrderCount = agg?.window_order_count ?? 0;
  const lastOrderAt = agg?.last_order_at ? new Date(agg.last_order_at) : null;

  let manualTierId: string | null = existing?.manual_tier_id ?? null;
  let manualOverrideReason: string | null = existing?.manual_override_reason ?? null;
  let updatedBy: string | null = existing?.updated_by ?? opts.userId ?? null;

  if (opts.manualOverride !== undefined) {
    manualTierId = resolvedOverrideTierId;
    manualOverrideReason = resolvedOverrideTierId !== null ? opts.manualOverride.reason : null;
    updatedBy = opts.userId ?? null;
  } else if (manualTierId === null && canAdoptDuplicateOverride && opts.adoptDuplicatePartyId) {
    // Move (never duplicate) a manual VIP tier from the newly merged duplicate's own party_loyalty row onto an
    // un-overridden keeper inside the same atomic transaction (FOR SHARE on both party rows was acquired above).
    // Do NOT copy free-text manual_override_reason across parties (avoids PDPL PII leakage if duplicate is erased)
    // and clear the duplicate's manual_tier_id so neither re-adoption nor unmerge can leave two VIP overrides.
    const dupRow = await ctx.trx
      .selectFrom('ludy_crm.party_loyalty')
      .select(['manual_tier_id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', opts.adoptDuplicatePartyId)
      .where('manual_tier_id', 'is not', null)
      .forUpdate()
      .executeTakeFirst();
    if (dupRow?.manual_tier_id) {
      manualTierId = dupRow.manual_tier_id;
      manualOverrideReason = null;
      updatedBy = opts.userId ?? updatedBy;
      await ctx.trx
        .updateTable('ludy_crm.party_loyalty')
        .set({ manual_tier_id: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', opts.adoptDuplicatePartyId)
        .execute();
    }
  }

  // Also adopt explicit customer price_list_id from the newly merged duplicate when the keeper has none (#12509).
  if (canAdoptDuplicateOverride && opts.adoptDuplicatePartyId) {
    const dupProfile = await ctx.trx
      .selectFrom('ludy_crm.party_profile')
      .select(['price_list_id'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', opts.adoptDuplicatePartyId)
      .where('price_list_id', 'is not', null)
      .forUpdate()
      .executeTakeFirst();
    if (dupProfile?.price_list_id) {
      const keeperProfile = await ctx.trx
        .selectFrom('ludy_crm.party_profile')
        .select(['price_list_id'])
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', canonicalId)
        .forUpdate()
        .executeTakeFirst();
      if (!keeperProfile?.price_list_id) {
        await sql`
          INSERT INTO ludy_crm.party_profile (
            org_id, party_id, lifecycle_stage, price_list_id, updated_by, created_at, updated_at
          )
          VALUES (
            ${ctx.orgId}::uuid,
            ${canonicalId}::uuid,
            'lead',
            ${dupProfile.price_list_id}::uuid,
            ${opts.userId ?? null}::uuid,
            ${ctx.now},
            ${ctx.now}
          )
          ON CONFLICT (org_id, party_id) DO UPDATE SET
            price_list_id = COALESCE(ludy_crm.party_profile.price_list_id, EXCLUDED.price_list_id),
            updated_by = COALESCE(EXCLUDED.updated_by, ludy_crm.party_profile.updated_by),
            updated_at = EXCLUDED.updated_at
        `.execute(ctx.trx);
        await ctx.trx
          .updateTable('ludy_crm.party_profile')
          .set({ price_list_id: null, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('party_id', '=', opts.adoptDuplicatePartyId)
          .execute();
        if (opts.adoptedPriceListIdRef) {
          opts.adoptedPriceListIdRef.value = dupProfile.price_list_id;
        }
      }
    }
  }

  const manualTier = manualTierId !== null ? (tiers.find((t) => t.id === manualTierId) ?? null) : null;
  if (manualTier === null) {
    manualTierId = null;
    if (opts.manualOverride === undefined) {
      manualOverrideReason = null;
    }
  }

  const qualifyingSpend = windowMode === 'rolling_12m' ? windowSpend : ltvTotal;
  const resolved = resolveLoyaltyTierProgress(tiers, qualifyingSpend, manualTier?.code ?? null);
  const minSpends = tierMinSpendMap(tiers);
  const baseCode = tiers[0]?.code ?? 'member';
  const baseMin = money(tiers[0]?.minSpend ?? '0');
  let prevEffectiveCode = existing?.effective_tier_code ?? baseCode;
  if (opts.newOrderId !== undefined) {
    // Derive pre-order live tier (excluding the newly confirmed order) so a lapsed rolling_12m customer who
    // re-qualifies for a tier still records a fresh tier_upgraded_at wake.
    const prevQualifying =
      windowMode === 'rolling_12m'
        ? trimDecimalString(agg?.prev_window_spend ?? '0')
        : trimDecimalString(agg?.prev_ltv_total ?? '0');
    prevEffectiveCode = resolveLoyaltyTierProgress(tiers, prevQualifying, manualTier?.code ?? null).effectiveTier.code;
  }
  const prevMin = minSpends.get(prevEffectiveCode) ?? baseMin;
  const storedPrevMin = minSpends.get(existing?.effective_tier_code ?? baseCode) ?? baseMin;
  const newMin = minSpends.get(resolved.effectiveTier.code) ?? baseMin;

  const currencyChanged =
    existing?.currency !== undefined && existing.currency.trim().toUpperCase() !== currency;
  let previousTierCode = currencyChanged ? null : (existing?.previous_tier_code ?? null);
  let tierUpgradedAt: Date | null = currencyChanged
    ? null
    : existing?.tier_upgraded_at
      ? new Date(existing.tier_upgraded_at)
      : null;
  if (newMin.gt(prevMin)) {
    if (opts.recordUpgrades !== false) {
      previousTierCode = prevEffectiveCode;
      tierUpgradedAt = ctx.now;
    } else {
      // Non-purchase tier elevation (e.g. threshold edit): clear any prior upgrade timestamp so crm.wake.loyalty
      // never emits a duplicate wake under the new effective_tier_id.
      previousTierCode = null;
      tierUpgradedAt = null;
    }
  } else if (newMin.lt(prevMin) || newMin.lt(storedPrevMin)) {
    // Clear prior upgrade marker on downgrade (e.g. cancelled order, lapsed rolling window, or cleared override)
    // so stale upgrade wakes never fire under a lower effective tier.
    previousTierCode = null;
    tierUpgradedAt = null;
  }

  const computedTierId = resolved.computedTier.id!;
  const effectiveTierId = resolved.effectiveTier.id!;

  await ctx.trx
    .insertInto('ludy_crm.party_loyalty')
    .values({
      org_id: ctx.orgId,
      id: existing?.id ?? randomUUID(),
      party_id: canonicalId,
      currency,
      ltv_total: money(ltvTotal).toFixed(4),
      window_spend: money(windowSpend).toFixed(4),
      order_count: orderCount,
      window_order_count: windowOrderCount,
      last_order_at: lastOrderAt,
      computed_tier_id: computedTierId,
      computed_tier_code: resolved.computedTier.code,
      manual_tier_id: manualTierId,
      manual_override_reason: manualOverrideReason,
      effective_tier_id: effectiveTierId,
      effective_tier_code: resolved.effectiveTier.code,
      previous_tier_code: previousTierCode,
      tier_upgraded_at: tierUpgradedAt,
      computed_at: ctx.now,
      updated_by: updatedBy,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'party_id']).doUpdateSet({
        currency,
        ltv_total: money(ltvTotal).toFixed(4),
        window_spend: money(windowSpend).toFixed(4),
        order_count: orderCount,
        window_order_count: windowOrderCount,
        last_order_at: lastOrderAt,
        computed_tier_id: computedTierId,
        computed_tier_code: resolved.computedTier.code,
        manual_tier_id: manualTierId,
        manual_override_reason: manualOverrideReason,
        effective_tier_id: effectiveTierId,
        effective_tier_code: resolved.effectiveTier.code,
        previous_tier_code: previousTierCode,
        tier_upgraded_at: tierUpgradedAt,
        computed_at: ctx.now,
        updated_by: updatedBy,
        updated_at: ctx.now,
      }),
    )
    .execute();

  return {
    partyId: canonicalId,
    tierCode: resolved.effectiveTier.code,
    tierName: resolved.effectiveTier.name,
    accentColor: resolved.effectiveTier.accentColor,
    ltvTotal,
    windowSpend,
    orderCount,
    windowOrderCount,
    currency,
    isManualOverride: manualTier !== null,
    isRepeatBuyer: orderCount >= LOYALTY_REPEAT_BUYER_MIN_ORDERS,
    nextTierCode: resolved.nextTier?.code ?? null,
    nextTierName: resolved.nextTier?.name ?? null,
    amountToNextTier: resolved.amountToNextTier,
    progressPct: resolved.progressPct,
    computedTierCode: resolved.computedTier.code,
    computedTierName: resolved.computedTier.name,
    manualTierCode: manualTier?.code ?? null,
    manualOverrideReason,
    lastOrderAt: lastOrderAt ? lastOrderAt.toISOString() : null,
    previousTierCode,
    tierUpgradedAt: tierUpgradedAt ? tierUpgradedAt.toISOString() : null,
    windowMode,
    computedAt: ctx.now.toISOString(),
  };
}

/**
 * Set-based, zero-N+1 keyset-paginated batch recomputation of ludy_crm.party_loyalty for all canonical parties
 * in the org that have confirmed orders or existing party_loyalty rows.
 * By default recordUpgrades is false so threshold edits and manual org recomputes do not trigger mass upgrade wakes.
 */
export async function recomputeOrgLoyaltyInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string | null,
  opts: { recordUpgrades?: boolean } = {},
): Promise<number> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${orgLoyaltyLockKey(ctx.orgId)}, 0))`.execute(ctx.trx);

  const [orgBaseCurrency, rawTiers] = await Promise.all([
    loadOrgBaseCurrency(ctx),
    ensureLoyaltyTiersSeeded(ctx, userId),
  ]);
  const selectedTiers = selectHomogeneousLoyaltyTiers(rawTiers, orgBaseCurrency);
  const tiers = selectedTiers.rows.sort(compareTiersBySpend);
  const windowMode = tiers[0]?.windowMode ?? 'rolling_12m';
  const currency = selectedTiers.currency;
  const windowCutoff = new Date(ctx.now.getTime() - ROLLING_WINDOW_DAYS * DAY_MS);

  const minSpends = tierMinSpendMap(tiers);
  const baseCode = tiers[0]?.code ?? 'member';
  const baseMin = money(tiers[0]?.minSpend ?? '0');
  const tierById = new Map(tiers.map((t) => [t.id, t]));

  let totalRecomputed = 0;
  let afterPartyId: string | null = null;
  const maxBatches = 100;

  for (let batch = 0; batch < maxBatches; batch += 1) {
    const rowsRes = await sql<{
      party_id: string;
      ltv_total: string;
      window_spend: string;
      order_count: number;
      window_order_count: number;
      last_order_at: Date | null;
      existing_id: string | null;
      existing_currency: string | null;
      manual_tier_id: string | null;
      manual_override_reason: string | null;
      effective_tier_code: string | null;
      previous_tier_code: string | null;
      tier_upgraded_at: Date | null;
      updated_by: string | null;
    }>`
      WITH order_agg AS (
        SELECT
          COALESCE(p.duplicate_of, p.id) AS party_id,
          COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
          COALESCE(
            pg_catalog.sum(so.total) FILTER (
              WHERE ${windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
            ),
            0
          )::text AS window_spend,
          pg_catalog.count(*)::int AS order_count,
          pg_catalog.count(*) FILTER (
            WHERE ${windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
          )::int AS window_order_count,
          pg_catalog.max(so.confirmed_at) AS last_order_at
        FROM ludy_crm.sales_order so
        JOIN ludy_kernel.party p
          ON p.org_id = so.org_id
         AND p.id = so.party_id
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.cancelled_at IS NULL
          AND so.total > 0
          AND so.currency = ${currency}
        GROUP BY COALESCE(p.duplicate_of, p.id)
      ),
      target_parties AS (
        SELECT party_id FROM order_agg
        UNION
        SELECT pl.party_id FROM ludy_crm.party_loyalty pl WHERE pl.org_id = ${ctx.orgId}::uuid
      )
      SELECT
        tp.party_id,
        COALESCE(oa.ltv_total, '0') AS ltv_total,
        COALESCE(oa.window_spend, '0') AS window_spend,
        COALESCE(oa.order_count, 0) AS order_count,
        COALESCE(oa.window_order_count, 0) AS window_order_count,
        oa.last_order_at,
        pl.id AS existing_id,
        pl.currency AS existing_currency,
        pl.manual_tier_id,
        pl.manual_override_reason,
        pl.effective_tier_code,
        pl.previous_tier_code,
        pl.tier_upgraded_at,
        pl.updated_by
      FROM target_parties tp
      JOIN ludy_kernel.party keeper
        ON keeper.org_id = ${ctx.orgId}::uuid
       AND keeper.id = tp.party_id
       AND keeper.duplicate_of IS NULL
      LEFT JOIN order_agg oa ON oa.party_id = tp.party_id
      LEFT JOIN ludy_crm.party_loyalty pl
        ON pl.org_id = ${ctx.orgId}::uuid
       AND pl.party_id = tp.party_id
      WHERE ${afterPartyId === null ? sql`true` : sql`tp.party_id > ${afterPartyId}::uuid`}
      ORDER BY tp.party_id
      LIMIT ${ORG_RECOMPUTE_BATCH_MAX}
    `.execute(ctx.trx);

    if (rowsRes.rows.length === 0) break;

    const ids: string[] = [];
    const partyIds: string[] = [];
    const ltvTotals: string[] = [];
    const windowSpends: string[] = [];
    const orderCounts: number[] = [];
    const windowOrderCounts: number[] = [];
    const lastOrderAts: Array<string | null> = [];
    const computedTierIds: string[] = [];
    const computedTierCodes: string[] = [];
    const manualTierIds: Array<string | null> = [];
    const manualReasons: Array<string | null> = [];
    const effectiveTierIds: string[] = [];
    const effectiveTierCodes: string[] = [];
    const previousTierCodes: Array<string | null> = [];
    const tierUpgradedAts: Array<string | null> = [];
    const updatedBys: Array<string | null> = [];

    for (const r of rowsRes.rows) {
      const ltvTotal = trimDecimalString(r.ltv_total);
      const windowSpend = trimDecimalString(r.window_spend);
      const qualifyingSpend = windowMode === 'rolling_12m' ? windowSpend : ltvTotal;
      const manualTier = r.manual_tier_id !== null ? (tierById.get(r.manual_tier_id) ?? null) : null;
      const resolved = resolveLoyaltyTierProgress(tiers, qualifyingSpend, manualTier?.code ?? null);

      const prevCode = r.effective_tier_code ?? baseCode;
      const prevMin = minSpends.get(prevCode) ?? baseMin;
      const newMin = minSpends.get(resolved.effectiveTier.code) ?? baseMin;
      const currencyChanged =
        r.existing_currency !== null && r.existing_currency.trim().toUpperCase() !== currency;
      let previousTierCode = currencyChanged ? null : r.previous_tier_code;
      let tierUpgradedAt = currencyChanged
        ? null
        : r.tier_upgraded_at
          ? new Date(r.tier_upgraded_at).toISOString()
          : null;
      if (newMin.gt(prevMin)) {
        if (opts.recordUpgrades === true) {
          previousTierCode = prevCode;
          tierUpgradedAt = ctx.now.toISOString();
        } else {
          // Threshold edit or non-upgrade recompute raised effective tier: clear prior upgrade marker so
          // crm.wake.loyalty does not emit a false upgrade wake for the new tierId.
          previousTierCode = null;
          tierUpgradedAt = null;
        }
      } else if (newMin.lt(prevMin)) {
        previousTierCode = null;
        tierUpgradedAt = null;
      }

      ids.push(r.existing_id ?? randomUUID());
      partyIds.push(r.party_id);
      ltvTotals.push(money(ltvTotal).toFixed(4));
      windowSpends.push(money(windowSpend).toFixed(4));
      orderCounts.push(r.order_count);
      windowOrderCounts.push(r.window_order_count);
      lastOrderAts.push(r.last_order_at ? new Date(r.last_order_at).toISOString() : null);
      computedTierIds.push(resolved.computedTier.id!);
      computedTierCodes.push(resolved.computedTier.code);
      manualTierIds.push(manualTier?.id ?? null);
      manualReasons.push(manualTier ? r.manual_override_reason : null);
      effectiveTierIds.push(resolved.effectiveTier.id!);
      effectiveTierCodes.push(resolved.effectiveTier.code);
      previousTierCodes.push(previousTierCode);
      tierUpgradedAts.push(tierUpgradedAt);
      updatedBys.push(r.updated_by ?? userId);
    }

    await sql`
      INSERT INTO ludy_crm.party_loyalty (
        org_id, id, party_id, currency,
        ltv_total, window_spend, order_count, window_order_count, last_order_at,
        computed_tier_id, computed_tier_code,
        manual_tier_id, manual_override_reason,
        effective_tier_id, effective_tier_code,
        previous_tier_code, tier_upgraded_at,
        computed_at, updated_by, updated_at
      )
      SELECT
        ${ctx.orgId}::uuid,
        u.id, u.party_id, ${currency},
        u.ltv_total, u.window_spend, u.order_count, u.window_order_count, u.last_order_at,
        u.computed_tier_id, u.computed_tier_code,
        u.manual_tier_id, u.manual_override_reason,
        u.effective_tier_id, u.effective_tier_code,
        u.previous_tier_code, u.tier_upgraded_at,
        ${ctx.now}::timestamptz, u.updated_by, ${ctx.now}::timestamptz
      FROM unnest(
        ${ids}::uuid[],
        ${partyIds}::uuid[],
        ${ltvTotals}::numeric(28,4)[],
        ${windowSpends}::numeric(28,4)[],
        ${orderCounts}::integer[],
        ${windowOrderCounts}::integer[],
        ${lastOrderAts}::timestamptz[],
        ${computedTierIds}::uuid[],
        ${computedTierCodes}::text[],
        ${manualTierIds}::uuid[],
        ${manualReasons}::text[],
        ${effectiveTierIds}::uuid[],
        ${effectiveTierCodes}::text[],
        ${previousTierCodes}::text[],
        ${tierUpgradedAts}::timestamptz[],
        ${updatedBys}::uuid[]
      ) AS u(
        id, party_id, ltv_total, window_spend, order_count, window_order_count, last_order_at,
        computed_tier_id, computed_tier_code, manual_tier_id, manual_override_reason,
        effective_tier_id, effective_tier_code, previous_tier_code, tier_upgraded_at, updated_by
      )
      ON CONFLICT (org_id, party_id) DO UPDATE SET
        currency = EXCLUDED.currency,
        ltv_total = EXCLUDED.ltv_total,
        window_spend = EXCLUDED.window_spend,
        order_count = EXCLUDED.order_count,
        window_order_count = EXCLUDED.window_order_count,
        last_order_at = EXCLUDED.last_order_at,
        computed_tier_id = EXCLUDED.computed_tier_id,
        computed_tier_code = EXCLUDED.computed_tier_code,
        manual_tier_id = EXCLUDED.manual_tier_id,
        manual_override_reason = CASE
          WHEN EXCLUDED.manual_tier_id IS NULL THEN NULL
          ELSE ludy_crm.party_loyalty.manual_override_reason
        END,
        effective_tier_id = EXCLUDED.effective_tier_id,
        effective_tier_code = EXCLUDED.effective_tier_code,
        previous_tier_code = EXCLUDED.previous_tier_code,
        tier_upgraded_at = EXCLUDED.tier_upgraded_at,
        computed_at = EXCLUDED.computed_at,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at
    `.execute(ctx.trx);

    totalRecomputed += rowsRes.rows.length;
    afterPartyId = rowsRes.rows.at(-1)?.party_id ?? null;
    if (rowsRes.rows.length < ORG_RECOMPUTE_BATCH_MAX || afterPartyId === null) break;
  }

  return totalRecomputed;
}

/** Reads live loyalty summary for one party (resolving duplicate_of to canonical keeper, rolling_12m window live). */
async function loadPartyLoyaltySummary(ctx: DbReader, partyId: string): Promise<PartyLoyaltySummary> {
  const partyRes = await sql<{ canonical_id: string }>`
    SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ${partyId}::uuid
  `.execute(ctx.trx);
  const canonicalId = partyRes.rows[0]?.canonical_id;
  if (!canonicalId) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  }

  const [config, row, clusterIds] = await Promise.all([
    loadEffectiveLoyaltyConfig(ctx),
    ctx.trx
      .selectFrom('ludy_crm.party_loyalty')
      .select([
        'currency',
        'effective_tier_id',
        'manual_tier_id',
        'manual_override_reason',
        'previous_tier_code',
        'tier_upgraded_at',
        'computed_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', '=', canonicalId)
      .executeTakeFirst(),
    resolveCanonicalPartyClusterIds(ctx, canonicalId),
  ]);

  // Always compute live LTV and rolling_12m spend from confirmed sales_order rows so 12-month window expiry,
  // party merges/unmerges (duplicate_of), and historical orders stay 100% consistent without stale cache drift.
  const windowCutoff = new Date(Date.now() - ROLLING_WINDOW_DAYS * DAY_MS);
  const live = await sql<{
    ltv_total: string;
    window_spend: string;
    order_count: number;
    window_order_count: number;
    last_order_at: Date | null;
  }>`
    SELECT
      COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
      COALESCE(
        pg_catalog.sum(so.total) FILTER (
          WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
        ),
        0
      )::text AS window_spend,
      pg_catalog.count(*)::int AS order_count,
      pg_catalog.count(*) FILTER (
        WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
      )::int AS window_order_count,
      pg_catalog.max(so.confirmed_at) AS last_order_at
    FROM ludy_crm.sales_order so
    WHERE so.org_id = ${ctx.orgId}::uuid
      AND so.party_id = ANY(${clusterIds}::uuid[])
      AND so.status = 'confirmed'
      AND so.cancelled_at IS NULL
      AND so.total > 0
      AND so.currency = ${config.currency}
  `.execute(ctx.trx);

  const agg = live.rows[0];
  const ltvTotal = trimDecimalString(agg?.ltv_total ?? '0');
  const windowSpend = trimDecimalString(agg?.window_spend ?? '0');
  const orderCount = agg?.order_count ?? 0;
  const windowOrderCount = agg?.window_order_count ?? 0;
  const lastOrderAt: string | null = agg?.last_order_at ? new Date(agg.last_order_at).toISOString() : null;

  const manualTier =
    row?.manual_tier_id !== null && row?.manual_tier_id !== undefined
      ? (config.tiers.find((t) => t.id === row.manual_tier_id) ?? null)
      : null;
  const qualifyingSpend = config.windowMode === 'rolling_12m' ? windowSpend : ltvTotal;
  const resolved = resolveLoyaltyTierProgress(config.tiers, qualifyingSpend, manualTier?.code ?? null);
  const storedTier =
    row?.effective_tier_id !== null && row?.effective_tier_id !== undefined
      ? (config.tiers.find((t) => t.id === row.effective_tier_id) ?? null)
      : null;
  const upgradeStillValid =
    row !== undefined &&
    row.tier_upgraded_at !== null &&
    row.currency.trim().toUpperCase() === config.currency &&
    storedTier !== null &&
    resolved.effectiveIndex > 0 &&
    money(resolved.effectiveTier.minSpend).gte(money(storedTier.minSpend));

  return {
    partyId: canonicalId,
    tierCode: resolved.effectiveTier.code,
    tierName: resolved.effectiveTier.name,
    accentColor: resolved.effectiveTier.accentColor,
    ltvTotal,
    windowSpend,
    orderCount,
    windowOrderCount,
    currency: config.currency,
    isManualOverride: manualTier !== null,
    isRepeatBuyer: orderCount >= LOYALTY_REPEAT_BUYER_MIN_ORDERS,
    nextTierCode: resolved.nextTier?.code ?? null,
    nextTierName: resolved.nextTier?.name ?? null,
    amountToNextTier: resolved.amountToNextTier,
    progressPct: resolved.progressPct,
    computedTierCode: resolved.computedTier.code,
    computedTierName: resolved.computedTier.name,
    manualTierCode: manualTier?.code ?? null,
    manualOverrideReason: manualTier ? (row?.manual_override_reason ?? null) : null,
    lastOrderAt,
    previousTierCode: upgradeStillValid ? (row?.previous_tier_code ?? null) : null,
    tierUpgradedAt: upgradeStillValid && row?.tier_upgraded_at ? new Date(row.tier_upgraded_at).toISOString() : null,
    windowMode: config.windowMode,
    computedAt: row?.computed_at ? new Date(row.computed_at).toISOString() : null,
  };
}

// ============================================================================
// Queries & Commands
// ============================================================================

export const loyaltyTiersList = defineQuery({
  name: 'crm.loyalty.tiers.list',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<LoyaltyTierListResult> => {
    const config = await loadEffectiveLoyaltyConfig(ctx);
    return zLoyaltyTierListResult.parse({
      currency: config.currency,
      windowMode: config.windowMode,
      isDefault: config.isDefault,
      tiers: config.tiers.map(
        (t): LoyaltyTierView => ({
          id: t.id,
          code: t.code,
          name: t.name,
          minSpend: t.minSpend,
          currency: t.currency,
          windowMode: t.windowMode,
          accentColor: t.accentColor,
          position: t.position,
          priceListId: t.priceListId,
          priceListName: t.priceListName,
        }),
      ),
    });
  },
});

export const loyaltyTiersSave = defineCommand({
  name: 'crm.loyalty.tiers.save',
  input: zLoyaltyTierSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<LoyaltyTierListResult> => {
    const userId = assertHumanManager(ctx.actor);
    // Strict global lock order: exclusive org lock first, then tiers lock, then table rows.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${orgLoyaltyLockKey(ctx.orgId)}, 0))`.execute(ctx.trx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.loyalty.tiers:${ctx.orgId}`}, 0))`.execute(ctx.trx);

    const currency = await loadOrgBaseCurrency(ctx);
    const sorted = [...input.tiers]
      .map((t, idx) => ({
        code: t.code.trim().toLowerCase(),
        name: t.name.trim(),
        minSpend: trimDecimalString(t.minSpend),
        accentColor: t.accentColor,
        priceListId: t.priceListId,
        origIdx: idx,
      }))
      .sort((a, b) => {
        const diff = money(a.minSpend).comparedTo(money(b.minSpend));
        return diff !== 0 ? diff : a.origIdx - b.origIdx;
      });

    // Validate distinct minSpend thresholds so tiers are strictly ordered.
    for (let i = 1; i < sorted.length; i += 1) {
      if (money(sorted[i]!.minSpend).eq(money(sorted[i - 1]!.minSpend))) {
        throw new DomainError('VALIDATION', 422, 'Ngưỡng chi tiêu của mỗi hạng thành viên phải khác nhau');
      }
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_crm.loyalty_tier')
      .select(['id', 'code', 'currency', 'price_list_id'])
      .where('org_id', '=', ctx.orgId)
      .execute();
    const existingCurrencies = new Set(existingRows.map((r) => r.currency.trim().toUpperCase()));
    if (existingCurrencies.size > 1) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Cấu hình hạng thành viên đang chứa nhiều tiền tệ khác nhau; vui lòng xử lý trước khi lưu',
      );
    }
    const existingByCode = new Map(existingRows.map((r) => [r.code, r]));

    const requestedPriceListIds = [
      ...new Set(sorted.map((t) => t.priceListId).filter((v): v is string => typeof v === 'string')),
    ];
    const newlyAssignedPriceListIds = new Set(
      sorted
        .filter((t) => typeof t.priceListId === 'string' && existingByCode.get(t.code)?.price_list_id !== t.priceListId)
        .map((t) => t.priceListId as string),
    );
    if (requestedPriceListIds.length > 0) {
      const ownedLists = await ctx.trx
        .selectFrom('ludy_crm.price_list')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', requestedPriceListIds)
        .execute();
      if (ownedLists.length !== requestedPriceListIds.length) {
        throw new DomainError('PRICE_LIST_NOT_FOUND', 404, 'Không tìm thấy bảng giá gắn cho hạng thành viên');
      }
      // Allow keeping an already-linked archived price list while editing unrelated tier fields,
      // but never allow newly assigning an archived price list.
      if (ownedLists.some((pl) => pl.status !== 'active' && newlyAssignedPriceListIds.has(pl.id))) {
        throw new DomainError('PRICE_LIST_ARCHIVED', 422, 'Không thể gắn bảng giá đã lưu trữ cho hạng thành viên');
      }
    }

    const nextCodes = new Set(sorted.map((t) => t.code));
    const removedIds = existingRows.filter((r) => !nextCodes.has(r.code)).map((r) => r.id);

    if (removedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_crm.party_loyalty')
        .set({ manual_tier_id: null, manual_override_reason: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('manual_tier_id', 'in', removedIds)
        .execute();
      await ctx.trx
        .deleteFrom('ludy_crm.loyalty_tier')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', removedIds)
        .execute();
    }

    for (let pos = 0; pos < sorted.length; pos += 1) {
      const t = sorted[pos]!;
      const existingRow = existingByCode.get(t.code);
      const nextPriceListId = t.priceListId !== undefined ? t.priceListId : (existingRow?.price_list_id ?? null);
      if (existingRow) {
        await ctx.trx
          .updateTable('ludy_crm.loyalty_tier')
          .set({
            name: t.name,
            min_spend: money(t.minSpend).toFixed(4),
            currency,
            window_mode: input.windowMode,
            accent_color: t.accentColor,
            position: pos,
            price_list_id: nextPriceListId,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingRow.id)
          .execute();
      } else {
        await ctx.trx
          .insertInto('ludy_crm.loyalty_tier')
          .values({
            org_id: ctx.orgId,
            id: randomUUID(),
            code: t.code,
            name: t.name,
            min_spend: money(t.minSpend).toFixed(4),
            currency,
            window_mode: input.windowMode,
            accent_color: t.accentColor,
            position: pos,
            price_list_id: nextPriceListId,
            created_by: userId,
            created_at: ctx.now,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .execute();
      }
    }

    const recomputedCount = await recomputeOrgLoyaltyInTrx(ctx, userId);
    ctx.audit({ windowMode: input.windowMode, tierCount: sorted.length, recomputedCount });

    const config = await loadEffectiveLoyaltyConfig(ctx);
    return zLoyaltyTierListResult.parse({
      currency: config.currency,
      windowMode: config.windowMode,
      isDefault: false,
      tiers: config.tiers.map((t) => ({
        id: t.id,
        code: t.code,
        name: t.name,
        minSpend: t.minSpend,
        currency: t.currency,
        windowMode: t.windowMode,
        accentColor: t.accentColor,
        position: t.position,
        priceListId: t.priceListId,
        priceListName: t.priceListName,
      })),
    });
  },
});

export const loyaltyPartyGet = defineQuery({
  name: 'crm.loyalty.party.get',
  input: zPartyLoyaltyGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<PartyLoyaltySummary> => loadPartyLoyaltySummary(ctx, input.partyId),
});

export const loyaltyOverrideSet = defineCommand({
  name: 'crm.loyalty.override.set',
  input: zPartyLoyaltyOverrideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.party_loyalty', id: input.partyId }),
  handler: async (ctx, input): Promise<PartyLoyaltySummary> => {
    const userId = assertHumanManager(ctx.actor);
    const reason = input.tierCode !== null ? (input.reason?.trim() || null) : null;
    const summary = await recomputePartyLoyaltyInTrx(ctx, input.partyId, {
      userId,
      manualOverride: { tierCode: input.tierCode, reason },
    });
    if (!summary) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
    }

    ctx.audit({
      partyId: summary.partyId,
      manualTierCode: summary.manualTierCode,
      effectiveTierCode: summary.tierCode,
      cleared: summary.manualTierCode === null,
    });
    await ctx.activity(
      'kernel.party',
      summary.partyId,
      summary.manualTierCode === null ? 'loyalty.override_cleared' : 'loyalty.override_set',
      summary.manualTierCode === null ? 'Đã gỡ ghi đè hạng thành viên' : `Đã ghi đè hạng thành viên thành ${summary.tierName}`,
    );

    return summary;
  },
});

export const loyaltyRecompute = defineCommand({
  name: 'crm.loyalty.recompute',
  input: zLoyaltyRecomputeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx.actor);
    if (input.partyId !== undefined) {
      if (input.adoptDuplicatePartyId !== undefined) {
        if (ctx.role !== 'owner' && ctx.role !== 'admin') {
          throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới chuyển ghi đè hạng thành viên');
        }
        assertHumanManager(ctx.actor);
      }
      const adoptedPriceListIdRef = { value: null as string | null };
      const res = await recomputePartyLoyaltyInTrx(ctx, input.partyId, {
        userId,
        ...(input.adoptDuplicatePartyId !== undefined
          ? { adoptDuplicatePartyId: input.adoptDuplicatePartyId, adoptedPriceListIdRef }
          : {}),
      });
      if (!res) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
      ctx.audit({
        partyId: res.partyId,
        recomputedCount: 1,
        ...(input.adoptDuplicatePartyId !== undefined
          ? {
              adoptedFromPartyId: input.adoptDuplicatePartyId,
              manualTierCode: res.manualTierCode,
              ...(adoptedPriceListIdRef.value ? { adoptedPriceListId: adoptedPriceListIdRef.value } : {}),
            }
          : {}),
      });
      return zLoyaltyRecomputeResult.parse({ recomputedCount: 1 });
    }
    if (ctx.actor.type !== 'system' && ctx.role !== 'owner' && ctx.role !== 'admin') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới tính lại toàn bộ hạng thành viên');
    }
    const recomputedCount = await recomputeOrgLoyaltyInTrx(ctx, userId);
    ctx.audit({ scope: 'org', recomputedCount });
    return zLoyaltyRecomputeResult.parse({ recomputedCount });
  },
});

// ============================================================================
// Internal Email Segment Query (zero cross-module schema reads)
// ============================================================================

export const crmSegmentLoyaltyParties = defineQuery({
  name: 'crm.segment.loyalty_parties',
  input: zCrmSegmentLoyaltyPartiesInput,
  access: EDITORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<CrmSegmentLoyaltyPartiesResult> => {
    // Keep `access: EDITORS` so human `member` users can preview loyalty segments in the app,
    // while strictly limiting MCP calls to owner/admin company grants (never member-bound grants).
    if (
      ctx.actor.type === 'user' &&
      ctx.actor.mcp !== undefined &&
      (ctx.actor.mcp.kind === 'member' || (ctx.role !== 'owner' && ctx.role !== 'admin'))
    ) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }

    const config = await loadEffectiveLoyaltyConfig(ctx);
    const windowCutoff = new Date(Date.now() - ROLLING_WINDOW_DAYS * DAY_MS);
    const tiersFilter = input.loyaltyTiers && input.loyaltyTiers.length > 0 ? [...new Set(input.loyaltyTiers)] : null;
    const minLtv = input.minLtv !== undefined ? money(input.minLtv).toFixed(4) : null;
    const repeatBuyer = input.repeatBuyer;

    const qualifyingExpr =
      config.windowMode === 'rolling_12m'
        ? sql`COALESCE(oa.window_spend, 0::numeric(28,4))`
        : sql`COALESCE(oa.ltv_total, 0::numeric(28,4))`;
    const effectiveTierExpr = buildEffectiveTierSql(config.tiers, qualifyingExpr, sql`mlt.code`, config.currency);

    const canonicalRes = await sql<{ party_id: string }>`
      WITH order_agg AS (
        SELECT
          COALESCE(op.duplicate_of, op.id) AS party_id,
          COALESCE(pg_catalog.sum(so.total), 0)::numeric(28,4) AS ltv_total,
          COALESCE(
            pg_catalog.sum(so.total) FILTER (
              WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
            ),
            0
          )::numeric(28,4) AS window_spend,
          pg_catalog.count(*)::int AS order_count
        FROM ludy_crm.sales_order so
        JOIN ludy_kernel.party op
          ON op.org_id = so.org_id
         AND op.id = so.party_id
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.cancelled_at IS NULL
          AND so.total > 0
          AND so.currency = ${config.currency}
        GROUP BY COALESCE(op.duplicate_of, op.id)
      )
      SELECT p.id AS party_id
      FROM ludy_kernel.party p
      LEFT JOIN order_agg oa ON oa.party_id = p.id
      LEFT JOIN ludy_crm.party_loyalty pl
        ON pl.org_id = p.org_id
       AND pl.party_id = p.id
      LEFT JOIN ludy_crm.loyalty_tier mlt
        ON mlt.org_id = pl.org_id
       AND mlt.id = pl.manual_tier_id
       AND mlt.currency = ${config.currency}
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        ${input.afterPartyId !== undefined ? sql`AND p.id > ${input.afterPartyId}::uuid` : sql``}
        ${tiersFilter !== null ? sql`AND ${effectiveTierExpr} = ANY(${tiersFilter}::text[])` : sql``}
        ${minLtv !== null ? sql`AND COALESCE(oa.ltv_total, 0::numeric(28,4)) >= ${minLtv}::numeric(28,4)` : sql``}
        ${repeatBuyer === true ? sql`AND COALESCE(oa.order_count, 0) >= ${LOYALTY_REPEAT_BUYER_MIN_ORDERS}` : sql``}
        ${repeatBuyer === false ? sql`AND COALESCE(oa.order_count, 0) < ${LOYALTY_REPEAT_BUYER_MIN_ORDERS}` : sql``}
      ORDER BY p.id
      LIMIT ${LOYALTY_SEGMENT_MAX_PARTIES + 1}
    `.execute(ctx.trx);

    const hasMore = canonicalRes.rows.length > LOYALTY_SEGMENT_MAX_PARTIES;
    const canonicalIds = canonicalRes.rows.slice(0, LOYALTY_SEGMENT_MAX_PARTIES).map((r) => r.party_id);
    if (canonicalIds.length === 0) {
      return zCrmSegmentLoyaltyPartiesResult.parse({ partyIds: [], nextAfterPartyId: null });
    }

    // Expand to include merged duplicate party IDs so contact_point.party_id matches email records linked to duplicates.
    // Exclude erased parties and fail closed if expansion exceeds the per-page safety bound so duplicates are never silently dropped.
    const expandedRes = await sql<{ id: string }>`
      SELECT p.id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (p.id = ANY(${canonicalIds}::uuid[]) OR p.duplicate_of = ANY(${canonicalIds}::uuid[]))
      ORDER BY CASE WHEN p.duplicate_of IS NULL THEN 0 ELSE 1 END, p.id
      LIMIT ${LOYALTY_SEGMENT_EXPANDED_MAX_PARTIES + 1}
    `.execute(ctx.trx);

    if (expandedRes.rows.length > LOYALTY_SEGMENT_EXPANDED_MAX_PARTIES) {
      throw new DomainError(
        'SEGMENT_TOO_LARGE',
        422,
        'Phân khúc hạng thành viên có quá nhiều hồ sơ trùng đã gộp để mở rộng đầy đủ trên một trang',
      );
    }

    return zCrmSegmentLoyaltyPartiesResult.parse({
      partyIds: expandedRes.rows.map((r) => r.id),
      nextAfterPartyId: hasMore ? canonicalIds[canonicalIds.length - 1] ?? null : null,
    });
  },
});

// ============================================================================
// Zero-PII MCP Read Tool & Wake Read for Dy
// ============================================================================

export const crmMcpLoyaltyStatus = defineQuery({
  name: 'crm.mcp.loyalty_status',
  input: zMcpLoyaltyStatusInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpLoyaltyStatusOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const summary = await loadPartyLoyaltySummary(ctx, input.partyId);
    return zMcpLoyaltyStatusOutput.parse({
      partyId: summary.partyId,
      effectiveTierCode: summary.tierCode,
      computedTierCode: summary.computedTierCode,
      isManualOverride: summary.isManualOverride,
      isRepeatBuyer: summary.isRepeatBuyer,
      ltvTotal: summary.ltvTotal,
      windowSpend: summary.windowSpend,
      orderCount: summary.orderCount,
      windowOrderCount: summary.windowOrderCount,
      currency: summary.currency,
      windowMode: summary.windowMode,
      nextTierCode: summary.nextTierCode,
      amountToNextTier: summary.amountToNextTier,
      progressPct: summary.progressPct,
      tierUpgradedAt: summary.tierUpgradedAt,
      lastOrderAt: summary.lastOrderAt,
      tainted: true,
    });
  },
});

export const crmWakeLoyalty = defineQuery({
  name: 'crm.wake.loyalty',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmLoyalty> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const now = new Date();
    const upgradeSince = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const activeSince = new Date(now.getTime() - NEAR_TIER_ACTIVE_DAYS * DAY_MS);
    const windowCutoff = new Date(now.getTime() - ROLLING_WINDOW_DAYS * DAY_MS);

    const config = await loadEffectiveLoyaltyConfig(ctx);

    const [upgradedRes, candidateRes] = await Promise.all([
      sql<{
        party_id: string;
        stored_tier_id: string;
        manual_tier_id: string | null;
        ltv_total: string;
        window_spend: string;
        currency: string;
        upgraded_on: string;
      }>`
        WITH upgraded_candidates AS (
          SELECT
            pl.party_id,
            pl.effective_tier_id AS stored_tier_id,
            pl.manual_tier_id,
            pl.tier_upgraded_at,
            (pl.tier_upgraded_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS upgraded_on
          FROM ludy_crm.party_loyalty pl
          JOIN ludy_kernel.party p
            ON p.org_id = pl.org_id
           AND p.id = pl.party_id
           AND p.duplicate_of IS NULL
           AND p.erased_at IS NULL
          WHERE pl.org_id = ${ctx.orgId}::uuid
            AND pl.currency = ${config.currency}
            AND pl.effective_tier_id IS NOT NULL
            AND pl.tier_upgraded_at IS NOT NULL
            AND pl.tier_upgraded_at >= ${upgradeSince}::timestamptz
          ORDER BY pl.tier_upgraded_at DESC, pl.party_id
          LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}
        ),
        member_parties AS (
          SELECT p.id, p.id AS canonical_id
          FROM upgraded_candidates u
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid
           AND p.id = u.party_id
          UNION ALL
          SELECT p.id, u.party_id AS canonical_id
          FROM upgraded_candidates u
          JOIN ludy_kernel.party p
            ON p.org_id = ${ctx.orgId}::uuid
           AND p.duplicate_of = u.party_id
        ),
        agg AS (
          SELECT
            mp.canonical_id AS party_id,
            COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
            COALESCE(
              pg_catalog.sum(so.total) FILTER (
                WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
              ),
              0
            )::text AS window_spend
          FROM ludy_crm.sales_order so
          JOIN member_parties mp ON mp.id = so.party_id
          WHERE so.org_id = ${ctx.orgId}::uuid
            AND so.status = 'confirmed'
            AND so.cancelled_at IS NULL
            AND so.total > 0
            AND so.currency = ${config.currency}
          GROUP BY mp.canonical_id
        )
        SELECT
          u.party_id,
          u.stored_tier_id,
          u.manual_tier_id,
          COALESCE(agg.ltv_total, '0') AS ltv_total,
          COALESCE(agg.window_spend, '0') AS window_spend,
          ${config.currency} AS currency,
          u.upgraded_on
        FROM upgraded_candidates u
        LEFT JOIN agg ON agg.party_id = u.party_id
        ORDER BY u.tier_upgraded_at DESC, u.party_id
      `.execute(ctx.trx),
      sql<{
        party_id: string;
        ltv_total: string;
        window_spend: string;
        currency: string;
        manual_tier_id: string | null;
        last_order_on: string;
      }>`
        WITH candidates AS (
          SELECT
            pl.party_id,
            pl.manual_tier_id,
            pl.last_order_at,
            (pl.last_order_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS last_order_on
          FROM ludy_crm.party_loyalty pl
          JOIN ludy_kernel.party p
            ON p.org_id = pl.org_id
           AND p.id = pl.party_id
           AND p.duplicate_of IS NULL
           AND p.erased_at IS NULL
          WHERE pl.org_id = ${ctx.orgId}::uuid
            AND pl.order_count >= 1
            AND pl.last_order_at IS NOT NULL
            AND pl.last_order_at >= ${activeSince}::timestamptz
          ORDER BY pl.last_order_at DESC, pl.party_id
          LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}
        ),
        member_parties AS (
          SELECT p.id, COALESCE(p.duplicate_of, p.id) AS canonical_id
          FROM ludy_kernel.party p
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND (p.id IN (SELECT party_id FROM candidates) OR p.duplicate_of IN (SELECT party_id FROM candidates))
        ),
        agg AS (
          SELECT
            mp.canonical_id AS party_id,
            COALESCE(pg_catalog.sum(so.total), 0)::text AS ltv_total,
            COALESCE(
              pg_catalog.sum(so.total) FILTER (
                WHERE ${config.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
              ),
              0
            )::text AS window_spend
          FROM ludy_crm.sales_order so
          JOIN member_parties mp ON mp.id = so.party_id
          WHERE so.org_id = ${ctx.orgId}::uuid
            AND so.status = 'confirmed'
            AND so.cancelled_at IS NULL
            AND so.total > 0
            AND so.currency = ${config.currency}
          GROUP BY mp.canonical_id
        )
        SELECT
          c.party_id,
          COALESCE(agg.ltv_total, '0') AS ltv_total,
          COALESCE(agg.window_spend, '0') AS window_spend,
          ${config.currency} AS currency,
          c.manual_tier_id,
          c.last_order_on
        FROM candidates c
        LEFT JOIN agg ON agg.party_id = c.party_id
        ORDER BY c.last_order_at DESC, c.party_id
      `.execute(ctx.trx),
    ]);

    // Re-check live spend & effective tier before emitting upgrades so rolling_12m window expiries,
    // cancelled/unmerged orders, or currency drift never surface stale upgrade wakes (#12499).
    const upgraded: EngageWakeCrmLoyalty['upgraded'] = [];
    for (const row of upgradedRes.rows) {
      const storedTier = config.tiers.find((t) => t.id === row.stored_tier_id) ?? null;
      if (!storedTier) continue;
      const manualTier =
        row.manual_tier_id !== null ? (config.tiers.find((t) => t.id === row.manual_tier_id) ?? null) : null;
      const qualifying = config.windowMode === 'rolling_12m' ? row.window_spend : row.ltv_total;
      const resolved = resolveLoyaltyTierProgress(config.tiers, qualifying, manualTier?.code ?? null);
      if (
        !resolved.effectiveTier.id ||
        resolved.effectiveIndex === 0 ||
        money(resolved.effectiveTier.minSpend).lt(money(storedTier.minSpend))
      ) {
        continue;
      }
      upgraded.push({
        partyId: row.party_id,
        tierId: resolved.effectiveTier.id,
        ltv: trimDecimalString(row.ltv_total),
        currency: row.currency,
        upgradedOn: row.upgraded_on,
      });
    }

    const ratio = new Decimal(LOYALTY_NEAR_TIER_RATIO);
    const nearTier: EngageWakeCrmLoyalty['nearTier'] = [];
    for (const row of candidateRes.rows) {
      const manualTier =
        row.manual_tier_id !== null ? (config.tiers.find((t) => t.id === row.manual_tier_id) ?? null) : null;
      const qualifying = config.windowMode === 'rolling_12m' ? row.window_spend : row.ltv_total;
      const resolved = resolveLoyaltyTierProgress(config.tiers, qualifying, manualTier?.code ?? null);
      if (!resolved.nextTier || !resolved.nextTier.id || resolved.amountToNextTier === null) continue;
      const nextMin = money(resolved.nextTier.minSpend);
      const spend = money(qualifying);
      if (nextMin.gt(0) && spend.lt(nextMin) && spend.gte(nextMin.times(ratio))) {
        nearTier.push({
          partyId: row.party_id,
          nextTierId: resolved.nextTier.id,
          remaining: resolved.amountToNextTier,
          currency: row.currency,
          asOf: row.last_order_on,
        });
      }
    }

    const hasMore =
      upgradedRes.rows.length >= ENGAGE_WAKE_ROWS_MAX || candidateRes.rows.length >= ENGAGE_WAKE_ROWS_MAX;

    return zEngageWakeCrmLoyalty.parse({
      upgraded,
      nearTier,
      hasMore,
    });
  },
});

// ============================================================================
// AI Kill-Switch Gated Suggestion Sources (Dy message & Uy VIP campaign)
// ============================================================================

export interface LoyaltyMessageSuggestSource {
  partyId: string;
  kind: LoyaltyMessageKind;
  tierCode: string;
  tierName: string;
  nextTierName: string | null;
  amountToNextTier: string | null;
  ltvTotal: string;
  orderCount: number;
  currency: string;
  sellerName: string;
  localizationPack: 'vn' | 'global';
  aiBlocked: boolean;
}

export const loyaltySuggestMessageSource = defineQuery({
  name: 'crm.loyalty.suggest_message_source',
  input: zLoyaltyMessageSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<LoyaltyMessageSuggestSource> => {
    const [summary, tenant, gateResult] = await Promise.all([
      loadPartyLoyaltySummary(ctx, input.partyId),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);

    const hasPositiveGap = summary.amountToNextTier !== null && money(summary.amountToNextTier).gt(0);
    const upgradedAtMs = summary.tierUpgradedAt !== null ? Date.parse(summary.tierUpgradedAt) : Number.NaN;
    const hasRecentUpgrade =
      Number.isFinite(upgradedAtMs) && upgradedAtMs >= Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS;
    const inferredKind: LoyaltyMessageKind =
      input.kind ??
      (summary.nextTierName !== null && hasPositiveGap && summary.progressPct >= 75
        ? 'near_tier'
        : hasRecentUpgrade
          ? 'tier_upgrade'
          : 'vip_thanks');

    return {
      partyId: summary.partyId,
      kind: inferredKind,
      tierCode: summary.tierCode,
      tierName: summary.tierName,
      nextTierName: summary.nextTierName,
      amountToNextTier: summary.amountToNextTier,
      ltvTotal: summary.ltvTotal,
      orderCount: summary.orderCount,
      currency: summary.currency,
      sellerName: tenant?.name?.trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export interface LoyaltyCampaignSuggestSource {
  matchedCount: number;
  tierLabels: string[];
  minLtv: string | null;
  repeatBuyer: boolean | null;
  matchMode: 'all' | 'any';
  currency: string;
  sellerName: string;
  localizationPack: 'vn' | 'global';
  aiBlocked: boolean;
}

export const loyaltySuggestCampaignSource = defineQuery({
  name: 'crm.loyalty.suggest_campaign_source',
  input: zLoyaltyCampaignSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<LoyaltyCampaignSuggestSource> => {
    const [config, tenant, gateResult] = await Promise.all([
      loadEffectiveLoyaltyConfig(ctx),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'email')))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);

    const hasExplicitTiers = Boolean(input.loyaltyTiers && input.loyaltyTiers.length > 0);
    const hasAnyOtherFilter = input.minLtv !== undefined || input.repeatBuyer !== undefined;
    const nonBaseTiers = config.tiers.length > 1 ? config.tiers.slice(1) : config.tiers;
    const tiersFilter: string[] | null = hasExplicitTiers
      ? [...new Set(input.loyaltyTiers!)]
      : hasAnyOtherFilter
        ? null
        : nonBaseTiers.slice(-2).map((t) => t.code);
    const minLtv = input.minLtv !== undefined ? money(input.minLtv).toFixed(4) : null;
    const repeatBuyer = input.repeatBuyer ?? null;
    const matchMode = input.matchMode ?? 'all';
    const rollingWindowSecs = ROLLING_WINDOW_DAYS * (DAY_MS / 1000);

    const qualifyingExpr =
      config.windowMode === 'rolling_12m'
        ? sql`COALESCE(oa.window_spend, 0::numeric(28,4))`
        : sql`COALESCE(oa.ltv_total, 0::numeric(28,4))`;
    const effectiveTierExpr = buildEffectiveTierSql(config.tiers, qualifyingExpr, sql`mlt.code`, config.currency);

    const loyaltyPredicates: RawBuilder<boolean>[] = [];
    if (tiersFilter !== null) {
      loyaltyPredicates.push(sql<boolean>`${effectiveTierExpr} = ANY(${tiersFilter}::text[])`);
    }
    if (minLtv !== null) {
      loyaltyPredicates.push(sql<boolean>`COALESCE(oa.ltv_total, 0::numeric(28,4)) >= ${minLtv}::numeric(28,4)`);
    }
    if (repeatBuyer === true) {
      loyaltyPredicates.push(sql<boolean>`COALESCE(oa.order_count, 0) >= ${LOYALTY_REPEAT_BUYER_MIN_ORDERS}`);
    } else if (repeatBuyer === false) {
      loyaltyPredicates.push(sql<boolean>`COALESCE(oa.order_count, 0) < ${LOYALTY_REPEAT_BUYER_MIN_ORDERS}`);
    }
    const loyaltyWhere =
      loyaltyPredicates.length === 0
        ? sql`true`
        : matchMode === 'any'
          ? sql`(${sql.join(loyaltyPredicates, sql` OR `)})`
          : sql`(${sql.join(loyaltyPredicates, sql` AND `)})`;

    const countRes = await sql<{ cnt: string }>`
      WITH order_agg AS (
        SELECT
          COALESCE(op.duplicate_of, op.id) AS party_id,
          COALESCE(pg_catalog.sum(so.total), 0)::numeric(28,4) AS ltv_total,
          COALESCE(
            pg_catalog.sum(so.total) FILTER (
              WHERE ${config.windowMode === 'lifetime'}
                 OR so.confirmed_at >= pg_catalog.now() - pg_catalog.make_interval(secs => ${rollingWindowSecs}::double precision)
            ),
            0
          )::numeric(28,4) AS window_spend,
          pg_catalog.count(*)::int AS order_count
        FROM ludy_crm.sales_order so
        JOIN ludy_kernel.party op
          ON op.org_id = so.org_id
         AND op.id = so.party_id
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.cancelled_at IS NULL
          AND so.total > 0
          AND so.currency = ${config.currency}
        GROUP BY COALESCE(op.duplicate_of, op.id)
      )
      SELECT pg_catalog.count(*)::text AS cnt
      FROM ludy_kernel.party p
      LEFT JOIN order_agg oa ON oa.party_id = p.id
      LEFT JOIN ludy_crm.party_loyalty pl
        ON pl.org_id = p.org_id
       AND pl.party_id = p.id
      LEFT JOIN ludy_crm.loyalty_tier mlt
        ON mlt.org_id = pl.org_id
       AND mlt.id = pl.manual_tier_id
       AND mlt.currency = ${config.currency}
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND ${loyaltyWhere}
    `.execute(ctx.trx);

    const tierLabels =
      tiersFilter !== null
        ? tiersFilter.map((code) => config.tiers.find((t) => t.code === code)?.name ?? code).slice(0, 5)
        : [];

    return {
      matchedCount: Number(countRes.rows[0]?.cnt ?? '0'),
      tierLabels,
      minLtv: input.minLtv !== undefined ? trimDecimalString(input.minLtv) : null,
      repeatBuyer,
      matchMode,
      currency: config.currency,
      sellerName: tenant?.name?.trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export const loyaltyCommands = [loyaltyTiersSave, loyaltyOverrideSet, loyaltyRecompute];
export const loyaltyQueries = [
  loyaltyTiersList,
  loyaltyPartyGet,
  crmSegmentLoyaltyParties,
  crmMcpLoyaltyStatus,
  crmWakeLoyalty,
  loyaltySuggestMessageSource,
  loyaltySuggestCampaignSource,
];
