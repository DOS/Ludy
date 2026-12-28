// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Automation Slice 2 (#13463, docs/plan/dy-cskh-sales-automation.md):
// - Org-configurable stale-deal follow-up threshold (1..60 days, zero-setup default 5 days) stored on
//   `ludy_crm.deal_setting.dy_stale_followup_days` without disturbing #2381 `deal_setting.stale_days`.
// - Strictly org-scoped stale-deal detection under caller RLS (`org_id = ctx.orgId`):
//   * Excludes closed/won/lost deals (`closed_at IS NOT NULL` or `pipeline_stage.kind <> 'open'`).
//   * Excludes PDPL-erased parties, live `ludy_kernel.mail_suppression` (`all`, `followup`, `marketing`),
//     Email unsubscriptions (`notUnsubscribedEmailSql`), and #13305 Email sequence pause guards
//     (`isEmailSequenceGuardPaused`, `notSequenceGuardBlockedSql`, `partySequenceGuardBlocked`).
//   * Keeps ADR-0031 module isolation: CRM never queries the Email module's schema directly.
//   * Binds quote, activity, and linked conversation context strictly to the deal's current party cluster.
// - Safe internal triage persistence (`crm.dy_cskh.stale_deals_triage`) via Runtime.execute()
//   (`risk: 'R1'`, `sideEffect: 'internal'`) updating ONLY `ludy_crm.deal.dy_stale_triage` (never
//   bumping `updated_at`), guarded by `version`, idempotent per `(dealId, activityWatermark, thresholdDays)`,
//   zero outbound sends.
import { sql } from 'kysely';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  isEmailSequenceGuardPaused,
  notSequenceGuardBlockedSql,
  notUnsubscribedEmailSql,
  partySequenceGuardBlocked,
} from '@ludy/kernel';
import {
  DY_STALE_DEALS_LIST_MAX,
  DY_STALE_DEALS_TRIAGE_BATCH_MAX,
  DY_STALE_DEAL_DAYS_DEFAULT,
  DY_STALE_DEAL_DAYS_MAX,
  DY_STALE_DEAL_DAYS_MIN,
  DY_STALE_DEAL_TAGS_MAX,
  vietnamToday,
  zDyDealFollowupDraftInput,
  zDyStaleDealThresholdGetInput,
  zDyStaleDealThresholdSetInput,
  zDyStaleDealTriage,
  zDyStaleDealsListInput,
  zDyStaleDealsTriageInput,
  type DyDealFollowupBlockedReason,
  type DyDealFollowupChannel,
  type DyStaleDealItem,
  type DyStaleDealPriority,
  type DyStaleDealTag,
  type DyStaleDealThreshold,
  type DyStaleDealTriage,
  type DyStaleDealsListResult,
  type DyStaleDealsTriageResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;

const HIGH_VALUE_VND_MIN = new Decimal('10000000');
const HIGH_VALUE_OTHER_MIN = new Decimal('500');
const STALE_CANDIDATE_SCAN_CAP = 500;

export const DY_DEAL_FOLLOWUP_ACTIVITIES_MAX = 5;
export const DY_DEAL_FOLLOWUP_MESSAGES_MAX = 6;

export interface DyStaleDealsTriageCandidatesResult {
  readonly thresholdDays: number;
  readonly emailGuardPaused: boolean;
  readonly candidates: ReadonlyArray<{ readonly dealId: string; readonly partyId: string }>;
}

export interface DyDealFollowupSource {
  readonly dealId: string;
  readonly dealTitle: string;
  readonly partyId: string;
  readonly partyName: string;
  readonly partyEmail: string | null;
  readonly stageName: string;
  readonly amount: string;
  readonly currency: string;
  readonly expectedClose: string | null;
  readonly idleDays: number;
  readonly thresholdDays: number;
  readonly channel: DyDealFollowupChannel;
  readonly language: 'vi' | 'en';
  readonly orgName: string;
  readonly wordsAllowed: boolean;
  readonly aiStopped: boolean;
  readonly eligible: boolean;
  readonly blockedReason: DyDealFollowupBlockedReason | null;
  readonly triage: DyStaleDealTriage | null;
  readonly recentActivities: ReadonlyArray<{ kind: string; occurredAt: string; summary: string }>;
  readonly recentMessages: ReadonlyArray<{ direction: 'in' | 'out'; body: string }>;
  readonly latestQuote: {
    readonly label: string;
    readonly total: string;
    readonly currency: string;
    readonly validUntil: string;
  } | null;
}

interface RawStaleDealRow {
  deal_id: string | null;
  version: number | null;
  title: string | null;
  party_id: string | null;
  party_name: string | null;
  party_email: string | null;
  stage_id: string | null;
  stage_name: string | null;
  amount: string | null;
  currency: string | null;
  expected_close: Date | string | null;
  owner_user_id: string | null;
  last_activity_at: Date | string | null;
  has_unanswered_quote: boolean | null;
  dy_stale_triage: unknown;
  excluded_suppressed_count: number;
}

interface StaleDealCandidate {
  item: DyStaleDealItem;
  version: number;
}

function requireHumanAppUser(
  ctx: Pick<CommandContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>,
): string {
  if (
    ctx.actor.type !== 'user' ||
    ctx.actor.mcp ||
    ctx.actor.extension ||
    ctx.actor.bot ||
    ctx.agent ||
    ctx.memberVy ||
    ctx.memberBriefing
  ) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng trên ứng dụng mới thực hiện được thao tác này');
  }
  return ctx.actor.userId;
}

function requireStaffOrSystem(
  ctx: Pick<CommandContext, 'actor' | 'agent' | 'memberVy' | 'memberBriefing'>,
): void {
  if (ctx.actor.type === 'system') return;
  requireHumanAppUser(ctx);
}

function clampThresholdDays(days: number | null | undefined): number {
  if (typeof days !== 'number' || !Number.isInteger(days)) return DY_STALE_DEAL_DAYS_DEFAULT;
  return Math.min(DY_STALE_DEAL_DAYS_MAX, Math.max(DY_STALE_DEAL_DAYS_MIN, days));
}

function isoOf(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function dayOf(value: Date | string): string {
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function idleDaysBetween(now: Date, lastActivityAt: Date | string): number {
  const lastMs = lastActivityAt instanceof Date ? lastActivityAt.getTime() : new Date(lastActivityAt).getTime();
  if (!Number.isFinite(lastMs)) return 0;
  return Math.max(0, Math.floor((now.getTime() - lastMs) / DAY_MS));
}

function parseStoredDealTriage(raw: unknown): DyStaleDealTriage | null {
  if (raw === null || raw === undefined) return null;
  const parsed = zDyStaleDealTriage.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function currentStoredTriage(
  raw: unknown,
  lastActivityIso: string,
  thresholdDays: number,
): DyStaleDealTriage | null {
  const parsed = parseStoredDealTriage(raw);
  if (!parsed) return null;
  if (parsed.activityWatermark !== lastActivityIso || parsed.thresholdDays !== thresholdDays) {
    return null;
  }
  return parsed;
}

/** Deterministic high-value check using Decimal (never JS floats). */
export function isHighValueDealAmount(amount: string, currency: string): boolean {
  let dec: DecimalValue;
  try {
    dec = new Decimal(amount.trim());
  } catch {
    return false;
  }
  if (!dec.isFinite() || dec.lte(0)) return false;
  const threshold = currency.trim().toUpperCase() === 'VND' ? HIGH_VALUE_VND_MIN : HIGH_VALUE_OTHER_MIN;
  return dec.gte(threshold);
}

/** Deterministic stale-deal priority & closed-allowlist internal tags computation. */
export function computeStaleDealTriage(params: {
  amount: string;
  currency: string;
  idleDays: number;
  thresholdDays: number;
  isOverdue: boolean;
  hasUnansweredQuote: boolean;
}): {
  priority: DyStaleDealPriority;
  tags: DyStaleDealTag[];
} {
  const highValue = isHighValueDealAmount(params.amount, params.currency);
  const veryStale = params.idleDays >= params.thresholdDays * 2;
  const mediumIdleCutoff = Math.max(params.thresholdDays + 2, Math.ceil(params.thresholdDays * 1.5));

  let priority: DyStaleDealPriority = 'low';
  if (params.isOverdue || veryStale || (highValue && params.idleDays >= params.thresholdDays)) {
    priority = 'high';
  } else if (params.hasUnansweredQuote || params.idleDays >= mediumIdleCutoff) {
    priority = 'medium';
  }

  const tags: DyStaleDealTag[] = ['stale-deal'];
  if (highValue && tags.length < DY_STALE_DEAL_TAGS_MAX) tags.push('high-value');
  if (params.isOverdue && tags.length < DY_STALE_DEAL_TAGS_MAX) tags.push('past-close');
  if (params.hasUnansweredQuote && tags.length < DY_STALE_DEAL_TAGS_MAX) tags.push('quote-waiting');
  if (tags.length < DY_STALE_DEAL_TAGS_MAX) {
    tags.push(veryStale ? 're-engage' : 'needs-followup');
  }

  return { priority, tags };
}

/** Reads the org's Dy stale-deal follow-up threshold (1..60 days, zero-setup default 5 days). */
export async function dyStaleDealThreshold(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<DyStaleDealThreshold> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.deal_setting')
    .select('dy_stale_followup_days')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const configured = row?.dy_stale_followup_days;
  if (configured === null || configured === undefined) {
    return { thresholdDays: DY_STALE_DEAL_DAYS_DEFAULT, isDefault: true };
  }
  const thresholdDays = clampThresholdDays(configured);
  return { thresholdDays, isDefault: thresholdDays === DY_STALE_DEAL_DAYS_DEFAULT };
}

async function readAiGates(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<{
  wordsAllowed: boolean;
  aiStopped: boolean;
}> {
  const [convSetting, aiGateRes] = await Promise.all([
    sql<{ auto_draft: boolean }>`
      SELECT auto_draft
      FROM ludy_kernel.conversation_setting
      WHERE org_id = ${ctx.orgId}::uuid
      LIMIT 1
    `.execute(ctx.trx),
    sql<{ ai_stopped: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target IN ('crm', 'conversation', 'conversations')))
        )
      ) AS ai_stopped
    `.execute(ctx.trx),
  ]);

  return {
    wordsAllowed: convSetting.rows[0]?.auto_draft ?? true,
    aiStopped: aiGateRes.rows[0]?.ai_stopped === true,
  };
}

function mineDealFilterSql(ctx: Pick<QueryContext, 'actor' | 'role'>) {
  const me = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const admin = ctx.role === 'owner' || ctx.role === 'admin';
  return admin
    ? sql`(d.owner_user_id = ${me}::uuid OR d.owner_user_id IS NULL)`
    : sql`d.owner_user_id = ${me}::uuid`;
}

function isSameTriage(
  existing: DyStaleDealTriage | null,
  item: Pick<DyStaleDealItem, 'lastActivityAt' | 'thresholdDays' | 'priority' | 'tags'>,
): boolean {
  return (
    existing !== null &&
    existing.activityWatermark === item.lastActivityAt &&
    existing.thresholdDays === item.thresholdDays &&
    existing.priority === item.priority &&
    existing.tags.length === item.tags.length &&
    existing.tags.every((tag, idx) => tag === item.tags[idx])
  );
}

/**
 * Shared last-activity SQL expression used by BOTH `loadStaleDealRows` and `dyDealFollowupSource`
 * so idle days, activity watermark, and stored triage freshness never diverge across paths or roles.
 */
function dealLastActivityAtSql(
  orgId: string,
  cols: {
    dealId: ReturnType<typeof sql.raw>;
    updatedAt: ReturnType<typeof sql.raw>;
    rawPartyId: ReturnType<typeof sql.raw>;
    canonicalPartyId: ReturnType<typeof sql.raw>;
    sourceConversationId: ReturnType<typeof sql.raw>;
  },
) {
  return sql`GREATEST(
    ${cols.updatedAt},
    COALESCE(
      (
        SELECT MAX(al.occurred_at)
        FROM ludy_crm.activity_log al
        JOIN ludy_kernel.party alp
          ON alp.org_id = al.org_id
         AND alp.id = al.party_id
         AND alp.erased_at IS NULL
        WHERE al.org_id = ${orgId}::uuid
          AND al.deal_id = ${cols.dealId}
          AND al.deleted_at IS NULL
          AND (
            alp.id = ${cols.rawPartyId}
            OR COALESCE(alp.duplicate_of, alp.id) = ${cols.canonicalPartyId}
            OR alp.company_id = ${cols.canonicalPartyId}
          )
      ),
      ${cols.updatedAt}
    ),
    COALESCE(
      (
        SELECT MAX(
          GREATEST(
            COALESCE(q.sent_at, q.updated_at),
            COALESCE(q.customer_response_at, q.updated_at),
            q.updated_at
          )
        )
        FROM ludy_crm.quote q
        JOIN ludy_kernel.party qp
          ON qp.org_id = q.org_id
         AND qp.id = q.party_id
         AND qp.erased_at IS NULL
        WHERE q.org_id = ${orgId}::uuid
          AND q.deal_id = ${cols.dealId}
          AND (
            qp.id = ${cols.rawPartyId}
            OR COALESCE(qp.duplicate_of, qp.id) = ${cols.canonicalPartyId}
            OR qp.company_id = ${cols.canonicalPartyId}
          )
      ),
      ${cols.updatedAt}
    ),
    COALESCE(
      (
        SELECT COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at)
        FROM ludy_kernel.conversation c
        LEFT JOIN ludy_kernel.party cp
          ON cp.org_id = c.org_id
         AND cp.id = c.party_id
         AND cp.erased_at IS NULL
        WHERE c.org_id = ${orgId}::uuid
          AND c.id = ${cols.sourceConversationId}
          AND ${cols.sourceConversationId} IS NOT NULL
          AND (
            c.party_id IS NULL
            OR (
              cp.id IS NOT NULL
              AND (
                cp.id = ${cols.rawPartyId}
                OR COALESCE(cp.duplicate_of, cp.id) = ${cols.canonicalPartyId}
                OR cp.company_id = ${cols.canonicalPartyId}
              )
            )
          )
        LIMIT 1
      ),
      ${cols.updatedAt}
    )
  )`;
}

async function loadStaleDealRows(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'actor' | 'role'>,
  options: {
    now: Date;
    thresholdDays: number;
    scope: 'mine' | 'all';
    dealIds?: readonly string[] | undefined;
    limit: number;
    pendingTriageFirst?: boolean | undefined;
  },
): Promise<{
  eligibleCandidates: StaleDealCandidate[];
  excludedSuppressedCount: number;
}> {
  if (options.dealIds !== undefined && options.dealIds.length === 0) {
    return { eligibleCandidates: [], excludedSuppressedCount: 0 };
  }

  const cutoff = new Date(options.now.getTime() - options.thresholdDays * DAY_MS);
  const mediumIdleCutoff = Math.max(options.thresholdDays + 2, Math.ceil(options.thresholdDays * 1.5));
  const veryStaleDays = options.thresholdDays * 2;
  const today = vietnamToday(options.now);
  const scopeClause = options.scope === 'mine' ? sql`AND ${mineDealFilterSql(ctx)}` : sql``;
  const idsFilter =
    options.dealIds !== undefined
      ? sql`AND d.id = ANY(${[...options.dealIds]}::uuid[])`
      : sql``;
  const orderByPendingClause = options.pendingTriageFirst
    ? sql`c.needs_triage_rank ASC, c.priority_rank ASC, c.last_activity_at ASC, c.deal_id ASC`
    : sql`c.priority_rank ASC, c.last_activity_at ASC, c.deal_id ASC`;
  const outerOrderClause = options.pendingTriageFirst
    ? sql`e.needs_triage_rank ASC NULLS LAST, e.priority_rank ASC NULLS LAST, e.last_activity_at ASC NULLS LAST, e.deal_id ASC NULLS LAST`
    : sql`e.priority_rank ASC NULLS LAST, e.last_activity_at ASC NULLS LAST, e.deal_id ASC NULLS LAST`;

  const emailUnsubPredicate = notUnsubscribedEmailSql(ctx, sql.raw('cd.canonical_party_id'));
  const seqGuardPredicate = notSequenceGuardBlockedSql(ctx, sql.raw('cd.canonical_party_id'));

  const { rows } = await sql<RawStaleDealRow>`
    WITH open_deals AS (
      SELECT
        d.id AS deal_id,
        d.version,
        d.title,
        d.party_id AS raw_party_id,
        kp.id AS canonical_party_id,
        kp.name AS party_name,
        kp.email AS party_email,
        d.stage_id,
        s.name AS stage_name,
        d.amount::text AS amount,
        d.currency,
        d.expected_close,
        d.owner_user_id,
        d.updated_at,
        d.source_conversation_id,
        d.dy_stale_triage
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id
       AND p.id = d.party_id
       AND p.erased_at IS NULL
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.closed_at IS NULL
        AND s.kind = 'open'
        ${scopeClause}
        ${idsFilter}
    ),
    activity_bounds AS (
      SELECT
        od.deal_id,
        ${dealLastActivityAtSql(ctx.orgId, {
          dealId: sql.raw('od.deal_id'),
          updatedAt: sql.raw('od.updated_at'),
          rawPartyId: sql.raw('od.raw_party_id'),
          canonicalPartyId: sql.raw('od.canonical_party_id'),
          sourceConversationId: sql.raw('od.source_conversation_id'),
        })} AS last_activity_at,
        EXISTS (
          SELECT 1
          FROM ludy_crm.quote q
          JOIN ludy_kernel.party qp
            ON qp.org_id = q.org_id
           AND qp.id = q.party_id
           AND qp.erased_at IS NULL
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.deal_id = od.deal_id
            AND q.status = 'sent'
            AND q.customer_response_at IS NULL
            AND q.valid_until >= ${today}::date
            AND (
              qp.id = od.raw_party_id
              OR COALESCE(qp.duplicate_of, qp.id) = od.canonical_party_id
              OR qp.company_id = od.canonical_party_id
            )
        ) AS has_unanswered_quote
      FROM open_deals od
    ),
    candidate_deals AS (
      SELECT
        od.deal_id,
        od.version,
        od.title,
        od.canonical_party_id,
        od.party_name,
        od.party_email,
        od.stage_id,
        od.stage_name,
        od.amount,
        od.currency,
        od.expected_close,
        od.owner_user_id,
        ab.last_activity_at,
        ab.has_unanswered_quote,
        od.dy_stale_triage
      FROM open_deals od
      JOIN activity_bounds ab ON ab.deal_id = od.deal_id
      WHERE ab.last_activity_at <= ${cutoff}::timestamptz
    ),
    distinct_parties AS (
      SELECT DISTINCT canonical_party_id, party_email
      FROM candidate_deals
    ),
    party_members AS (
      SELECT
        dp.canonical_party_id,
        dp.canonical_party_id AS member_party_id,
        dp.party_email AS member_email
      FROM distinct_parties dp
      UNION ALL
      SELECT
        dp.canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM distinct_parties dp
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.duplicate_of = dp.canonical_party_id
       AND p.duplicate_of IS NOT NULL
       AND p.erased_at IS NULL
      UNION ALL
      SELECT
        dp.canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM distinct_parties dp
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.company_id = dp.canonical_party_id
       AND p.company_id IS NOT NULL
       AND p.erased_at IS NULL
       AND p.id <> dp.canonical_party_id
       AND p.duplicate_of IS DISTINCT FROM dp.canonical_party_id
    ),
    classified AS (
      SELECT
        cd.deal_id,
        cd.version,
        cd.title,
        cd.canonical_party_id AS party_id,
        cd.party_name,
        cd.party_email,
        cd.stage_id,
        cd.stage_name,
        cd.amount,
        cd.currency,
        cd.expected_close,
        cd.owner_user_id,
        cd.last_activity_at,
        cd.has_unanswered_quote,
        cd.dy_stale_triage,
        NOT (
          NOT EXISTS (
            SELECT 1
            FROM party_members pm
            JOIN ludy_kernel.mail_suppression ms
              ON ms.org_id = ${ctx.orgId}::uuid
             AND ms.lifted_at IS NULL
             AND ms.scope IN ('all', 'followup', 'marketing')
             AND pm.member_email IS NOT NULL
             AND pg_catalog.btrim(pm.member_email) <> ''
             AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
            WHERE pm.canonical_party_id = cd.canonical_party_id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM party_members pm
            JOIN ludy_kernel.contact_point cp
              ON cp.org_id = ${ctx.orgId}::uuid
             AND cp.party_id = pm.member_party_id
             AND cp.kind = 'email'
             AND cp.erased_at IS NULL
             AND cp.value_norm IS NOT NULL
             AND pg_catalog.btrim(cp.value_norm) <> ''
            JOIN ludy_kernel.mail_suppression ms
              ON ms.org_id = ${ctx.orgId}::uuid
             AND ms.lifted_at IS NULL
             AND ms.scope IN ('all', 'followup', 'marketing')
             AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
            WHERE pm.canonical_party_id = cd.canonical_party_id
          )
          AND NOT EXISTS (
            SELECT 1
            FROM party_members pm
            JOIN ludy_kernel.conversation c
              ON c.org_id = ${ctx.orgId}::uuid
             AND c.party_id = pm.member_party_id
            JOIN ludy_kernel.conversation_identity ci
              ON ci.org_id = ${ctx.orgId}::uuid
             AND ci.id = c.identity_id
             AND ci.erased_at IS NULL
             AND ci.provider = 'email'
             AND ci.external_user_id IS NOT NULL
             AND pg_catalog.btrim(ci.external_user_id) <> ''
            JOIN ludy_kernel.mail_suppression ms
              ON ms.org_id = ${ctx.orgId}::uuid
             AND ms.lifted_at IS NULL
             AND ms.scope IN ('all', 'followup', 'marketing')
             AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
            WHERE pm.canonical_party_id = cd.canonical_party_id
          )
          ${emailUnsubPredicate}
          ${seqGuardPredicate}
        ) AS is_suppressed,
        GREATEST(
          0,
          pg_catalog.floor(
            EXTRACT(EPOCH FROM (${options.now}::timestamptz - cd.last_activity_at)) / 86400
          )::int
        ) AS idle_days,
        (
          (pg_catalog.upper(pg_catalog.btrim(cd.currency)) = 'VND' AND cd.amount::numeric >= 10000000)
          OR (pg_catalog.upper(pg_catalog.btrim(cd.currency)) <> 'VND' AND cd.amount::numeric >= 500)
        ) AS is_high_value,
        (cd.expected_close IS NOT NULL AND cd.expected_close < ${today}::date) AS is_overdue
      FROM candidate_deals cd
    ),
    scored AS (
      SELECT
        c.*,
        (c.idle_days >= ${veryStaleDays}) AS is_very_stale,
        CASE
          WHEN c.is_overdue
            OR c.idle_days >= ${veryStaleDays}
            OR (c.is_high_value AND c.idle_days >= ${options.thresholdDays})
          THEN 'high'
          WHEN c.has_unanswered_quote OR c.idle_days >= ${mediumIdleCutoff} THEN 'medium'
          ELSE 'low'
        END AS computed_priority,
        (
          pg_catalog.array_remove(
            ARRAY[
              'stale-deal'::text,
              CASE WHEN c.is_high_value THEN 'high-value'::text ELSE NULL END,
              CASE WHEN c.is_overdue THEN 'past-close'::text ELSE NULL END,
              CASE WHEN c.has_unanswered_quote THEN 'quote-waiting'::text ELSE NULL END,
              CASE WHEN c.idle_days >= ${veryStaleDays} THEN 're-engage'::text ELSE 'needs-followup'::text END
            ],
            NULL
          )
        )[1:4] AS computed_tags
      FROM classified c
    ),
    ranked AS (
      SELECT
        s.*,
        CASE s.computed_priority
          WHEN 'high' THEN 0
          WHEN 'medium' THEN 1
          ELSE 2
        END AS priority_rank,
        CASE
          WHEN s.dy_stale_triage IS NULL
            OR s.dy_stale_triage->>'activityWatermark' IS DISTINCT FROM pg_catalog.to_char(pg_catalog.date_trunc('milliseconds', s.last_activity_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            OR s.dy_stale_triage->>'thresholdDays' IS DISTINCT FROM ${String(options.thresholdDays)}
            OR s.dy_stale_triage->>'priority' IS DISTINCT FROM s.computed_priority
            OR s.dy_stale_triage->'tags' IS DISTINCT FROM pg_catalog.to_jsonb(s.computed_tags)
          THEN 0
          ELSE 1
        END AS needs_triage_rank
      FROM scored s
    ),
    suppressed_tally AS (
      SELECT COUNT(*) FILTER (WHERE is_suppressed)::int AS excluded_suppressed_count
      FROM ranked
    ),
    eligible_rows AS (
      SELECT
        c.deal_id,
        c.version,
        c.title,
        c.party_id,
        c.party_name,
        c.party_email,
        c.stage_id,
        c.stage_name,
        c.amount,
        c.currency,
        c.expected_close,
        c.owner_user_id,
        c.last_activity_at,
        c.has_unanswered_quote,
        c.dy_stale_triage,
        c.priority_rank,
        c.needs_triage_rank
      FROM ranked c
      WHERE NOT c.is_suppressed
      ORDER BY ${orderByPendingClause}
      LIMIT ${STALE_CANDIDATE_SCAN_CAP}
    )
    SELECT
      e.deal_id,
      e.version,
      e.title,
      e.party_id,
      e.party_name,
      e.party_email,
      e.stage_id,
      e.stage_name,
      e.amount,
      e.currency,
      e.expected_close,
      e.owner_user_id,
      e.last_activity_at,
      e.has_unanswered_quote,
      e.dy_stale_triage,
      st.excluded_suppressed_count
    FROM suppressed_tally st
    LEFT JOIN eligible_rows e ON true
    ORDER BY ${outerOrderClause}
  `.execute(ctx.trx);

  const excludedSuppressedCount = rows[0]?.excluded_suppressed_count ?? 0;

  const allCandidates: StaleDealCandidate[] = [];

  for (const row of rows) {
    if (
      row.deal_id === null ||
      row.version === null ||
      row.title === null ||
      row.party_id === null ||
      row.party_name === null ||
      row.stage_id === null ||
      row.stage_name === null ||
      row.amount === null ||
      row.currency === null ||
      row.last_activity_at === null ||
      row.has_unanswered_quote === null
    ) {
      continue;
    }
    const expectedClose = row.expected_close === null ? null : dayOf(row.expected_close);
    const isOverdue = expectedClose !== null && expectedClose < today;
    const idleDays = idleDaysBetween(options.now, row.last_activity_at);
    const lastActivityIso = isoOf(row.last_activity_at);
    const computed = computeStaleDealTriage({
      amount: row.amount,
      currency: row.currency,
      idleDays,
      thresholdDays: options.thresholdDays,
      isOverdue,
      hasUnansweredQuote: row.has_unanswered_quote,
    });
    const storedTriage = currentStoredTriage(row.dy_stale_triage, lastActivityIso, options.thresholdDays);

    allCandidates.push({
      version: row.version,
      item: {
        dealId: row.deal_id,
        title: row.title,
        partyId: row.party_id,
        partyName: row.party_name,
        partyEmail: row.party_email,
        stageId: row.stage_id,
        stageName: row.stage_name,
        amount: row.amount,
        currency: row.currency,
        expectedClose,
        ownerUserId: row.owner_user_id,
        lastActivityAt: lastActivityIso,
        idleDays,
        thresholdDays: options.thresholdDays,
        isOverdue,
        hasUnansweredQuote: row.has_unanswered_quote,
        priority: computed.priority,
        tags: computed.tags,
        triage: storedTriage,
      },
    });
  }

  // Deterministic order BEFORE applying final limit:
  // When triaging batches, prioritize untriaged/changed rows first so batches > 50 advance cleanly.
  const priorityRank: Record<DyStaleDealPriority, number> = { high: 0, medium: 1, low: 2 };
  allCandidates.sort((a, b) => {
    if (options.pendingTriageFirst) {
      const aNeeds = isSameTriage(a.item.triage, a.item) ? 1 : 0;
      const bNeeds = isSameTriage(b.item.triage, b.item) ? 1 : 0;
      if (aNeeds !== bNeeds) return aNeeds - bNeeds;
    }
    const pDiff = priorityRank[a.item.priority] - priorityRank[b.item.priority];
    if (pDiff !== 0) return pDiff;
    if (b.item.idleDays !== a.item.idleDays) return b.item.idleDays - a.item.idleDays;
    return a.item.dealId.localeCompare(b.item.dealId);
  });

  return {
    eligibleCandidates: allCandidates.slice(0, options.limit),
    excludedSuppressedCount,
  };
}

async function isPartyMailSuppressed(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  canonicalPartyId: string,
): Promise<boolean> {
  const { rows } = await sql<{ suppressed: boolean }>`
    WITH members AS (
      SELECT p.id, p.email
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (
          p.id = ${canonicalPartyId}::uuid
          OR p.duplicate_of = ${canonicalPartyId}::uuid
          OR p.company_id = ${canonicalPartyId}::uuid
        )
    )
    SELECT (
      EXISTS (
        SELECT 1
        FROM members m
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'followup', 'marketing')
         AND m.email IS NOT NULL
         AND pg_catalog.btrim(m.email) <> ''
         AND ms.to_hash = ludy_kernel.mail_address_hash(m.email)
      )
      OR EXISTS (
        SELECT 1
        FROM members m
        JOIN ludy_kernel.contact_point cp
          ON cp.org_id = ${ctx.orgId}::uuid
         AND cp.party_id = m.id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
         AND pg_catalog.btrim(cp.value_norm) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'followup', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
      )
      OR EXISTS (
        SELECT 1
        FROM members m
        JOIN ludy_kernel.conversation c
          ON c.org_id = ${ctx.orgId}::uuid
         AND c.party_id = m.id
        JOIN ludy_kernel.conversation_identity ci
          ON ci.org_id = ${ctx.orgId}::uuid
         AND ci.id = c.identity_id
         AND ci.erased_at IS NULL
         AND ci.provider = 'email'
         AND ci.external_user_id IS NOT NULL
         AND pg_catalog.btrim(ci.external_user_id) <> ''
        JOIN ludy_kernel.mail_suppression ms
          ON ms.org_id = ${ctx.orgId}::uuid
         AND ms.lifted_at IS NULL
         AND ms.scope IN ('all', 'followup', 'marketing')
         AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
      )
    ) AS suppressed
  `.execute(ctx.trx);
  return rows[0]?.suppressed === true;
}

// ---- Queries ----

export const dyStaleThresholdGet = defineQuery({
  name: 'crm.dy_cskh.stale_threshold_get',
  input: zDyStaleDealThresholdGetInput,
  access: ALL,
  handler: async (ctx): Promise<DyStaleDealThreshold> => {
    requireHumanAppUser(ctx);
    return dyStaleDealThreshold(ctx);
  },
});

export const dyStaleDealsList = defineQuery({
  name: 'crm.dy_cskh.stale_deals_list',
  input: zDyStaleDealsListInput,
  access: ALL,
  handler: async (ctx, input): Promise<DyStaleDealsListResult> => {
    requireHumanAppUser(ctx);
    const now = new Date();
    const [{ thresholdDays, isDefault }, emailGuardPaused] = await Promise.all([
      dyStaleDealThreshold(ctx),
      isEmailSequenceGuardPaused(ctx),
    ]);

    const limit = input.limit ?? DY_STALE_DEALS_LIST_MAX;
    const scope = input.scope ?? 'all';
    const { eligibleCandidates, excludedSuppressedCount } = await loadStaleDealRows(ctx, {
      now,
      thresholdDays,
      scope,
      limit,
    });

    if (emailGuardPaused) {
      return {
        thresholdDays,
        isDefaultThreshold: isDefault,
        emailGuardPaused: true,
        excludedSuppressedCount: excludedSuppressedCount + eligibleCandidates.length,
        items: [],
      };
    }

    return {
      thresholdDays,
      isDefaultThreshold: isDefault,
      emailGuardPaused: false,
      excludedSuppressedCount,
      items: eligibleCandidates.map((c) => c.item),
    };
  },
});

export const dyDealFollowupSource = defineQuery({
  name: 'crm.dy_cskh.deal_followup_source',
  input: zDyDealFollowupDraftInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<DyDealFollowupSource> => {
    requireHumanAppUser(ctx);
    const now = new Date();
    const today = vietnamToday(now);

    const dealRes = await sql<{
      deal_id: string;
      title: string;
      amount: string;
      currency: string;
      expected_close: Date | string | null;
      closed_at: Date | string | null;
      updated_at: Date | string;
      last_activity_at: Date | string;
      source_conversation_id: string | null;
      dy_stale_triage: unknown;
      stage_name: string;
      stage_kind: string;
      party_id: string;
      party_erased_at: Date | string | null;
      canonical_party_id: string;
      canonical_party_name: string;
      canonical_party_email: string | null;
      canonical_party_erased_at: Date | string | null;
    }>`
      SELECT
        d.id AS deal_id,
        d.title,
        d.amount::text AS amount,
        d.currency,
        d.expected_close,
        d.closed_at,
        d.updated_at,
        ${dealLastActivityAtSql(ctx.orgId, {
          dealId: sql.raw('d.id'),
          updatedAt: sql.raw('d.updated_at'),
          rawPartyId: sql.raw('p.id'),
          canonicalPartyId: sql.raw('kp.id'),
          sourceConversationId: sql.raw('d.source_conversation_id'),
        })} AS last_activity_at,
        d.source_conversation_id,
        d.dy_stale_triage,
        s.name AS stage_name,
        s.kind AS stage_kind,
        p.id AS party_id,
        p.erased_at AS party_erased_at,
        kp.id AS canonical_party_id,
        kp.name AS canonical_party_name,
        kp.email AS canonical_party_email,
        kp.erased_at AS canonical_party_erased_at
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s
        ON s.org_id = d.org_id
       AND s.id = d.stage_id
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id
       AND p.id = d.party_id
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.id = ${input.dealId}::uuid
      LIMIT 1
    `.execute(ctx.trx);

    const deal = dealRes.rows[0];
    if (!deal) {
      throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
    }

    const [tenant, threshold, gates] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      dyStaleDealThreshold(ctx),
      readAiGates(ctx),
    ]);

    const language: 'vi' | 'en' = input.locale ?? (tenant.localization_pack === 'global' ? 'en' : 'vi');
    const channel: DyDealFollowupChannel = input.channel ?? (deal.canonical_party_email ? 'email' : 'chat');
    const expectedClose = deal.expected_close === null ? null : dayOf(deal.expected_close);

    const makeBlocked = (
      blockedReason: DyDealFollowupBlockedReason,
      idleDays: number,
      safePartyName: string,
      safePartyEmail: string | null,
    ): DyDealFollowupSource => ({
      dealId: deal.deal_id,
      dealTitle: deal.title,
      partyId: deal.canonical_party_id,
      partyName: safePartyName,
      partyEmail: safePartyEmail,
      stageName: deal.stage_name,
      amount: deal.amount,
      currency: deal.currency,
      expectedClose,
      idleDays,
      thresholdDays: threshold.thresholdDays,
      channel,
      language,
      orgName: tenant.name,
      wordsAllowed: gates.wordsAllowed,
      aiStopped: gates.aiStopped,
      eligible: false,
      blockedReason,
      triage: null,
      recentActivities: [],
      recentMessages: [],
      latestQuote: null,
    });

    if (deal.party_erased_at !== null || deal.canonical_party_erased_at !== null) {
      return makeBlocked('suppressed', 0, language === 'en' ? 'Contact' : 'Khách hàng', null);
    }

    if (deal.closed_at !== null || deal.stage_kind !== 'open') {
      return makeBlocked(
        'closed_deal',
        0,
        deal.canonical_party_name,
        deal.canonical_party_email,
      );
    }

    const [mailSuppressed, seqGuardBlocked] = await Promise.all([
      isPartyMailSuppressed(ctx, deal.canonical_party_id),
      partySequenceGuardBlocked(ctx, deal.canonical_party_id),
    ]);

    if (seqGuardBlocked === 'guard_paused') {
      return makeBlocked(
        'guard_paused',
        idleDaysBetween(now, deal.last_activity_at),
        deal.canonical_party_name,
        deal.canonical_party_email,
      );
    }
    if (mailSuppressed || seqGuardBlocked === 'suppressed') {
      return makeBlocked(
        'suppressed',
        idleDaysBetween(now, deal.last_activity_at),
        deal.canonical_party_name,
        deal.canonical_party_email,
      );
    }

    // Load bounded recent activities, latest unanswered valid sent quote, and optional linked conversation messages,
    // strictly scoped to the deal's CURRENT canonical party cluster so reassigning a deal never leaks old customer data.
    const [activityRes, quoteRes, convMsgRes] = await Promise.all([
      sql<{
        kind: string;
        occurred_at: Date | string;
        title: string;
        summary: string;
        outcome: string | null;
      }>`
        SELECT
          al.kind,
          al.occurred_at,
          pg_catalog.left(al.title, 160) AS title,
          pg_catalog.left(al.summary, 320) AS summary,
          al.outcome
        FROM ludy_crm.activity_log al
        JOIN ludy_kernel.party alp
          ON alp.org_id = al.org_id
         AND alp.id = al.party_id
         AND alp.erased_at IS NULL
        WHERE al.org_id = ${ctx.orgId}::uuid
          AND al.deal_id = ${deal.deal_id}::uuid
          AND al.deleted_at IS NULL
          AND (
            alp.id = ${deal.party_id}::uuid
            OR COALESCE(alp.duplicate_of, alp.id) = ${deal.canonical_party_id}::uuid
            OR alp.company_id = ${deal.canonical_party_id}::uuid
          )
        ORDER BY al.occurred_at DESC, al.id DESC
        LIMIT ${DY_DEAL_FOLLOWUP_ACTIVITIES_MAX}
      `.execute(ctx.trx),
      sql<{
        number: string | null;
        total: string;
        currency: string;
        valid_until: Date | string;
        sent_at: Date | string | null;
        customer_response_at: Date | string | null;
        updated_at: Date | string;
      }>`
        SELECT
          q.number,
          q.total::text AS total,
          q.currency,
          q.valid_until,
          q.sent_at,
          q.customer_response_at,
          q.updated_at
        FROM ludy_crm.quote q
        JOIN ludy_kernel.party qp
          ON qp.org_id = q.org_id
         AND qp.id = q.party_id
         AND qp.erased_at IS NULL
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND q.deal_id = ${deal.deal_id}::uuid
          AND q.status = 'sent'
          AND q.customer_response_at IS NULL
          AND q.valid_until >= ${today}::date
          AND (
            qp.id = ${deal.party_id}::uuid
            OR COALESCE(qp.duplicate_of, qp.id) = ${deal.canonical_party_id}::uuid
            OR qp.company_id = ${deal.canonical_party_id}::uuid
          )
        ORDER BY COALESCE(q.sent_at, q.updated_at) DESC, q.id DESC
        LIMIT 1
      `.execute(ctx.trx),
      deal.source_conversation_id
        ? sql<{ direction: string; body: string; sent_at: Date | string }>`
            SELECT
              m.direction,
              pg_catalog.left(m.body, 360) AS body,
              m.sent_at
            FROM ludy_kernel.conversation c
            LEFT JOIN ludy_kernel.party cp
              ON cp.org_id = c.org_id
             AND cp.id = c.party_id
             AND cp.erased_at IS NULL
            JOIN ludy_kernel.conversation_message m
              ON m.org_id = c.org_id
             AND m.conversation_id = c.id
            WHERE c.org_id = ${ctx.orgId}::uuid
              AND c.id = ${deal.source_conversation_id}::uuid
              AND ludy_kernel.conversation_access(c.kind, c.channel_connection_id, false)
              AND (
                c.party_id IS NULL
                OR (
                  cp.id IS NOT NULL
                  AND (
                    cp.id = ${deal.party_id}::uuid
                    OR COALESCE(cp.duplicate_of, cp.id) = ${deal.canonical_party_id}::uuid
                    OR cp.company_id = ${deal.canonical_party_id}::uuid
                  )
                )
              )
              AND m.direction IN ('in', 'out')
              AND m.platform_removed_at IS NULL
              AND m.hidden_at IS NULL
              AND pg_catalog.btrim(m.body) <> ''
              AND (
                (m.direction = 'out' AND (m.send_state IS NULL OR m.send_state = 'sent'))
                OR m.direction = 'in'
              )
            ORDER BY m.seq DESC, m.id DESC
            LIMIT ${DY_DEAL_FOLLOWUP_MESSAGES_MAX}
          `.execute(ctx.trx)
        : Promise.resolve({
            rows: [] as Array<{ direction: string; body: string; sent_at: Date | string }>,
          }),
    ]);

    const latestQuoteRow = quoteRes.rows[0];
    const lastActivityIso = isoOf(deal.last_activity_at);
    const idleDays = idleDaysBetween(now, deal.last_activity_at);
    const storedTriage = currentStoredTriage(deal.dy_stale_triage, lastActivityIso, threshold.thresholdDays);

    const recentActivities = activityRes.rows.map((a) => ({
      kind: a.kind,
      occurredAt: dayOf(a.occurred_at),
      summary: [a.title, a.summary, a.outcome].filter(Boolean).join(' - ').slice(0, 360),
    }));

    const recentMessages = [...convMsgRes.rows]
      .reverse()
      .filter(
        (m): m is { direction: 'in' | 'out'; body: string; sent_at: Date | string } =>
          m.direction === 'in' || m.direction === 'out',
      )
      .map(({ direction, body }) => ({ direction, body }));

    const latestQuote = latestQuoteRow
      ? {
          label: latestQuoteRow.number
            ? `#${latestQuoteRow.number}`
            : language === 'en'
              ? 'Current quote'
              : 'Báo giá gần nhất',
          total: latestQuoteRow.total,
          currency: latestQuoteRow.currency,
          validUntil: dayOf(latestQuoteRow.valid_until),
        }
      : null;

    return {
      dealId: deal.deal_id,
      dealTitle: deal.title,
      partyId: deal.canonical_party_id,
      partyName: deal.canonical_party_name,
      partyEmail: deal.canonical_party_email,
      stageName: deal.stage_name,
      amount: deal.amount,
      currency: deal.currency,
      expectedClose,
      idleDays,
      thresholdDays: threshold.thresholdDays,
      channel,
      language,
      orgName: tenant.name,
      wordsAllowed: gates.wordsAllowed,
      aiStopped: gates.aiStopped,
      eligible: true,
      blockedReason: null,
      triage: storedTriage,
      recentActivities,
      recentMessages,
      latestQuote,
    };
  },
});

// ---- Commands ----

export const dyStaleThresholdSet = defineCommand({
  name: 'crm.dy_cskh.stale_threshold_set',
  input: zDyStaleDealThresholdSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<DyStaleDealThreshold> => {
    const userId = requireHumanAppUser(ctx);

    await ctx.trx
      .insertInto('ludy_crm.deal_setting')
      .values({
        org_id: ctx.orgId,
        dy_stale_followup_days: input.thresholdDays,
        set_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.column('org_id').doUpdateSet({
          dy_stale_followup_days: input.thresholdDays,
          set_by: userId,
          updated_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({ thresholdDays: input.thresholdDays });
    return {
      thresholdDays: input.thresholdDays,
      isDefault: input.thresholdDays === DY_STALE_DEAL_DAYS_DEFAULT,
    };
  },
});

export const dyStaleDealsTriage = defineCommand({
  name: 'crm.dy_cskh.stale_deals_triage',
  input: zDyStaleDealsTriageInput,
  // Owner Decision A2: safe internal priority/tag metadata update via Runtime.execute(); ZERO outbound sends.
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<DyStaleDealsTriageResult> => {
    requireStaffOrSystem(ctx);

    const [{ thresholdDays }, emailGuardPaused] = await Promise.all([
      dyStaleDealThreshold(ctx),
      isEmailSequenceGuardPaused(ctx),
    ]);

    if (emailGuardPaused) {
      ctx.audit({
        thresholdDays,
        emailGuardPaused: true,
        triagedCount: 0,
        skippedCount: 0,
      });
      return {
        thresholdDays,
        emailGuardPaused: true,
        triagedCount: 0,
        skippedCount: 0,
        items: [],
      };
    }

    if (input.dealIds !== undefined && input.dealIds.length === 0) {
      ctx.audit({
        thresholdDays,
        emailGuardPaused: false,
        triagedCount: 0,
        skippedCount: 0,
      });
      return {
        thresholdDays,
        emailGuardPaused: false,
        triagedCount: 0,
        skippedCount: 0,
        items: [],
      };
    }

    const { eligibleCandidates } = await loadStaleDealRows(ctx, {
      now: ctx.now,
      thresholdDays,
      scope: 'all',
      dealIds: input.dealIds,
      limit: DY_STALE_DEALS_TRIAGE_BATCH_MAX,
      pendingTriageFirst: !input.force,
    });

    const triagedAt = ctx.now.toISOString();
    let triagedCount = 0;
    let skippedCount = 0;
    const updatedItems: DyStaleDealItem[] = [];

    for (const candidate of eligibleCandidates) {
      const { item, version } = candidate;
      const existing = item.triage;
      if (!input.force && isSameTriage(existing, item)) {
        skippedCount += 1;
        updatedItems.push(item);
        continue;
      }

      const nextTriage: DyStaleDealTriage = {
        priority: item.priority,
        idleDays: item.idleDays,
        thresholdDays,
        tags: [...item.tags],
        activityWatermark: item.lastActivityAt,
        triagedAt,
      };

      // Intentionally updates ONLY `dy_stale_triage` and NEVER touches `updated_at`, so safe internal triage
      // never resets a deal's true activity watermark or suppresses #2381 stale next steps.
      // Guarded by `version` and non-regressing `activityWatermark` (unless forced) so a concurrent edit
      // or channel-restricted member cannot regress a newer watermark recorded by system/owner.
      const watermarkGuard = input.force
        ? sql``
        : sql`AND (dy_stale_triage IS NULL OR COALESCE((dy_stale_triage->>'activityWatermark')::timestamptz, '-infinity'::timestamptz) <= ${item.lastActivityAt}::timestamptz)`;
      const res = await sql<{ id: string }>`
        UPDATE ludy_crm.deal
        SET dy_stale_triage = ${JSON.stringify(nextTriage)}::jsonb
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${item.dealId}::uuid
          AND closed_at IS NULL
          AND version = ${version}
          ${watermarkGuard}
        RETURNING id
      `.execute(ctx.trx);

      if (res.rows.length > 0) {
        triagedCount += 1;
        updatedItems.push({ ...item, triage: nextTriage });
      } else {
        skippedCount += 1;
      }
    }

    ctx.audit({
      thresholdDays,
      emailGuardPaused: false,
      triagedCount,
      skippedCount,
    });

    return {
      thresholdDays,
      emailGuardPaused: false,
      triagedCount,
      skippedCount,
      items: updatedItems,
    };
  },
});

/**
 * Internal worker preflight read: returns whether at least one stale open deal needs initial or
 * updated triage so the nightly worker skips `Runtime.execute()` (and writes zero `audit_event`
 * rows) for orgs whose stale deals are already up to date.
 */
export const dyStaleDealsPending = defineQuery({
  name: 'crm.dy_cskh.stale_deals_pending',
  input: zDyStaleDealThresholdGetInput,
  access: 'system',
  handler: async (ctx): Promise<{ pending: boolean }> => {
    const emailGuardPaused = await isEmailSequenceGuardPaused(ctx);
    if (emailGuardPaused) return { pending: false };
    const { thresholdDays } = await dyStaleDealThreshold(ctx);
    const { eligibleCandidates } = await loadStaleDealRows(ctx, {
      now: new Date(),
      thresholdDays,
      scope: 'all',
      limit: DY_STALE_DEALS_TRIAGE_BATCH_MAX,
      pendingTriageFirst: true,
    });
    return {
      pending: eligibleCandidates.some((c) => !isSameTriage(c.item.triage, c.item)),
    };
  },
});

/**
 * Workspace preflight read used by `triageStaleDealsForWorkspace` before executing
 * `crm.dy_cskh.stale_deals_triage`: lists bounded candidate `(dealId, partyId)` pairs under
 * caller RLS (respecting `dealIds` and `pendingTriageFirst`) so the API layer can verify every
 * party through SYSTEM-only `kernel.mail.suppressed_parties` fail-closed before writing triage.
 */
export const dyStaleDealsTriageCandidates = defineQuery({
  name: 'crm.dy_cskh.stale_deals_triage_candidates',
  input: zDyStaleDealsTriageInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<DyStaleDealsTriageCandidatesResult> => {
    requireHumanAppUser(ctx);
    const [{ thresholdDays }, emailGuardPaused] = await Promise.all([
      dyStaleDealThreshold(ctx),
      isEmailSequenceGuardPaused(ctx),
    ]);
    if (emailGuardPaused || (input.dealIds !== undefined && input.dealIds.length === 0)) {
      return {
        thresholdDays,
        emailGuardPaused,
        candidates: [],
      };
    }
    const { eligibleCandidates } = await loadStaleDealRows(ctx, {
      now: new Date(),
      thresholdDays,
      scope: 'all',
      dealIds: input.dealIds,
      limit: STALE_CANDIDATE_SCAN_CAP,
      pendingTriageFirst: !input.force,
    });
    return {
      thresholdDays,
      emailGuardPaused: false,
      candidates: eligibleCandidates.map((c) => ({
        dealId: c.item.dealId,
        partyId: c.item.partyId,
      })),
    };
  },
});

export const dyDealFollowupCommands = [dyStaleThresholdSet, dyStaleDealsTriage] as const;
export const dyDealFollowupQueries = [
  dyStaleThresholdGet,
  dyStaleDealsList,
  dyStaleDealsPending,
  dyStaleDealsTriageCandidates,
  dyDealFollowupSource,
] as const;
