// SPDX-License-Identifier: AGPL-3.0-only
// Target Accounts, Contact Lifecycle Stage, and Monthly/Quarterly Sales Revenue Targets (#9551 Slice 2):
// - `crm.party_profile.get` (`ALL`) and `crm.party_profile.set` (`EDITORS`): CRM-local lifecycle stage
//   ('target' | 'lead' | 'prospect' | 'customer' | 'churned') and Target Account tier ('a' | 'b' | 'c' | null),
//   owner, and notes in `ludy_crm.party_profile` without altering `ludy_kernel.party`.
// - `crm.sales_target.progress` (`ALL`), `crm.sales_target.upsert` (`ADMINS`), `crm.sales_target.delete` (`ADMINS`):
//   monthly/quarterly org and member sales revenue targets in VND, tracked against actual won deals and open
//   pipeline using SQL NUMERIC aggregates and `@ludy/l10n-vn` `decimal.js` helpers (never JS floats for money).
import { sql } from 'kysely';
import {
  PARTY_PROFILE_NOTES_MAX,
  normalizePartyTags,
  vietnamToday,
  zPartyProfileGetInput,
  zPartyProfileSetInput,
  zSalesTargetDeleteInput,
  zSalesTargetProgressQuery,
  zSalesTargetUpsertInput,
  type PartyLifecycleStage,
  type PartyProfile,
  type SalesTarget,
  type SalesTargetAttainmentRow,
  type SalesTargetDeleted,
  type SalesTargetMemberOption,
  type SalesTargetPeriodKind,
  type SalesTargetProgress,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { triggerEmailSequencesForCrm } from './email-sequence-trigger.ts';
import { DEFAULT_CRM_CURRENCY, loadOrgBaseCurrency } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const MAX_TARGET_AMOUNT = money('9999999999999999.99');

interface PartyProfileRow {
  id: string;
  party_id: string;
  lifecycle_stage: PartyLifecycleStage;
  target_tier: TargetAccountTier | null;
  target_owner_user_id: string | null;
  target_notes: string | null;
  tags: string[];
  price_list_id: string | null;
  birth_month: number | null;
  birth_day: number | null;
  birth_year: number | null;
  archived_at: Date | string | null;
  updated_at: Date | string;
}

interface SalesTargetRow {
  id: string;
  period_kind: SalesTargetPeriodKind;
  period_start: string | Date;
  period_end: string | Date;
  scope_kind: 'org' | 'member';
  user_id: string | null;
  target_amount: string;
  currency: string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface DealRevenueAggRow {
  user_id: string | null;
  deal_count: number;
  amount: string;
}

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function dateString(value: Date | string): string {
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function formatMoney(raw: string): string {
  return money(raw).toFixed();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function parseYmd(raw: string): { year: number; month: number; day: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return { year, month, day };
}

/** Resolves and validates a canonical monthly or quarterly [periodStart, periodEnd] date range. */
export function resolveSalesTargetPeriod(
  periodKind: SalesTargetPeriodKind,
  rawStart?: string,
  now: Date = new Date(),
): { periodStart: string; periodEnd: string } {
  let year: number;
  let startMonth: number;
  if (rawStart === undefined) {
    const today = parseYmd(vietnamToday(now));
    if (!today) throw new Error('vietnamToday returned invalid date');
    year = today.year;
    startMonth = periodKind === 'month' ? today.month : Math.floor((today.month - 1) / 3) * 3 + 1;
  } else {
    const parsed = parseYmd(rawStart);
    if (!parsed || parsed.day !== 1) {
      throw new DomainError('SALES_TARGET_PERIOD_INVALID', 422, 'Ngày bắt đầu kỳ mục tiêu phải là ngày đầu tháng (YYYY-MM-01)');
    }
    if (periodKind === 'quarter' && ![1, 4, 7, 10].includes(parsed.month)) {
      throw new DomainError('SALES_TARGET_PERIOD_INVALID', 422, 'Ngày bắt đầu mục tiêu theo quý phải thuộc tháng 1, 4, 7 hoặc 10');
    }
    year = parsed.year;
    startMonth = parsed.month;
  }
  const endMonth = periodKind === 'month' ? startMonth : startMonth + 2;
  const lastDay = new Date(Date.UTC(year, endMonth, 0)).getUTCDate();
  return {
    periodStart: `${year}-${pad2(startMonth)}-01`,
    periodEnd: `${year}-${pad2(endMonth)}-${pad2(lastDay)}`,
  };
}

/** Converts a Vietnam local [periodStart, periodEnd] inclusive date range to an exact [from, toExclusive) timestamptz window. */
export function salesTargetUtcWindow(periodStart: string, periodEnd: string): { fromIso: string; toExclusiveIso: string } {
  const end = parseYmd(periodEnd);
  if (!end) throw new DomainError('SALES_TARGET_PERIOD_INVALID', 422, 'Ngày kết thúc kỳ mục tiêu không hợp lệ');
  const nextDay = new Date(Date.UTC(end.year, end.month - 1, end.day + 1));
  const nextYmd = `${nextDay.getUTCFullYear()}-${pad2(nextDay.getUTCMonth() + 1)}-${pad2(nextDay.getUTCDate())}`;
  return {
    fromIso: `${periodStart}T00:00:00+07:00`,
    toExclusiveIso: `${nextYmd}T00:00:00+07:00`,
  };
}

function validateTargetAmount(raw: string): string {
  const trimmed = raw.trim();
  const parsed = money(trimmed);
  if (!parsed.isFinite() || parsed.isNegative() || parsed.greaterThan(MAX_TARGET_AMOUNT)) {
    throw new DomainError('SALES_TARGET_AMOUNT_INVALID', 422, 'Mục tiêu doanh thu phải từ 0 trở lên và hợp lệ');
  }
  return parsed.toDecimalPlaces(2).toFixed(2);
}

function normalizeTargetNotes(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.replace(/\r\n?/g, '\n').trim();
  if (trimmed === '') return null;
  if (trimmed.length > PARTY_PROFILE_NOTES_MAX || [...trimmed].some((ch) => ch !== '\n' && ch !== '\t' && /\p{Cc}/u.test(ch))) {
    throw new DomainError('PARTY_PROFILE_NOTES_INVALID', 422, 'Ghi chú khách hàng mục tiêu không hợp lệ');
  }
  return trimmed;
}

function partyProfileView(row: PartyProfileRow): PartyProfile {
  return {
    id: row.id,
    partyId: row.party_id,
    lifecycleStage: row.lifecycle_stage,
    targetTier: row.target_tier,
    targetOwnerUserId: row.target_owner_user_id,
    targetNotes: row.target_notes,
    tags: row.tags ?? [],
    priceListId: row.price_list_id,
    birthMonth: row.birth_month ?? null,
    birthDay: row.birth_day ?? null,
    birthYear: row.birth_year ?? null,
    archivedAt: row.archived_at ? isoString(row.archived_at) : null,
    updatedAt: isoString(row.updated_at),
  };
}

function salesTargetView(row: SalesTargetRow): SalesTarget {
  return {
    id: row.id,
    periodKind: row.period_kind,
    periodStart: dateString(row.period_start),
    periodEnd: dateString(row.period_end),
    scopeKind: row.scope_kind,
    userId: row.user_id,
    targetAmount: formatMoney(row.target_amount),
    currency: row.currency,
    createdAt: isoString(row.created_at),
    updatedAt: isoString(row.updated_at),
  };
}

/** Computes remaining amount and attainment percentage strictly via decimal.js (never JS floats for money). */
export function computeTargetAttainment(
  targetAmountStr: string | null,
  actualWonStr: string,
): { remainingAmount: string | null; attainmentPct: string | null } {
  if (targetAmountStr === null) return { remainingAmount: null, attainmentPct: null };
  const target = money(targetAmountStr);
  const actual = money(actualWonStr);
  const remaining = actual.greaterThanOrEqualTo(target) ? money('0') : target.minus(actual);
  const attainmentPct = target.isZero() ? null : actual.times(100).div(target).toDecimalPlaces(1).toFixed(1);
  return {
    remainingAmount: remaining.toFixed(),
    attainmentPct,
  };
}

/** Pure calculator turning SQL target & deal aggregates into org + per-member attainment progress. */
export function computeSalesTargetProgress(params: {
  periodKind: SalesTargetPeriodKind;
  periodStart: string;
  periodEnd: string;
  currency?: string;
  otherCurrencyCount?: number;
  otherCurrencies?: readonly string[];
  targets: readonly SalesTarget[];
  wonByOwner: readonly DealRevenueAggRow[];
  openByOwner: readonly DealRevenueAggRow[];
  memberOptions: readonly SalesTargetMemberOption[];
}): SalesTargetProgress {
  const currency = params.currency ?? params.targets[0]?.currency ?? DEFAULT_CRM_CURRENCY;
  const memberNameById = new Map<string, string>();
  for (const m of params.memberOptions) memberNameById.set(m.userId, m.name);

  let orgWonCount = 0;
  let orgWonAmount: DecimalValue = money('0');
  const wonMap = new Map<string, { count: number; amount: DecimalValue }>();
  for (const row of params.wonByOwner) {
    const amt = money(row.amount);
    orgWonCount += row.deal_count;
    orgWonAmount = orgWonAmount.plus(amt);
    if (row.user_id !== null) {
      const prev = wonMap.get(row.user_id) ?? { count: 0, amount: money('0') };
      prev.count += row.deal_count;
      prev.amount = prev.amount.plus(amt);
      wonMap.set(row.user_id, prev);
    }
  }

  let orgOpenCount = 0;
  let orgOpenAmount: DecimalValue = money('0');
  const openMap = new Map<string, { count: number; amount: DecimalValue }>();
  for (const row of params.openByOwner) {
    const amt = money(row.amount);
    orgOpenCount += row.deal_count;
    orgOpenAmount = orgOpenAmount.plus(amt);
    if (row.user_id !== null) {
      const prev = openMap.get(row.user_id) ?? { count: 0, amount: money('0') };
      prev.count += row.deal_count;
      prev.amount = prev.amount.plus(amt);
      openMap.set(row.user_id, prev);
    }
  }

  const matchingTargets = params.targets.filter((t) => t.currency === currency);
  const orgTarget = matchingTargets.find((t) => t.scopeKind === 'org') ?? null;
  const orgTargetAmount = orgTarget ? formatMoney(orgTarget.targetAmount) : null;
  const orgActualStr = orgWonAmount.toFixed();
  const orgAttainment = computeTargetAttainment(orgTargetAmount, orgActualStr);
  const orgRow: SalesTargetAttainmentRow = {
    targetId: orgTarget?.id ?? null,
    scopeKind: 'org',
    userId: null,
    memberName: null,
    targetAmount: orgTargetAmount,
    actualWonAmount: orgActualStr,
    wonCount: orgWonCount,
    openPipelineAmount: orgOpenAmount.toFixed(),
    openCount: orgOpenCount,
    remainingAmount: orgAttainment.remainingAmount,
    attainmentPct: orgAttainment.attainmentPct,
    currency,
  };

  const memberTargets = matchingTargets.filter((t) => t.scopeKind === 'member' && t.userId !== null);
  const memberRows: SalesTargetAttainmentRow[] = memberTargets
    .map((target) => {
      const uid = target.userId!;
      const won = wonMap.get(uid) ?? { count: 0, amount: money('0') };
      const open = openMap.get(uid) ?? { count: 0, amount: money('0') };
      const targetAmount = formatMoney(target.targetAmount);
      const actualStr = won.amount.toFixed();
      const att = computeTargetAttainment(targetAmount, actualStr);
      return {
        targetId: target.id,
        scopeKind: 'member' as const,
        userId: uid,
        memberName: memberNameById.get(uid) ?? null,
        targetAmount,
        actualWonAmount: actualStr,
        wonCount: won.count,
        openPipelineAmount: open.amount.toFixed(),
        openCount: open.count,
        remainingAmount: att.remainingAmount,
        attainmentPct: att.attainmentPct,
        currency,
      };
    })
    .sort((a, b) => (a.memberName ?? '').localeCompare(b.memberName ?? '', 'vi') || (a.userId ?? '').localeCompare(b.userId ?? ''));

  return {
    periodKind: params.periodKind,
    periodStart: params.periodStart,
    periodEnd: params.periodEnd,
    currency,
    otherCurrencyCount: params.otherCurrencyCount ?? 0,
    otherCurrencies: params.otherCurrencies ? [...params.otherCurrencies] : [],
    org: orgRow,
    members: memberRows,
    memberOptions: [...params.memberOptions],
  };
}

async function resolveCanonicalPartyId(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  partyId: string,
  options?: { lock?: boolean },
): Promise<string> {
  const lockClause = options?.lock === true ? sql`FOR NO KEY UPDATE OF p` : sql``;
  const res = await sql<{ id: string }>`
    SELECT p.id
    FROM ludy_kernel.party src
    JOIN ludy_kernel.party p ON p.org_id = src.org_id AND p.id = coalesce(src.duplicate_of, src.id)
    WHERE src.org_id = ${ctx.orgId}::uuid
      AND src.id = ${partyId}::uuid
      AND src.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    LIMIT 1
    ${lockClause}
  `.execute(ctx.trx);
  const row = res.rows[0];
  if (!row) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');
  return row.id;
}

async function assertOrgMember(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string): Promise<void> {
  const res = await sql<{ user_id: string }>`
    SELECT m.user_id
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ${ctx.orgId}::uuid AND m.user_id = ${userId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  if (!res.rows[0]) {
    throw new DomainError('MEMBER_NOT_FOUND', 422, 'Nhân sự được chọn không thuộc tổ chức này');
  }
}

export const partyProfileGet = defineQuery({
  name: 'crm.party_profile.get',
  input: zPartyProfileGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<PartyProfile | null> => {
    const partyId = await resolveCanonicalPartyId(ctx, input.partyId);
    const [res, bdayRes] = await Promise.all([
      sql<PartyProfileRow>`
        SELECT pp.id, pp.party_id, pp.lifecycle_stage, pp.target_tier, pp.target_owner_user_id, pp.target_notes, pp.tags, pp.price_list_id, pp.birth_month, pp.birth_day, pp.birth_year, pp.archived_at, pp.updated_at
        FROM ludy_crm.party_profile pp
        WHERE pp.org_id = ${ctx.orgId}::uuid AND pp.party_id = ${partyId}::uuid
        LIMIT 1
      `.execute(ctx.trx),
      sql<PartyProfileRow>`
        SELECT pp.id, pp.party_id, pp.lifecycle_stage, pp.target_tier, pp.target_owner_user_id, pp.target_notes, pp.tags, pp.price_list_id, pp.birth_month, pp.birth_day, pp.birth_year, pp.archived_at, pp.updated_at
        FROM ludy_crm.party_profile pp
        JOIN ludy_kernel.party p0
          ON p0.org_id = pp.org_id
         AND p0.id = pp.party_id
        WHERE pp.org_id = ${ctx.orgId}::uuid
          AND COALESCE(p0.duplicate_of, p0.id) = ${partyId}::uuid
          AND pp.birth_month IS NOT NULL
          AND pp.birth_day IS NOT NULL
          AND pp.archived_at IS NULL
        ORDER BY (p0.duplicate_of IS NULL) DESC, pp.updated_at DESC
        LIMIT 1
      `.execute(ctx.trx),
    ]);
    const row = res.rows[0];
    const effBday = bdayRes.rows[0];
    if (row) {
      if (row.birth_month === null && effBday) {
        return partyProfileView({
          ...row,
          birth_month: effBday.birth_month,
          birth_day: effBday.birth_day,
          birth_year: effBday.birth_year,
        });
      }
      return partyProfileView(row);
    }
    if (effBday) {
      return partyProfileView({ ...effBday, party_id: partyId });
    }
    return null;
  },
});

export const partyProfileSet = defineCommand({
  name: 'crm.party_profile.set',
  input: zPartyProfileSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<PartyProfile> => {
    const actorUserId = userOf(ctx.actor);
    // Lock the canonical party row with FOR NO KEY UPDATE so concurrent crm.party_profile.set and crm.contact.bulk_update serialize before creating/reading party_profile (#11198).
    const partyId = await resolveCanonicalPartyId(ctx, input.partyId, { lock: true });
    const hasTier = input.targetTier !== undefined;
    const hasOwner = input.targetOwnerUserId !== undefined;
    const hasNotes = input.targetNotes !== undefined;
    const hasTags = input.tags !== undefined;
    const hasBirthday = input.birthMonth !== undefined || input.birthDay !== undefined || input.birthYear !== undefined;
    const targetTier: TargetAccountTier | null = hasTier ? (input.targetTier ?? null) : null;
    const targetOwnerUserId: string | null = hasOwner ? (input.targetOwnerUserId ?? null) : null;
    const targetNotes = hasNotes ? normalizeTargetNotes(input.targetNotes) : null;
    const birthMonth: number | null = hasBirthday ? (input.birthMonth ?? null) : null;
    const birthDay: number | null = hasBirthday ? (input.birthDay ?? null) : null;
    const birthYear: number | null = hasBirthday ? (input.birthYear ?? null) : null;
    if (birthMonth !== null || birthDay !== null || birthYear !== null) {
      const partyRow = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select('kind')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .executeTakeFirst();
      if (partyRow && partyRow.kind !== 'person') {
        throw new DomainError('VALIDATION', 422, 'Chỉ lưu ngày sinh cho liên hệ cá nhân');
      }
    }
    let normalizedTags: string[] = [];
    let existingTagKeys = new Set<string>();
    if (hasTags) {
      const parsed = normalizePartyTags(input.tags ?? []);
      if (parsed === null) {
        throw new DomainError('PARTY_TAG_INVALID', 422, 'Thẻ không hợp lệ (tối đa 50 ký tự, không chứa ký tự điều khiển)');
      }
      normalizedTags = parsed;
      const existingProfile = await sql<{ tags: string[] | null }>`
        SELECT pp.tags
        FROM ludy_crm.party_profile pp
        WHERE pp.org_id = ${ctx.orgId}::uuid AND pp.party_id = ${partyId}::uuid
        LIMIT 1
      `.execute(ctx.trx);
      existingTagKeys = new Set((existingProfile.rows[0]?.tags ?? []).map((t) => t.toLowerCase()));
    }
    if (targetOwnerUserId !== null) await assertOrgMember(ctx, targetOwnerUserId);

    const res = await sql<PartyProfileRow>`
      INSERT INTO ludy_crm.party_profile (
        org_id, party_id, lifecycle_stage, target_tier, target_owner_user_id, target_notes, tags, birth_month, birth_day, birth_year, updated_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${partyId}::uuid,
        ${input.lifecycleStage},
        ${targetTier},
        ${targetOwnerUserId}::uuid,
        ${targetNotes},
        ${normalizedTags}::text[],
        ${birthMonth}::smallint,
        ${birthDay}::smallint,
        ${birthYear}::smallint,
        ${actorUserId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id) DO UPDATE SET
        lifecycle_stage = EXCLUDED.lifecycle_stage,
        target_tier = CASE WHEN ${hasTier}::boolean THEN EXCLUDED.target_tier ELSE ludy_crm.party_profile.target_tier END,
        target_owner_user_id = CASE WHEN ${hasOwner}::boolean THEN EXCLUDED.target_owner_user_id ELSE ludy_crm.party_profile.target_owner_user_id END,
        target_notes = CASE WHEN ${hasNotes}::boolean THEN EXCLUDED.target_notes ELSE ludy_crm.party_profile.target_notes END,
        tags = CASE WHEN ${hasTags}::boolean THEN EXCLUDED.tags ELSE ludy_crm.party_profile.tags END,
        birth_month = CASE WHEN ${hasBirthday}::boolean THEN EXCLUDED.birth_month ELSE ludy_crm.party_profile.birth_month END,
        birth_day = CASE WHEN ${hasBirthday}::boolean THEN EXCLUDED.birth_day ELSE ludy_crm.party_profile.birth_day END,
        birth_year = CASE WHEN ${hasBirthday}::boolean THEN EXCLUDED.birth_year ELSE ludy_crm.party_profile.birth_year END,
        updated_by = EXCLUDED.updated_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id, party_id, lifecycle_stage, target_tier, target_owner_user_id, target_notes, tags, price_list_id, birth_month, birth_day, birth_year, archived_at, updated_at
    `.execute(ctx.trx);

    const saved = res.rows[0]!;
    if (hasBirthday) {
      // Clear stale birthday values on merged duplicate profiles so clearing or changing the keeper's
      // birthday never resurrects an older duplicate's birthday in lifecycle queries or profile reads.
      await sql`
        UPDATE ludy_crm.party_profile pp
        SET birth_month = NULL,
            birth_day = NULL,
            birth_year = NULL,
            updated_by = ${actorUserId}::uuid,
            updated_at = ${ctx.now}
        FROM ludy_kernel.party p0
        WHERE pp.org_id = ${ctx.orgId}::uuid
          AND p0.org_id = pp.org_id
          AND p0.id = pp.party_id
          AND p0.duplicate_of = ${partyId}::uuid
          AND (pp.birth_month IS NOT NULL OR pp.birth_day IS NOT NULL OR pp.birth_year IS NOT NULL)
      `.execute(ctx.trx);
    }
    if (hasTags) {
      const addedTags = normalizedTags.filter((t) => !existingTagKeys.has(t.toLowerCase()));
      if (addedTags.length > 0) {
        await triggerEmailSequencesForCrm(ctx, {
          triggerKind: 'tag_added',
          partyIds: [partyId],
          tags: addedTags,
        });
      }
    }
    ctx.audit({ profileId: saved.id, partyId, lifecycleStage: saved.lifecycle_stage, targetTier: saved.target_tier });
    return partyProfileView(saved);
  },
});

async function lockSalesTargets(ctx: CommandContext): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${'crm.sales_target:' + ctx.orgId}, 0))`.execute(ctx.trx);
}

export const salesTargetUpsert = defineCommand({
  name: 'crm.sales_target.upsert',
  input: zSalesTargetUpsertInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<SalesTarget> => {
    const actorUserId = userOf(ctx.actor);
    const { periodStart, periodEnd } = resolveSalesTargetPeriod(input.periodKind, input.periodStart, ctx.now);
    const targetAmount = validateTargetAmount(input.targetAmount);
    const userId = input.scopeKind === 'member' ? (input.userId ?? null) : null;
    if (input.scopeKind === 'member') {
      if (userId === null) throw new DomainError('MEMBER_REQUIRED', 422, 'Cần chọn nhân sự cho mục tiêu cá nhân');
      await assertOrgMember(ctx, userId);
    }

    await lockSalesTargets(ctx);

    const existing = await sql<{ id: string }>`
      SELECT t.id
      FROM ludy_crm.sales_target t
      WHERE t.org_id = ${ctx.orgId}::uuid
        AND t.period_kind = ${input.periodKind}
        AND t.period_start = ${periodStart}::date
        AND t.scope_kind = ${input.scopeKind}
        AND (${userId}::uuid IS NULL AND t.user_id IS NULL OR t.user_id = ${userId}::uuid)
      LIMIT 1
      FOR UPDATE
    `.execute(ctx.trx);

    const baseCurrency = await loadOrgBaseCurrency(ctx);
    let saved: SalesTargetRow;
    if (existing.rows[0]) {
      const updated = await ctx.trx
        .updateTable('ludy_crm.sales_target')
        .set({
          target_amount: targetAmount,
          currency: baseCurrency,
          updated_by_user_id: actorUserId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.rows[0].id)
        .returning(['id', 'period_kind', 'period_start', 'period_end', 'scope_kind', 'user_id', 'target_amount', 'currency', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
      saved = updated as SalesTargetRow;
    } else {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.sales_target')
        .values({
          org_id: ctx.orgId,
          period_kind: input.periodKind,
          period_start: periodStart,
          period_end: periodEnd,
          scope_kind: input.scopeKind,
          user_id: userId,
          target_amount: targetAmount,
          currency: baseCurrency,
          created_by_user_id: actorUserId,
          updated_by_user_id: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'period_kind', 'period_start', 'period_end', 'scope_kind', 'user_id', 'target_amount', 'currency', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
      saved = inserted as SalesTargetRow;
    }

    ctx.audit({ targetId: saved.id, periodKind: input.periodKind, periodStart, scopeKind: input.scopeKind, userId });
    return salesTargetView(saved);
  },
});

export const salesTargetDelete = defineCommand({
  name: 'crm.sales_target.delete',
  input: zSalesTargetDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.sales_target', id: input.targetId }),
  handler: async (ctx, input): Promise<SalesTargetDeleted> => {
    userOf(ctx.actor);
    const deleted = await ctx.trx
      .deleteFrom('ludy_crm.sales_target')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.targetId)
      .returning(['id'])
      .executeTakeFirst();
    if (!deleted) throw new DomainError('SALES_TARGET_NOT_FOUND', 404, 'Không tìm thấy mục tiêu doanh thu này');
    ctx.audit({ targetId: deleted.id });
    return { targetId: deleted.id, deleted: true };
  },
});

export const salesTargetProgress = defineQuery({
  name: 'crm.sales_target.progress',
  input: zSalesTargetProgressQuery,
  access: ALL,
  handler: async (ctx, input): Promise<SalesTargetProgress> => {
    const periodKind: SalesTargetPeriodKind = input.periodKind ?? 'month';
    const now = new Date();
    const { periodStart, periodEnd } = resolveSalesTargetPeriod(periodKind, input.periodStart, now);
    const { fromIso, toExclusiveIso } = salesTargetUtcWindow(periodStart, periodEnd);
    const todayVn = vietnamToday(now);
    const includeUndatedOpen = periodStart <= todayVn && todayVn <= periodEnd;
    const baseCurrency = await loadOrgBaseCurrency(ctx);

    const [targetsRes, dealsAggRes, membersRes] = await Promise.all([
      sql<SalesTargetRow>`
        SELECT t.id, t.period_kind, t.period_start::text AS period_start, t.period_end::text AS period_end,
               t.scope_kind, t.user_id, t.target_amount::text AS target_amount, t.currency, t.created_at, t.updated_at
        FROM ludy_crm.sales_target t
        WHERE t.org_id = ${ctx.orgId}::uuid
          AND t.period_kind = ${periodKind}
          AND t.period_start = ${periodStart}::date
          AND t.currency = ${baseCurrency}
        ORDER BY t.scope_kind ASC, t.created_at ASC, t.id ASC
      `.execute(ctx.trx),
      // Single MVCC snapshot aggregating won deals and open pipeline together so a concurrent move never double-counts or drops a deal.
      // Undated open deals (expected_close IS NULL) count only in the period containing today so past/future periods are not inflated.
      // Sums are strictly scoped to the org's base_currency; deals in other currencies in this period are counted separately (#11193).
      sql<{
        user_id: string | null;
        won_count: number;
        won_amount: string;
        open_count: number;
        open_amount: string;
        other_currency_count: number;
        other_currencies: string[] | null;
      }>`
        SELECT d.owner_user_id AS user_id,
               pg_catalog.count(*) FILTER (
                 WHERE d.currency = ${baseCurrency}
                   AND s.kind = 'won'
                   AND d.closed_at IS NOT NULL
                   AND d.closed_at >= ${fromIso}::timestamptz
                   AND d.closed_at < ${toExclusiveIso}::timestamptz
               )::int AS won_count,
               coalesce(pg_catalog.sum(d.amount) FILTER (
                 WHERE d.currency = ${baseCurrency}
                   AND s.kind = 'won'
                   AND d.closed_at IS NOT NULL
                   AND d.closed_at >= ${fromIso}::timestamptz
                   AND d.closed_at < ${toExclusiveIso}::timestamptz
               ), 0)::text AS won_amount,
               pg_catalog.count(*) FILTER (
                 WHERE d.currency = ${baseCurrency}
                   AND s.kind = 'open'
                   AND ((${includeUndatedOpen} AND d.expected_close IS NULL) OR (d.expected_close >= ${periodStart}::date AND d.expected_close <= ${periodEnd}::date))
               )::int AS open_count,
               coalesce(pg_catalog.sum(d.amount) FILTER (
                 WHERE d.currency = ${baseCurrency}
                   AND s.kind = 'open'
                   AND ((${includeUndatedOpen} AND d.expected_close IS NULL) OR (d.expected_close >= ${periodStart}::date AND d.expected_close <= ${periodEnd}::date))
               ), 0)::text AS open_amount,
               pg_catalog.count(*) FILTER (
                 WHERE d.currency <> ${baseCurrency}
                   AND (
                     (s.kind = 'won' AND d.closed_at IS NOT NULL AND d.closed_at >= ${fromIso}::timestamptz AND d.closed_at < ${toExclusiveIso}::timestamptz)
                     OR (s.kind = 'open' AND ((${includeUndatedOpen} AND d.expected_close IS NULL) OR (d.expected_close >= ${periodStart}::date AND d.expected_close <= ${periodEnd}::date)))
                   )
               )::int AS other_currency_count,
               pg_catalog.array_remove(pg_catalog.array_agg(DISTINCT CASE
                 WHEN d.currency <> ${baseCurrency}
                   AND (
                     (s.kind = 'won' AND d.closed_at IS NOT NULL AND d.closed_at >= ${fromIso}::timestamptz AND d.closed_at < ${toExclusiveIso}::timestamptz)
                     OR (s.kind = 'open' AND ((${includeUndatedOpen} AND d.expected_close IS NULL) OR (d.expected_close >= ${periodStart}::date AND d.expected_close <= ${periodEnd}::date)))
                   )
                 THEN d.currency
               END), NULL) AS other_currencies
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND s.kind IN ('won', 'open')
        GROUP BY d.owner_user_id
      `.execute(ctx.trx),
      sql<{ user_id: string; role: MemberRole }>`
        SELECT m.user_id, m.role
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = ${ctx.orgId}::uuid
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, m.user_id ASC
        LIMIT 500
      `.execute(ctx.trx),
    ]);

    const wonByOwner: DealRevenueAggRow[] = dealsAggRes.rows
      .filter((r) => r.won_count > 0)
      .map((r) => ({ user_id: r.user_id, deal_count: r.won_count, amount: r.won_amount }));
    const openByOwner: DealRevenueAggRow[] = dealsAggRes.rows
      .filter((r) => r.open_count > 0)
      .map((r) => ({ user_id: r.user_id, deal_count: r.open_count, amount: r.open_amount }));
    let otherCurrencyCount = 0;
    const otherCurrencySet = new Set<string>();
    for (const r of dealsAggRes.rows) {
      otherCurrencyCount += r.other_currency_count;
      if (r.other_currencies) {
        for (const cur of r.other_currencies) otherCurrencySet.add(cur);
      }
    }

    const memberIds = membersRes.rows.map((m) => m.user_id);
    const profilesById = new Map<string, string>();
    if (memberIds.length > 0) {
      const profilesRes = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
        SELECT user_id, email, display_name
        FROM ludy_kernel.member_profiles(${memberIds}::uuid[])
      `.execute(ctx.trx);
      for (const p of profilesRes.rows) {
        const label = p.display_name?.trim() || p.email?.trim() || p.user_id.slice(0, 8);
        profilesById.set(p.user_id, label);
      }
    }

    const memberOptions: SalesTargetMemberOption[] = membersRes.rows.map((m) => ({
      userId: m.user_id,
      name: profilesById.get(m.user_id) ?? m.user_id.slice(0, 8),
      role: m.role,
    }));

    return computeSalesTargetProgress({
      periodKind,
      periodStart,
      periodEnd,
      currency: baseCurrency,
      otherCurrencyCount,
      otherCurrencies: [...otherCurrencySet].sort(),
      targets: targetsRes.rows.map(salesTargetView),
      wonByOwner,
      openByOwner,
      memberOptions,
    });
  },
});

export const targetCommands = [partyProfileSet, salesTargetUpsert, salesTargetDelete];
export const targetQueries = [partyProfileGet, salesTargetProgress];
