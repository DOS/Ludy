// SPDX-License-Identifier: AGPL-3.0-only
// Customer Birthday Perks and Product Consumable Reorder Cadence (#12846, Wave I2):
//   - Deterministic, zero-AI due-window queries for upcoming customer birthdays (upcoming 7 days or
//     current Vietnam calendar month, leap-day safe) and overdue consumable product reorders
//     (last confirmed paid Sales Order + quote_preset.reorder_cycle_days elapsed within 60-day lookback,
//     excluding opted-out, suppressed, PDPL-erased, archived, snoozed, and already-reordered contacts).
//   - 1-click human commands through Runtime.execute():
//       * crm.lifecycle.issue_voucher (R1 internal): mints a single-use party-locked Wave F1 promo_code
//         using decimal.js (@ludy/l10n-vn) and records ludy_crm.lifecycle_reminder dedupe.
//       * crm.lifecycle.enroll_sequence (R1 internal): enrolls the canonical contact into an active
//         R2-approved Email sequence via email.sequence.enroll and records dedupe.
//       * crm.lifecycle.snooze (R1 internal): snoozes the due item for 7/14/30 days.
//       * crm.lifecycle.send_reminder (R2 external): queues one grounded 1-to-1 birthday perk or
//         consumable reorder email with optional single-use voucher and /p/<slug> checkout link after
//         fail-closed suppression + consent re-checks; wrapped by crm.lifecycle.send_reminder_approved.
//   - Zero-PII wake/MCP reads (`crm.wake.lifecycle_due`, `crm.mcp.lifecycle_due`) and Email segment
//     bridge (`crm.segment.lifecycle_parties`) plus AI source reads for metered Dy/Uy helpers.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  createMailMessage,
  isSuppressed,
  mailAddressHash,
  notUnsubscribedEmailSql,
} from '@ludy/kernel';
import {
  BIRTHDAY_LOOKAHEAD_DAYS,
  ENGAGE_WAKE_PAGES_MAX,
  ENGAGE_WAKE_ROWS_MAX,
  LIFECYCLE_DEFAULT_VOUCHER_VALIDITY_DAYS,
  LIFECYCLE_LIST_LIMIT_MAX,
  REORDER_LOOKBACK_DAYS,
  vietnamToday,
  zCrmSegmentLifecyclePartiesInput,
  zCrmSegmentLifecyclePartiesResult,
  zEngageWakeLifecycleDue,
  zId,
  zLifecycleDueListInput,
  zLifecycleDueListResult,
  zLifecycleEnrollSequenceInput,
  zLifecycleEnrollSequenceResult,
  zLifecycleIssueVoucherInput,
  zLifecycleIssueVoucherResult,
  zLifecycleSendReminderInput,
  zLifecycleSendReminderResult,
  zLifecycleSnoozeInput,
  zLifecycleSnoozeResult,
  zMcpLifecycleDueQueryInput,
  zMcpLifecycleDueResult,
  type CrmSegmentLifecyclePartiesResult,
  type EngageWakeLifecycleDue,
  type LifecycleActionKind,
  type LifecycleBirthdayWindow,
  type LifecycleCheckoutOption,
  type LifecycleDueItem,
  type LifecycleDueListResult,
  type LifecycleEnrollSequenceResult,
  type LifecycleIssueVoucherResult,
  type LifecycleReminderKind,
  type LifecycleSendReminderResult,
  type LifecycleSnoozeResult,
  type McpLifecycleDueResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { loadOrgBaseCurrency } from './org-currency.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const LIFECYCLE_REMINDER_MAIL_TEMPLATE = 'crm.lifecycle_reminder';
export const LIFECYCLE_REMINDER_MAIL_SOURCE = 'crm.lifecycle.send_reminder';

type DbReader = Pick<QueryContext, 'trx' | 'orgId' | 'installed'>;

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ trợ lý doanh nghiệp được cấp quyền mới gọi được lệnh này');
  }
}

function buildPublicCheckoutUrl(slug: string): { path: string; url: string | null } {
  const path = `/p/${slug}`;
  const candidates = [process.env.APP_URL?.trim(), process.env.PUBLIC_URL?.trim()];
  for (const rawBase of candidates) {
    if (!rawBase) continue;
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return { path, url: `${parsed.origin}${path}` };
      }
    } catch {
      // Try next configured base URL.
    }
  }
  return { path, url: null };
}

function iso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : new Date(v).toISOString();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function effectiveBirthdayInYear(year: number, month: number, day: number): string {
  const clampedDay = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  return `${year}-${pad2(month)}-${pad2(clampedDay)}`;
}

function addDaysYmd(ymd: string, days: number): string {
  const ms = Date.parse(`${ymd}T00:00:00Z`) + days * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

function randomCodeSuffix(len: number): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return out;
}

async function allocateLifecyclePromoCode(ctx: CommandContext, prefix: string): Promise<string> {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = `${prefix}${randomCodeSuffix(6)}`;
    const existing = await ctx.trx
      .selectFrom('ludy_crm.promo_code')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('code', '=', candidate)
      .executeTakeFirst();
    if (!existing) return candidate;
  }
  throw new DomainError('PROMO_CODE_ALLOCATION_FAILED', 503, 'Không tạo được mã ưu đãi duy nhất, vui lòng thử lại');
}

async function resolveCanonicalPartyForWrite(
  ctx: CommandContext,
  partyId: string,
): Promise<{ canonicalId: string; name: string; email: string | null; phone: string | null }> {
  const src = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!src) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  const canonicalId = src.duplicate_of ?? src.id;
  const canonical = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'email', 'phone', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', canonicalId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!canonical || canonical.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Khách hàng này không còn tồn tại hoặc đã bị xóa dữ liệu cá nhân');
  }
  return {
    canonicalId: canonical.id,
    name: canonical.name,
    email: canonical.email,
    phone: canonical.phone,
  };
}

async function isEmailUnsubscribed(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  email: string,
  canonicalPartyId: string,
): Promise<boolean> {
  if (!ctx.installed('email')) return false;
  const normalized = email.trim().toLowerCase();
  const res = await sql<{ hit: number }>`
    SELECT 1 AS hit
    FROM ludy_email.subscription s
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = s.org_id
     AND cp.id = s.contact_point_id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
    JOIN ludy_kernel.party p
      ON p.org_id = cp.org_id
     AND p.id = cp.party_id
    WHERE s.org_id = ${ctx.orgId}::uuid
      AND s.status = 'unsubscribed'
      AND (
        pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = ${normalized}
        OR COALESCE(p.duplicate_of, p.id) = ${canonicalPartyId}::uuid
      )
    LIMIT 1
  `.execute(ctx.trx);
  return res.rows.length > 0;
}

function subscribedEmailMarketingSql(
  ctx: Pick<QueryContext, 'orgId' | 'installed'>,
  canonicalPartyCol: ReturnType<typeof sql.raw>,
): ReturnType<typeof sql> {
  if (!ctx.installed('email')) return sql`AND false`;
  return sql`
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.party pm_opt
      JOIN ludy_kernel.contact_point cp_opt
        ON cp_opt.org_id = ${ctx.orgId}::uuid
       AND cp_opt.party_id = pm_opt.id
       AND cp_opt.kind = 'email'
       AND cp_opt.erased_at IS NULL
       AND cp_opt.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp_opt.value_norm) <> ''
      JOIN ludy_email.subscription sub_opt
        ON sub_opt.org_id = cp_opt.org_id
       AND sub_opt.contact_point_id = cp_opt.id
       AND sub_opt.status = 'subscribed'
      JOIN ludy_email.topic tp_opt
        ON tp_opt.org_id = sub_opt.org_id
       AND tp_opt.id = sub_opt.topic_id
       AND tp_opt.archived_at IS NULL
      WHERE pm_opt.org_id = ${ctx.orgId}::uuid
        AND pm_opt.erased_at IS NULL
        AND COALESCE(pm_opt.duplicate_of, pm_opt.id) = ${canonicalPartyCol}
    )
  `;
}

async function resolveSubscribedMarketingTarget(
  ctx: CommandContext,
  canonicalPartyId: string,
  preferredEmail: string | null,
  pinnedContactPointId: string | null = null,
): Promise<{ contactPointId: string; topicId: string; email: string } | null> {
  if (!ctx.installed('email')) return null;
  if (ctx.appEnabled && !(await ctx.appEnabled('email'))) return null;
  const preferredNorm = preferredEmail?.trim().toLowerCase() || null;
  const res = await sql<{
    contact_point_id: string;
    topic_id: string;
    email: string;
  }>`
    SELECT
      cp.id AS contact_point_id,
      s.topic_id,
      cp.value_norm AS email
    FROM ludy_kernel.party p
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = p.org_id
     AND cp.party_id = p.id
     AND cp.kind = 'email'
     AND cp.erased_at IS NULL
     AND cp.value_norm IS NOT NULL
     AND pg_catalog.btrim(cp.value_norm) <> ''
    JOIN ludy_email.subscription s
      ON s.org_id = cp.org_id
     AND s.contact_point_id = cp.id
     AND s.status = 'subscribed'
    JOIN ludy_email.topic tp
      ON tp.org_id = s.org_id
     AND tp.id = s.topic_id
     AND tp.archived_at IS NULL
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.erased_at IS NULL
      AND COALESCE(p.duplicate_of, p.id) = ${canonicalPartyId}::uuid
      AND (${pinnedContactPointId}::uuid IS NULL OR cp.id = ${pinnedContactPointId}::uuid)
    ORDER BY
      (${preferredNorm !== null}::boolean AND pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = ${preferredNorm}) DESC,
      (p.duplicate_of IS NULL) DESC,
      tp.is_default DESC,
      s.updated_at DESC,
      cp.id ASC
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  if (!row) return null;
  return {
    contactPointId: row.contact_point_id,
    topicId: row.topic_id,
    email: row.email.trim(),
  };
}

interface SocialLandingPageListRow {
  slug: string;
  title: string;
  status: string;
  catalogEnabled?: boolean;
  publishedAt?: string | null;
  createdAt?: string;
}

async function loadPublishedCheckoutSlugs(
  ctx: Pick<QueryContext, 'actor' | 'installed' | 'appEnabled' | 'query'>,
  max = 20,
): Promise<LifecycleCheckoutOption[]> {
  if (!ctx.installed('social')) return [];
  if (ctx.appEnabled && !(await ctx.appEnabled('social'))) return [];
  if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) return [];
  try {
    const res = await ctx.query<{ pages: SocialLandingPageListRow[] }>('social.landing_page.list', {});
    if (res.status !== 'ok') return [];
    return res.value.pages
      .filter((p) => p.status === 'published' && /^[a-z0-9][a-z0-9-]{0,119}$/.test(p.slug))
      .sort((a, b) => {
        const aCat = a.catalogEnabled ? 1 : 0;
        const bCat = b.catalogEnabled ? 1 : 0;
        if (bCat !== aCat) return bCat - aCat;
        const aPub = a.publishedAt ? Date.parse(a.publishedAt) : 0;
        const bPub = b.publishedAt ? Date.parse(b.publishedAt) : 0;
        return bPub - aPub;
      })
      .slice(0, max)
      .map((p) => ({ slug: p.slug, title: p.title || p.slug }));
  } catch {
    return [];
  }
}

async function verifyPublishedCheckoutSlug(
  ctx: Pick<QueryContext, 'actor' | 'installed' | 'appEnabled' | 'query'>,
  slug: string,
): Promise<string> {
  const published = await loadPublishedCheckoutSlugs(ctx, 500);
  if (!published.some((p) => p.slug === slug)) {
    throw new DomainError(
      'CHECKOUT_SLUG_NOT_FOUND',
      422,
      'Trang đặt hàng công khai không tồn tại hoặc chưa được xuất bản trong tổ chức này',
    );
  }
  return slug;
}

function mailSuppressionSql(orgId: string, includeMailSuppression: boolean, partyAlias: string) {
  if (!includeMailSuppression) return sql``;
  const col = sql.raw(partyAlias);
  return sql`
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.party pm
      JOIN ludy_kernel.mail_suppression ms
        ON ms.org_id = ${orgId}::uuid
       AND ms.lifted_at IS NULL
       AND ms.scope IN ('all', 'marketing')
       AND pm.email IS NOT NULL
       AND pg_catalog.btrim(pm.email) <> ''
       AND ms.to_hash = ludy_kernel.mail_address_hash(pm.email)
      WHERE pm.org_id = ${orgId}::uuid
        AND COALESCE(pm.duplicate_of, pm.id) = ${col}
    )
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.party pm
      JOIN ludy_kernel.contact_point cp
        ON cp.org_id = ${orgId}::uuid
       AND cp.party_id = pm.id
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND cp.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp.value_norm) <> ''
      JOIN ludy_kernel.mail_suppression ms
        ON ms.org_id = ${orgId}::uuid
       AND ms.lifted_at IS NULL
       AND ms.scope IN ('all', 'marketing')
       AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
      WHERE pm.org_id = ${orgId}::uuid
        AND COALESCE(pm.duplicate_of, pm.id) = ${col}
    )
  `;
}

interface RawBirthdayRow {
  party_id: string;
  contact_point_id: string;
  party_name: string;
  email: string;
  phone: string | null;
  birth_month: number;
  birth_day: number;
  birth_year: number | null;
  cycle_key: string;
  due_on: string;
  days_delta: number;
  existing_action: LifecycleActionKind | null;
  existing_promo_code_id: string | null;
  existing_promo_code: string | null;
  existing_snoozed_until: Date | string | null;
  total_count: number;
}

const LIFECYCLE_QUERY_MAX_LIMIT = 5100;

async function queryDueBirthdaysPage(
  ctx: DbReader,
  opts: {
    now?: Date;
    window?: LifecycleBirthdayWindow;
    includeMailSuppression?: boolean;
    includeActed?: boolean;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ items: LifecycleDueItem[]; total: number }> {
  if (!ctx.installed('email')) return { items: [], total: 0 };
  const now = opts.now ?? new Date();
  const todayVn = vietnamToday(now);
  const window: LifecycleBirthdayWindow = opts.window ?? 'upcoming_7d';
  const includeMailSuppression = opts.includeMailSuppression !== false;
  const includeActed = opts.includeActed === true;
  const limit = Math.min(Math.max(1, opts.limit ?? LIFECYCLE_LIST_LIMIT_MAX), LIFECYCLE_QUERY_MAX_LIMIT);
  const offset = Math.max(0, Math.min(5000, opts.offset ?? 0));

  const todayYear = Number(todayVn.slice(0, 4));
  const todayMonth = Number(todayVn.slice(5, 7));
  const lastDayOfMonth = new Date(Date.UTC(todayYear, todayMonth, 0)).getUTCDate();
  const endYmd =
    window === 'this_month'
      ? `${todayYear}-${pad2(todayMonth)}-${pad2(lastDayOfMonth)}`
      : addDaysYmd(todayVn, BIRTHDAY_LOOKAHEAD_DAYS);
  const endYear = Number(endYmd.slice(0, 4));
  const endMonth = Number(endYmd.slice(5, 7));
  const targetMonths = todayMonth === endMonth ? [todayMonth] : [todayMonth, endMonth];
  const isUpcoming7d = window === 'upcoming_7d';

  const { rows } = await sql<RawBirthdayRow>`
    WITH preferred_profiles AS (
      SELECT DISTINCT ON (COALESCE(p0.duplicate_of, p0.id))
        COALESCE(p0.duplicate_of, p0.id) AS party_id,
        p.name AS party_name,
        p.email,
        p.phone,
        pp.birth_month,
        pp.birth_day,
        pp.birth_year
      FROM ludy_crm.party_profile pp
      JOIN ludy_kernel.party p0
        ON p0.org_id = pp.org_id
       AND p0.id = pp.party_id
      JOIN ludy_kernel.party p
        ON p.org_id = p0.org_id
       AND p.id = COALESCE(p0.duplicate_of, p0.id)
      LEFT JOIN ludy_crm.party_profile kp
        ON kp.org_id = p.org_id
       AND kp.party_id = p.id
      WHERE pp.org_id = ${ctx.orgId}::uuid
        AND pp.birth_month IS NOT NULL
        AND pp.birth_day IS NOT NULL
        AND pp.archived_at IS NULL
        AND kp.archived_at IS NULL
        AND p.erased_at IS NULL
        AND p.kind = 'person'
      ORDER BY COALESCE(p0.duplicate_of, p0.id), (p0.duplicate_of IS NULL) DESC, pp.updated_at DESC
    ),
    candidates AS (
      SELECT *
      FROM preferred_profiles
      WHERE birth_month = ANY(${targetMonths}::smallint[])
    ),
    with_dates AS (
      SELECT
        c.*,
        CASE WHEN c.birth_month < ${todayMonth}::int THEN ${endYear}::int ELSE ${todayYear}::int END AS target_year
      FROM candidates c
    ),
    resolved AS (
      SELECT
        wd.*,
        wd.target_year::text AS cycle_key,
        pg_catalog.make_date(
          wd.target_year,
          wd.birth_month::int,
          CASE
            WHEN wd.birth_month = 2 AND wd.birth_day = 29
                 AND NOT ((wd.target_year % 4 = 0 AND wd.target_year % 100 <> 0) OR (wd.target_year % 400 = 0))
            THEN 28
            ELSE wd.birth_day::int
          END
        ) AS due_on
      FROM with_dates wd
    ),
    in_window AS (
      SELECT r.*
      FROM resolved r
      WHERE (
        (${isUpcoming7d}::boolean AND r.due_on >= ${todayVn}::date AND r.due_on <= ${endYmd}::date)
        OR (NOT ${isUpcoming7d}::boolean AND r.birth_month = ${todayMonth}::int)
      )
    ),
    party_members AS (
      SELECT DISTINCT
        iw.party_id AS canonical_party_id,
        pm.id AS member_party_id,
        pm.email AS member_email
      FROM in_window iw
      JOIN ludy_kernel.party pm
        ON pm.org_id = ${ctx.orgId}::uuid
       AND pm.erased_at IS NULL
       AND (
         COALESCE(pm.duplicate_of, pm.id) = iw.party_id
         OR pm.company_id = iw.party_id
       )
    )
    SELECT
      iw.party_id,
      sub_cp.contact_point_id,
      iw.party_name,
      sub_cp.email,
      iw.phone,
      iw.birth_month,
      iw.birth_day,
      iw.birth_year,
      iw.cycle_key,
      iw.due_on::text AS due_on,
      (iw.due_on - ${todayVn}::date)::int AS days_delta,
      lr.action_kind AS existing_action,
      pc_lat.id AS existing_promo_code_id,
      pc_lat.code AS existing_promo_code,
      lr.snoozed_until AS existing_snoozed_until,
      COUNT(*) OVER ()::int AS total_count
    FROM in_window iw
    JOIN LATERAL (
      SELECT
        cp_opt.id AS contact_point_id,
        pg_catalog.btrim(cp_opt.value_norm) AS email
      FROM ludy_kernel.party pm_opt
      JOIN ludy_kernel.contact_point cp_opt
        ON cp_opt.org_id = ${ctx.orgId}::uuid
       AND cp_opt.party_id = pm_opt.id
       AND cp_opt.kind = 'email'
       AND cp_opt.erased_at IS NULL
       AND cp_opt.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp_opt.value_norm) <> ''
      JOIN ludy_email.subscription sub_opt
        ON sub_opt.org_id = cp_opt.org_id
       AND sub_opt.contact_point_id = cp_opt.id
       AND sub_opt.status = 'subscribed'
      JOIN ludy_email.topic tp_opt
        ON tp_opt.org_id = sub_opt.org_id
       AND tp_opt.id = sub_opt.topic_id
       AND tp_opt.archived_at IS NULL
      WHERE pm_opt.org_id = ${ctx.orgId}::uuid
        AND pm_opt.erased_at IS NULL
        AND COALESCE(pm_opt.duplicate_of, pm_opt.id) = iw.party_id
      ORDER BY
        (iw.email IS NOT NULL AND pg_catalog.btrim(iw.email) <> '' AND pg_catalog.lower(pg_catalog.btrim(cp_opt.value_norm)) = pg_catalog.lower(pg_catalog.btrim(iw.email))) DESC,
        (pm_opt.duplicate_of IS NULL) DESC,
        tp_opt.is_default DESC,
        sub_opt.updated_at DESC,
        cp_opt.id ASC
      LIMIT 1
    ) sub_cp ON true
    LEFT JOIN LATERAL (
      SELECT lr.id, lr.action_kind, lr.snoozed_until
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lrp
        ON lrp.org_id = lr.org_id
       AND lrp.id = lr.party_id
      WHERE lr.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrp.duplicate_of, lrp.id) = iw.party_id
        AND lr.kind = 'birthday'
        AND lr.cycle_key = iw.cycle_key
      ORDER BY
        (lr.action_kind = 'message_sent') DESC,
        (lr.action_kind = 'sequence_enrolled') DESC,
        lr.updated_at DESC
      LIMIT 1
    ) lr ON true
    LEFT JOIN LATERAL (
      SELECT pc.id, pc.code
      FROM ludy_crm.lifecycle_reminder lrv
      JOIN ludy_kernel.party lrpv
        ON lrpv.org_id = lrv.org_id
       AND lrpv.id = lrv.party_id
      JOIN ludy_crm.promo_code pc
        ON pc.org_id = lrv.org_id
       AND pc.id = lrv.promo_code_id
      JOIN ludy_kernel.party rp
        ON rp.org_id = pc.org_id
       AND rp.id = pc.restricted_party_id
      WHERE lrv.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrpv.duplicate_of, lrpv.id) = iw.party_id
        AND lrv.kind = 'birthday'
        AND lrv.cycle_key = iw.cycle_key
        AND pc.restricted_party_id IS NOT NULL
        AND COALESCE(rp.duplicate_of, rp.id) = iw.party_id
        AND pc.status = 'active'
        AND (pc.expires_at IS NULL OR pc.expires_at > ${now}::timestamptz)
        AND (pc.max_total_uses IS NULL OR pc.redemption_count < pc.max_total_uses)
      ORDER BY lrv.updated_at DESC
      LIMIT 1
    ) pc_lat ON true
    WHERE true
      ${notUnsubscribedEmailSql(ctx, sql.raw('iw.party_id'))}
      ${mailSuppressionSql(ctx.orgId, includeMailSuppression, 'iw.party_id')}
      AND (
        ${includeActed}::boolean
        OR lr.id IS NULL
        OR lr.action_kind = 'voucher_issued'
        OR (lr.action_kind = 'snoozed' AND lr.snoozed_until IS NOT NULL AND lr.snoozed_until <= ${now}::timestamptz)
      )
    ORDER BY
      (CASE WHEN ${isUpcoming7d}::boolean THEN true ELSE iw.due_on >= ${todayVn}::date END) DESC,
      (CASE WHEN ${isUpcoming7d}::boolean OR iw.due_on >= ${todayVn}::date THEN iw.due_on END) ASC,
      iw.due_on DESC,
      iw.party_id ASC
    LIMIT ${limit}
    OFFSET ${offset}
  `.execute(ctx.trx);

  if (rows.length === 0 && offset > 0) {
    const countProbe = await queryDueBirthdaysPage(ctx, { ...opts, limit: 1, offset: 0 });
    return { items: [], total: countProbe.total };
  }

  const total = rows[0] ? Number(rows[0].total_count) : 0;
  const items = rows.map((r) => {
    const activeSnooze =
      r.existing_action === 'snoozed' &&
      r.existing_snoozed_until !== null &&
      new Date(r.existing_snoozed_until).getTime() > now.getTime();
    const hasAction = r.existing_action !== null && (r.existing_action !== 'snoozed' || activeSnooze);
    return {
      kind: 'birthday' as const,
      partyId: r.party_id,
      contactPointId: r.contact_point_id,
      partyName: r.party_name,
      email: r.email,
      phone: r.phone,
      cycleKey: r.cycle_key,
      dueOn: r.due_on.slice(0, 10),
      daysDelta: Number(r.days_delta),
      birthMonth: r.birth_month,
      birthDay: r.birth_day,
      birthYear: r.birth_year,
      quotePresetId: null,
      itemName: null,
      reorderCycleDays: null,
      sourceOrderId: null,
      lastOrderNumber: null,
      lastOrderPaidOn: null,
      suggestedCheckoutSlug: null,
      existingAction: hasAction ? r.existing_action : null,
      existingPromoCodeId: r.existing_promo_code_id ?? null,
      existingPromoCode: r.existing_promo_code ?? null,
      existingSnoozedUntil: activeSnooze && r.existing_snoozed_until ? iso(r.existing_snoozed_until) : null,
    };
  });
  return { items, total };
}

export async function queryDueBirthdays(
  ctx: DbReader,
  opts: {
    now?: Date;
    window?: LifecycleBirthdayWindow;
    includeMailSuppression?: boolean;
    includeActed?: boolean;
    limit?: number;
    offset?: number;
  } = {},
): Promise<LifecycleDueItem[]> {
  return (await queryDueBirthdaysPage(ctx, opts)).items;
}

interface RawReorderRow {
  party_id: string;
  contact_point_id: string;
  party_name: string;
  email: string;
  phone: string | null;
  quote_preset_id: string;
  item_name: string;
  reorder_cycle_days: number;
  source_order_id: string;
  last_order_number: string;
  last_order_paid_on: string;
  due_on: string;
  days_overdue: number;
  existing_action: LifecycleActionKind | null;
  existing_promo_code_id: string | null;
  existing_promo_code: string | null;
  existing_snoozed_until: Date | string | null;
  total_count: number;
}

async function queryDueReordersPage(
  ctx: DbReader,
  opts: {
    now?: Date;
    includeMailSuppression?: boolean;
    includeActed?: boolean;
    limit?: number;
    offset?: number;
  } = {},
): Promise<{ items: LifecycleDueItem[]; total: number }> {
  if (!ctx.installed('email')) return { items: [], total: 0 };
  const now = opts.now ?? new Date();
  const todayVn = vietnamToday(now);
  const includeMailSuppression = opts.includeMailSuppression !== false;
  const includeActed = opts.includeActed === true;
  const limit = Math.min(Math.max(1, opts.limit ?? LIFECYCLE_LIST_LIMIT_MAX), LIFECYCLE_QUERY_MAX_LIMIT);
  const offset = Math.max(0, Math.min(5000, opts.offset ?? 0));
  const lookbackStart = addDaysYmd(todayVn, -REORDER_LOOKBACK_DAYS);

  const { rows } = await sql<RawReorderRow>`
    WITH matched_paid AS (
      SELECT
        COALESCE(p0.duplicate_of, p0.id) AS party_id,
        qp.id AS quote_preset_id,
        qp.name AS item_name,
        qp.reorder_cycle_days,
        so.id AS order_id,
        so.number AS order_number,
        COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at) AS paid_at
      FROM ludy_crm.quote_preset qp
      JOIN ludy_crm.sales_order_line sol
        ON sol.org_id = qp.org_id
       AND sol.kind = 'item'
       AND (
         sol.quote_preset_id = qp.id
         OR (
           sol.quote_preset_id IS NULL
           AND pg_catalog.lower(pg_catalog.btrim(sol.description)) IN (
             pg_catalog.lower(pg_catalog.btrim(qp.name)),
             pg_catalog.lower(pg_catalog.btrim(qp.description))
           )
         )
       )
      JOIN ludy_crm.sales_order so
        ON so.org_id = sol.org_id
       AND so.id = sol.order_id
       AND so.status = 'confirmed'
       AND so.payment_status = 'paid'
       AND so.party_id IS NOT NULL
       AND COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at)
           >= ((${todayVn}::date - (qp.reorder_cycle_days + ${REORDER_LOOKBACK_DAYS} + 2))::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      JOIN ludy_kernel.party p0
        ON p0.org_id = so.org_id
       AND p0.id = so.party_id
      WHERE qp.org_id = ${ctx.orgId}::uuid
        AND qp.active = true
        AND qp.reorder_cycle_days IS NOT NULL
    ),
    latest_paid AS (
      SELECT DISTINCT ON (party_id, quote_preset_id)
        party_id,
        quote_preset_id,
        item_name,
        reorder_cycle_days,
        order_id AS source_order_id,
        order_number AS last_order_number,
        paid_at,
        (paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS last_order_paid_on,
        ((paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + reorder_cycle_days) AS due_on
      FROM matched_paid
      ORDER BY party_id, quote_preset_id, paid_at DESC, order_id DESC
    ),
    in_window AS (
      SELECT
        lp.party_id,
        p.name AS party_name,
        p.email,
        p.phone,
        lp.quote_preset_id,
        lp.item_name,
        lp.reorder_cycle_days,
        lp.source_order_id,
        lp.last_order_number,
        lp.paid_at,
        lp.last_order_paid_on,
        lp.due_on
      FROM latest_paid lp
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.id = lp.party_id
      LEFT JOIN ludy_crm.party_profile pp
        ON pp.org_id = p.org_id
       AND pp.party_id = p.id
      WHERE p.erased_at IS NULL
        AND pp.archived_at IS NULL
        AND lp.due_on <= ${todayVn}::date
        AND lp.due_on >= ${lookbackStart}::date
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_crm.sales_order so2
          JOIN ludy_kernel.party p2
            ON p2.org_id = so2.org_id
           AND p2.id = so2.party_id
          JOIN ludy_crm.sales_order_line sol2
            ON sol2.org_id = so2.org_id
           AND sol2.order_id = so2.id
           AND sol2.kind = 'item'
          JOIN ludy_crm.quote_preset qp2
            ON qp2.org_id = ${ctx.orgId}::uuid
           AND qp2.id = lp.quote_preset_id
          WHERE so2.org_id = ${ctx.orgId}::uuid
            AND so2.id <> lp.source_order_id
            AND so2.status IN ('confirmed', 'pending_confirmation')
            AND COALESCE(p2.duplicate_of, p2.id) = lp.party_id
            AND COALESCE(so2.payment_paid_at, so2.confirmed_at, so2.created_at) > lp.paid_at
            AND (
              sol2.quote_preset_id = qp2.id
              OR (
                sol2.quote_preset_id IS NULL
                AND pg_catalog.lower(pg_catalog.btrim(sol2.description)) IN (
                  pg_catalog.lower(pg_catalog.btrim(qp2.name)),
                  pg_catalog.lower(pg_catalog.btrim(qp2.description))
                )
              )
            )
        )
    ),
    party_members AS (
      SELECT DISTINCT
        iw.party_id AS canonical_party_id,
        pm.id AS member_party_id,
        pm.email AS member_email
      FROM in_window iw
      JOIN ludy_kernel.party pm
        ON pm.org_id = ${ctx.orgId}::uuid
       AND pm.erased_at IS NULL
       AND (
         COALESCE(pm.duplicate_of, pm.id) = iw.party_id
         OR pm.company_id = iw.party_id
       )
    )
    SELECT
      iw.party_id,
      sub_cp.contact_point_id,
      iw.party_name,
      sub_cp.email,
      iw.phone,
      iw.quote_preset_id,
      iw.item_name,
      iw.reorder_cycle_days,
      iw.source_order_id,
      iw.last_order_number,
      iw.last_order_paid_on::text AS last_order_paid_on,
      iw.due_on::text AS due_on,
      (${todayVn}::date - iw.due_on)::int AS days_overdue,
      lr.action_kind AS existing_action,
      pc_lat.id AS existing_promo_code_id,
      pc_lat.code AS existing_promo_code,
      lr.snoozed_until AS existing_snoozed_until,
      COUNT(*) OVER ()::int AS total_count
    FROM in_window iw
    JOIN LATERAL (
      SELECT
        cp_opt.id AS contact_point_id,
        pg_catalog.btrim(cp_opt.value_norm) AS email
      FROM ludy_kernel.party pm_opt
      JOIN ludy_kernel.contact_point cp_opt
        ON cp_opt.org_id = ${ctx.orgId}::uuid
       AND cp_opt.party_id = pm_opt.id
       AND cp_opt.kind = 'email'
       AND cp_opt.erased_at IS NULL
       AND cp_opt.value_norm IS NOT NULL
       AND pg_catalog.btrim(cp_opt.value_norm) <> ''
      JOIN ludy_email.subscription sub_opt
        ON sub_opt.org_id = cp_opt.org_id
       AND sub_opt.contact_point_id = cp_opt.id
       AND sub_opt.status = 'subscribed'
      JOIN ludy_email.topic tp_opt
        ON tp_opt.org_id = sub_opt.org_id
       AND tp_opt.id = sub_opt.topic_id
       AND tp_opt.archived_at IS NULL
      WHERE pm_opt.org_id = ${ctx.orgId}::uuid
        AND pm_opt.erased_at IS NULL
        AND COALESCE(pm_opt.duplicate_of, pm_opt.id) = iw.party_id
      ORDER BY
        (iw.email IS NOT NULL AND pg_catalog.btrim(iw.email) <> '' AND pg_catalog.lower(pg_catalog.btrim(cp_opt.value_norm)) = pg_catalog.lower(pg_catalog.btrim(iw.email))) DESC,
        (pm_opt.duplicate_of IS NULL) DESC,
        tp_opt.is_default DESC,
        sub_opt.updated_at DESC,
        cp_opt.id ASC
      LIMIT 1
    ) sub_cp ON true
    LEFT JOIN LATERAL (
      SELECT lr.id, lr.action_kind, lr.snoozed_until
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lrp
        ON lrp.org_id = lr.org_id
       AND lrp.id = lr.party_id
      WHERE lr.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrp.duplicate_of, lrp.id) = iw.party_id
        AND lr.kind = 'reorder'
        AND lr.cycle_key = (iw.quote_preset_id::text || ':' || iw.source_order_id::text)
      ORDER BY
        (lr.action_kind = 'message_sent') DESC,
        (lr.action_kind = 'sequence_enrolled') DESC,
        lr.updated_at DESC
      LIMIT 1
    ) lr ON true
    LEFT JOIN LATERAL (
      SELECT pc.id, pc.code
      FROM ludy_crm.lifecycle_reminder lrv
      JOIN ludy_kernel.party lrpv
        ON lrpv.org_id = lrv.org_id
       AND lrpv.id = lrv.party_id
      JOIN ludy_crm.promo_code pc
        ON pc.org_id = lrv.org_id
       AND pc.id = lrv.promo_code_id
      JOIN ludy_kernel.party rp
        ON rp.org_id = pc.org_id
       AND rp.id = pc.restricted_party_id
      WHERE lrv.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrpv.duplicate_of, lrpv.id) = iw.party_id
        AND lrv.kind = 'reorder'
        AND lrv.cycle_key = (iw.quote_preset_id::text || ':' || iw.source_order_id::text)
        AND pc.restricted_party_id IS NOT NULL
        AND COALESCE(rp.duplicate_of, rp.id) = iw.party_id
        AND pc.status = 'active'
        AND (pc.expires_at IS NULL OR pc.expires_at > ${now}::timestamptz)
        AND (pc.max_total_uses IS NULL OR pc.redemption_count < pc.max_total_uses)
      ORDER BY lrv.updated_at DESC
      LIMIT 1
    ) pc_lat ON true
    WHERE true
      ${notUnsubscribedEmailSql(ctx, sql.raw('iw.party_id'))}
      ${mailSuppressionSql(ctx.orgId, includeMailSuppression, 'iw.party_id')}
      AND (
        ${includeActed}::boolean
        OR lr.id IS NULL
        OR lr.action_kind = 'voucher_issued'
        OR (lr.action_kind = 'snoozed' AND lr.snoozed_until IS NOT NULL AND lr.snoozed_until <= ${now}::timestamptz)
      )
    ORDER BY iw.due_on ASC, iw.party_id ASC, iw.quote_preset_id ASC
    LIMIT ${limit}
    OFFSET ${offset}
  `.execute(ctx.trx);

  if (rows.length === 0 && offset > 0) {
    const countProbe = await queryDueReordersPage(ctx, { ...opts, limit: 1, offset: 0 });
    return { items: [], total: countProbe.total };
  }

  const total = rows[0] ? Number(rows[0].total_count) : 0;
  const items = rows.map((r) => {
    const activeSnooze =
      r.existing_action === 'snoozed' &&
      r.existing_snoozed_until !== null &&
      new Date(r.existing_snoozed_until).getTime() > now.getTime();
    const hasAction = r.existing_action !== null && (r.existing_action !== 'snoozed' || activeSnooze);
    return {
      kind: 'reorder' as const,
      partyId: r.party_id,
      contactPointId: r.contact_point_id,
      partyName: r.party_name,
      email: r.email,
      phone: r.phone,
      cycleKey: `${r.quote_preset_id}:${r.source_order_id}`,
      dueOn: r.due_on.slice(0, 10),
      daysDelta: -Number(r.days_overdue),
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      quotePresetId: r.quote_preset_id,
      itemName: r.item_name,
      reorderCycleDays: Number(r.reorder_cycle_days),
      sourceOrderId: r.source_order_id,
      lastOrderNumber: r.last_order_number,
      lastOrderPaidOn: r.last_order_paid_on.slice(0, 10),
      suggestedCheckoutSlug: null,
      existingAction: hasAction ? r.existing_action : null,
      existingPromoCodeId: r.existing_promo_code_id ?? null,
      existingPromoCode: r.existing_promo_code ?? null,
      existingSnoozedUntil: activeSnooze && r.existing_snoozed_until ? iso(r.existing_snoozed_until) : null,
    };
  });
  return { items, total };
}

export async function queryDueReorders(
  ctx: DbReader,
  opts: {
    now?: Date;
    includeMailSuppression?: boolean;
    includeActed?: boolean;
    limit?: number;
    offset?: number;
  } = {},
): Promise<LifecycleDueItem[]> {
  return (await queryDueReordersPage(ctx, opts)).items;
}

export async function queryLifecycleDueSummary(
  ctx: DbReader,
  opts: { now?: Date; includeMailSuppression?: boolean } = {},
): Promise<{ birthdayCount: number; reorderCount: number; total: number }> {
  const [birthdays, reorders] = await Promise.all([
    queryDueBirthdaysPage(ctx, { now: opts.now, window: 'upcoming_7d', includeMailSuppression: opts.includeMailSuppression, limit: 1 }),
    queryDueReordersPage(ctx, { now: opts.now, includeMailSuppression: opts.includeMailSuppression, limit: 1 }),
  ]);
  return {
    birthdayCount: birthdays.total,
    reorderCount: reorders.total,
    total: birthdays.total + reorders.total,
  };
}

export const lifecycleDueList = defineQuery({
  name: 'crm.lifecycle.due_list',
  input: zLifecycleDueListInput,
  access: ALL,
  handler: async (ctx, input): Promise<LifecycleDueListResult> => {
    const kind = input.kind ?? 'all';
    const birthdayWindow = input.birthdayWindow ?? 'upcoming_7d';
    const includeActed = input.includeActed ?? false;
    const limit = input.limit ?? 50;
    const offset = input.offset ?? 0;
    const now = new Date();
    const todayVn = vietnamToday(now);

    const [birthdaysPage, reordersPage, checkoutSlugs] = await Promise.all([
      queryDueBirthdaysPage(ctx, {
        now,
        window: birthdayWindow,
        includeMailSuppression: true,
        includeActed,
        limit: kind === 'reorder' ? 1 : kind === 'birthday' ? limit : offset + limit,
        offset: kind === 'birthday' ? offset : 0,
      }),
      queryDueReordersPage(ctx, {
        now,
        includeMailSuppression: true,
        includeActed,
        limit: kind === 'birthday' ? 1 : kind === 'reorder' ? limit : offset + limit,
        offset: kind === 'reorder' ? offset : 0,
      }),
      loadPublishedCheckoutSlugs(ctx),
    ]);

    const defaultSlug = checkoutSlugs[0]?.slug ?? null;
    const withSlug = (items: readonly LifecycleDueItem[]) =>
      items.map((item) => ({ ...item, suggestedCheckoutSlug: defaultSlug }));

    let pageItems: LifecycleDueItem[];
    let total: number;
    if (kind === 'birthday') {
      pageItems = withSlug(birthdaysPage.items);
      total = birthdaysPage.total;
    } else if (kind === 'reorder') {
      pageItems = withSlug(reordersPage.items);
      total = reordersPage.total;
    } else {
      const combined = withSlug([...birthdaysPage.items, ...reordersPage.items]).sort((a, b) => {
        const aPastBirthday = birthdayWindow === 'this_month' && a.kind === 'birthday' && a.dueOn < todayVn ? 1 : 0;
        const bPastBirthday = birthdayWindow === 'this_month' && b.kind === 'birthday' && b.dueOn < todayVn ? 1 : 0;
        if (aPastBirthday !== bPastBirthday) return aPastBirthday - bPastBirthday;
        if (aPastBirthday === 1) {
          return b.dueOn.localeCompare(a.dueOn) || a.partyId.localeCompare(b.partyId);
        }
        return (
          a.dueOn.localeCompare(b.dueOn) ||
          a.kind.localeCompare(b.kind) ||
          a.partyId.localeCompare(b.partyId) ||
          a.cycleKey.localeCompare(b.cycleKey)
        );
      });
      pageItems = combined.slice(offset, offset + limit);
      total = birthdaysPage.total + reordersPage.total;
    }

    return zLifecycleDueListResult.parse({
      items: pageItems,
      birthdayCount: birthdaysPage.total,
      reorderCount: reordersPage.total,
      total,
      availableCheckoutSlugs: checkoutSlugs,
    });
  },
});

async function resolveVerifiedLifecycleCycle(
  ctx: CommandContext,
  canonicalPartyId: string,
  input: {
    kind: LifecycleReminderKind;
    cycleKey: string;
    quotePresetId?: string | null;
    sourceOrderId?: string | null;
  },
): Promise<{
  cycleKey: string;
  dueOn: string;
  quotePresetId: string | null;
  sourceOrderId: string | null;
}> {
  const todayVn = vietnamToday(ctx.now);
  if (input.kind === 'birthday') {
    if (!/^\d{4}$/.test(input.cycleKey)) {
      throw new DomainError('LIFECYCLE_CYCLE_INVALID', 422, 'Chu kỳ sinh nhật không hợp lệ');
    }
    const bdayRes = await sql<{ birth_month: number; birth_day: number }>`
      SELECT pp.birth_month, pp.birth_day
      FROM ludy_crm.party_profile pp
      JOIN ludy_kernel.party p0
        ON p0.org_id = pp.org_id
       AND p0.id = pp.party_id
      LEFT JOIN ludy_crm.party_profile kp
        ON kp.org_id = pp.org_id
       AND kp.party_id = ${canonicalPartyId}::uuid
      WHERE pp.org_id = ${ctx.orgId}::uuid
        AND COALESCE(p0.duplicate_of, p0.id) = ${canonicalPartyId}::uuid
        AND pp.birth_month IS NOT NULL
        AND pp.birth_day IS NOT NULL
        AND pp.archived_at IS NULL
        AND kp.archived_at IS NULL
      ORDER BY (p0.duplicate_of IS NULL) DESC, pp.updated_at DESC
      LIMIT 1
    `.execute(ctx.trx);
    const bday = bdayRes.rows[0];
    if (!bday) {
      throw new DomainError('LIFECYCLE_BIRTHDAY_MISSING', 422, 'Khách hàng chưa có ngày sinh hoặc hồ sơ đã lưu trữ');
    }
    const todayYear = Number(todayVn.slice(0, 4));
    const todayMonth = Number(todayVn.slice(5, 7));
    const lookaheadEnd = addDaysYmd(todayVn, BIRTHDAY_LOOKAHEAD_DAYS);
    const endYear = Number(lookaheadEnd.slice(0, 4));
    const targetYear = bday.birth_month < todayMonth ? endYear : todayYear;
    const dueOn = effectiveBirthdayInYear(targetYear, bday.birth_month, bday.birth_day);
    const inUpcoming7d = dueOn >= todayVn && dueOn <= lookaheadEnd;
    const inThisMonth = bday.birth_month === todayMonth && targetYear === todayYear;
    if (!inUpcoming7d && !inThisMonth) {
      throw new DomainError('LIFECYCLE_NOT_DUE', 409, 'Sinh nhật của khách hàng hiện không nằm trong kỳ ưu đãi');
    }
    if (Number(input.cycleKey) !== targetYear) {
      throw new DomainError('LIFECYCLE_CYCLE_INVALID', 422, 'Chu kỳ sinh nhật không khớp với kỳ hiện tại của khách hàng');
    }
    return {
      cycleKey: String(targetYear),
      dueOn,
      quotePresetId: null,
      sourceOrderId: null,
    };
  }

  if (!input.quotePresetId || !input.sourceOrderId) {
    throw new DomainError('LIFECYCLE_REORDER_SOURCE_REQUIRED', 422, 'Thiếu thông tin sản phẩm hoặc đơn hàng gốc cho chu kỳ mua lại');
  }
  const expectedCycleKey = `${input.quotePresetId}:${input.sourceOrderId}`;
  if (input.cycleKey !== expectedCycleKey) {
    throw new DomainError('LIFECYCLE_CYCLE_INVALID', 422, 'Chu kỳ mua lại không khớp sản phẩm và đơn hàng gốc');
  }

  const reorderCheck = await sql<{ due_on: string; paid_at: Date | string }>`
    SELECT
      ((COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + qp.reorder_cycle_days)::text AS due_on,
      COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at) AS paid_at
    FROM ludy_crm.quote_preset qp
    JOIN ludy_crm.sales_order so
      ON so.org_id = qp.org_id
     AND so.id = ${input.sourceOrderId}::uuid
     AND so.status = 'confirmed'
     AND so.payment_status = 'paid'
    JOIN ludy_kernel.party p0
      ON p0.org_id = so.org_id
     AND p0.id = so.party_id
     AND COALESCE(p0.duplicate_of, p0.id) = ${canonicalPartyId}::uuid
    LEFT JOIN ludy_crm.party_profile kp
      ON kp.org_id = qp.org_id
     AND kp.party_id = ${canonicalPartyId}::uuid
    JOIN ludy_crm.sales_order_line sol
      ON sol.org_id = so.org_id
     AND sol.order_id = so.id
     AND sol.kind = 'item'
     AND (
       sol.quote_preset_id = qp.id
       OR (
         sol.quote_preset_id IS NULL
         AND pg_catalog.lower(pg_catalog.btrim(sol.description)) IN (
           pg_catalog.lower(pg_catalog.btrim(qp.name)),
           pg_catalog.lower(pg_catalog.btrim(qp.description))
         )
       )
     )
    WHERE qp.org_id = ${ctx.orgId}::uuid
      AND qp.id = ${input.quotePresetId}::uuid
      AND qp.active = true
      AND qp.reorder_cycle_days IS NOT NULL
      AND kp.archived_at IS NULL
    LIMIT 1
  `.execute(ctx.trx);
  const rc = reorderCheck.rows[0];
  if (!rc) {
    throw new DomainError('LIFECYCLE_REORDER_SOURCE_INVALID', 422, 'Không tìm thấy đơn hàng đã thanh toán khớp sản phẩm mua lại');
  }
  const dueOn = rc.due_on.slice(0, 10);
  const lookbackStart = addDaysYmd(todayVn, -REORDER_LOOKBACK_DAYS);
  if (dueOn > todayVn || dueOn < lookbackStart) {
    throw new DomainError('LIFECYCLE_NOT_DUE', 409, 'Sản phẩm này hiện không nằm trong kỳ nhắc mua lại');
  }
  const newerOrder = await sql<{ hit: number }>`
    SELECT 1 AS hit
    FROM ludy_crm.sales_order so2
    JOIN ludy_kernel.party p2
      ON p2.org_id = so2.org_id
     AND p2.id = so2.party_id
    JOIN ludy_crm.sales_order_line sol2
      ON sol2.org_id = so2.org_id
     AND sol2.order_id = so2.id
     AND sol2.kind = 'item'
    JOIN ludy_crm.quote_preset qp2
      ON qp2.org_id = ${ctx.orgId}::uuid
     AND qp2.id = ${input.quotePresetId}::uuid
    WHERE so2.org_id = ${ctx.orgId}::uuid
      AND so2.id <> ${input.sourceOrderId}::uuid
      AND so2.status IN ('confirmed', 'pending_confirmation')
      AND COALESCE(p2.duplicate_of, p2.id) = ${canonicalPartyId}::uuid
      AND COALESCE(so2.payment_paid_at, so2.confirmed_at, so2.created_at) > ${rc.paid_at}::timestamptz
      AND (
        sol2.quote_preset_id = qp2.id
        OR (
          sol2.quote_preset_id IS NULL
          AND pg_catalog.lower(pg_catalog.btrim(sol2.description)) IN (
            pg_catalog.lower(pg_catalog.btrim(qp2.name)),
            pg_catalog.lower(pg_catalog.btrim(qp2.description))
          )
        )
      )
    LIMIT 1
  `.execute(ctx.trx);
  if (newerOrder.rows.length > 0) {
    throw new DomainError('LIFECYCLE_ALREADY_REORDERED', 409, 'Khách hàng đã đặt mua lại sản phẩm này');
  }

  return {
    cycleKey: expectedCycleKey,
    dueOn,
    quotePresetId: input.quotePresetId,
    sourceOrderId: input.sourceOrderId,
  };
}

export const lifecycleIssueVoucher = defineCommand({
  name: 'crm.lifecycle.issue_voucher',
  input: zLifecycleIssueVoucherInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.lifecycle_reminder', id: input.partyId }),
  handler: async (ctx, input): Promise<LifecycleIssueVoucherResult> => {
    const userId = requireUserActor(ctx.actor);
    const party = await resolveCanonicalPartyForWrite(ctx, input.partyId);

    const parsedDiscount = money(input.discountValue);
    if (!parsedDiscount.isFinite() || parsedDiscount.lessThanOrEqualTo(0)) {
      throw new DomainError('VOUCHER_VALUE_INVALID', 422, 'Giá trị ưu đãi phải lớn hơn 0');
    }
    if (input.discountKind === 'percent' && parsedDiscount.greaterThan(100)) {
      throw new DomainError('VOUCHER_PERCENT_INVALID', 422, 'Phần trăm giảm giá phải từ 1% đến 100%');
    }
    const orgCurrency = input.currency ?? (await loadOrgBaseCurrency(ctx));
    let minOrder: string | null = null;
    if (input.minOrderAmount) {
      const parsedMin = money(input.minOrderAmount);
      if (!parsedMin.isFinite() || parsedMin.isNegative()) {
        throw new DomainError('VOUCHER_MIN_ORDER_INVALID', 422, 'Giá trị đơn tối thiểu không hợp lệ');
      }
      minOrder = parsedMin.toFixed();
    }
    let maxDiscount: string | null = null;
    if (input.maxDiscountAmount) {
      const parsedMax = money(input.maxDiscountAmount);
      if (!parsedMax.isFinite() || parsedMax.lessThanOrEqualTo(0)) {
        throw new DomainError('VOUCHER_MAX_DISCOUNT_INVALID', 422, 'Mức giảm tối đa phải lớn hơn 0');
      }
      maxDiscount = parsedMax.toFixed();
    }

    const verified = await resolveVerifiedLifecycleCycle(ctx, party.canonicalId, input);
    const verifiedCycleKey = verified.cycleKey;
    const verifiedDueOn = verified.dueOn;
    const verifiedPresetId = verified.quotePresetId;
    const verifiedOrderId = verified.sourceOrderId;

    // Idempotent cycle check across the entire canonical merge cluster: return an existing voucher only if
    // active, unexpired, and unredeemed. If redeemed, refuse a duplicate voucher; if expired or archived unredeemed, mint a replacement.
    const existingRes = await sql<{
      reminder_id: string;
      action_kind: LifecycleActionKind;
      promo_code_id: string | null;
      code: string | null;
      status: string | null;
      discount_kind: string | null;
      discount_value: string | null;
      currency: string | null;
      expires_at: Date | string | null;
      max_total_uses: number | null;
      redemption_count: number | null;
    }>`
      SELECT
        lr.id AS reminder_id,
        lr.action_kind,
        CASE
          WHEN pc.restricted_party_id IS NOT NULL AND COALESCE(rp.duplicate_of, rp.id) = ${party.canonicalId}::uuid
          THEN lr.promo_code_id
          ELSE NULL
        END AS promo_code_id,
        pc.code,
        pc.status,
        pc.discount_kind,
        pc.discount_value::text AS discount_value,
        pc.currency,
        pc.expires_at,
        pc.max_total_uses,
        pc.redemption_count
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lrp
        ON lrp.org_id = lr.org_id
       AND lrp.id = lr.party_id
      LEFT JOIN ludy_crm.promo_code pc
        ON pc.org_id = lr.org_id
       AND pc.id = lr.promo_code_id
      LEFT JOIN ludy_kernel.party rp
        ON rp.org_id = pc.org_id
       AND rp.id = pc.restricted_party_id
      WHERE lr.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrp.duplicate_of, lrp.id) = ${party.canonicalId}::uuid
        AND lr.kind = ${input.kind}
        AND lr.cycle_key = ${verifiedCycleKey}
      ORDER BY
        (lr.action_kind = 'message_sent') DESC,
        (lr.action_kind = 'sequence_enrolled') DESC,
        (pc.restricted_party_id IS NOT NULL AND COALESCE(rp.duplicate_of, rp.id) = ${party.canonicalId}::uuid) DESC,
        lr.updated_at DESC
      FOR UPDATE OF lr
    `.execute(ctx.trx);
    const clusterPriorAction =
      existingRes.rows.find((r) => r.action_kind === 'message_sent' || r.action_kind === 'sequence_enrolled')?.action_kind ?? null;

    // Inspect EVERY row in the merge cluster that carries a promo_code_id (not just rows[0], which may be a
    // keeper's message_sent row without a voucher while a merged duplicate already holds an active or redeemed one).
    const voucherRows = existingRes.rows.filter(
      (
        r,
      ): r is (typeof existingRes.rows)[number] & {
        promo_code_id: string;
        code: string;
        discount_kind: string;
        discount_value: string;
      } => Boolean(r.promo_code_id && r.code && r.discount_kind && r.discount_value),
    );
    for (const row of voucherRows) {
      const exhausted =
        row.max_total_uses !== null &&
        row.redemption_count !== null &&
        Number(row.redemption_count) >= Number(row.max_total_uses);
      if (exhausted) {
        throw new DomainError('LIFECYCLE_VOUCHER_REDEEMED', 409, 'Mã ưu đãi của kỳ này đã được khách hàng sử dụng');
      }
    }
    const activeVoucher = voucherRows.find(
      (r) => r.status === 'active' && (!r.expires_at || new Date(r.expires_at).getTime() > ctx.now.getTime()),
    );
    if (activeVoucher) {
      return zLifecycleIssueVoucherResult.parse({
        reminderId: activeVoucher.reminder_id,
        promoCodeId: activeVoucher.promo_code_id,
        code: activeVoucher.code,
        discountKind: activeVoucher.discount_kind as 'percent' | 'fixed',
        discountValue: money(activeVoucher.discount_value).toFixed(),
        currency: activeVoucher.currency,
        expiresAt: activeVoucher.expires_at ? iso(activeVoucher.expires_at) : iso(ctx.now),
        alreadyIssued: true,
      });
    }

    const prefix = input.kind === 'birthday' ? 'BD-' : 'RO-';
    const voucherCode = await allocateLifecyclePromoCode(ctx, prefix);
    const validityDays = input.validityDays ?? LIFECYCLE_DEFAULT_VOUCHER_VALIDITY_DAYS;
    const expiresAt = new Date(ctx.now.getTime() + validityDays * DAY_MS);
    const promoName =
      input.kind === 'birthday'
        ? `Ưu đãi sinh nhật (${verifiedCycleKey})`
        : 'Ưu đãi mua lại sản phẩm định kỳ';
    const promoCurrency =
      input.discountKind === 'fixed' || minOrder !== null || maxDiscount !== null ? orgCurrency : null;

    const insertedPromo = await ctx.trx
      .insertInto('ludy_crm.promo_code')
      .values({
        org_id: ctx.orgId,
        code: voucherCode,
        name: promoName,
        description:
          input.kind === 'birthday'
            ? 'Single-use customer birthday perk voucher'
            : 'Single-use consumable product reorder voucher',
        discount_kind: input.discountKind,
        discount_value: parsedDiscount.toFixed(),
        currency: promoCurrency,
        min_order_amount: minOrder,
        max_discount_amount: maxDiscount,
        starts_at: ctx.now,
        expires_at: expiresAt,
        max_total_uses: 1,
        max_uses_per_party: 1,
        restricted_party_id: party.canonicalId,
        status: 'active',
        created_by: userId,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'code', 'discount_kind', 'discount_value', 'currency', 'expires_at'])
      .executeTakeFirstOrThrow();

    const targetActionKind: LifecycleActionKind = clusterPriorAction ?? 'voucher_issued';
    const upserted = await sql<{ id: string }>`
      INSERT INTO ludy_crm.lifecycle_reminder (
        org_id, party_id, kind, cycle_key, quote_preset_id, source_order_id, due_on,
        action_kind, promo_code_id, snoozed_until, acted_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${party.canonicalId}::uuid,
        ${input.kind},
        ${verifiedCycleKey},
        ${verifiedPresetId}::uuid,
        ${verifiedOrderId}::uuid,
        ${verifiedDueOn}::date,
        ${targetActionKind},
        ${insertedPromo.id}::uuid,
        NULL,
        ${userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id, kind, cycle_key) DO UPDATE SET
        action_kind = CASE
          WHEN ludy_crm.lifecycle_reminder.action_kind IN ('message_sent', 'sequence_enrolled')
            THEN ludy_crm.lifecycle_reminder.action_kind
          ELSE EXCLUDED.action_kind
        END,
        promo_code_id = EXCLUDED.promo_code_id,
        snoozed_until = NULL,
        acted_by = EXCLUDED.acted_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `.execute(ctx.trx);

    const reminderId = upserted.rows[0]!.id;
    ctx.audit({
      reminderId,
      partyId: party.canonicalId,
      kind: input.kind,
      cycleKey: verifiedCycleKey,
      promoCodeId: insertedPromo.id,
      discountKind: insertedPromo.discount_kind,
      discountValue: money(insertedPromo.discount_value).toFixed(),
    });

    return zLifecycleIssueVoucherResult.parse({
      reminderId,
      promoCodeId: insertedPromo.id,
      code: insertedPromo.code,
      discountKind: insertedPromo.discount_kind as 'percent' | 'fixed',
      discountValue: money(insertedPromo.discount_value).toFixed(),
      currency: insertedPromo.currency,
      expiresAt: insertedPromo.expires_at ? iso(insertedPromo.expires_at) : expiresAt.toISOString(),
      alreadyIssued: false,
    });
  },
});

export const lifecycleEnrollSequence = defineCommand({
  name: 'crm.lifecycle.enroll_sequence',
  input: zLifecycleEnrollSequenceInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.lifecycle_reminder', id: input.partyId }),
  handler: async (ctx, input): Promise<LifecycleEnrollSequenceResult> => {
    const userId = requireUserActor(ctx.actor);
    const party = await resolveCanonicalPartyForWrite(ctx, input.partyId);

    if (!ctx.installed('email') || !ctx.command('email.sequence.enroll')) {
      throw new DomainError('MODULE_OFF', 409, 'Ứng dụng Email Marketing chưa được bật');
    }
    if (ctx.appEnabled && !(await ctx.appEnabled('email'))) {
      throw new DomainError('MODULE_OFF', 409, 'Ứng dụng Email Marketing chưa được bật');
    }

    const verified = await resolveVerifiedLifecycleCycle(ctx, party.canonicalId, input);

    const seq = await ctx.trx
      .selectFrom('ludy_email.sequence')
      .select(['id', 'topic_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.sequenceId)
      .executeTakeFirst();
    if (!seq) {
      throw new DomainError('SEQUENCE_NOT_FOUND', 404, 'Không tìm thấy chuỗi email này');
    }

    const preferredEmailNorm = party.email?.trim().toLowerCase() || null;
    // Prefer a canonical email contact_point subscribed to this sequence's exact topic (email.sequence.enroll
    // requires canonical party ownership + status = 'subscribed' for seq.topic_id).
    const subscribedCpRes = await sql<{ id: string }>`
      SELECT cp.id
      FROM ludy_kernel.contact_point cp
      JOIN ludy_email.subscription s
        ON s.org_id = cp.org_id
       AND s.contact_point_id = cp.id
       AND s.topic_id = ${seq.topic_id}::uuid
       AND s.status = 'subscribed'
      WHERE cp.org_id = ${ctx.orgId}::uuid
        AND cp.party_id = ${party.canonicalId}::uuid
        AND cp.kind = 'email'
        AND cp.erased_at IS NULL
        AND cp.value_norm IS NOT NULL
        AND pg_catalog.btrim(cp.value_norm) <> ''
      ORDER BY
        (${preferredEmailNorm !== null}::boolean AND pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = ${preferredEmailNorm}) DESC,
        s.updated_at DESC
      LIMIT 1
    `.execute(ctx.trx);

    let contactPointId = subscribedCpRes.rows[0]?.id ?? null;
    if (!contactPointId) {
      // Check if a merged duplicate holds the subscribed email for this sequence's topic so callers get an
      // explicit error rather than a misleading "no email" error.
      const dupSubscribedRes = await sql<{ id: string }>`
        SELECT cp.id
        FROM ludy_kernel.party p
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = p.org_id
         AND cp.party_id = p.id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
        JOIN ludy_email.subscription s
          ON s.org_id = cp.org_id
         AND s.contact_point_id = cp.id
         AND s.topic_id = ${seq.topic_id}::uuid
         AND s.status = 'subscribed'
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.duplicate_of = ${party.canonicalId}::uuid
          AND p.erased_at IS NULL
        LIMIT 1
      `.execute(ctx.trx);
      if (dupSubscribedRes.rows[0]) {
        throw new DomainError(
          'CONTACT_MERGED_SUBSCRIPTION',
          409,
          'Địa chỉ email đã đăng ký nằm trên hồ sơ trùng đã gộp; vui lòng cập nhật email trên liên hệ chính trước khi đưa vào chuỗi',
        );
      }

      const fallbackCp = await ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', party.canonicalId)
        .where('kind', '=', 'email')
        .where('erased_at', 'is', null)
        .where('value_norm', 'is not', null)
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      if (!fallbackCp) {
        throw new DomainError('LIFECYCLE_NO_EMAIL', 422, 'Khách hàng chưa có email hợp lệ để đưa vào chuỗi Email');
      }
      contactPointId = fallbackCp.id;
    }

    const enrollRes = await ctx.run<{ enrolled?: boolean; alreadyEnrolled?: boolean }>('email.sequence.enroll', {
      sequenceId: input.sequenceId,
      contactPointId,
    });

    const upserted = await sql<{ id: string }>`
      INSERT INTO ludy_crm.lifecycle_reminder (
        org_id, party_id, kind, cycle_key, quote_preset_id, source_order_id, due_on,
        action_kind, sequence_id, snoozed_until, acted_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${party.canonicalId}::uuid,
        ${input.kind},
        ${verified.cycleKey},
        ${verified.quotePresetId}::uuid,
        ${verified.sourceOrderId}::uuid,
        ${verified.dueOn}::date,
        'sequence_enrolled',
        ${input.sequenceId}::uuid,
        NULL,
        ${userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id, kind, cycle_key) DO UPDATE SET
        action_kind = CASE
          WHEN ludy_crm.lifecycle_reminder.action_kind = 'message_sent' THEN 'message_sent'
          ELSE 'sequence_enrolled'
        END,
        sequence_id = EXCLUDED.sequence_id,
        snoozed_until = NULL,
        acted_by = EXCLUDED.acted_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `.execute(ctx.trx);

    const reminderId = upserted.rows[0]!.id;
    ctx.audit({
      reminderId,
      partyId: party.canonicalId,
      kind: input.kind,
      cycleKey: verified.cycleKey,
      sequenceId: input.sequenceId,
    });

    return zLifecycleEnrollSequenceResult.parse({
      reminderId,
      sequenceId: input.sequenceId,
      enrolled: enrollRes.enrolled ?? true,
      alreadyEnrolled: enrollRes.alreadyEnrolled ?? false,
    });
  },
});

export const lifecycleSnooze = defineCommand({
  name: 'crm.lifecycle.snooze',
  input: zLifecycleSnoozeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.lifecycle_reminder', id: input.partyId }),
  handler: async (ctx, input): Promise<LifecycleSnoozeResult> => {
    const userId = requireUserActor(ctx.actor);
    const party = await resolveCanonicalPartyForWrite(ctx, input.partyId);
    const verified = await resolveVerifiedLifecycleCycle(ctx, party.canonicalId, input);
    const existingRes = await sql<{ action_kind: LifecycleActionKind }>`
      SELECT lr.action_kind
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lrp
        ON lrp.org_id = lr.org_id
       AND lrp.id = lr.party_id
      WHERE lr.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrp.duplicate_of, lrp.id) = ${party.canonicalId}::uuid
        AND lr.kind = ${input.kind}
        AND lr.cycle_key = ${verified.cycleKey}
      ORDER BY
        (lr.action_kind = 'message_sent') DESC,
        (lr.action_kind = 'sequence_enrolled') DESC,
        lr.updated_at DESC
      FOR UPDATE OF lr
    `.execute(ctx.trx);
    const existingReminder = existingRes.rows[0];
    if (existingReminder && existingReminder.action_kind === 'message_sent') {
      throw new DomainError('LIFECYCLE_ALREADY_SENT', 409, 'Lời nhắc cho kỳ này đã được gửi cho khách hàng');
    }
    if (existingReminder && existingReminder.action_kind === 'sequence_enrolled') {
      throw new DomainError('LIFECYCLE_ALREADY_ENROLLED', 409, 'Khách hàng đã được đưa vào chuỗi Email cho kỳ này');
    }
    const snoozedUntil = new Date(ctx.now.getTime() + input.days * DAY_MS);

    const upserted = await sql<{ id: string }>`
      INSERT INTO ludy_crm.lifecycle_reminder (
        org_id, party_id, kind, cycle_key, quote_preset_id, source_order_id, due_on,
        action_kind, snoozed_until, acted_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${party.canonicalId}::uuid,
        ${input.kind},
        ${verified.cycleKey},
        ${verified.quotePresetId}::uuid,
        ${verified.sourceOrderId}::uuid,
        ${verified.dueOn}::date,
        'snoozed',
        ${snoozedUntil},
        ${userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id, kind, cycle_key) DO UPDATE SET
        action_kind = 'snoozed',
        snoozed_until = EXCLUDED.snoozed_until,
        acted_by = EXCLUDED.acted_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `.execute(ctx.trx);

    const reminderId = upserted.rows[0]!.id;
    ctx.audit({
      reminderId,
      partyId: party.canonicalId,
      kind: input.kind,
      cycleKey: verified.cycleKey,
      days: input.days,
    });

    return zLifecycleSnoozeResult.parse({
      reminderId,
      snoozedUntil: snoozedUntil.toISOString(),
    });
  },
});

function formatDefaultLifecycleReminderEmail(opts: {
  kind: LifecycleReminderKind;
  orgName: string;
  partyName: string;
  itemName: string | null;
  promoCode: string | null;
  checkoutPath: string | null;
  locale: 'vi' | 'en';
}): { subject: string; body: string } {
  const { kind, orgName, partyName, itemName, promoCode, checkoutPath, locale } = opts;
  if (locale === 'en') {
    const subject =
      kind === 'birthday'
        ? `Happy Birthday from ${orgName}!`
        : itemName
          ? `Time to restock ${itemName} from ${orgName}`
          : `Time for your reorder with ${orgName}`;
    const lines = [
      `Hi ${partyName},`,
      kind === 'birthday'
        ? promoCode
          ? `Wishing you a wonderful birthday from everyone at ${orgName}. We have prepared a small birthday perk just for you.`
          : `Wishing you a wonderful birthday filled with joy and good health from everyone at ${orgName}.`
        : itemName
          ? `It looks like it may be time to restock ${itemName}.`
          : `It may be time to reorder your favorite items from ${orgName}.`,
      ...(promoCode ? [`Your personal single-use voucher code: ${promoCode}`] : []),
      ...(checkoutPath ? [`Order directly here: ${checkoutPath}`] : []),
      `Best regards,\n${orgName}`,
    ];
    return { subject, body: lines.join('\n\n') };
  }

  const subject =
    kind === 'birthday'
      ? promoCode
        ? `[${orgName}] Chúc mừng sinh nhật kèm ưu đãi dành riêng cho bạn`
        : `[${orgName}] Chúc mừng sinh nhật bạn`
      : itemName
        ? `[${orgName}] Nhắc mua lại ${itemName}`
        : `[${orgName}] Đã đến kỳ mua lại sản phẩm của bạn`;
  const lines = [
    `Xin chào ${partyName},`,
    kind === 'birthday'
      ? promoCode
        ? `Chúc bạn một sinh nhật thật nhiều niềm vui! ${orgName} gửi tặng bạn món quà nhỏ nhân dịp đặc biệt này.`
        : `Chúc bạn một sinh nhật thật nhiều niềm vui, sức khỏe và thành công! Cảm ơn bạn đã luôn đồng hành cùng ${orgName}.`
      : itemName
        ? `Đã đến kỳ mua lại ${itemName} để bạn không bị gián đoạn khi sử dụng.`
        : `Đã đến kỳ đặt lại sản phẩm bạn thường dùng tại ${orgName}.`,
    ...(promoCode ? [`Mã ưu đãi dùng 1 lần dành riêng cho bạn: ${promoCode}`] : []),
    ...(checkoutPath ? [`Đặt nhanh trực tiếp tại: ${checkoutPath}`] : []),
    `Trân trọng,\n${orgName}`,
  ];
  return { subject, body: lines.join('\n\n') };
}

export const lifecycleSendReminder = defineCommand({
  name: 'crm.lifecycle.send_reminder',
  input: zLifecycleSendReminderInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.lifecycle_reminder', id: input.partyId }),
  handler: async (ctx, input): Promise<LifecycleSendReminderResult> => {
    const userId = requireUserActor(ctx.actor);
    const party = await resolveCanonicalPartyForWrite(ctx, input.partyId);

    // Require an active subscribed marketing email contact point & topic (opt-in consent + RFC 8058 unsubscribe).
    // When contactPointId is pinned (always required on R2 proposals and passed by the CRM Today UI), enforce exact
    // pinning so the mailed address always matches what the approver/staff reviewed.
    const pinnedContactPointId = input.contactPointId ?? null;
    const subscribedTarget = await resolveSubscribedMarketingTarget(
      ctx,
      party.canonicalId,
      party.email,
      pinnedContactPointId,
    );
    if (!subscribedTarget) {
      if (pinnedContactPointId) {
        throw new DomainError(
          'LIFECYCLE_RECIPIENT_CHANGED',
          409,
          'Địa chỉ email đã chọn không còn hoạt động hoặc đã hủy đăng ký nhận tin; hãy tải lại danh sách trước khi gửi',
        );
      }
      const hasAnyEmail = Boolean(party.email?.trim() && party.email.includes('@'));
      if (!hasAnyEmail) {
        throw new DomainError('LIFECYCLE_NO_EMAIL', 422, 'Khách hàng chưa có địa chỉ email để gửi lời nhắc');
      }
      throw new DomainError(
        'LIFECYCLE_NOT_SUBSCRIBED',
        422,
        'Khách hàng chưa đăng ký đồng ý nhận email ưu đãi nên không thể gửi lời nhắc',
      );
    }
    const email = subscribedTarget.email;

    // Fail-closed suppression & unsubscribe checks before any external egress (covers target + primary email).
    const addrHash = await mailAddressHash(ctx, email);
    const primaryEmail = party.email?.trim() ?? '';
    const primarySuppressed =
      primaryEmail !== '' &&
      primaryEmail.toLowerCase() !== email.toLowerCase() &&
      ((await isSuppressed(ctx, await mailAddressHash(ctx, primaryEmail), 'marketing', ctx.now)) ||
        (await isEmailUnsubscribed(ctx, primaryEmail, party.canonicalId)));
    if (
      primarySuppressed ||
      (await isSuppressed(ctx, addrHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, party.canonicalId))
    ) {
      throw new DomainError(
        'LIFECYCLE_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi lời nhắc',
      );
    }

    // Server-side cycle derivation & current-eligibility verification prevents forged cycleKeys and stale
    // pending proposals from sending after a customer has already reordered, cleared birthday, or been archived.
    const verified = await resolveVerifiedLifecycleCycle(ctx, party.canonicalId, input);

    // Prevent duplicate outbound sends for the same verified cycle across the entire canonical merge cluster.
    const existingRes = await sql<{ id: string; action_kind: LifecycleActionKind }>`
      SELECT lr.id, lr.action_kind
      FROM ludy_crm.lifecycle_reminder lr
      JOIN ludy_kernel.party lrp
        ON lrp.org_id = lr.org_id
       AND lrp.id = lr.party_id
      WHERE lr.org_id = ${ctx.orgId}::uuid
        AND COALESCE(lrp.duplicate_of, lrp.id) = ${party.canonicalId}::uuid
        AND lr.kind = ${input.kind}
        AND lr.cycle_key = ${verified.cycleKey}
      ORDER BY (lr.action_kind = 'message_sent') DESC, lr.updated_at DESC
      FOR UPDATE OF lr
    `.execute(ctx.trx);
    if (existingRes.rows.some((r) => r.action_kind === 'message_sent')) {
      throw new DomainError('LIFECYCLE_ALREADY_SENT', 409, 'Lời nhắc cho kỳ này đã được gửi cho khách hàng');
    }

    let promoCode: string | null = null;
    let promoIsPartyRestricted = false;
    if (input.promoCodeId) {
      const pcRes = await sql<{
        id: string;
        code: string;
        status: string;
        restricted_party_id: string | null;
        restricted_canonical_id: string | null;
        expires_at: Date | string | null;
        max_total_uses: number | null;
        redemption_count: number;
      }>`
        SELECT
          pc.id,
          pc.code,
          pc.status,
          pc.restricted_party_id,
          COALESCE(rp.duplicate_of, rp.id) AS restricted_canonical_id,
          pc.expires_at,
          pc.max_total_uses,
          pc.redemption_count
        FROM ludy_crm.promo_code pc
        LEFT JOIN ludy_kernel.party rp
          ON rp.org_id = pc.org_id
         AND rp.id = pc.restricted_party_id
        WHERE pc.org_id = ${ctx.orgId}::uuid
          AND pc.id = ${input.promoCodeId}::uuid
        LIMIT 1
      `.execute(ctx.trx);
      const pc = pcRes.rows[0];
      if (!pc || pc.status !== 'active') {
        throw new DomainError('PROMO_CODE_NOT_FOUND', 404, 'Không tìm thấy mã ưu đãi còn hiệu lực');
      }
      if (pc.restricted_party_id) {
        promoIsPartyRestricted = true;
        if (pc.restricted_canonical_id !== party.canonicalId) {
          throw new DomainError('PROMO_PARTY_RESTRICTED', 422, 'Mã ưu đãi này thuộc về khách hàng khác');
        }
      }
      if (pc.expires_at && new Date(pc.expires_at).getTime() <= ctx.now.getTime()) {
        throw new DomainError('PROMO_CODE_EXPIRED', 422, 'Mã ưu đãi này đã hết hạn sử dụng');
      }
      if (pc.max_total_uses !== null && Number(pc.redemption_count) >= Number(pc.max_total_uses)) {
        throw new DomainError('PROMO_CODE_EXHAUSTED', 422, 'Mã ưu đãi này đã hết lượt sử dụng');
      }
      promoCode = pc.code;
    }

    if (promoIsPartyRestricted && input.checkoutSlug) {
      throw new DomainError(
        'LIFECYCLE_VOUCHER_CHECKOUT_CONFLICT',
        422,
        'Mã ưu đãi cá nhân áp dụng trực tiếp khi nhân viên tạo báo giá hoặc đơn hàng, không kết hợp với link đặt hàng công khai',
      );
    }

    let itemName: string | null = null;
    if (verified.quotePresetId) {
      const qp = await ctx.trx
        .selectFrom('ludy_crm.quote_preset')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', verified.quotePresetId)
        .executeTakeFirst();
      itemName = qp?.name ?? null;
    }

    let checkoutPath: string | null = null;
    let checkoutUrl: string | null = null;
    if (input.checkoutSlug) {
      const verifiedSlug = await verifyPublishedCheckoutSlug(ctx, input.checkoutSlug);
      const built = buildPublicCheckoutUrl(verifiedSlug);
      checkoutPath = built.path;
      checkoutUrl = built.url;
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const locale: 'vi' | 'en' = input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');
    const orgName = tenant.name.trim() || 'Shop';

    const defaults = formatDefaultLifecycleReminderEmail({
      kind: input.kind,
      orgName,
      partyName: party.name,
      itemName,
      promoCode,
      checkoutPath: checkoutUrl ?? checkoutPath,
      locale,
    });
    const subject = (input.subject?.trim() || defaults.subject).slice(0, 160);
    const body = (input.body?.trim() || defaults.body).slice(0, 2000);

    // Only store party-restricted personal vouchers on lifecycle_reminder.promo_code_id and never overwrite
    // an already-issued personal voucher with a generic org promo code.
    const reminderPromoCodeId = promoIsPartyRestricted ? (input.promoCodeId ?? null) : null;
    const upserted = await sql<{ id: string }>`
      INSERT INTO ludy_crm.lifecycle_reminder (
        org_id, party_id, kind, cycle_key, quote_preset_id, source_order_id, due_on,
        action_kind, promo_code_id, snoozed_until, acted_by, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${party.canonicalId}::uuid,
        ${input.kind},
        ${verified.cycleKey},
        ${verified.quotePresetId}::uuid,
        ${verified.sourceOrderId}::uuid,
        ${verified.dueOn}::date,
        'message_sent',
        ${reminderPromoCodeId}::uuid,
        NULL,
        ${userId}::uuid,
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, party_id, kind, cycle_key) DO UPDATE SET
        action_kind = 'message_sent',
        promo_code_id = COALESCE(ludy_crm.lifecycle_reminder.promo_code_id, EXCLUDED.promo_code_id),
        snoozed_until = NULL,
        acted_by = EXCLUDED.acted_by,
        updated_at = EXCLUDED.updated_at
      RETURNING id
    `.execute(ctx.trx);
    const reminderId = upserted.rows[0]!.id;

    const mail = await createMailMessage(ctx, {
      stream: 'marketing',
      status: 'queued',
      source: LIFECYCLE_REMINDER_MAIL_SOURCE,
      sourceId: reminderId,
      templateKey: LIFECYCLE_REMINDER_MAIL_TEMPLATE,
      to: email,
      subject,
      payload: {
        kind: input.kind,
        cycleKey: verified.cycleKey,
        body,
        promoCode,
        checkoutPath,
        checkoutUrl,
        contactPointId: subscribedTarget.contactPointId,
        topicId: subscribedTarget.topicId,
        locale,
      },
    });

    ctx.audit({
      reminderId,
      mailMessageId: mail.id,
      partyId: party.canonicalId,
      kind: input.kind,
      cycleKey: verified.cycleKey,
      hasPromoCode: promoCode !== null,
      hasCheckoutPath: checkoutPath !== null,
    });

    return zLifecycleSendReminderResult.parse({
      reminderId,
      mailMessageId: mail.id,
      promoCode,
      checkoutPath,
      sentAt: ctx.now.toISOString(),
    });
  },
});

// Zero-PII wake read (`crm.wake.lifecycle_due`) powering `engage.customer_lifecycle_due` sweep.
// Mail suppression is post-filtered fail-closed outside mcp_company in `apps/kernel/src/mcp-wake-engage.ts`
// because `ludy_kernel.mail_suppression` carries `mcp_sealed_closed`.
export const crmWakeLifecycleDue = defineQuery({
  name: 'crm.wake.lifecycle_due',
  input: z.strictObject({
    offset: z.number().int().min(0).max(ENGAGE_WAKE_ROWS_MAX * ENGAGE_WAKE_PAGES_MAX).optional(),
  }),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeLifecycleDue> => {
    requireCompanyMcp(ctx.actor);
    const now = new Date();
    const offset = input.offset ?? 0;
    const fetchLimit = offset + ENGAGE_WAKE_ROWS_MAX;
    const [birthdays, reorders] = await Promise.all([
      queryDueBirthdays(ctx, { now, window: 'upcoming_7d', includeMailSuppression: false, includeActed: false, limit: fetchLimit }),
      queryDueReorders(ctx, { now, includeMailSuppression: false, includeActed: false, limit: fetchLimit }),
    ]);
    const items = [...birthdays, ...reorders]
      .sort(
        (a, b) =>
          a.dueOn.localeCompare(b.dueOn) ||
          a.kind.localeCompare(b.kind) ||
          a.partyId.localeCompare(b.partyId) ||
          a.cycleKey.localeCompare(b.cycleKey),
      )
      .slice(offset, offset + ENGAGE_WAKE_ROWS_MAX)
      .map((item) => ({
        partyId: item.partyId,
        kind: item.kind,
        dueOn: item.dueOn,
        cycleKey: item.cycleKey,
        quotePresetId: item.quotePresetId,
        sourceOrderId: item.sourceOrderId,
      }));
    return zEngageWakeLifecycleDue.parse({ items });
  },
});

// Zero-PII owner/admin company MCP read (`crm.mcp.lifecycle_due`) for Dy/Uy.
export const crmMcpLifecycleDue = defineQuery({
  name: 'crm.mcp.lifecycle_due',
  input: zMcpLifecycleDueQueryInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpLifecycleDueResult> => {
    requireCompanyMcp(ctx.actor);
    const now = new Date();
    const kind = input.kind ?? 'all';
    const limit = input.limit ?? 30;
    const offset = input.offset ?? 0;
    const fetchLimit = offset + limit;
    const [birthdays, reorders] = await Promise.all([
      kind === 'reorder'
        ? Promise.resolve<LifecycleDueItem[]>([])
        : queryDueBirthdays(ctx, { now, window: 'upcoming_7d', includeMailSuppression: false, includeActed: false, limit: fetchLimit }),
      kind === 'birthday'
        ? Promise.resolve<LifecycleDueItem[]>([])
        : queryDueReorders(ctx, { now, includeMailSuppression: false, includeActed: false, limit: fetchLimit }),
    ]);
    const merged = [...birthdays, ...reorders]
      .filter((item): item is LifecycleDueItem & { contactPointId: string } => item.contactPointId !== null)
      .sort(
        (a, b) =>
          a.dueOn.localeCompare(b.dueOn) ||
          a.kind.localeCompare(b.kind) ||
          a.partyId.localeCompare(b.partyId) ||
          a.cycleKey.localeCompare(b.cycleKey),
      )
      .slice(offset, offset + limit)
      .map((item) => ({
        partyId: item.partyId,
        contactPointId: item.contactPointId,
        kind: item.kind,
        dueOn: item.dueOn,
        daysDelta: item.daysDelta,
        cycleKey: item.cycleKey,
        quotePresetId: item.quotePresetId,
        reorderCycleDays: item.reorderCycleDays,
        sourceOrderId: item.sourceOrderId,
        hasEmail: Boolean(item.email && item.email.includes('@')),
      }));
    // `checkoutSlugs` is populated outside `mcp_company` by `apps/kernel/src/mcp-endpoint.ts` via
    // `social.landing_page.list` as the granting owner/admin, alongside SYSTEM suppression post-filtering.
    return zMcpLifecycleDueResult.parse({
      tainted: true,
      birthdayCount: birthdays.length,
      reorderCount: reorders.length,
      checkoutSlugs: [],
      items: merged,
    });
  },
});

// Cross-module Email segment query bridge (`crm.segment.lifecycle_parties`):
// Resolves opted-in, unsuppressed canonical party IDs matching `birthdayMonth` ('current' or 1..12) and/or
// `reorderDue = true` with deterministic `afterPartyId`/`nextAfterPartyId` cursor paging (5,000 per page).
export const crmSegmentLifecycleParties = defineQuery({
  name: 'crm.segment.lifecycle_parties',
  input: zCrmSegmentLifecyclePartiesInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmSegmentLifecyclePartiesResult> => {
    const now = new Date();
    const todayVn = vietnamToday(now);
    const lookbackStart = addDaysYmd(todayVn, -REORDER_LOOKBACK_DAYS);
    const pageSize = 5000;
    const afterPartyId = input.afterPartyId ?? null;
    const wantBirthday = input.birthdayMonth !== undefined;
    const targetMonth =
      input.birthdayMonth === undefined
        ? null
        : input.birthdayMonth === 'current'
          ? Number(todayVn.slice(5, 7))
          : input.birthdayMonth;
    const wantReorder = input.reorderDue === true;

    if (!wantBirthday && !wantReorder) {
      return zCrmSegmentLifecyclePartiesResult.parse({ partyIds: [], nextAfterPartyId: null });
    }

    const { rows } = await sql<{ party_id: string }>`
      WITH preferred_profiles AS (
        SELECT DISTINCT ON (COALESCE(p0.duplicate_of, p0.id))
          COALESCE(p0.duplicate_of, p0.id) AS party_id,
          pp.birth_month
        FROM ludy_crm.party_profile pp
        JOIN ludy_kernel.party p0
          ON p0.org_id = pp.org_id
         AND p0.id = pp.party_id
        JOIN ludy_kernel.party p
          ON p.org_id = p0.org_id
         AND p.id = COALESCE(p0.duplicate_of, p0.id)
        LEFT JOIN ludy_crm.party_profile kp
          ON kp.org_id = p.org_id
         AND kp.party_id = p.id
        WHERE ${wantBirthday}::boolean
          AND pp.org_id = ${ctx.orgId}::uuid
          AND pp.birth_month IS NOT NULL
          AND pp.birth_day IS NOT NULL
          AND pp.archived_at IS NULL
          AND kp.archived_at IS NULL
          AND p.erased_at IS NULL
          AND p.kind = 'person'
        ORDER BY COALESCE(p0.duplicate_of, p0.id), (p0.duplicate_of IS NULL) DESC, pp.updated_at DESC
      ),
      birthday_candidates AS (
        SELECT party_id
        FROM preferred_profiles
        WHERE birth_month = ${targetMonth}::smallint
      ),
      matched_paid AS (
        SELECT
          COALESCE(p0.duplicate_of, p0.id) AS party_id,
          qp.id AS quote_preset_id,
          qp.reorder_cycle_days,
          so.id AS order_id,
          COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at) AS paid_at
        FROM ludy_crm.quote_preset qp
        JOIN ludy_crm.sales_order_line sol
          ON sol.org_id = qp.org_id
         AND sol.kind = 'item'
         AND (
           sol.quote_preset_id = qp.id
           OR (
             sol.quote_preset_id IS NULL
             AND pg_catalog.lower(pg_catalog.btrim(sol.description)) IN (
               pg_catalog.lower(pg_catalog.btrim(qp.name)),
               pg_catalog.lower(pg_catalog.btrim(qp.description))
             )
           )
         )
        JOIN ludy_crm.sales_order so
          ON so.org_id = sol.org_id
         AND so.id = sol.order_id
         AND so.status = 'confirmed'
         AND so.payment_status = 'paid'
         AND so.party_id IS NOT NULL
         AND COALESCE(so.payment_paid_at, so.confirmed_at, so.created_at)
             >= ((${todayVn}::date - (qp.reorder_cycle_days + ${REORDER_LOOKBACK_DAYS} + 2))::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
        JOIN ludy_kernel.party p0
          ON p0.org_id = so.org_id
         AND p0.id = so.party_id
        WHERE ${wantReorder}::boolean
          AND qp.org_id = ${ctx.orgId}::uuid
          AND qp.active = true
          AND qp.reorder_cycle_days IS NOT NULL
      ),
      latest_paid AS (
        SELECT DISTINCT ON (party_id, quote_preset_id)
          party_id,
          quote_preset_id,
          order_id AS source_order_id,
          paid_at,
          ((paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + reorder_cycle_days) AS due_on
        FROM matched_paid
        ORDER BY party_id, quote_preset_id, paid_at DESC, order_id DESC
      ),
      reorder_candidates AS (
        SELECT DISTINCT lp.party_id
        FROM latest_paid lp
        JOIN ludy_kernel.party p
          ON p.org_id = ${ctx.orgId}::uuid
         AND p.id = lp.party_id
        LEFT JOIN ludy_crm.party_profile pp
          ON pp.org_id = p.org_id
         AND pp.party_id = p.id
        LEFT JOIN LATERAL (
          SELECT lr.id, lr.action_kind, lr.snoozed_until
          FROM ludy_crm.lifecycle_reminder lr
          JOIN ludy_kernel.party lrp
            ON lrp.org_id = lr.org_id
           AND lrp.id = lr.party_id
          WHERE lr.org_id = ${ctx.orgId}::uuid
            AND COALESCE(lrp.duplicate_of, lrp.id) = lp.party_id
            AND lr.kind = 'reorder'
            AND lr.cycle_key = (lp.quote_preset_id::text || ':' || lp.source_order_id::text)
          ORDER BY
            (lr.action_kind = 'message_sent') DESC,
            (lr.action_kind = 'sequence_enrolled') DESC,
            lr.updated_at DESC
          LIMIT 1
        ) lr ON true
        WHERE p.erased_at IS NULL
          AND pp.archived_at IS NULL
          AND lp.due_on <= ${todayVn}::date
          AND lp.due_on >= ${lookbackStart}::date
          AND (
            lr.id IS NULL
            OR lr.action_kind = 'voucher_issued'
            OR (lr.action_kind = 'snoozed' AND lr.snoozed_until IS NOT NULL AND lr.snoozed_until <= ${now}::timestamptz)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_crm.sales_order so2
            JOIN ludy_kernel.party p2
              ON p2.org_id = so2.org_id
             AND p2.id = so2.party_id
            JOIN ludy_crm.sales_order_line sol2
              ON sol2.org_id = so2.org_id
             AND sol2.order_id = so2.id
             AND sol2.kind = 'item'
            JOIN ludy_crm.quote_preset qp2
              ON qp2.org_id = ${ctx.orgId}::uuid
             AND qp2.id = lp.quote_preset_id
            WHERE so2.org_id = ${ctx.orgId}::uuid
              AND so2.id <> lp.source_order_id
              AND so2.status IN ('confirmed', 'pending_confirmation')
              AND COALESCE(p2.duplicate_of, p2.id) = lp.party_id
              AND COALESCE(so2.payment_paid_at, so2.confirmed_at, so2.created_at) > lp.paid_at
              AND (
                sol2.quote_preset_id = qp2.id
                OR (
                  sol2.quote_preset_id IS NULL
                  AND pg_catalog.lower(pg_catalog.btrim(sol2.description)) IN (
                    pg_catalog.lower(pg_catalog.btrim(qp2.name)),
                    pg_catalog.lower(pg_catalog.btrim(qp2.description))
                  )
                )
              )
          )
      ),
      candidates AS (
        SELECT bc.party_id
        FROM birthday_candidates bc
        WHERE ${wantBirthday}::boolean AND NOT ${wantReorder}::boolean
        UNION
        SELECT rc.party_id
        FROM reorder_candidates rc
        WHERE NOT ${wantBirthday}::boolean AND ${wantReorder}::boolean
        UNION
        SELECT bc.party_id
        FROM birthday_candidates bc
        JOIN reorder_candidates rc ON rc.party_id = bc.party_id
        WHERE ${wantBirthday}::boolean AND ${wantReorder}::boolean
      ),
      party_members AS (
        SELECT DISTINCT
          c.party_id AS canonical_party_id,
          pm.id AS member_party_id,
          pm.email AS member_email
        FROM candidates c
        JOIN ludy_kernel.party pm
          ON pm.org_id = ${ctx.orgId}::uuid
         AND pm.erased_at IS NULL
         AND (
           COALESCE(pm.duplicate_of, pm.id) = c.party_id
           OR pm.company_id = c.party_id
         )
      )
      SELECT c.party_id
      FROM candidates c
      WHERE (${afterPartyId}::uuid IS NULL OR c.party_id > ${afterPartyId}::uuid)
        ${subscribedEmailMarketingSql(ctx, sql.raw('c.party_id'))}
        ${notUnsubscribedEmailSql(ctx, sql.raw('c.party_id'))}
        ${mailSuppressionSql(ctx.orgId, true, 'c.party_id')}
      ORDER BY c.party_id ASC
      LIMIT ${pageSize + 1}
    `.execute(ctx.trx);

    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
    const partyIds = pageRows.map((r) => r.party_id);
    const nextAfterPartyId = hasMore ? (partyIds[partyIds.length - 1] ?? null) : null;
    return zCrmSegmentLifecyclePartiesResult.parse({ partyIds, nextAfterPartyId });
  },
});

// Internal AI source queries (read under RLS before calling metered Dy/Uy helpers outside any DB transaction).
async function isCrmAiBlocked(ctx: QueryContext): Promise<boolean> {
  const [killRes, setting] = await Promise.all([
    sql<{ ai_stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
        )
      ) AS ai_stopped
    `.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_kernel.conversation_setting')
      .select('auto_draft')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
  ]);
  if (killRes.rows[0]?.ai_stopped === true) return true;
  if (setting && setting.auto_draft === false) return true;
  return false;
}

export interface LifecycleSuggestMessageSource {
  aiBlocked: boolean;
  locale: 'vi' | 'en';
  orgName: string;
  partyName: string;
  kind: LifecycleReminderKind;
  itemName: string | null;
  promoCode: string | null;
  checkoutPath: string | null;
}

export const lifecycleSuggestMessageSource = defineQuery({
  name: 'crm.lifecycle.suggest_message_source',
  input: z.strictObject({
    partyId: zId,
    kind: z.enum(['birthday', 'reorder']),
    quotePresetId: zId.nullable().optional(),
    promoCodeId: zId.nullable().optional(),
    checkoutSlug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,119}$/).nullable().optional(),
    locale: z.enum(['vi', 'en']).optional(),
  }),
  access: STAFF,
  handler: async (ctx, input): Promise<LifecycleSuggestMessageSource> => {
    const src = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.partyId)
      .executeTakeFirst();
    if (!src) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
    const canonicalId = src.duplicate_of ?? src.id;
    const [party, tenant, aiBlocked, slugs] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['name', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', canonicalId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      isCrmAiBlocked(ctx),
      input.checkoutSlug !== undefined ? Promise.resolve<LifecycleCheckoutOption[]>([]) : loadPublishedCheckoutSlugs(ctx),
    ]);
    if (!party || party.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Khách hàng này không còn tồn tại');
    }

    let itemName: string | null = null;
    if (input.quotePresetId) {
      const qp = await ctx.trx
        .selectFrom('ludy_crm.quote_preset')
        .select(['name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.quotePresetId)
        .executeTakeFirst();
      itemName = qp?.name ?? null;
    }

    let promoCode: string | null = null;
    let promoIsPartyRestricted = false;
    if (input.promoCodeId) {
      const pcRes = await sql<{
        code: string;
        status: string;
        restricted_party_id: string | null;
        restricted_canonical_id: string | null;
      }>`
        SELECT
          pc.code,
          pc.status,
          pc.restricted_party_id,
          COALESCE(rp.duplicate_of, rp.id) AS restricted_canonical_id
        FROM ludy_crm.promo_code pc
        LEFT JOIN ludy_kernel.party rp
          ON rp.org_id = pc.org_id
         AND rp.id = pc.restricted_party_id
        WHERE pc.org_id = ${ctx.orgId}::uuid
          AND pc.id = ${input.promoCodeId}::uuid
        LIMIT 1
      `.execute(ctx.trx);
      const pc = pcRes.rows[0];
      if (pc && pc.status === 'active' && (!pc.restricted_party_id || pc.restricted_canonical_id === canonicalId)) {
        promoCode = pc.code;
        promoIsPartyRestricted = pc.restricted_party_id !== null;
      }
    }

    let checkoutPath: string | null = null;
    if (!promoIsPartyRestricted) {
      if (input.checkoutSlug) {
        const verifiedSlug = await verifyPublishedCheckoutSlug(ctx, input.checkoutSlug);
        const built = buildPublicCheckoutUrl(verifiedSlug);
        checkoutPath = built.url ?? built.path;
      } else if (input.checkoutSlug === undefined && slugs[0]) {
        const built = buildPublicCheckoutUrl(slugs[0].slug);
        checkoutPath = built.url ?? built.path;
      }
    }
    return {
      aiBlocked,
      locale: input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi'),
      orgName: tenant.name.trim() || 'Shop',
      partyName: party.name,
      kind: input.kind,
      itemName,
      promoCode,
      checkoutPath,
    };
  },
});

export interface LifecycleSuggestBirthdayCampaignSource {
  aiBlocked: boolean;
  locale: 'vi' | 'en';
  orgName: string;
  month: number;
  channel: 'email' | 'zalo_oa';
  eligibleCount: number;
  checkoutPath: string | null;
}

export const lifecycleSuggestBirthdayCampaignSource = defineQuery({
  name: 'crm.lifecycle.suggest_birthday_campaign_source',
  input: z.strictObject({
    month: z.number().int().min(1).max(12).optional(),
    channel: z.enum(['email', 'zalo_oa']).default('email'),
    locale: z.enum(['vi', 'en']).optional(),
  }),
  access: STAFF,
  handler: async (ctx, input): Promise<LifecycleSuggestBirthdayCampaignSource> => {
    const todayVn = vietnamToday(new Date());
    const month = input.month ?? Number(todayVn.slice(5, 7));

    const [tenant, aiBlocked, slugs, countRes] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      isCrmAiBlocked(ctx),
      loadPublishedCheckoutSlugs(ctx),
      sql<{ n: string }>`
        WITH preferred_profiles AS (
          SELECT DISTINCT ON (COALESCE(p0.duplicate_of, p0.id))
            COALESCE(p0.duplicate_of, p0.id) AS party_id,
            pp.birth_month
          FROM ludy_crm.party_profile pp
          JOIN ludy_kernel.party p0
            ON p0.org_id = pp.org_id
           AND p0.id = pp.party_id
          JOIN ludy_kernel.party p
            ON p.org_id = p0.org_id
           AND p.id = COALESCE(p0.duplicate_of, p0.id)
          LEFT JOIN ludy_crm.party_profile kp
            ON kp.org_id = p.org_id
           AND kp.party_id = p.id
          WHERE pp.org_id = ${ctx.orgId}::uuid
            AND pp.birth_month IS NOT NULL
            AND pp.birth_day IS NOT NULL
            AND pp.archived_at IS NULL
            AND kp.archived_at IS NULL
            AND p.erased_at IS NULL
            AND p.kind = 'person'
          ORDER BY COALESCE(p0.duplicate_of, p0.id), (p0.duplicate_of IS NULL) DESC, pp.updated_at DESC
        ),
        candidates AS (
          SELECT party_id
          FROM preferred_profiles
          WHERE birth_month = ${month}::smallint
        ),
        party_members AS (
          SELECT DISTINCT
            c.party_id AS canonical_party_id,
            pm.id AS member_party_id,
            pm.email AS member_email
          FROM candidates c
          JOIN ludy_kernel.party pm
            ON pm.org_id = ${ctx.orgId}::uuid
           AND pm.erased_at IS NULL
           AND (
             COALESCE(pm.duplicate_of, pm.id) = c.party_id
             OR pm.company_id = c.party_id
           )
        )
        SELECT pg_catalog.count(*)::text AS n
        FROM candidates c
        WHERE true
          ${subscribedEmailMarketingSql(ctx, sql.raw('c.party_id'))}
          ${notUnsubscribedEmailSql(ctx, sql.raw('c.party_id'))}
          ${mailSuppressionSql(ctx.orgId, true, 'c.party_id')}
      `.execute(ctx.trx),
    ]);

    const defaultCheckout = slugs[0] ? buildPublicCheckoutUrl(slugs[0].slug) : null;
    return {
      aiBlocked,
      locale: input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi'),
      orgName: tenant.name.trim() || 'Shop',
      month,
      channel: input.channel,
      eligibleCount: Number(countRes.rows[0]?.n ?? 0),
      checkoutPath: defaultCheckout ? (defaultCheckout.url ?? defaultCheckout.path) : null,
    };
  },
});

export const lifecycleCommands = [
  lifecycleIssueVoucher,
  lifecycleEnrollSequence,
  lifecycleSnooze,
  lifecycleSendReminder,
];

export const lifecycleQueries = [
  lifecycleDueList,
  crmWakeLifecycleDue,
  crmMcpLifecycleDue,
  crmSegmentLifecycleParties,
  lifecycleSuggestMessageSource,
  lifecycleSuggestBirthdayCampaignSource,
];
