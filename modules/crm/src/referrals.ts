// SPDX-License-Identifier: AGPL-3.0-only
// Customer Referral Codes, Shareable Links, and Automated Reward Vouchers (#12507, Wave G3):
// - One-toggle org referral program (`ludy_crm.referral_program`) with VN & Global zero-setup defaults.
// - Deterministic unique referral codes (`ludy_crm.customer_referral_code`) per canonical customer contact
//   (`COALESCE(duplicate_of, id)`), surfaced in Wave F3 Customer Self-Service Hub (`/-/customer#<token>`).
// - Strict anti-fraud guards: blocks self-referral across canonical merge clusters, normalized phone/email
//   collision across clusters, duplicate conversion on the same canonical referee, unpaid/cancelled orders,
//   below-minimum orders, currency mismatch, PDPL-erased parties, and monthly reward caps (atomic advisory lock).
// - Automated atomic single-use Wave F1 reward voucher (`ludy_crm.promo_code`, `restricted_party_id = referrer`)
//   issued on first qualifying paid order or won deal, and revoked if an order is cancelled.
// - Zero-PII MCP read (`crm.mcp.referral_status`), zero-PII Dy wake read (`crm.wake.referral_rewards`),
//   Referral ROI rollups for Wave F4 Attribution, and AI kill-switch gated suggestion sources for Dy & Uy.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { Decimal, money } from '@ludy/l10n-vn';
import {
  CURRENCY_MINOR_UNITS,
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  REFERRAL_CODE_PATTERN,
  defaultReferralProgramForPack,
  sanitizeReferralCode,
  vietnamDayOf,
  zEngageWakeCrmReferralRewards,
  zEngageWakeOffsetInput,
  zMcpReferralStatusInput,
  zMcpReferralStatusOutput,
  zReferralAttributePartyInput,
  zReferralAttributePartyResult,
  zReferralCampaignSuggestInput,
  zReferralCodeEnsureInput,
  zReferralCodeSetStatusInput,
  zReferralConversionsListInput,
  zReferralConversionsListResult,
  zReferralMessageSuggestInput,
  zReferralPartySummary,
  zReferralPartySummaryInput,
  zReferralProgramSaveInput,
  zReferralProgramView,
  zReferralRoiInput,
  zReferralRoiSummary,
  type EngageWakeCrmReferralRewards,
  type McpReferralStatusOutput,
  type CrmPromoDiscountKind,
  type ReferralAttributePartyResult,
  type ReferralCodeStatus,
  type ReferralConversionItem,
  type ReferralConversionSourceKind,
  type ReferralConversionStatus,
  type ReferralConversionsListResult,
  type ReferralPartySummary,
  type ReferralProgramView,
  type ReferralRejectionReason,
  type ReferralRewardVoucherView,
  type ReferralRoiCurrencyRow,
  type ReferralRoiSummary,
  type ReferralShareTargetKind,
  type ReferralVoucherStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { recordPartyAttributionTouch } from './attribution.ts';
import { buildEffectiveTierSql, loadEffectiveLoyaltyConfig } from './loyalty.ts';
import { assertSupportedCurrency } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const ROLLING_WINDOW_DAYS = 365;
// Unambiguous uppercase alphanumeric alphabet (excludes I, O, 0, 1).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

type DbReader = Pick<QueryContext, 'trx' | 'orgId'> | Pick<CommandContext, 'trx' | 'orgId'>;
type ReferralQueryReader = Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'installed' | 'appEnabled' | 'query'>;
type DbWriter = Pick<CommandContext, 'trx' | 'orgId' | 'now'>;

const iso = (value: Date | string): string => new Date(value).toISOString();

function trimDecimalString(value: ReturnType<typeof money> | string): string {
  const d = value instanceof Decimal ? value : money(value);
  if (d.isZero()) return '0';
  const fixed = d.toFixed(4);
  if (!fixed.includes('.')) return fixed;
  return fixed.replace(/\.?0+$/, '');
}

function assertHumanManager(actor: CommandContext['actor']): string {
  if (actor.type !== 'user' || actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới thực hiện được thao tác này');
  }
  return actor.userId;
}

function actorUserIdOrNull(actor: CommandContext['actor']): string | null {
  return actor.type === 'user' ? actor.userId : null;
}

function randomCodeWithPrefix(prefix: string, bodyLen: number): string {
  const bytes = randomBytes(bodyLen);
  let out = '';
  for (let i = 0; i < bodyLen; i += 1) {
    out += CODE_ALPHABET[bytes[i]! & 31]!;
  }
  return `${prefix}${out}`;
}

function deterministicReferralCode(orgId: string, canonicalPartyId: string, attempt: number): string {
  const digest = createHash('sha256')
    .update(`ludy:referral:v1:${orgId}:${canonicalPartyId}:${attempt}`, 'utf8')
    .digest();
  let body = '';
  for (let i = 0; i < 6; i += 1) {
    body += CODE_ALPHABET[digest[i]! & 31]!;
  }
  return `REF-${body}`;
}

function normalizeEmailForCollision(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return cleaned.includes('@') && cleaned.length >= 3 ? cleaned : null;
}

function normalizePhoneVariantsForCollision(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string') return [];
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits.length < 7) return [];
  const variants = new Set<string>([digits]);
  if (digits.startsWith('84') && digits.length >= 10) {
    variants.add(`0${digits.slice(2)}`);
  } else if (digits.startsWith('0') && digits.length >= 9) {
    variants.add(`84${digits.slice(1)}`);
  }
  return [...variants];
}

export interface CanonicalPartyInfo {
  exists: boolean;
  canonicalId: string;
  erased: boolean;
  name: string;
}

/**
 * Resolves a party ID up the `duplicate_of` merge chain (max 10 hops) to its canonical keeper party.
 * Reports `erased: true` if either the input party or its canonical keeper has been PDPL-erased.
 */
export async function resolveCanonicalParty(ctx: DbReader, partyId: string): Promise<CanonicalPartyInfo> {
  const res = await sql<{
    canonical_id: string;
    name: string;
    any_erased: boolean;
  }>`
    WITH RECURSIVE chain(id, duplicate_of, name, erased_at, depth) AS (
      SELECT p.id, p.duplicate_of, p.name, p.erased_at, 1
        FROM ludy_kernel.party p
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${partyId}::uuid
      UNION ALL
      SELECT p.id, p.duplicate_of, p.name, p.erased_at, c.depth + 1
        FROM chain c
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.id = c.duplicate_of
       WHERE c.duplicate_of IS NOT NULL
         AND c.depth < 10
    ),
    root AS (
      SELECT id, name
        FROM chain
       ORDER BY depth DESC
       LIMIT 1
    )
    SELECT
      r.id AS canonical_id,
      r.name,
      EXISTS (SELECT 1 FROM chain WHERE erased_at IS NOT NULL) AS any_erased
    FROM root r
  `.execute(ctx.trx);

  const row = res.rows[0];
  if (!row) {
    return { exists: false, canonicalId: partyId, erased: false, name: '' };
  }
  return {
    exists: true,
    canonicalId: row.canonical_id,
    erased: row.any_erased === true,
    name: row.name,
  };
}

/**
 * Loads all party IDs in the same canonical merge cluster (walking up to keeper, then down all duplicates, max 10 hops).
 */
export async function loadPartyClusterIds(ctx: DbReader, partyId: string): Promise<string[]> {
  const res = await sql<{ id: string }>`
    WITH RECURSIVE up_chain(id, duplicate_of, depth) AS (
      SELECT p.id, p.duplicate_of, 1
        FROM ludy_kernel.party p
       WHERE p.org_id = ${ctx.orgId}::uuid
         AND p.id = ${partyId}::uuid
      UNION
      SELECT p.id, p.duplicate_of, u.depth + 1
        FROM up_chain u
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.id = u.duplicate_of
       WHERE u.depth < 10
    ),
    cluster(id, depth) AS (
      SELECT id, 1 FROM up_chain
      UNION
      SELECT p.id, c.depth + 1
        FROM cluster c
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.duplicate_of = c.id
       WHERE c.depth < 10
    )
    SELECT DISTINCT id FROM cluster
  `.execute(ctx.trx);

  return res.rows.map((r) => r.id);
}

/**
 * Detects whether two distinct party merge clusters share any normalized email or phone number
 * across `ludy_kernel.party` and `ludy_kernel.contact_point` (anti-fraud self-referral guard).
 */
export async function partiesShareContactPoint(
  ctx: DbReader,
  clusterA: readonly string[],
  clusterB: readonly string[],
): Promise<boolean> {
  if (clusterA.length === 0 || clusterB.length === 0) return false;
  const setA = new Set(clusterA);
  for (const id of clusterB) {
    if (setA.has(id)) return true;
  }

  const allIds = [...new Set([...clusterA, ...clusterB])];
  const [partyRows, cpRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'email', 'phone'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', allIds)
      .where('erased_at', 'is', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_kernel.contact_point')
      .select(['party_id', 'kind', 'value_norm'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'in', allIds)
      .where('kind', 'in', ['email', 'phone'])
      .where('erased_at', 'is', null)
      .execute(),
  ]);

  const emailsA = new Set<string>();
  const phonesA = new Set<string>();
  const emailsB = new Set<string>();
  const phonesB = new Set<string>();

  const addEmail = (isA: boolean, raw: string | null | undefined) => {
    const norm = normalizeEmailForCollision(raw);
    if (norm) (isA ? emailsA : emailsB).add(norm);
  };
  const addPhone = (isA: boolean, raw: string | null | undefined) => {
    for (const v of normalizePhoneVariantsForCollision(raw)) {
      (isA ? phonesA : phonesB).add(v);
    }
  };

  for (const p of partyRows) {
    const isA = setA.has(p.id);
    addEmail(isA, p.email);
    addPhone(isA, p.phone);
  }
  for (const cp of cpRows) {
    const isA = setA.has(cp.party_id);
    if (cp.kind === 'email') addEmail(isA, cp.value_norm);
    else if (cp.kind === 'phone') addPhone(isA, cp.value_norm);
  }

  for (const e of emailsA) {
    if (emailsB.has(e)) return true;
  }
  for (const ph of phonesA) {
    if (phonesB.has(ph)) return true;
  }
  return false;
}

interface SocialLandingPageListItem {
  slug: string;
  status: string;
  publishedAt: string | null;
  createdAt: string;
}

interface SocialBioPageResult {
  slug: string;
  published: boolean;
}

async function resolveShareBasePath(
  ctx: ReferralQueryReader,
  targetKind: ReferralShareTargetKind,
  targetSlug: string | null,
): Promise<string | null> {
  if (!ctx.installed('social')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('social'))) return null;

  // Non-user or MCP-scoped actors cannot invoke non-MCP Social queries; honor an explicit
  // configured slug when social is enabled and otherwise return null without cross-module SQL.
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
    if (targetKind === 'landing_page' && targetSlug) return `/p/${targetSlug}`;
    if (targetKind === 'bio_page' && targetSlug) return `/b/${targetSlug}`;
    return null;
  }

  const loadLandingPages = async (): Promise<SocialLandingPageListItem[]> => {
    try {
      const res = await ctx.query<{ pages: SocialLandingPageListItem[] }>('social.landing_page.list', {});
      return res.status === 'ok' ? res.value.pages : [];
    } catch {
      return [];
    }
  };

  const loadBioPage = async (): Promise<SocialBioPageResult | null> => {
    try {
      const res = await ctx.query<SocialBioPageResult | null>('social.bio.get', {});
      return res.status === 'ok' ? res.value : null;
    } catch {
      return null;
    }
  };

  if (targetKind === 'landing_page' && targetSlug) {
    const pages = await loadLandingPages();
    const lp = pages.find((p) => p.slug === targetSlug && p.status === 'published');
    return lp ? `/p/${lp.slug}` : null;
  }
  if (targetKind === 'bio_page' && targetSlug) {
    const bp = await loadBioPage();
    return bp && bp.published && bp.slug === targetSlug ? `/b/${bp.slug}` : null;
  }

  const [pages, bp] = await Promise.all([loadLandingPages(), loadBioPage()]);
  const publishedPages = pages
    .filter((p) => p.status === 'published')
    .sort((a, b) => {
      const aPub = a.publishedAt ? Date.parse(a.publishedAt) : 0;
      const bPub = b.publishedAt ? Date.parse(b.publishedAt) : 0;
      if (bPub !== aPub) return bPub - aPub;
      return Date.parse(b.createdAt) - Date.parse(a.createdAt);
    });
  if (publishedPages[0]) return `/p/${publishedPages[0].slug}`;
  if (bp?.published) return `/b/${bp.slug}`;
  return null;
}

export async function loadEffectiveReferralProgram(ctx: ReferralQueryReader): Promise<ReferralProgramView> {
  const [tenant, row] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['localization_pack', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_crm.referral_program')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);

  if (!row) {
    const defs = defaultReferralProgramForPack(tenant?.localization_pack, tenant?.base_currency);
    const resolvedShareBasePath = await resolveShareBasePath(ctx, defs.shareTargetKind, defs.shareTargetSlug);
    return zReferralProgramView.parse({
      id: null,
      enabled: false,
      isDefault: true,
      currency: defs.currency,
      refereeDiscountKind: defs.refereeDiscountKind,
      refereeDiscountValue: defs.refereeDiscountValue,
      refereeMaxDiscountAmount: defs.refereeMaxDiscountAmount,
      referrerRewardKind: defs.referrerRewardKind,
      referrerRewardValue: defs.referrerRewardValue,
      referrerMaxDiscountAmount: defs.referrerMaxDiscountAmount,
      minOrderAmount: defs.minOrderAmount,
      monthlyRewardCapPerReferrer: defs.monthlyRewardCapPerReferrer,
      voucherValidityDays: defs.voucherValidityDays,
      shareTargetKind: defs.shareTargetKind,
      shareTargetSlug: defs.shareTargetSlug,
      resolvedShareBasePath,
      version: 0,
      updatedAt: null,
    });
  }

  const targetKind = row.share_target_kind as ReferralShareTargetKind;
  const resolvedShareBasePath = await resolveShareBasePath(ctx, targetKind, row.share_target_slug);
  return zReferralProgramView.parse({
    id: row.id,
    enabled: row.enabled,
    isDefault: false,
    currency: row.currency,
    refereeDiscountKind: row.referee_discount_kind as CrmPromoDiscountKind,
    refereeDiscountValue: trimDecimalString(row.referee_discount_value),
    refereeMaxDiscountAmount: row.referee_max_discount_amount !== null ? trimDecimalString(row.referee_max_discount_amount) : null,
    referrerRewardKind: row.referrer_reward_kind as CrmPromoDiscountKind,
    referrerRewardValue: trimDecimalString(row.referrer_reward_value),
    referrerMaxDiscountAmount: row.referrer_max_discount_amount !== null ? trimDecimalString(row.referrer_max_discount_amount) : null,
    minOrderAmount: trimDecimalString(row.min_order_amount),
    monthlyRewardCapPerReferrer: row.monthly_reward_cap_per_referrer,
    voucherValidityDays: row.voucher_validity_days,
    shareTargetKind: targetKind,
    shareTargetSlug: row.share_target_slug,
    resolvedShareBasePath,
    version: row.version,
    updatedAt: iso(row.updated_at),
  });
}

function classifyVoucherStatus(
  promo: { status: string; redemption_count: number; expires_at: Date | string | null },
  now: Date,
): ReferralVoucherStatus {
  if (promo.redemption_count > 0) return 'redeemed';
  if (promo.status !== 'active') return 'revoked';
  if (promo.expires_at !== null && new Date(promo.expires_at).getTime() <= now.getTime()) return 'expired';
  return 'available';
}

async function loadReferralPartySummaryData(
  ctx: ReferralQueryReader,
  partyId: string,
  now: Date = new Date(),
): Promise<ReferralPartySummary> {
  const canonical = await resolveCanonicalParty(ctx, partyId);
  if (!canonical.exists) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  const [clusterIds, program] = await Promise.all([
    loadPartyClusterIds(ctx, canonical.canonicalId),
    loadEffectiveReferralProgram(ctx),
  ]);
  const rewardMonth = vietnamDayOf(now).slice(0, 7);

  const [codeRow, statsRes, voucherRows, referredByRes] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'in', clusterIds)
      .orderBy(sql`(party_id = ${canonical.canonicalId}::uuid) DESC`)
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst(),
    sql<{
      successful: number;
      pending: number;
      this_month: number;
      referred_revenue: string;
    }>`
      SELECT
        pg_catalog.count(*) FILTER (WHERE rc.status IN ('rewarded', 'capped'))::int AS successful,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'pending')::int AS pending,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'rewarded' AND rc.reward_month = ${rewardMonth})::int AS this_month,
        COALESCE(
          pg_catalog.sum(rc.qualifying_amount) FILTER (
            WHERE rc.status IN ('rewarded', 'capped') AND rc.currency = ${program.currency}
          ),
          0
        )::text AS referred_revenue
      FROM ludy_crm.referral_conversion rc
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.referrer_party_id = ANY(${clusterIds}::uuid[])
    `.execute(ctx.trx),
    sql<{
      promo_code_id: string;
      code: string;
      discount_kind: string;
      discount_value: string;
      max_discount_amount: string | null;
      currency: string | null;
      expires_at: Date | null;
      issued_at: Date;
      promo_status: string;
      redemption_count: number;
    }>`
      SELECT
        pc.id AS promo_code_id,
        pc.code,
        pc.discount_kind,
        pc.discount_value,
        pc.max_discount_amount,
        pc.currency,
        pc.expires_at,
        COALESCE(rc.reward_issued_at, pc.created_at) AS issued_at,
        pc.status AS promo_status,
        pc.redemption_count
      FROM ludy_crm.referral_conversion rc
      JOIN ludy_crm.promo_code pc
        ON pc.org_id = rc.org_id
       AND pc.id = rc.reward_promo_code_id
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.referrer_party_id = ANY(${clusterIds}::uuid[])
        AND rc.status IN ('rewarded', 'revoked')
      ORDER BY COALESCE(rc.reward_issued_at, pc.created_at) DESC, pc.id DESC
      LIMIT 20
    `.execute(ctx.trx),
    sql<{
      conversion_id: string;
      referrer_party_id: string;
      referrer_name: string;
      code: string;
      status: string;
      created_at: Date;
    }>`
      SELECT
        rc.id AS conversion_id,
        rc.referrer_party_id,
        p.name AS referrer_name,
        crc.code,
        rc.status,
        rc.created_at
      FROM ludy_crm.referral_conversion rc
      JOIN ludy_crm.customer_referral_code crc
        ON crc.org_id = rc.org_id
       AND crc.id = rc.referral_code_id
      JOIN ludy_kernel.party p
        ON p.org_id = rc.org_id
       AND p.id = rc.referrer_party_id
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.referee_party_id = ANY(${clusterIds}::uuid[])
        AND rc.status IN ('pending', 'rewarded', 'capped')
      ORDER BY rc.created_at ASC, rc.id ASC
      LIMIT 1
    `.execute(ctx.trx),
  ]);

  const stats = statsRes.rows[0];
  const successful = stats?.successful ?? 0;
  const sharePath =
    codeRow && codeRow.status === 'active' && program.resolvedShareBasePath
      ? `${program.resolvedShareBasePath}?ref=${codeRow.code}`
      : null;

  const earnedVouchers: ReferralRewardVoucherView[] = voucherRows.rows.map((v) => ({
    promoCodeId: v.promo_code_id,
    code: v.code,
    discountKind: v.discount_kind as CrmPromoDiscountKind,
    discountValue: trimDecimalString(v.discount_value),
    maxDiscountAmount: v.max_discount_amount !== null ? trimDecimalString(v.max_discount_amount) : null,
    currency: v.currency,
    expiresAt: v.expires_at ? iso(v.expires_at) : null,
    issuedAt: iso(v.issued_at),
    status: classifyVoucherStatus(
      { status: v.promo_status, redemption_count: v.redemption_count, expires_at: v.expires_at },
      now,
    ),
  }));

  const refBy = referredByRes.rows[0];
  return zReferralPartySummary.parse({
    partyId,
    canonicalPartyId: canonical.canonicalId,
    programEnabled: program.enabled,
    codeId: codeRow?.id ?? null,
    code: codeRow?.code ?? null,
    codeStatus: (codeRow?.status as ReferralCodeStatus) ?? null,
    sharePath,
    totalSuccessfulReferrals: successful,
    pendingReferrals: stats?.pending ?? 0,
    rewardsEarnedThisMonth: stats?.this_month ?? 0,
    monthlyRewardCap: program.monthlyRewardCapPerReferrer,
    referredRevenueTotal: trimDecimalString(stats?.referred_revenue ?? '0'),
    currency: program.currency,
    isAdvocate: successful >= 1,
    earnedVouchers,
    referredBy: refBy
      ? {
          conversionId: refBy.conversion_id,
          referrerPartyId: refBy.referrer_party_id,
          referrerName: refBy.referrer_name,
          code: refBy.code,
          status: refBy.status as ReferralConversionStatus,
          createdAt: iso(refBy.created_at),
        }
      : null,
  });
}

async function allocateUniquePromoCode(ctx: Pick<CommandContext, 'trx' | 'orgId'>, prefix: string): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = randomCodeWithPrefix(prefix, 8);
    const taken = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', candidate)
      .executeTakeFirst();
    if (!taken) return candidate;
  }
  throw new DomainError('REFERRAL_VOUCHER_CODE_EXHAUSTED', 503, 'Không thể cấp mã thưởng duy nhất; hãy thử lại');
}

async function fallbackProgramActorId(ctx: DbReader, preferredUserId: string | null): Promise<string> {
  if (preferredUserId) return preferredUserId;
  const owner = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('role', '=', 'owner')
    .orderBy('created_at', 'asc')
    .limit(1)
    .executeTakeFirst();
  if (owner) return owner.user_id;
  throw new DomainError('FORBIDDEN', 403, 'Không xác định được người dùng tạo mã thưởng');
}

/**
 * Evaluates a referee applying a customer referral code (`REF-...`) for a referee discount on a quote or order.
 * Returns null when `normalizedCode` does not match an active customer referral code, so callers fall through cleanly.
 */
export async function previewReferralCodeDiscount(
  ctx: DbReader,
  params: {
    code: string;
    partyId?: string | null | undefined;
    currency: string;
    subtotal: string;
    vatAmount: string;
  },
): Promise<{
  matched: boolean;
  valid: boolean;
  reason: string | null;
  code: string | null;
  name: string | null;
  discountKind: CrmPromoDiscountKind | null;
  discountValue: string | null;
  discountAmount: string;
  netSubtotal: string;
} | null> {
  const sanitized = sanitizeReferralCode(params.code);
  if (!sanitized) return null;

  const [programRow, codeRow] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.referral_program')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', sanitized)
      .executeTakeFirst(),
  ]);
  if (!codeRow) return null;

  const sub = money(params.subtotal).toFixed();
  if (!programRow || !programRow.enabled) {
    return {
      matched: true,
      valid: false,
      reason: 'Chương trình giới thiệu khách hàng đang tắt',
      code: codeRow.code,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      discountKind: null,
      discountValue: null,
      discountAmount: '0',
      netSubtotal: sub,
    };
  }
  if (codeRow.status !== 'active') {
    return {
      matched: true,
      valid: false,
      reason: 'Mã giới thiệu này hiện không hoạt động',
      code: codeRow.code,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      discountKind: null,
      discountValue: null,
      discountAmount: '0',
      netSubtotal: sub,
    };
  }
  const discountValue = money(programRow.referee_discount_value);
  if (discountValue.lte(0)) {
    return {
      matched: true,
      valid: false,
      reason: 'Chương trình giới thiệu hiện chưa bật ưu đãi cho người được giới thiệu',
      code: codeRow.code,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      discountKind: null,
      discountValue: null,
      discountAmount: '0',
      netSubtotal: sub,
    };
  }
  if (params.currency !== programRow.currency) {
    return {
      matched: true,
      valid: false,
      reason: `Mã giới thiệu này chỉ áp dụng cho đơn ${programRow.currency}`,
      code: codeRow.code,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      discountKind: programRow.referee_discount_kind as CrmPromoDiscountKind,
      discountValue: trimDecimalString(programRow.referee_discount_value),
      discountAmount: '0',
      netSubtotal: sub,
    };
  }
  if (money(sub).lt(money(programRow.min_order_amount))) {
    return {
      matched: true,
      valid: false,
      reason: `Đơn hàng cần tối thiểu ${trimDecimalString(programRow.min_order_amount)} ${programRow.currency} để áp dụng mã giới thiệu`,
      code: codeRow.code,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      discountKind: programRow.referee_discount_kind as CrmPromoDiscountKind,
      discountValue: trimDecimalString(programRow.referee_discount_value),
      discountAmount: '0',
      netSubtotal: sub,
    };
  }

  if (params.partyId) {
    const check = await validateReferralPairInTrx(ctx, {
      referrerPartyId: codeRow.party_id,
      refereePartyId: params.partyId,
    });
    if (!check.ok) {
      return {
        matched: true,
        valid: false,
        reason: check.message,
        code: codeRow.code,
        name: 'Ưu đãi giới thiệu khách hàng mới',
        discountKind: programRow.referee_discount_kind as CrmPromoDiscountKind,
        discountValue: trimDecimalString(programRow.referee_discount_value),
        discountAmount: '0',
        netSubtotal: sub,
      };
    }
    if (check.existingRefereePromoCodeId) {
      const existingPromo = await ctx.trx
        .selectFrom('ludy_crm.promo_code')
        .select(['status', 'redemption_count', 'expires_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', check.existingRefereePromoCodeId)
        .executeTakeFirst();
      const reusable =
        existingPromo !== undefined &&
        existingPromo.status === 'active' &&
        existingPromo.redemption_count === 0 &&
        (existingPromo.expires_at === null || new Date(existingPromo.expires_at).getTime() > Date.now());
      if (!reusable) {
        return {
          matched: true,
          valid: false,
          reason: 'Khách hàng này đã sử dụng ưu đãi giới thiệu rồi',
          code: codeRow.code,
          name: 'Ưu đãi giới thiệu khách hàng mới',
          discountKind: programRow.referee_discount_kind as CrmPromoDiscountKind,
          discountValue: trimDecimalString(programRow.referee_discount_value),
          discountAmount: '0',
          netSubtotal: sub,
        };
      }
    }
  }

  const minorUnits = CURRENCY_MINOR_UNITS[params.currency] ?? 0;
  const subtotalD = money(sub);
  let discount =
    programRow.referee_discount_kind === 'percent'
      ? subtotalD.times(discountValue).dividedBy(100).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP)
      : discountValue.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
  if (programRow.referee_max_discount_amount !== null) {
    const cap = money(programRow.referee_max_discount_amount).toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
    if (discount.gt(cap)) discount = cap;
  }
  if (discount.gt(subtotalD)) discount = subtotalD;
  if (discount.lt(0)) discount = money('0');
  const rounded = discount;
  const net = Decimal.max(money('0'), subtotalD.minus(rounded));

  return {
    matched: true,
    valid: true,
    reason: null,
    code: codeRow.code,
    name: 'Ưu đãi giới thiệu khách hàng mới',
    discountKind: programRow.referee_discount_kind as CrmPromoDiscountKind,
    discountValue: trimDecimalString(programRow.referee_discount_value),
    discountAmount: rounded.toFixed(),
    netSubtotal: net.toFixed(),
  };
}

interface PairValidationOk {
  ok: true;
  canonicalReferrerId: string;
  canonicalRefereeId: string;
  referrerCluster: string[];
  refereeCluster: string[];
  existingSameReferrerPendingId: string | null;
  existingRefereePromoCodeId: string | null;
}

interface PairValidationFail {
  ok: false;
  rejectionCode: ReferralRejectionReason;
  errorCode: string;
  message: string;
}

/**
 * Checks whether a canonical referee cluster already has a prior qualifying purchase
 * (paid sales order, paid quote, or won deal), excluding the current transaction's own
 * order/quote/deal if provided.
 */
async function refereeHasPriorPurchaseInTrx(
  ctx: DbReader,
  refereeCluster: readonly string[],
  exclude: {
    salesOrderId?: string | null | undefined;
    quoteId?: string | null | undefined;
    dealId?: string | null | undefined;
    // A purchase paid or won at or after this moment is a later purchase, not a prior one.
    ordersPaidFrom?: Date | null | undefined;
  } = {},
): Promise<boolean> {
  if (refereeCluster.length === 0) return false;
  const exOrderId = exclude.salesOrderId ?? null;
  const exQuoteId = exclude.quoteId ?? null;
  const exDealId = exclude.dealId ?? null;
  const paidFrom = exclude.ordersPaidFrom ?? null;
  const res = await sql<{ has_prior: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1
        FROM ludy_crm.sales_order so
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.party_id = ANY(${[...refereeCluster]}::uuid[])
          AND so.status = 'confirmed'
          AND so.payment_status = 'paid'
          AND (${paidFrom}::timestamptz IS NULL OR so.payment_paid_at IS NULL OR so.payment_paid_at < ${paidFrom}::timestamptz)
          AND (${exOrderId}::uuid IS NULL OR so.id <> ${exOrderId}::uuid)
          AND (${exQuoteId}::uuid IS NULL OR so.quote_id IS NULL OR so.quote_id <> ${exQuoteId}::uuid)
          AND (${exDealId}::uuid IS NULL OR so.deal_id IS NULL OR so.deal_id <> ${exDealId}::uuid)
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_crm.quote q
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND q.party_id = ANY(${[...refereeCluster]}::uuid[])
          AND q.payment_status = 'paid'
          AND (${paidFrom}::timestamptz IS NULL OR q.payment_paid_at IS NULL OR q.payment_paid_at < ${paidFrom}::timestamptz)
          AND (${exQuoteId}::uuid IS NULL OR q.id <> ${exQuoteId}::uuid)
          AND (${exDealId}::uuid IS NULL OR q.deal_id <> ${exDealId}::uuid)
          AND (
            ${exOrderId}::uuid IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM ludy_crm.sales_order sx
              WHERE sx.org_id = q.org_id
                AND sx.id = ${exOrderId}::uuid
                AND sx.quote_id = q.id
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage ps
          ON ps.org_id = d.org_id
         AND ps.id = d.stage_id
         AND ps.kind = 'won'
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.party_id = ANY(${[...refereeCluster]}::uuid[])
          AND (${paidFrom}::timestamptz IS NULL OR LEAST(d.closed_at, d.referral_won_at) IS NULL OR LEAST(d.closed_at, d.referral_won_at) < ${paidFrom}::timestamptz)
          AND (${exDealId}::uuid IS NULL OR d.id <> ${exDealId}::uuid)
      )
    ) AS has_prior
  `.execute(ctx.trx);
  return res.rows[0]?.has_prior === true;
}

async function validateReferralPairInTrx(
  ctx: DbReader,
  params: {
    referrerPartyId: string;
    refereePartyId: string;
    // The order being attributed is not itself a prior purchase.
    excludePurchase?: { salesOrderId: string; quoteId: string | null; dealId: string | null; ordersPaidFrom: Date | null } | undefined;
  },
): Promise<PairValidationOk | PairValidationFail> {
  const [referrer, referee] = await Promise.all([
    resolveCanonicalParty(ctx, params.referrerPartyId),
    resolveCanonicalParty(ctx, params.refereePartyId),
  ]);
  if (!referrer.exists || !referee.exists || referrer.erased || referee.erased) {
    return {
      ok: false,
      rejectionCode: 'party_erased',
      errorCode: 'REFERRAL_PARTY_ERASED',
      message: 'Khách hàng đã bị xóa dữ liệu cá nhân nên không thể áp dụng giới thiệu',
    };
  }
  if (referrer.canonicalId === referee.canonicalId) {
    return {
      ok: false,
      rejectionCode: 'self_referral',
      errorCode: 'REFERRAL_SELF_NOT_ALLOWED',
      message: 'Không thể tự giới thiệu chính mình hoặc hồ sơ trùng đã gộp',
    };
  }
  const [referrerCluster, refereeCluster] = await Promise.all([
    loadPartyClusterIds(ctx, referrer.canonicalId),
    loadPartyClusterIds(ctx, referee.canonicalId),
  ]);
  const sharedContact = await partiesShareContactPoint(ctx, referrerCluster, refereeCluster);
  if (sharedContact) {
    return {
      ok: false,
      rejectionCode: 'contact_collision',
      errorCode: 'REFERRAL_CONTACT_COLLISION',
      message: 'Người giới thiệu và người được giới thiệu trùng số điện thoại hoặc email',
    };
  }

  const existing = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .select(['id', 'referrer_party_id', 'status', 'referee_promo_code_id'])
    .where('org_id', '=', ctx.orgId)
    .where('referee_party_id', 'in', refereeCluster)
    .where('status', 'in', ['pending', 'rewarded', 'capped'])
    .orderBy('created_at', 'asc')
    .limit(1)
    .executeTakeFirst();

  if (existing) {
    if (existing.status === 'pending' && referrerCluster.includes(existing.referrer_party_id)) {
      if (await refereeHasPriorPurchaseInTrx(ctx, refereeCluster, params.excludePurchase)) {
        return {
          ok: false,
          rejectionCode: 'already_referred',
          errorCode: 'REFERRAL_ALREADY_REFERRED',
          message: 'Khách hàng đã từng mua hàng trước đó nên không đủ điều kiện ưu đãi giới thiệu mới',
        };
      }
      return {
        ok: true,
        canonicalReferrerId: referrer.canonicalId,
        canonicalRefereeId: referee.canonicalId,
        referrerCluster,
        refereeCluster,
        existingSameReferrerPendingId: existing.id,
        existingRefereePromoCodeId: existing.referee_promo_code_id,
      };
    }
    return {
      ok: false,
      rejectionCode: 'already_referred',
      errorCode: 'REFERRAL_ALREADY_REFERRED',
      message: 'Khách hàng này đã được ghi nhận giới thiệu trước đó',
    };
  }

  if (await refereeHasPriorPurchaseInTrx(ctx, refereeCluster, params.excludePurchase)) {
    return {
      ok: false,
      rejectionCode: 'already_referred',
      errorCode: 'REFERRAL_ALREADY_REFERRED',
      message: 'Khách hàng đã từng mua hàng trước đó nên không đủ điều kiện ưu đãi giới thiệu mới',
    };
  }

  return {
    ok: true,
    canonicalReferrerId: referrer.canonicalId,
    canonicalRefereeId: referee.canonicalId,
    referrerCluster,
    refereeCluster,
    existingSameReferrerPendingId: null,
    existingRefereePromoCodeId: null,
  };
}

/**
 * Resolves a customer referral code (`REF-...`) applied to a quote or sales order into a per-referee
 * single-use `ludy_crm.promo_code` (`RF-...`) and ensures the pending referral attribution exists.
 * Returns null if `code` is not a customer referral code.
 */
export async function resolveRefereePromoForReferralCode(
  ctx: DbWriter,
  params: {
    code: string;
    partyId: string;
    currency: string;
    subtotal: string;
    userId?: string | null | undefined;
  },
): Promise<{ promoCode: string } | null> {
  const sanitized = sanitizeReferralCode(params.code);
  if (!sanitized) return null;

  const codeRow = await ctx.trx
    .selectFrom('ludy_crm.customer_referral_code')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('code', '=', sanitized)
    .executeTakeFirst();
  if (!codeRow) return null;

  const programRow = await ctx.trx
    .selectFrom('ludy_crm.referral_program')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!programRow || !programRow.enabled) {
    throw new DomainError('REFERRAL_PROGRAM_DISABLED', 409, 'Chương trình giới thiệu khách hàng đang tắt');
  }
  if (codeRow.status !== 'active') {
    throw new DomainError('REFERRAL_CODE_INACTIVE', 409, 'Mã giới thiệu này hiện không hoạt động');
  }
  if (money(programRow.referee_discount_value).lte(0)) {
    throw new DomainError('REFERRAL_NO_REFEREE_DISCOUNT', 422, 'Chương trình giới thiệu chưa bật ưu đãi cho người được giới thiệu');
  }
  if (params.currency !== programRow.currency) {
    throw new DomainError('PROMO_CURRENCY_MISMATCH', 422, `Mã giới thiệu này chỉ áp dụng cho đơn ${programRow.currency}`);
  }
  if (money(params.subtotal).lt(money(programRow.min_order_amount))) {
    throw new DomainError(
      'PROMO_MIN_ORDER_NOT_MET',
      422,
      `Đơn hàng cần tối thiểu ${trimDecimalString(programRow.min_order_amount)} ${programRow.currency} để áp dụng mã giới thiệu`,
    );
  }

  // Acquire per-referee lock BEFORE reading/validating conversion rows so concurrent checkouts serialize cleanly.
  const refereeInfo = await resolveCanonicalParty(ctx, params.partyId);
  if (!refereeInfo.exists || refereeInfo.erased) {
    throw new DomainError('REFERRAL_PARTY_ERASED', 422, 'Khách hàng đã bị xóa dữ liệu cá nhân nên không thể áp dụng giới thiệu');
  }
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:referee:${ctx.orgId}:${refereeInfo.canonicalId}`}, 0))`.execute(ctx.trx);

  const pair = await validateReferralPairInTrx(ctx, {
    referrerPartyId: codeRow.party_id,
    refereePartyId: params.partyId,
  });
  if (!pair.ok) {
    if (pair.rejectionCode === 'self_referral') {
      throw new DomainError('REFERRAL_SELF_NOT_ALLOWED', 422, pair.message);
    }
    if (pair.rejectionCode === 'contact_collision') {
      throw new DomainError('REFERRAL_CONTACT_COLLISION', 422, pair.message);
    }
    if (pair.rejectionCode === 'already_referred') {
      throw new DomainError('REFERRAL_ALREADY_REFERRED', 422, pair.message);
    }
    throw new DomainError('REFERRAL_PARTY_ERASED', 422, pair.message);
  }

  // Never mint unlimited RF- vouchers for the same pending referee: reuse an unredeemed active RF- voucher if one
  // already exists (for example after a draft quote was released), and refuse if it was already claimed or expired.
  if (pair.existingRefereePromoCodeId) {
    const existingPromo = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .select(['code', 'status', 'redemption_count', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', pair.existingRefereePromoCodeId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      existingPromo &&
      existingPromo.status === 'active' &&
      existingPromo.redemption_count === 0 &&
      (existingPromo.expires_at === null || new Date(existingPromo.expires_at).getTime() > ctx.now.getTime())
    ) {
      return { promoCode: existingPromo.code };
    }
    throw new DomainError('REFERRAL_ALREADY_REFERRED', 422, 'Khách hàng này đã sử dụng ưu đãi giới thiệu rồi');
  }

  const creatorId = await fallbackProgramActorId(ctx, params.userId ?? programRow.updated_by ?? programRow.created_by);
  const voucherCode = await allocateUniquePromoCode(ctx, 'RF-');
  const expiresAt = new Date(ctx.now.getTime() + programRow.voucher_validity_days * DAY_MS);

  const insertedPromo = await ctx.trx
    .insertInto('ludy_crm.promo_code')
    .values({
      org_id: ctx.orgId,
      code: voucherCode,
      name: 'Ưu đãi giới thiệu khách hàng mới',
      description: `Single-use referee discount from referral code ${codeRow.code}`,
      discount_kind: programRow.referee_discount_kind,
      discount_value: money(programRow.referee_discount_value).toFixed(),
      currency: programRow.currency,
      min_order_amount: money(programRow.min_order_amount).toFixed(),
      max_discount_amount:
        programRow.referee_max_discount_amount !== null ? money(programRow.referee_max_discount_amount).toFixed() : null,
      starts_at: ctx.now,
      expires_at: expiresAt,
      max_total_uses: 1,
      max_uses_per_party: 1,
      restricted_party_id: pair.canonicalRefereeId,
      status: 'active',
      created_by: creatorId,
      updated_by: creatorId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id', 'code'])
    .executeTakeFirstOrThrow();

  if (pair.existingSameReferrerPendingId) {
    await ctx.trx
      .updateTable('ludy_crm.referral_conversion')
      .set({
        referee_promo_code_id: insertedPromo.id,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', pair.existingSameReferrerPendingId)
      .execute();
  } else {
    await ctx.trx
      .insertInto('ludy_crm.referral_conversion')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        referral_code_id: codeRow.id,
        referrer_party_id: pair.canonicalReferrerId,
        referee_party_id: pair.canonicalRefereeId,
        source_kind: 'quote',
        source_ref_id: null,
        deal_id: null,
        sales_order_id: null,
        qualifying_amount: '0',
        currency: programRow.currency,
        status: 'pending',
        rejection_reason: null,
        referee_promo_code_id: insertedPromo.id,
        reward_promo_code_id: null,
        reward_issued_at: null,
        reward_month: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();
    await recordPartyAttributionTouch(ctx, {
      partyId: pair.canonicalRefereeId,
      sourceKind: 'referral',
      sourceRefId: codeRow.id,
      utmSource: 'referral',
      utmMedium: 'quote',
      utmCampaign: codeRow.code,
      touchedAt: ctx.now,
    });
  }

  return { promoCode: insertedPromo.code };
}

export interface ReferralRewardEvaluationResult {
  issued: boolean;
  conversionId: string | null;
  status: ReferralConversionStatus | null;
  reason: ReferralRejectionReason | null;
  rewardPromoCodeId: string | null;
  rewardPromoCode: string | null;
}

/**
 * Atomically evaluates and issues a single-use Wave F1 reward voucher (`ludy_crm.promo_code`,
 * `restricted_party_id = referrer`) when a referred customer completes their first qualifying paid order
 * or won deal (without an already-linked order conversion).
 */
export async function evaluateAndIssueReferralRewardInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now' | 'audit' | 'activity'>,
  params: {
    sourceKind: 'sales_order' | 'deal';
    partyId: string;
    amount: string;
    currency: string;
    salesOrderId?: string | null | undefined;
    quoteId?: string | null | undefined;
    dealId?: string | null | undefined;
    referredByPartyId?: string | null | undefined;
    // Set when the order was paid earlier than now: orders paid after it do not count as prior purchases.
    paidAt?: Date | null | undefined;
    userId: string | null;
  },
): Promise<ReferralRewardEvaluationResult | null> {
  const program = await ctx.trx
    .selectFrom('ludy_crm.referral_program')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (!program || !program.enabled) return null;

  const referee = await resolveCanonicalParty(ctx, params.partyId);
  if (!referee.exists) return null;

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:referee:${ctx.orgId}:${referee.canonicalId}`}, 0))`.execute(ctx.trx);

  const refereeCluster = await loadPartyClusterIds(ctx, referee.canonicalId);

  // Never issue a second reward (or retry a capped conversion) for the same canonical referee cluster.
  const alreadyConverted = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('referee_party_id', 'in', refereeCluster)
    .where('status', 'in', ['rewarded', 'capped'])
    .limit(1)
    .executeTakeFirst();
  if (alreadyConverted) {
    return {
      issued: false,
      conversionId: alreadyConverted.id,
      status: alreadyConverted.status as ReferralConversionStatus,
      reason: 'already_referred',
      rewardPromoCodeId: null,
      rewardPromoCode: null,
    };
  }

  let pending = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('referee_party_id', 'in', refereeCluster)
    .where('status', '=', 'pending')
    .orderBy('created_at', 'asc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst();

  let referralCodeRow:
    | { id: string; party_id: string; code: string; status: string }
    | undefined;

  if (pending) {
    referralCodeRow = await ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .select(['id', 'party_id', 'code', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', pending.referral_code_id)
      .executeTakeFirst();
  } else {
    let fallbackReferrerPartyId = params.referredByPartyId ?? null;
    if (!fallbackReferrerPartyId && params.dealId) {
      const linkedDeal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select('referred_by_party_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', params.dealId)
        .executeTakeFirst();
      fallbackReferrerPartyId = linkedDeal?.referred_by_party_id ?? null;
    }
    if (fallbackReferrerPartyId) {
      const referrerClusterFallback = await loadPartyClusterIds(ctx, fallbackReferrerPartyId);
      if (referrerClusterFallback.length > 0) {
        referralCodeRow = await ctx.trx
          .selectFrom('ludy_crm.customer_referral_code')
          .select(['id', 'party_id', 'code', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('party_id', 'in', referrerClusterFallback)
          .where('status', '=', 'active')
          .orderBy('created_at', 'asc')
          .limit(1)
          .executeTakeFirst();
      }
    }
  }

  if (!referralCodeRow) return null;

  const rejectPending = async (reason: ReferralRejectionReason): Promise<ReferralRewardEvaluationResult> => {
    if (pending) {
      await ctx.trx
        .updateTable('ludy_crm.referral_conversion')
        .set({
          status: 'rejected',
          rejection_reason: reason,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', pending.id)
        .execute();
    }
    return {
      issued: false,
      conversionId: pending?.id ?? null,
      status: 'rejected',
      reason,
      rewardPromoCodeId: null,
      rewardPromoCode: null,
    };
  };

  if (referralCodeRow.status !== 'active') {
    return rejectPending('code_inactive');
  }

  const referrer = await resolveCanonicalParty(ctx, referralCodeRow.party_id);
  if (!referrer.exists || referrer.erased || referee.erased) {
    return rejectPending('party_erased');
  }
  if (referrer.canonicalId === referee.canonicalId) {
    return rejectPending('self_referral');
  }
  const referrerCluster = await loadPartyClusterIds(ctx, referrer.canonicalId);
  if (await partiesShareContactPoint(ctx, referrerCluster, refereeCluster)) {
    return rejectPending('contact_collision');
  }
  if (
    await refereeHasPriorPurchaseInTrx(ctx, refereeCluster, {
      salesOrderId: params.salesOrderId,
      quoteId: params.quoteId,
      dealId: params.dealId,
      ordersPaidFrom: params.paidAt,
    })
  ) {
    return rejectPending('already_referred');
  }

  // Currency mismatch or below-minimum order does not issue a reward (keeps pending so a qualifying order can still qualify).
  if (params.currency !== program.currency) {
    return {
      issued: false,
      conversionId: pending?.id ?? null,
      status: pending ? 'pending' : null,
      reason: 'currency_mismatch',
      rewardPromoCodeId: null,
      rewardPromoCode: null,
    };
  }
  const qualifyingAmount = money(params.amount);
  if (qualifyingAmount.lte(0) || qualifyingAmount.lt(money(program.min_order_amount))) {
    return {
      issued: false,
      conversionId: pending?.id ?? null,
      status: pending ? 'pending' : null,
      reason: 'below_minimum',
      rewardPromoCodeId: null,
      rewardPromoCode: null,
    };
  }

  const rewardMonth = vietnamDayOf(ctx.now).slice(0, 7);
  // Atomic monthly-cap lock per (org, canonical referrer, YYYY-MM) prevents concurrent over-issuance.
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:cap:${ctx.orgId}:${referrer.canonicalId}:${rewardMonth}`}, 0))`.execute(ctx.trx);

  const capRes = await sql<{ cnt: number }>`
    SELECT pg_catalog.count(*)::int AS cnt
    FROM ludy_crm.referral_conversion rc
    WHERE rc.org_id = ${ctx.orgId}::uuid
      AND rc.referrer_party_id = ANY(${referrerCluster}::uuid[])
      AND rc.reward_month = ${rewardMonth}
      AND rc.status = 'rewarded'
  `.execute(ctx.trx);
  const alreadyThisMonth = capRes.rows[0]?.cnt ?? 0;

  if (alreadyThisMonth >= program.monthly_reward_cap_per_referrer) {
    const conversionId = pending?.id ?? randomUUID();
    if (pending) {
      await ctx.trx
        .updateTable('ludy_crm.referral_conversion')
        .set({
          source_kind: params.sourceKind,
          deal_id: params.dealId ?? pending.deal_id,
          sales_order_id: params.salesOrderId ?? pending.sales_order_id,
          qualifying_amount: qualifyingAmount.toFixed(4),
          currency: params.currency,
          status: 'capped',
          rejection_reason: 'monthly_cap_reached',
          reward_month: rewardMonth,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', pending.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_crm.referral_conversion')
        .values({
          org_id: ctx.orgId,
          id: conversionId,
          referral_code_id: referralCodeRow.id,
          referrer_party_id: referrer.canonicalId,
          referee_party_id: referee.canonicalId,
          source_kind: params.sourceKind,
          source_ref_id: null,
          deal_id: params.dealId ?? null,
          sales_order_id: params.salesOrderId ?? null,
          qualifying_amount: qualifyingAmount.toFixed(4),
          currency: params.currency,
          status: 'capped',
          rejection_reason: 'monthly_cap_reached',
          reward_promo_code_id: null,
          reward_issued_at: null,
          reward_month: rewardMonth,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }
    ctx.audit({
      referralAction: 'capped',
      conversionId,
      referrerPartyId: referrer.canonicalId,
      refereePartyId: referee.canonicalId,
      rewardMonth,
      cap: program.monthly_reward_cap_per_referrer,
    });
    return {
      issued: false,
      conversionId,
      status: 'capped',
      reason: 'monthly_cap_reached',
      rewardPromoCodeId: null,
      rewardPromoCode: null,
    };
  }

  // Mint single-use Wave F1 reward voucher locked to canonical referrer.
  const creatorId = await fallbackProgramActorId(ctx, params.userId ?? program.updated_by ?? program.created_by);
  const voucherCode = await allocateUniquePromoCode(ctx, 'RW-');
  const expiresAt = new Date(ctx.now.getTime() + program.voucher_validity_days * DAY_MS);

  const insertedVoucher = await ctx.trx
    .insertInto('ludy_crm.promo_code')
    .values({
      org_id: ctx.orgId,
      code: voucherCode,
      name: 'Mã thưởng giới thiệu khách hàng',
      description: 'Automated single-use referral reward voucher',
      discount_kind: program.referrer_reward_kind,
      discount_value: money(program.referrer_reward_value).toFixed(),
      currency: program.currency,
      min_order_amount: null,
      max_discount_amount:
        program.referrer_max_discount_amount !== null ? money(program.referrer_max_discount_amount).toFixed() : null,
      starts_at: ctx.now,
      expires_at: expiresAt,
      max_total_uses: 1,
      max_uses_per_party: 1,
      restricted_party_id: referrer.canonicalId,
      status: 'active',
      created_by: creatorId,
      updated_by: creatorId,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id', 'code'])
    .executeTakeFirstOrThrow();

  const conversionId = pending?.id ?? randomUUID();
  if (pending) {
    await ctx.trx
      .updateTable('ludy_crm.referral_conversion')
      .set({
        referrer_party_id: referrer.canonicalId,
        referee_party_id: referee.canonicalId,
        source_kind: params.sourceKind,
        deal_id: params.dealId ?? pending.deal_id,
        sales_order_id: params.salesOrderId ?? pending.sales_order_id,
        qualifying_amount: qualifyingAmount.toFixed(4),
        currency: params.currency,
        status: 'rewarded',
        rejection_reason: null,
        reward_promo_code_id: insertedVoucher.id,
        reward_issued_at: ctx.now,
        reward_month: rewardMonth,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', pending.id)
      .execute();
  } else {
    await ctx.trx
      .insertInto('ludy_crm.referral_conversion')
      .values({
        org_id: ctx.orgId,
        id: conversionId,
        referral_code_id: referralCodeRow.id,
        referrer_party_id: referrer.canonicalId,
        referee_party_id: referee.canonicalId,
        source_kind: params.sourceKind,
        source_ref_id: null,
        deal_id: params.dealId ?? null,
        sales_order_id: params.salesOrderId ?? null,
        qualifying_amount: qualifyingAmount.toFixed(4),
        currency: params.currency,
        status: 'rewarded',
        rejection_reason: null,
        reward_promo_code_id: insertedVoucher.id,
        reward_issued_at: ctx.now,
        reward_month: rewardMonth,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();
  }

  await ctx.activity(
    'kernel.party',
    referrer.canonicalId,
    'referral.reward_earned',
    'Nhận mã ưu đãi thưởng giới thiệu khách hàng mới',
  );
  ctx.audit({
    referralAction: 'rewarded',
    conversionId,
    referralCodeId: referralCodeRow.id,
    referrerPartyId: referrer.canonicalId,
    refereePartyId: referee.canonicalId,
    rewardPromoCodeId: insertedVoucher.id,
    rewardMonth,
  });

  return {
    issued: true,
    conversionId,
    status: 'rewarded',
    reason: null,
    rewardPromoCodeId: insertedVoucher.id,
    rewardPromoCode: insertedVoucher.code,
  };
}

async function revokeReferralConversionsInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  candidates: readonly { id: string; referee_party_id: string }[],
  userId: string,
): Promise<number> {
  if (candidates.length === 0) return 0;

  const canonicalRefereeIds = new Set<string>();
  for (const candidate of candidates) {
    const resolved = await resolveCanonicalParty(ctx, candidate.referee_party_id);
    canonicalRefereeIds.add(resolved.canonicalId);
  }
  for (const canonicalId of [...canonicalRefereeIds].sort()) {
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:referee:${ctx.orgId}:${canonicalId}`}, 0))`.execute(ctx.trx);
  }

  const candidateIds = candidates.map((c) => c.id);
  const rows = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .select(['id', 'reward_promo_code_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', candidateIds)
    .where('status', 'in', ['pending', 'rewarded', 'capped'])
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  let revoked = 0;
  for (const row of rows) {
    if (row.reward_promo_code_id) {
      const promo = await ctx.trx
        .selectFrom('ludy_crm.promo_code')
        .select(['id', 'redemption_count', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.reward_promo_code_id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (promo && promo.redemption_count > 0) {
        // Keep the rewarded conversion intact once the referrer has already redeemed their voucher
        // so reopening a deal or cancelling an unpaid order cannot farm vouchers or bypass monthly caps.
        continue;
      }
      if (promo && promo.status !== 'archived') {
        await ctx.trx
          .updateTable('ludy_crm.promo_code')
          .set({
            status: 'archived',
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', promo.id)
          .where('redemption_count', '=', 0)
          .execute();
      }
    }

    await ctx.trx
      .updateTable('ludy_crm.referral_conversion')
      .set({
        status: 'revoked',
        rejection_reason: 'order_cancelled',
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();
    revoked += 1;
  }
  return revoked;
}

/**
 * Revokes any conversion linked to a cancelled sales order (or a deal conversion not tied to another order)
 * and archives its unredeemed reward voucher. Already-redeemed rewards remain intact.
 */
export async function revokeReferralRewardOnOrderCancelInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: { salesOrderId: string; dealId?: string | null | undefined; userId: string },
): Promise<number> {
  const candidates = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .select(['id', 'referee_party_id'])
    .where('org_id', '=', ctx.orgId)
    .where((eb) =>
      params.dealId
        ? eb.or([
            eb('sales_order_id', '=', params.salesOrderId),
            eb.and([eb('deal_id', '=', params.dealId), eb('sales_order_id', 'is', null)]),
          ])
        : eb('sales_order_id', '=', params.salesOrderId),
    )
    .where('status', 'in', ['pending', 'rewarded', 'capped'])
    .execute();

  return revokeReferralConversionsInTrx(ctx, candidates, params.userId);
}

/**
 * Revokes any deal-sourced conversion when a won deal is moved back to open or lost,
 * and archives its unredeemed reward voucher. Already-redeemed rewards remain intact.
 */
export async function revokeReferralRewardOnDealReopenInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: { dealId: string; userId: string },
): Promise<number> {
  const candidates = await ctx.trx
    .selectFrom('ludy_crm.referral_conversion')
    .select(['id', 'referee_party_id'])
    .where('org_id', '=', ctx.orgId)
    .where('deal_id', '=', params.dealId)
    .where('source_kind', '=', 'deal')
    .where('status', 'in', ['rewarded', 'capped'])
    .execute();

  return revokeReferralConversionsInTrx(ctx, candidates, params.userId);
}

/**
 * Computes Referral ROI rollups across the org for the Attribution report and Referral Program dashboard.
 */
export async function computeReferralRoiSummaryInTrx(
  ctx: DbReader,
  days: number,
  now: Date = new Date(),
): Promise<ReferralRoiSummary> {
  const since = new Date(now.getTime() - days * DAY_MS);

  const [codeCountRes, convSummaryRes, currencyRowsRes] = await Promise.all([
    sql<{ active_codes: number }>`
      SELECT pg_catalog.count(*)::int AS active_codes
      FROM ludy_crm.customer_referral_code crc
      WHERE crc.org_id = ${ctx.orgId}::uuid
        AND crc.status = 'active'
    `.execute(ctx.trx),
    sql<{
      total_referrals: number;
      pending_conversions: number;
      rewarded_conversions: number;
      capped_conversions: number;
      revoked_conversions: number;
      vouchers_issued: number;
      vouchers_redeemed: number;
    }>`
      SELECT
        pg_catalog.count(*)::int AS total_referrals,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'pending')::int AS pending_conversions,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'rewarded')::int AS rewarded_conversions,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'capped')::int AS capped_conversions,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'revoked')::int AS revoked_conversions,
        pg_catalog.count(rc.reward_promo_code_id) FILTER (WHERE rc.status = 'rewarded')::int AS vouchers_issued,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'rewarded' AND pc.redemption_count > 0)::int AS vouchers_redeemed
      FROM ludy_crm.referral_conversion rc
      LEFT JOIN ludy_crm.promo_code pc
        ON pc.org_id = rc.org_id
       AND pc.id = rc.reward_promo_code_id
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.created_at >= ${since}::timestamptz
    `.execute(ctx.trx),
    sql<{
      currency: string;
      referred_revenue: string;
      reward_cost: string;
      rewarded_conversions: number;
    }>`
      SELECT
        rc.currency,
        COALESCE(
          pg_catalog.sum(rc.qualifying_amount) FILTER (WHERE rc.status IN ('rewarded', 'capped')),
          0
        )::text AS referred_revenue,
        COALESCE(
          pg_catalog.sum(
            CASE
              WHEN rc.status = 'rewarded' AND pr.discount_amount IS NOT NULL THEN pr.discount_amount
              WHEN rc.status = 'rewarded' AND pc.discount_kind = 'fixed' AND pc.currency = rc.currency THEN pc.discount_value
              ELSE 0
            END
          ),
          0
        )::text AS reward_cost,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'rewarded')::int AS rewarded_conversions
      FROM ludy_crm.referral_conversion rc
      LEFT JOIN ludy_crm.promo_code pc
        ON pc.org_id = rc.org_id
       AND pc.id = rc.reward_promo_code_id
      LEFT JOIN LATERAL (
        SELECT pg_catalog.sum(r.discount_amount) AS discount_amount
        FROM ludy_crm.promo_redemption r
        WHERE r.org_id = rc.org_id
          AND r.promo_code_id = rc.reward_promo_code_id
          AND r.status = 'applied'
          AND r.currency = rc.currency
      ) pr ON true
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.created_at >= ${since}::timestamptz
        AND rc.status IN ('rewarded', 'capped')
      GROUP BY rc.currency
      ORDER BY rc.currency ASC
    `.execute(ctx.trx),
  ]);

  const s = convSummaryRes.rows[0];
  const byCurrency: ReferralRoiCurrencyRow[] = currencyRowsRes.rows.map((r) => {
    const rev = money(r.referred_revenue);
    const cost = money(r.reward_cost);
    const roiMultiple = cost.gt(0) ? rev.dividedBy(cost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2) : null;
    return {
      currency: r.currency,
      referredRevenue: trimDecimalString(rev),
      rewardCost: trimDecimalString(cost),
      roiMultiple,
      rewardedConversions: r.rewarded_conversions,
    };
  });

  return zReferralRoiSummary.parse({
    days,
    activeCodes: codeCountRes.rows[0]?.active_codes ?? 0,
    totalReferrals: s?.total_referrals ?? 0,
    pendingConversions: s?.pending_conversions ?? 0,
    rewardedConversions: s?.rewarded_conversions ?? 0,
    cappedConversions: s?.capped_conversions ?? 0,
    revokedConversions: s?.revoked_conversions ?? 0,
    vouchersIssued: s?.vouchers_issued ?? 0,
    vouchersRedeemed: s?.vouchers_redeemed ?? 0,
    byCurrency,
  });
}

// ============================================================================
// Commands
// ============================================================================

export const referralProgramSave = defineCommand({
  name: 'crm.referral.program_save',
  input: zReferralProgramSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<ReferralProgramView> => {
    const userId = assertHumanManager(ctx.actor);
    const [tenant, existing] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['localization_pack', 'base_currency'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.referral_program')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .forUpdate()
        .executeTakeFirst(),
    ]);

    const defs = defaultReferralProgramForPack(tenant?.localization_pack, tenant?.base_currency);
    const currency = await assertSupportedCurrency(ctx, input.currency ?? existing?.currency ?? defs.currency);
    const refereeDiscountKind = input.refereeDiscountKind ?? (existing?.referee_discount_kind as CrmPromoDiscountKind) ?? defs.refereeDiscountKind;
    const refereeDiscountValue = input.refereeDiscountValue ?? (existing ? trimDecimalString(existing.referee_discount_value) : defs.refereeDiscountValue);
    const refereeMaxDiscountAmount =
      input.refereeMaxDiscountAmount !== undefined
        ? input.refereeMaxDiscountAmount
        : existing?.referee_max_discount_amount !== null && existing?.referee_max_discount_amount !== undefined
          ? trimDecimalString(existing.referee_max_discount_amount)
          : defs.refereeMaxDiscountAmount;
    const referrerRewardKind = input.referrerRewardKind ?? (existing?.referrer_reward_kind as CrmPromoDiscountKind) ?? defs.referrerRewardKind;
    const referrerRewardValue = input.referrerRewardValue ?? (existing ? trimDecimalString(existing.referrer_reward_value) : defs.referrerRewardValue);
    const referrerMaxDiscountAmount =
      input.referrerMaxDiscountAmount !== undefined
        ? input.referrerMaxDiscountAmount
        : existing?.referrer_max_discount_amount !== null && existing?.referrer_max_discount_amount !== undefined
          ? trimDecimalString(existing.referrer_max_discount_amount)
          : defs.referrerMaxDiscountAmount;
    const minOrderAmount = input.minOrderAmount ?? (existing ? trimDecimalString(existing.min_order_amount) : defs.minOrderAmount);
    const monthlyCap = input.monthlyRewardCapPerReferrer ?? existing?.monthly_reward_cap_per_referrer ?? defs.monthlyRewardCapPerReferrer;
    const validityDays = input.voucherValidityDays ?? existing?.voucher_validity_days ?? defs.voucherValidityDays;
    const shareTargetKind = input.shareTargetKind ?? (existing?.share_target_kind as ReferralShareTargetKind) ?? defs.shareTargetKind;
    const shareTargetSlug =
      shareTargetKind === 'auto'
        ? null
        : input.shareTargetSlug !== undefined
          ? input.shareTargetSlug
          : (existing?.share_target_slug ?? null);

    if (refereeDiscountKind === 'percent' && money(refereeDiscountValue).gt(100)) {
      throw new DomainError('VALIDATION', 422, 'Phần trăm ưu đãi người được giới thiệu không được vượt quá 100%');
    }
    if (referrerRewardKind === 'percent' && money(referrerRewardValue).gt(100)) {
      throw new DomainError('VALIDATION', 422, 'Phần trăm thưởng người giới thiệu không được vượt quá 100%');
    }
    if (money(referrerRewardValue).lte(0)) {
      throw new DomainError('VALIDATION', 422, 'Giá trị thưởng người giới thiệu phải lớn hơn 0');
    }
    if (shareTargetKind !== 'auto' && !shareTargetSlug) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn trang đích hoặc trang Bio khi tắt chế độ tự động');
    }

    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.referral_program')
        .set({
          enabled: input.enabled,
          currency,
          referee_discount_kind: refereeDiscountKind,
          referee_discount_value: money(refereeDiscountValue).toFixed(4),
          referee_max_discount_amount:
            refereeMaxDiscountAmount !== null ? money(refereeMaxDiscountAmount).toFixed(4) : null,
          referrer_reward_kind: referrerRewardKind,
          referrer_reward_value: money(referrerRewardValue).toFixed(4),
          referrer_max_discount_amount:
            referrerMaxDiscountAmount !== null ? money(referrerMaxDiscountAmount).toFixed(4) : null,
          min_order_amount: money(minOrderAmount).toFixed(4),
          monthly_reward_cap_per_referrer: monthlyCap,
          voucher_validity_days: validityDays,
          share_target_kind: shareTargetKind,
          share_target_slug: shareTargetSlug,
          version: existing.version + 1,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_crm.referral_program')
        .values({
          org_id: ctx.orgId,
          id: randomUUID(),
          enabled: input.enabled,
          currency,
          referee_discount_kind: refereeDiscountKind,
          referee_discount_value: money(refereeDiscountValue).toFixed(4),
          referee_max_discount_amount:
            refereeMaxDiscountAmount !== null ? money(refereeMaxDiscountAmount).toFixed(4) : null,
          referrer_reward_kind: referrerRewardKind,
          referrer_reward_value: money(referrerRewardValue).toFixed(4),
          referrer_max_discount_amount:
            referrerMaxDiscountAmount !== null ? money(referrerMaxDiscountAmount).toFixed(4) : null,
          min_order_amount: money(minOrderAmount).toFixed(4),
          monthly_reward_cap_per_referrer: monthlyCap,
          voucher_validity_days: validityDays,
          share_target_kind: shareTargetKind,
          share_target_slug: shareTargetSlug,
          version: 1,
          created_by: userId,
          updated_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }

    ctx.audit({
      enabled: input.enabled,
      currency,
      monthlyRewardCapPerReferrer: monthlyCap,
      voucherValidityDays: validityDays,
    });
    return loadEffectiveReferralProgram(ctx);
  },
});

export const referralCodeEnsure = defineCommand({
  name: 'crm.referral.code_ensure',
  input: zReferralCodeEnsureInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<ReferralPartySummary> => {
    const userId = actorUserIdOrNull(ctx.actor);
    const canonical = await resolveCanonicalParty(ctx, input.partyId);
    if (!canonical.exists) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
    }
    if (canonical.erased) {
      throw new DomainError('REFERRAL_PARTY_ERASED', 409, 'Khách hàng đã xóa dữ liệu cá nhân nên không thể cấp mã giới thiệu');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:code:${ctx.orgId}:${canonical.canonicalId}`}, 0))`.execute(ctx.trx);

    const clusterIds = await loadPartyClusterIds(ctx, canonical.canonicalId);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'in', clusterIds)
      .orderBy(sql`(party_id = ${canonical.canonicalId}::uuid) DESC`)
      .orderBy('created_at', 'asc')
      .limit(1)
      .executeTakeFirst();

    if (existing) {
      if (existing.status === 'revoked') {
        throw new DomainError('REFERRAL_CODE_REVOKED', 409, 'Mã giới thiệu của khách hàng này đã bị thu hồi');
      }
      return loadReferralPartySummaryData(ctx, input.partyId, ctx.now);
    }

    let codeToUse: string | null = null;
    if (input.customCode !== undefined) {
      const sanitized = sanitizeReferralCode(input.customCode);
      if (!sanitized || !REFERRAL_CODE_PATTERN.test(sanitized)) {
        throw new DomainError('VALIDATION', 422, 'Mã giới thiệu chỉ dùng 4-32 ký tự chữ hoa, số, gạch ngang hoặc gạch dưới');
      }
      const [taken, promoCollision] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_crm.customer_referral_code')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('code', '=', sanitized)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_crm.promo_code')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('code', '=', sanitized)
          .where('status', '<>', 'archived')
          .executeTakeFirst(),
      ]);
      if (taken || promoCollision) {
        throw new DomainError('REFERRAL_CODE_TAKEN', 409, 'Mã giới thiệu này đã được dùng hoặc trùng với mã ưu đãi đang hoạt động');
      }
      codeToUse = sanitized;
    } else {
      for (let attempt = 0; attempt < 12; attempt += 1) {
        const candidate = deterministicReferralCode(ctx.orgId, canonical.canonicalId, attempt);
        const taken = await ctx.trx
          .selectFrom('ludy_crm.customer_referral_code')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('code', '=', candidate)
          .executeTakeFirst();
        if (!taken) {
          codeToUse = candidate;
          break;
        }
      }
    }

    if (!codeToUse) {
      throw new DomainError('REFERRAL_CODE_EXHAUSTED', 503, 'Không thể tạo mã giới thiệu duy nhất; hãy thử lại');
    }

    const codeId = randomUUID();
    await ctx.trx
      .insertInto('ludy_crm.customer_referral_code')
      .values({
        org_id: ctx.orgId,
        id: codeId,
        party_id: canonical.canonicalId,
        code: codeToUse,
        status: 'active',
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    ctx.audit({ codeId, partyId: canonical.canonicalId });
    return loadReferralPartySummaryData(ctx, input.partyId, ctx.now);
  },
});

export const referralCodeSetStatus = defineCommand({
  name: 'crm.referral.code_set_status',
  input: zReferralCodeSetStatusInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.customer_referral_code', id: input.codeId }),
  handler: async (ctx, input): Promise<ReferralPartySummary> => {
    assertHumanManager(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.customer_referral_code')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.codeId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy mã giới thiệu này');
    }
    await ctx.trx
      .updateTable('ludy_crm.customer_referral_code')
      .set({
        status: input.status,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({ codeId: existing.id, partyId: existing.party_id, status: input.status });
    return loadReferralPartySummaryData(ctx, existing.party_id, ctx.now);
  },
});

export const referralAttributeParty = defineCommand({
  name: 'crm.referral.attribute_party',
  input: zReferralAttributePartyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'kernel.party', id: input.refereePartyId }),
  handler: async (ctx, input): Promise<ReferralAttributePartyResult> => {
    const sanitized = sanitizeReferralCode(input.referralCode);
    if (!sanitized) {
      return zReferralAttributePartyResult.parse({
        attributed: false,
        conversionId: null,
        referrerPartyId: null,
        refereePartyId: input.refereePartyId,
        status: null,
        rejectionReason: 'code_inactive',
      });
    }

    const [program, codeRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.referral_program')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_crm.customer_referral_code')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('code', '=', sanitized)
        .executeTakeFirst(),
    ]);

    if (!program || !program.enabled) {
      return zReferralAttributePartyResult.parse({
        attributed: false,
        conversionId: null,
        referrerPartyId: null,
        refereePartyId: input.refereePartyId,
        status: null,
        rejectionReason: 'program_disabled',
      });
    }
    if (!codeRow || codeRow.status !== 'active') {
      return zReferralAttributePartyResult.parse({
        attributed: false,
        conversionId: null,
        referrerPartyId: null,
        refereePartyId: input.refereePartyId,
        status: null,
        rejectionReason: 'code_inactive',
      });
    }

    // Same lock order as confirming a payment (order row, then referee): the conversion's foreign key needs this row too.
    if (input.salesOrderId) {
      await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.salesOrderId)
        .forKeyShare()
        .executeTakeFirst();
    }
    const refereeInfo = await resolveCanonicalParty(ctx, input.refereePartyId);
    if (refereeInfo.exists) {
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_crm:referral:referee:${ctx.orgId}:${refereeInfo.canonicalId}`}, 0))`.execute(ctx.trx);
    }

    // Read the payment state only after both locks: a payment that committed first is visible here, and a later one
    // waits for this command and then finds the pending conversion (#12659).
    const orderRow = input.salesOrderId
      ? await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select(['id', 'party_id', 'quote_id', 'deal_id', 'status', 'payment_status', 'payment_paid_at', 'subtotal', 'currency'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.salesOrderId)
          .executeTakeFirst()
      : undefined;
    // Only the system intake of a checkout may attribute an order that is already paid: a person must not be able to
    // name a referrer afterwards and mint a reward.
    const paidOrder =
      ctx.actor.type === 'system' && orderRow?.status === 'confirmed' && orderRow.payment_status === 'paid' ? orderRow : null;

    const pair = await validateReferralPairInTrx(ctx, {
      referrerPartyId: codeRow.party_id,
      refereePartyId: input.refereePartyId,
      excludePurchase: paidOrder
        ? { salesOrderId: paidOrder.id, quoteId: paidOrder.quote_id, dealId: paidOrder.deal_id, ordersPaidFrom: paidOrder.payment_paid_at }
        : undefined,
    });
    if (!pair.ok) {
      ctx.audit({
        referralAction: 'attribution_rejected',
        referralCodeId: codeRow.id,
        refereePartyId: input.refereePartyId,
        rejectionCode: pair.rejectionCode,
      });
      return zReferralAttributePartyResult.parse({
        attributed: false,
        conversionId: null,
        referrerPartyId: codeRow.party_id,
        refereePartyId: input.refereePartyId,
        status: 'rejected',
        rejectionReason: pair.rejectionCode,
      });
    }

    if (input.dealId) {
      const dealRow = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .executeTakeFirst();
      if (!dealRow) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy cơ hội bán hàng để gắn giới thiệu');
      }
      if (!pair.refereeCluster.includes(dealRow.party_id)) {
        throw new DomainError('VALIDATION', 422, 'Cơ hội bán hàng phải thuộc về khách hàng được giới thiệu');
      }
    }

    if (input.salesOrderId) {
      if (!orderRow) {
        throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy đơn hàng để gắn giới thiệu');
      }
      if (!pair.refereeCluster.includes(orderRow.party_id)) {
        throw new DomainError('VALIDATION', 422, 'Đơn hàng phải thuộc về khách hàng được giới thiệu');
      }
    }

    // The payment ran before this attribution and found no referral, so its reward is decided here.
    const settlePaidOrder = async (): Promise<Pick<ReferralAttributePartyResult, 'status' | 'rejectionReason'>> => {
      if (!paidOrder) return { status: 'pending', rejectionReason: null };
      const evaluated = await evaluateAndIssueReferralRewardInTrx(ctx, {
        sourceKind: 'sales_order',
        salesOrderId: paidOrder.id,
        quoteId: paidOrder.quote_id,
        dealId: paidOrder.deal_id,
        partyId: paidOrder.party_id,
        amount: money(paidOrder.subtotal).toFixed(),
        currency: paidOrder.currency,
        paidAt: paidOrder.payment_paid_at,
        userId: null,
      });
      return { status: evaluated?.status ?? 'pending', rejectionReason: evaluated?.reason ?? null };
    };

    if (pair.existingSameReferrerPendingId) {
      if (input.dealId) {
        await ctx.trx
          .updateTable('ludy_crm.referral_conversion')
          .set({ deal_id: input.dealId, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', pair.existingSameReferrerPendingId)
          .where('deal_id', 'is', null)
          .execute();
      }
      return zReferralAttributePartyResult.parse({
        attributed: true,
        conversionId: pair.existingSameReferrerPendingId,
        referrerPartyId: pair.canonicalReferrerId,
        refereePartyId: pair.canonicalRefereeId,
        ...(await settlePaidOrder()),
      });
    }

    const conversionId = randomUUID();
    await ctx.trx
      .insertInto('ludy_crm.referral_conversion')
      .values({
        org_id: ctx.orgId,
        id: conversionId,
        referral_code_id: codeRow.id,
        referrer_party_id: pair.canonicalReferrerId,
        referee_party_id: pair.canonicalRefereeId,
        source_kind: input.sourceKind,
        source_ref_id: input.sourceRefId ?? null,
        deal_id: input.dealId ?? null,
        sales_order_id: input.salesOrderId ?? null,
        qualifying_amount: '0',
        currency: program.currency,
        status: 'pending',
        rejection_reason: null,
        reward_promo_code_id: null,
        reward_issued_at: null,
        reward_month: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    if (input.dealId) {
      await ctx.trx
        .updateTable('ludy_crm.deal')
        .set({ referred_by_party_id: pair.canonicalReferrerId, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .where('referred_by_party_id', 'is', null)
        .execute();
    }

    await recordPartyAttributionTouch(ctx, {
      partyId: pair.canonicalRefereeId,
      sourceKind: 'referral',
      sourceRefId: codeRow.id,
      utmSource: 'referral',
      utmMedium: input.sourceKind,
      utmCampaign: codeRow.code,
      touchedAt: ctx.now,
    });

    ctx.audit({
      referralAction: 'attributed',
      conversionId,
      referralCodeId: codeRow.id,
      referrerPartyId: pair.canonicalReferrerId,
      refereePartyId: pair.canonicalRefereeId,
      sourceKind: input.sourceKind,
    });

    return zReferralAttributePartyResult.parse({
      attributed: true,
      conversionId,
      referrerPartyId: pair.canonicalReferrerId,
      refereePartyId: pair.canonicalRefereeId,
      ...(await settlePaidOrder()),
    });
  },
});

// ============================================================================
// Queries
// ============================================================================

export const referralProgramGet = defineQuery({
  name: 'crm.referral.program_get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<ReferralProgramView> => {
    return loadEffectiveReferralProgram(ctx);
  },
});

export const referralPartySummary = defineQuery({
  name: 'crm.referral.party_summary',
  input: zReferralPartySummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<ReferralPartySummary> => {
    return loadReferralPartySummaryData(ctx, input.partyId);
  },
});

export const referralConversionsList = defineQuery({
  name: 'crm.referral.conversions_list',
  input: zReferralConversionsListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ReferralConversionsListResult> => {
    const referrerCluster = input.referrerPartyId
      ? await loadPartyClusterIds(ctx, input.referrerPartyId)
      : null;

    const [rowsRes, countRes] = await Promise.all([
      sql<{
        id: string;
        referral_code_id: string;
        referral_code: string;
        referrer_party_id: string;
        referrer_name: string;
        referee_party_id: string;
        referee_name: string;
        source_kind: string;
        deal_id: string | null;
        sales_order_id: string | null;
        sales_order_number: string | null;
        qualifying_amount: string;
        currency: string;
        status: string;
        rejection_reason: string | null;
        reward_promo_code_id: string | null;
        reward_promo_code: string | null;
        reward_issued_at: Date | null;
        reward_month: string | null;
        created_at: Date;
      }>`
        SELECT
          rc.id,
          rc.referral_code_id,
          crc.code AS referral_code,
          rc.referrer_party_id,
          pr.name AS referrer_name,
          rc.referee_party_id,
          pe.name AS referee_name,
          rc.source_kind,
          rc.deal_id,
          rc.sales_order_id,
          so.number AS sales_order_number,
          rc.qualifying_amount,
          rc.currency,
          rc.status,
          rc.rejection_reason,
          rc.reward_promo_code_id,
          pc.code AS reward_promo_code,
          rc.reward_issued_at,
          rc.reward_month,
          rc.created_at
        FROM ludy_crm.referral_conversion rc
        JOIN ludy_crm.customer_referral_code crc
          ON crc.org_id = rc.org_id AND crc.id = rc.referral_code_id
        JOIN ludy_kernel.party pr
          ON pr.org_id = rc.org_id AND pr.id = rc.referrer_party_id
        JOIN ludy_kernel.party pe
          ON pe.org_id = rc.org_id AND pe.id = rc.referee_party_id
        LEFT JOIN ludy_crm.sales_order so
          ON so.org_id = rc.org_id AND so.id = rc.sales_order_id
        LEFT JOIN ludy_crm.promo_code pc
          ON pc.org_id = rc.org_id AND pc.id = rc.reward_promo_code_id
        WHERE rc.org_id = ${ctx.orgId}::uuid
          ${input.status ? sql`AND rc.status = ${input.status}` : sql``}
          ${referrerCluster && referrerCluster.length > 0 ? sql`AND rc.referrer_party_id = ANY(${referrerCluster}::uuid[])` : sql``}
        ORDER BY rc.created_at DESC, rc.id DESC
        LIMIT ${input.limit}
      `.execute(ctx.trx),
      sql<{ total: number }>`
        SELECT pg_catalog.count(*)::int AS total
        FROM ludy_crm.referral_conversion rc
        WHERE rc.org_id = ${ctx.orgId}::uuid
          ${input.status ? sql`AND rc.status = ${input.status}` : sql``}
          ${referrerCluster && referrerCluster.length > 0 ? sql`AND rc.referrer_party_id = ANY(${referrerCluster}::uuid[])` : sql``}
      `.execute(ctx.trx),
    ]);

    const items: ReferralConversionItem[] = rowsRes.rows.map((r) => ({
      id: r.id,
      referralCodeId: r.referral_code_id,
      referralCode: r.referral_code,
      referrerPartyId: r.referrer_party_id,
      referrerName: r.referrer_name,
      refereePartyId: r.referee_party_id,
      refereeName: r.referee_name,
      sourceKind: r.source_kind as ReferralConversionSourceKind,
      dealId: r.deal_id,
      salesOrderId: r.sales_order_id,
      salesOrderNumber: r.sales_order_number,
      qualifyingAmount: trimDecimalString(r.qualifying_amount),
      currency: r.currency,
      status: r.status as ReferralConversionStatus,
      rejectionReason: (r.rejection_reason as ReferralRejectionReason | null) ?? null,
      rewardPromoCodeId: r.reward_promo_code_id,
      rewardPromoCode: r.reward_promo_code,
      rewardIssuedAt: r.reward_issued_at ? iso(r.reward_issued_at) : null,
      rewardMonth: r.reward_month,
      createdAt: iso(r.created_at),
    }));

    return zReferralConversionsListResult.parse({
      items,
      total: countRes.rows[0]?.total ?? items.length,
    });
  },
});

export const referralRoiSummary = defineQuery({
  name: 'crm.referral.roi_summary',
  input: zReferralRoiInput,
  access: ALL,
  handler: async (ctx, input): Promise<ReferralRoiSummary> => {
    return computeReferralRoiSummaryInTrx(ctx, input.days);
  },
});

// ============================================================================
// Zero-PII MCP Read Tool & Wake Read for Dy
// ============================================================================

export const crmMcpReferralStatus = defineQuery({
  name: 'crm.mcp.referral_status',
  input: zMcpReferralStatusInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpReferralStatusOutput> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const summary = await loadReferralPartySummaryData(ctx, input.partyId);
    return zMcpReferralStatusOutput.parse({
      partyId: summary.partyId,
      canonicalPartyId: summary.canonicalPartyId,
      programEnabled: summary.programEnabled,
      code: summary.code,
      codeStatus: summary.codeStatus,
      sharePath: summary.sharePath,
      totalSuccessfulReferrals: summary.totalSuccessfulReferrals,
      pendingReferrals: summary.pendingReferrals,
      rewardsEarnedThisMonth: summary.rewardsEarnedThisMonth,
      monthlyRewardCap: summary.monthlyRewardCap,
      currency: summary.currency,
      earnedVouchers: summary.earnedVouchers.slice(0, 10),
      tainted: true,
    });
  },
});

export const crmWakeReferralRewards = defineQuery({
  name: 'crm.wake.referral_rewards',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmReferralRewards> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const since = new Date(Date.now() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const res = await sql<{
      conversion_id: string;
      referrer_party_id: string;
      promo_code_id: string;
      reward_value: string;
      currency: string;
      rewarded_on: string;
    }>`
      SELECT
        rc.id AS conversion_id,
        rc.referrer_party_id,
        rc.reward_promo_code_id AS promo_code_id,
        pg_catalog.trim_scale(pc.discount_value)::text AS reward_value,
        COALESCE(pc.currency, rc.currency) AS currency,
        (rc.reward_issued_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS rewarded_on
      FROM ludy_crm.referral_conversion rc
      JOIN ludy_crm.promo_code pc
        ON pc.org_id = rc.org_id
       AND pc.id = rc.reward_promo_code_id
      JOIN ludy_kernel.party p
        ON p.org_id = rc.org_id
       AND p.id = rc.referrer_party_id
       AND p.erased_at IS NULL
      WHERE rc.org_id = ${ctx.orgId}::uuid
        AND rc.status = 'rewarded'
        AND rc.reward_promo_code_id IS NOT NULL
        AND rc.reward_issued_at IS NOT NULL
        AND rc.reward_issued_at >= ${since}::timestamptz
        AND pc.status = 'active'
        AND pc.redemption_count = 0
      ORDER BY rc.reward_issued_at DESC, rc.id DESC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}
    `.execute(ctx.trx);

    return zEngageWakeCrmReferralRewards.parse({
      items: res.rows.map((r) => ({
        conversionId: r.conversion_id,
        referrerPartyId: r.referrer_party_id,
        promoCodeId: r.promo_code_id,
        rewardValue: trimDecimalString(r.reward_value),
        currency: r.currency,
        rewardedOn: r.rewarded_on,
      })),
      hasMore: res.rows.length >= ENGAGE_WAKE_ROWS_MAX,
    });
  },
});

// ============================================================================
// AI Kill-Switch Gated Suggestion Sources (Dy message & Uy VIP campaign)
// ============================================================================

export interface ReferralMessageSuggestSource {
  partyId: string;
  referralCode: string | null;
  sharePath: string | null;
  voucherCode: string | null;
  voucherDiscountKind: CrmPromoDiscountKind | null;
  voucherDiscountValue: string | null;
  voucherExpiresAt: string | null;
  currency: string;
  totalSuccessfulReferrals: number;
  sellerName: string;
  localizationPack: 'vn' | 'global';
  aiBlocked: boolean;
}

export const referralSuggestMessageSource = defineQuery({
  name: 'crm.referral.suggest_message_source',
  input: zReferralMessageSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<ReferralMessageSuggestSource> => {
    const [summary, tenant, gateResult] = await Promise.all([
      loadReferralPartySummaryData(ctx, input.partyId),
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

    let targetVoucher = summary.earnedVouchers.find((v) => v.status === 'available') ?? null;
    if (input.conversionId) {
      const conv = await ctx.trx
        .selectFrom('ludy_crm.referral_conversion')
        .select('reward_promo_code_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.conversionId)
        .executeTakeFirst();
      if (conv?.reward_promo_code_id) {
        const matched = summary.earnedVouchers.find(
          (v) => v.promoCodeId === conv.reward_promo_code_id && v.status === 'available',
        );
        targetVoucher = matched ?? null;
      }
    }

    return {
      partyId: summary.canonicalPartyId,
      referralCode: summary.code,
      sharePath: summary.sharePath,
      voucherCode: targetVoucher?.code ?? null,
      voucherDiscountKind: targetVoucher?.discountKind ?? null,
      voucherDiscountValue: targetVoucher?.discountValue ?? null,
      voucherExpiresAt: targetVoucher?.expiresAt ?? null,
      currency: targetVoucher?.currency ?? summary.currency,
      totalSuccessfulReferrals: summary.totalSuccessfulReferrals,
      sellerName: tenant?.name?.trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export interface ReferralCampaignSuggestSource {
  audienceCount: number;
  loyaltyTiers: string[];
  tierLabels: string[];
  refereeDiscountKind: CrmPromoDiscountKind;
  refereeDiscountValue: string;
  referrerRewardKind: CrmPromoDiscountKind;
  referrerRewardValue: string;
  minOrderAmount: string;
  currency: string;
  shareBasePath: string | null;
  sellerName: string;
  localizationPack: 'vn' | 'global';
  aiBlocked: boolean;
}

export const referralSuggestCampaignSource = defineQuery({
  name: 'crm.referral.suggest_campaign_source',
  input: zReferralCampaignSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<ReferralCampaignSuggestSource> => {
    const [program, loyaltyConfig, tenant, gateResult] = await Promise.all([
      loadEffectiveReferralProgram(ctx),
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
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'email', 'social')))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);

    const nonBaseTiers = loyaltyConfig.tiers.length > 1 ? loyaltyConfig.tiers.slice(1) : loyaltyConfig.tiers;
    const selectedTierCodes =
      input.loyaltyTiers && input.loyaltyTiers.length > 0
        ? [...new Set(input.loyaltyTiers)]
        : nonBaseTiers.slice(-2).map((t) => t.code);

    const windowCutoff = new Date(Date.now() - ROLLING_WINDOW_DAYS * DAY_MS);
    const qualifyingExpr =
      loyaltyConfig.windowMode === 'rolling_12m'
        ? sql`COALESCE(oa.window_spend, 0::numeric(28,4))`
        : sql`COALESCE(oa.ltv_total, 0::numeric(28,4))`;
    const effectiveTierExpr = buildEffectiveTierSql(
      loyaltyConfig.tiers,
      qualifyingExpr,
      sql`mlt.code`,
      loyaltyConfig.currency,
    );

    const countRes = await sql<{ cnt: string }>`
      WITH order_agg AS (
        SELECT
          COALESCE(op.duplicate_of, op.id) AS party_id,
          COALESCE(pg_catalog.sum(so.total), 0)::numeric(28,4) AS ltv_total,
          COALESCE(
            pg_catalog.sum(so.total) FILTER (
              WHERE ${loyaltyConfig.windowMode === 'lifetime'} OR so.confirmed_at >= ${windowCutoff}::timestamptz
            ),
            0
          )::numeric(28,4) AS window_spend
        FROM ludy_crm.sales_order so
        JOIN ludy_kernel.party op
          ON op.org_id = so.org_id
         AND op.id = so.party_id
        WHERE so.org_id = ${ctx.orgId}::uuid
          AND so.status = 'confirmed'
          AND so.cancelled_at IS NULL
          AND so.currency = ${loyaltyConfig.currency}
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
       AND mlt.currency = ${loyaltyConfig.currency}
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND ${effectiveTierExpr} = ANY(${selectedTierCodes}::text[])
    `.execute(ctx.trx);

    const tierLabels = selectedTierCodes
      .map((code) => loyaltyConfig.tiers.find((t) => t.code === code)?.name ?? code)
      .slice(0, 5);

    return {
      audienceCount: Number(countRes.rows[0]?.cnt ?? '0'),
      loyaltyTiers: selectedTierCodes,
      tierLabels,
      refereeDiscountKind: program.refereeDiscountKind,
      refereeDiscountValue: program.refereeDiscountValue,
      referrerRewardKind: program.referrerRewardKind,
      referrerRewardValue: program.referrerRewardValue,
      minOrderAmount: program.minOrderAmount,
      currency: program.currency,
      shareBasePath: program.resolvedShareBasePath,
      sellerName: tenant?.name?.trim() || 'Shop',
      localizationPack: tenant?.localization_pack === 'global' ? 'global' : 'vn',
      aiBlocked: gateResult.rows[0]?.blocked === true,
    };
  },
});

export const referralCommands = [
  referralProgramSave,
  referralCodeEnsure,
  referralCodeSetStatus,
  referralAttributeParty,
];

export const referralQueries = [
  referralProgramGet,
  referralPartySummary,
  referralConversionsList,
  referralRoiSummary,
  crmMcpReferralStatus,
  crmWakeReferralRewards,
  referralSuggestMessageSource,
  referralSuggestCampaignSource,
];
