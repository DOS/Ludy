// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command and query for Ludy Flows Wave 48-2 (#14298):
// finance.flow.missing_invoices_candidates reuses reconcilePeriod (modules/finance/src/portal-list.ts)
// and collectMissing (modules/finance/src/missing-invoices.ts) to sweep active VAT periods (previous
// closed month, current open month, previous closed quarter, current open quarter) when portal-listed
// purchase invoices remain missing or amount-mismatched as strictly non-PII canonical decimal.js
// aggregates.
// Zero seller names, zero tax codes, zero invoice numbers or IDs, zero filenames, zero free text,
// zero auto-email (missingInvoicesRequest stays human-approved), zero auto-posting, and zero nested
// R0 audit_event writes (#14104).
import { sql, type RawBuilder } from 'kysely';
import { z } from 'zod';
import { zId, zVatPeriod } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { vatPeriod } from './domain/vat-return.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { collectMissing, type MissingItem } from './missing-invoices.ts';
import { databaseToday } from './period-lock.ts';
import { reconcilePeriod } from './portal-list.ts';

const ENTITY_BATCH_SIZE = 50;
const MAX_ENTITY_BATCHES = 20;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

export const MISSING_INVOICES_BUCKET_KEYS = [
  'missing',
  'amount_mismatch',
  'period_too_large',
] as const;
export type MissingInvoicesBucketKey = (typeof MISSING_INVOICES_BUCKET_KEYS)[number];

export interface FlowMissingInvoicesEntry {
  readonly period: string;
  readonly bucket: MissingInvoicesBucketKey;
  readonly missingCount: number | null;
  readonly missingTotalVnd: string | null;
  readonly missingForeignCount: number | null;
  readonly missingUnvaluedCount: number | null;
  readonly amountMismatchCount: number | null;
  readonly amountMismatchTotalVnd: string | null;
  readonly amountMismatchForeignCount: number | null;
  readonly inInboxCount: number | null;
  readonly voidInLudyCount: number | null;
  readonly portalInvoiceCount: number | null;
  readonly matchedCount: number | null;
  readonly totalFlaggedCount: number | null;
  readonly hasSkippedRows: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

export interface FlowMissingInvoicesCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly period: string;
  readonly currency: string;
  readonly bucket: MissingInvoicesBucketKey;
  readonly matchingBuckets: readonly MissingInvoicesBucketKey[];
  readonly matchingEntries: readonly FlowMissingInvoicesEntry[];
  readonly missingCount: number | null;
  readonly missingTotalVnd: string | null;
  readonly missingForeignCount: number | null;
  readonly missingUnvaluedCount: number | null;
  readonly amountMismatchCount: number | null;
  readonly amountMismatchTotalVnd: string | null;
  readonly amountMismatchForeignCount: number | null;
  readonly inInboxCount: number | null;
  readonly voidInLudyCount: number | null;
  readonly portalInvoiceCount: number | null;
  readonly matchedCount: number | null;
  readonly totalFlaggedCount: number | null;
  readonly hasSkippedRows: boolean;
  readonly needsReview: boolean;
  readonly truncated: boolean;
  readonly runKey: string;
}

interface TargetPeriodSpec {
  readonly period: string;
  readonly isClosed: boolean;
  readonly isQuarter: boolean;
}

interface TargetPeriods {
  readonly orderedPeriods: readonly TargetPeriodSpec[];
  readonly allPeriods: readonly string[];
}

interface PeriodReconcileAggregate {
  amountMismatchCount: number;
  amountMismatchTotalVnd: DecimalValue;
  amountMismatchForeignCount: number;
  inInboxCount: number;
  voidInLudyCount: number;
  portalInvoiceCount: number;
  matchedCount: number;
  hasSkippedRows: boolean;
  isClosed: boolean;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function previousMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${String(m - 1).padStart(2, '0')}`;
}

function quarterOfMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  return `${y}-Q${Math.ceil(m / 3)}`;
}

function previousQuarterKey(quarter: string): string {
  const [yStr, qStr] = quarter.split('-Q') as [string, string];
  const y = Number(yStr);
  const q = Number(qStr);
  return q === 1 ? `${y - 1}-Q4` : `${y}-Q${q - 1}`;
}

function resolveMissingInvoicesTargetPeriods(asOfDate: string): TargetPeriods {
  const currentMonth = asOfDate.slice(0, 7);
  const previousMonth = previousMonthYm(currentMonth);
  const currentQuarter = quarterOfMonthYm(currentMonth);
  const previousQuarter = previousQuarterKey(currentQuarter);
  // Evaluate previous closed month first (monthly VAT 01/GTGT due on the 20th), then current open
  // month, then previous closed quarter and current open quarter so overlapping invoices are
  // deduplicated into their earliest active period via collectMissing.
  const orderedPeriods: TargetPeriodSpec[] = [
    { period: previousMonth, isClosed: true, isQuarter: false },
    { period: currentMonth, isClosed: false, isQuarter: false },
    { period: previousQuarter, isClosed: true, isQuarter: true },
    { period: currentQuarter, isClosed: false, isQuarter: true },
  ];
  return {
    orderedPeriods,
    allPeriods: orderedPeriods.map((p) => p.period),
  };
}

// Compact UUID + urgency bucket + YYYY-MM or YYYY-Qn + open|closed phase run key (<= 64 chars,
// fitting sched:<flowId>:minv:<runKey> <= 112 <= 160 chars) with zero seller names, tax codes,
// invoice numbers, invoice IDs, or monetary totals embedded.
// Including the phase ensures an early open-period alert never suppresses the closed-period
// pre-filing reminder when the month or quarter closes.
export function compactMissingInvoicesRunKey(
  legalEntityId: string,
  bucket: MissingInvoicesBucketKey,
  periodKey: string,
  phase: 'open' | 'closed' = 'closed',
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodKey}:${phase}`;
}

function buildMissingInvoicesCandidate(
  legalEntityId: string,
  asOfDate: string,
  matchingBuckets: MissingInvoicesBucketKey[],
  matchingEntries: FlowMissingInvoicesEntry[],
): FlowMissingInvoicesCandidate {
  const primary = matchingEntries[0]!;
  // Strictly emit non-PII aggregate counts and canonical decimal.js VND totals.
  // Zero seller names, tax codes, invoice numbers/series, invoice IDs, filenames, or free text.
  return {
    legalEntityId,
    hasData: true,
    status: 'active',
    asOfDate,
    period: primary.period,
    currency: 'VND',
    bucket: primary.bucket,
    matchingBuckets,
    matchingEntries,
    missingCount: primary.missingCount,
    missingTotalVnd: primary.missingTotalVnd,
    missingForeignCount: primary.missingForeignCount,
    missingUnvaluedCount: primary.missingUnvaluedCount,
    amountMismatchCount: primary.amountMismatchCount,
    amountMismatchTotalVnd: primary.amountMismatchTotalVnd,
    amountMismatchForeignCount: primary.amountMismatchForeignCount,
    inInboxCount: primary.inInboxCount,
    voidInLudyCount: primary.voidInLudyCount,
    portalInvoiceCount: primary.portalInvoiceCount,
    matchedCount: primary.matchedCount,
    totalFlaggedCount: primary.totalFlaggedCount,
    hasSkippedRows: primary.hasSkippedRows,
    needsReview: true,
    truncated: primary.truncated,
    runKey: primary.runKey,
  };
}

function invoiceDedupeKey(item: {
  sellerTaxCode: string;
  template: string | null;
  series: string;
  number: string;
}): string {
  return `${item.sellerTaxCode}|${item.template ?? ''}|${item.series}|${item.number}`;
}

function missingInvoicesEntityExistsSql(
  orgExpr: RawBuilder<unknown>,
  entityExpr: RawBuilder<unknown> | null,
  periods: readonly string[],
): RawBuilder<unknown> {
  const listEntityClause = entityExpr ? sql`AND pil.legal_entity_id = ${entityExpr}` : sql``;
  return sql`EXISTS (
    SELECT 1
    FROM ludy_finance.portal_invoice_list pil
    WHERE pil.org_id = ${orgExpr}
      ${listEntityClause}
      AND pil.direction = 'purchase'
      AND pil.status = 'done'
      AND pil.removed_at IS NULL
      AND pil.period = ANY(${sql.val([...periods])}::text[])
      AND EXISTS (
        SELECT 1
        FROM ludy_finance.portal_invoice_row pir
        WHERE pir.org_id = pil.org_id
          AND pir.list_id = pil.id
          AND pir.status NOT IN ('replaced', 'cancelled')
      )
  )`;
}

const flowMissingInvoicesCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  period: zVatPeriod.optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(MISSING_INVOICES_BUCKET_KEYS).nullable().optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  afterLegalEntityId: zId.nullable().optional(),
});

async function evaluateEntityMissingInvoices(
  ctx: QueryContext,
  entity: string,
  params: {
    asOfDate: string;
    targetPeriods: readonly TargetPeriodSpec[];
    pinnedPeriod?: string | null;
    preferredBucket: MissingInvoicesBucketKey | null;
    excludedRunKeys: ReadonlySet<string>;
  },
): Promise<FlowMissingInvoicesCandidate | null> {
  const { asOfDate, targetPeriods, pinnedPeriod = null, preferredBucket, excludedRunKeys } = params;
  const specByPeriod = new Map(targetPeriods.map((s) => [s.period, s]));
  const targetPeriodKeys = targetPeriods.map((s) => s.period);

  const listRows = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_list as pil')
    .select('pil.period')
    .distinct()
    .where('pil.org_id', '=', ctx.orgId)
    .where('pil.legal_entity_id', '=', entity)
    .where('pil.direction', '=', 'purchase')
    .where('pil.status', '=', 'done')
    .where('pil.removed_at', 'is', null)
    .where(sql<boolean>`pil.period = ANY(${sql.val(targetPeriodKeys)}::text[])`)
    .where(sql<boolean>`EXISTS (
      SELECT 1
      FROM ludy_finance.portal_invoice_row pir
      WHERE pir.org_id = pil.org_id
        AND pir.list_id = pil.id
        AND pir.status NOT IN ('replaced', 'cancelled')
    )`)
    .execute();

  if (listRows.length === 0) {
    return null;
  }

  const available = new Set(listRows.map((r) => r.period));
  const activePeriods = targetPeriodKeys.filter((p) => available.has(p));
  if (activePeriods.length === 0) {
    return null;
  }

  const periodStats = new Map<string, PeriodReconcileAggregate>();
  const seenMismatch = new Set<string>();

  const { missing, skipped } = await collectMissing(activePeriods, async (period) => {
    const spec = specByPeriod.get(period)!;
    const { lists, reconciliation } = await reconcilePeriod(ctx, period, entity, 'purchase');

    let amountMismatchCount = 0;
    let amountMismatchTotalVnd = money(0);
    let amountMismatchForeignCount = 0;
    const missingItems: MissingItem[] = [];

    for (const item of reconciliation.items) {
      if (!item.portal) continue;
      if (item.outcome === 'missing') {
        missingItems.push({
          sellerName: '',
          sellerTaxCode: item.portal.sellerTaxCode,
          template: item.portal.template,
          series: item.portal.series,
          number: item.portal.number,
          issueDate: item.portal.issueDate,
          total: item.portal.total,
          currency: item.portal.currency,
        });
      } else if (item.outcome === 'amount_mismatch') {
        const key = invoiceDedupeKey(item.portal);
        if (seenMismatch.has(key)) continue;
        seenMismatch.add(key);
        amountMismatchCount += 1;
        if (item.portal.currency.trim().toUpperCase() === 'VND') {
          if (item.portal.total !== null) {
            amountMismatchTotalVnd = amountMismatchTotalVnd.plus(money(item.portal.total));
          }
        } else {
          amountMismatchForeignCount += 1;
        }
      }
    }

    periodStats.set(period, {
      amountMismatchCount,
      amountMismatchTotalVnd,
      amountMismatchForeignCount,
      inInboxCount: reconciliation.summary.inInbox,
      voidInLudyCount: reconciliation.summary.voidInLudy,
      portalInvoiceCount: reconciliation.summary.portalInvoices,
      matchedCount: reconciliation.summary.matched,
      hasSkippedRows: lists.some((l) => l.status === 'done' && l.skippedCount > 0),
      isClosed: spec.isClosed,
    });

    return missingItems;
  });

  const skippedSet = new Set(skipped);
  const truncated = skipped.length > 0;
  const missingByPeriod = new Map<
    string,
    { count: number; totalVnd: DecimalValue; foreignCount: number; unvaluedCount: number }
  >();
  for (const group of missing) {
    let totalVnd = money(0);
    let foreignCount = 0;
    let unvaluedCount = 0;
    for (const item of group.items) {
      if (item.currency.trim().toUpperCase() !== 'VND') {
        foreignCount += 1;
      } else if (item.total === null) {
        unvaluedCount += 1;
      } else {
        totalVnd = totalVnd.plus(money(item.total));
      }
    }
    missingByPeriod.set(group.period, {
      count: group.items.length,
      totalVnd,
      foreignCount,
      unvaluedCount,
    });
  }

  const matchingEntries: FlowMissingInvoicesEntry[] = [];
  let primaryBuckets: MissingInvoicesBucketKey[] | null = null;

  for (const period of activePeriods) {
    if (pinnedPeriod !== null && period !== pinnedPeriod) continue;
    if (skippedSet.has(period)) {
      const spec = specByPeriod.get(period);
      if (!spec) continue;
      const phase: 'open' | 'closed' = spec.isClosed ? 'closed' : 'open';
      const skippedEntry: FlowMissingInvoicesEntry = {
        period,
        bucket: 'period_too_large',
        missingCount: null,
        missingTotalVnd: null,
        missingForeignCount: null,
        missingUnvaluedCount: null,
        amountMismatchCount: null,
        amountMismatchTotalVnd: null,
        amountMismatchForeignCount: null,
        inInboxCount: null,
        voidInLudyCount: null,
        portalInvoiceCount: null,
        matchedCount: null,
        totalFlaggedCount: null,
        hasSkippedRows: false,
        truncated: true,
        runKey: compactMissingInvoicesRunKey(entity, 'period_too_large', period, phase),
      };
      if (preferredBucket !== null) {
        if (preferredBucket !== 'period_too_large') continue;
        if (excludedRunKeys.has(skippedEntry.runKey.toLowerCase())) continue;
        return buildMissingInvoicesCandidate(entity, asOfDate, [skippedEntry.bucket], [skippedEntry]);
      }
      if (excludedRunKeys.has(skippedEntry.runKey.toLowerCase())) continue;
      if (primaryBuckets === null) {
        primaryBuckets = [skippedEntry.bucket];
      }
      matchingEntries.push(skippedEntry);
      continue;
    }
    const stats = periodStats.get(period);
    if (!stats) continue;

    const miss = missingByPeriod.get(period) ?? {
      count: 0,
      totalVnd: money(0),
      foreignCount: 0,
      unvaluedCount: 0,
    };
    const buckets: MissingInvoicesBucketKey[] = [];
    if (miss.count > 0) buckets.push('missing');
    if (stats.amountMismatchCount > 0) buckets.push('amount_mismatch');
    if (buckets.length === 0) continue;

    const phase: 'open' | 'closed' = stats.isClosed ? 'closed' : 'open';

    const buildEntry = (bucket: MissingInvoicesBucketKey): FlowMissingInvoicesEntry => ({
      period,
      bucket,
      missingCount: miss.count,
      missingTotalVnd: miss.totalVnd.toFixed(0),
      missingForeignCount: miss.foreignCount,
      missingUnvaluedCount: miss.unvaluedCount,
      amountMismatchCount: stats.amountMismatchCount,
      amountMismatchTotalVnd: stats.amountMismatchTotalVnd.toFixed(0),
      amountMismatchForeignCount: stats.amountMismatchForeignCount,
      inInboxCount: stats.inInboxCount,
      voidInLudyCount: stats.voidInLudyCount,
      portalInvoiceCount: stats.portalInvoiceCount,
      matchedCount: stats.matchedCount,
      totalFlaggedCount: miss.count + stats.amountMismatchCount,
      hasSkippedRows: stats.hasSkippedRows,
      truncated,
      runKey: compactMissingInvoicesRunKey(entity, bucket, period, phase),
    });

    // Strict bucket pinning on dispatch: when preferredBucket is supplied, require that exact
    // bucket to still be active in the authoritative DB reconciliation so a stale trigger never
    // runs under one bucket's dedup key with another bucket's content.
    if (preferredBucket !== null) {
      if (!buckets.includes(preferredBucket)) {
        continue;
      }
      const preferredEntry = buildEntry(preferredBucket);
      if (excludedRunKeys.has(preferredEntry.runKey.toLowerCase())) {
        continue;
      }
      return buildMissingInvoicesCandidate(entity, asOfDate, [preferredEntry.bucket], [preferredEntry]);
    }

    const activeBuckets = buckets.filter(
      (b) =>
        !excludedRunKeys.has(
          compactMissingInvoicesRunKey(entity, b, period, phase).toLowerCase(),
        ),
    );
    if (activeBuckets.length === 0) {
      continue;
    }

    if (primaryBuckets === null) {
      primaryBuckets = activeBuckets;
    }

    for (const bucket of activeBuckets) {
      matchingEntries.push(buildEntry(bucket));
    }
  }

  if (matchingEntries.length === 0 || primaryBuckets === null) {
    return null;
  }

  return buildMissingInvoicesCandidate(entity, asOfDate, primaryBuckets, matchingEntries);
}

async function findFlowMissingInvoicesCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowMissingInvoicesCandidatesInput>,
): Promise<FlowMissingInvoicesCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return [];
  }

  const asOfDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  const targets = resolveMissingInvoicesTargetPeriods(asOfDate);
  const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

  // Single-entity path: resolve via resolveLegalEntity so cross-org / disallowed entity throws LEGAL_ENTITY_NOT_ALLOWED.
  if (input.legalEntityId) {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.afterLegalEntityId) {
      return [];
    }
    if (input.period) {
      const inTargetWindow = targets.orderedPeriods.some((p) => p.period === input.period);
      if (inTargetWindow) {
        // Evaluate all target periods for cross-period collectMissing / seenMismatch dedup and
        // truncated parity with sweep, while emitting only the pinned period.
        const item = await evaluateEntityMissingInvoices(ctx, entity, {
          asOfDate,
          targetPeriods: targets.orderedPeriods,
          pinnedPeriod: input.period,
          preferredBucket: input.preferredBucket ?? null,
          excludedRunKeys,
        });
        return item ? [item] : [];
      }
      const bounds = vatPeriod(input.period);
      const spec: TargetPeriodSpec = {
        period: bounds.period,
        isClosed: bounds.to < asOfDate,
        isQuarter: bounds.kind === 'quarter',
      };
      const item = await evaluateEntityMissingInvoices(ctx, entity, {
        asOfDate,
        targetPeriods: [spec],
        pinnedPeriod: spec.period,
        preferredBucket: input.preferredBucket ?? null,
        excludedRunKeys,
      });
      return item ? [item] : [];
    }
    const { rows: hasRows } = await sql<{ has_lists: boolean }>`
      SELECT ${missingInvoicesEntityExistsSql(
        sql`${ctx.orgId}::uuid`,
        sql`${entity}::uuid`,
        targets.allPeriods,
      )} AS has_lists`.execute(ctx.trx);
    if (hasRows[0]?.has_lists !== true) {
      return [];
    }
    const item = await evaluateEntityMissingInvoices(ctx, entity, {
      asOfDate,
      targetPeriods: targets.orderedPeriods,
      preferredBucket: input.preferredBucket ?? null,
      excludedRunKeys,
    });
    return item ? [item] : [];
  }

  if (input.legalEntityIds && input.legalEntityIds.length === 0) {
    return [];
  }

  // Skip orgs with zero done purchase portal lists containing counting rows immediately.
  const { rows: orgRows } = await sql<{ has_lists: boolean }>`
    SELECT ${missingInvoicesEntityExistsSql(
      sql`${ctx.orgId}::uuid`,
      null,
      targets.allPeriods,
    )} AS has_lists`.execute(ctx.trx);
  if (orgRows[0]?.has_lists !== true) {
    return [];
  }

  // Multi-entity path: pre-filter to entities with done purchase portal lists in SQL BEFORE batch
  // limit, and keyset-paginate past 50 legal entities until input.limit is filled.
  const results: FlowMissingInvoicesCandidate[] = [];
  let cursor: { isDefault: boolean; id: string } | null = null;
  if (input.afterLegalEntityId) {
    const anchor = await ctx.trx
      .selectFrom('ludy_kernel.legal_entity')
      .select(['id', 'is_default'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.afterLegalEntityId)
      .executeTakeFirst();
    if (!anchor) return [];
    cursor = { isDefault: anchor.is_default, id: anchor.id };
  }
  const idListFilter = input.legalEntityIds
    ? sql`AND le.id = ANY(${sql.val([...input.legalEntityIds])}::uuid[])`
    : sql``;

  for (let batch = 0; batch < MAX_ENTITY_BATCHES && results.length < input.limit; batch += 1) {
    const cursorFilter: RawBuilder<unknown> =
      cursor === null
        ? sql``
        : cursor.isDefault
          ? sql`AND ((le.is_default AND le.id > ${cursor.id}::uuid) OR NOT le.is_default)`
          : sql`AND NOT le.is_default AND le.id > ${cursor.id}::uuid`;

    const queryResult: { rows: Array<{ id: string; is_default: boolean }> } =
      await sql<{ id: string; is_default: boolean }>`
      SELECT le.id, le.is_default
      FROM ludy_kernel.legal_entity le
      WHERE le.org_id = ${ctx.orgId}::uuid
        ${idListFilter}
        ${cursorFilter}
        AND ${missingInvoicesEntityExistsSql(sql`le.org_id`, sql`le.id`, targets.allPeriods)}
      ORDER BY le.is_default DESC, le.id ASC
      LIMIT ${ENTITY_BATCH_SIZE}`.execute(ctx.trx);
    const entityRows = queryResult.rows;

    if (entityRows.length === 0) break;

    for (const row of entityRows) {
      if (results.length >= input.limit) break;
      const item = await evaluateEntityMissingInvoices(ctx, row.id, {
        asOfDate,
        targetPeriods: targets.orderedPeriods,
        preferredBucket: input.preferredBucket ?? null,
        excludedRunKeys,
      });
      if (item) results.push(item);
    }

    if (entityRows.length < ENTITY_BATCH_SIZE) break;
    const last = entityRows[entityRows.length - 1]!;
    cursor = { isDefault: last.is_default, id: last.id };
  }

  return results;
}

export const financeFlowMissingInvoicesCandidatesCommand = defineCommand({
  name: 'finance.flow.missing_invoices_candidates',
  input: flowMissingInvoicesCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowMissingInvoicesCandidates,
});

// Read-only system query counterpart to finance.flow.missing_invoices_candidates so scheduled
// sweeps and dispatch hydration never write nested R0 audit_event rows (#14104).
export const financeFlowMissingInvoicesCandidatesQuery = defineQuery({
  name: 'finance.flow.missing_invoices_candidates_eval',
  input: flowMissingInvoicesCandidatesInput,
  access: 'system',
  handler: findFlowMissingInvoicesCandidates,
});

export const missingInvoicesFlowCommands = [financeFlowMissingInvoicesCandidatesCommand];
export const missingInvoicesFlowQueries = [financeFlowMissingInvoicesCandidatesQuery];
