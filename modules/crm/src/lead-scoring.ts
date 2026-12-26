// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic + AI Lead Scoring Rules and Hot-Lead Priority Queue (#13109, Wave J2):
// - Zero-setup SME Vietnamese default rules across inbox, catalog/waitlist, booking, email, quote, and repeat paid orders
// - Deterministic 0..100 score calculation with linear recency decay, hot/warm/cold tiering, and bounded zero-PII top factors
// - Indexed paginated Hot Leads priority queue (with read-only live fallback when an existing org has no snapshots yet)
// - Audited rule save/reset, bounded-batch recompute, and follow-up task creation strictly through Runtime.execute()
// - Internal AI source query enforcing global/org/module AI kill switches and auto_draft before calling metered Dy helpers
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  DEFAULT_VN_LEAD_SCORE_RULES,
  LEAD_SCORE_MAX,
  LEAD_SCORE_MIN,
  LEAD_SCORE_QUEUE_LIMIT_DEFAULT,
  LEAD_SCORE_RECOMPUTE_BATCH_MAX,
  LEAD_SCORE_SIGNAL_TYPES,
  LEAD_SCORE_SURGE_DELTA_MIN,
  LEAD_SCORE_TOP_FACTORS_MAX,
  tierForLeadScore,
  zHotLeadQueueItem,
  zLeadScoreCreateFollowupTaskInput,
  zLeadScoreCreateFollowupTaskResult,
  zLeadScoreFactor,
  zLeadScorePartyGetInput,
  zLeadScorePartyGetResult,
  zLeadScoreQueueListInput,
  zLeadScoreQueueListResult,
  zLeadScoreRecomputeInput,
  zLeadScoreRecomputeResult,
  zLeadScoreRuleItem,
  zLeadScoreRulesListInput,
  zLeadScoreRulesListResult,
  zLeadScoreRulesResetInput,
  zLeadScoreRulesResetResult,
  zLeadScoreRulesSaveInput,
  zLeadScoreRulesSaveResult,
  zLeadScoreSuggestFollowupInput,
  type HotLeadQueueItem,
  type LeadScoreCreateFollowupTaskResult,
  type LeadScoreFactor,
  type LeadScorePartyGetResult,
  type LeadScoreQueueListResult,
  type LeadScoreRecomputeResult,
  type LeadScoreRuleItem,
  type LeadScoreRulesListResult,
  type LeadScoreRulesResetResult,
  type LeadScoreRulesSaveResult,
  type LeadScoreSignalType,
  type LeadScoreTier,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';

type Reader = QueryContext | CommandContext;

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

export const LEAD_SCORE_DECAY_ORGS_BATCH = 200;

export interface LeadScoreRuleConfig {
  readonly signalType: LeadScoreSignalType;
  readonly points: number;
  readonly decayDays: number;
  readonly active: boolean;
  readonly position: number;
}

export interface LeadScoreRawSignal {
  readonly signalType: LeadScoreSignalType;
  readonly count: number;
  readonly lastOccurredAt: Date;
}

export interface ComputedLeadScore {
  readonly score: number;
  readonly tier: LeadScoreTier;
  readonly topFactors: LeadScoreFactor[];
  readonly lastSignalAt: Date | null;
}

export interface LeadScoreAiSource {
  readonly aiBlocked: boolean;
  readonly locale: 'vi' | 'en';
  readonly orgName: string;
  readonly partyId: string;
  readonly partyName: string;
  readonly score: number;
  readonly previousScore: number;
  readonly scoreDelta: number;
  readonly tier: LeadScoreTier;
  readonly topFactors: LeadScoreFactor[];
  readonly latestDealTitle: string | null;
  readonly hasOpenDeal: boolean;
  readonly hasEmail: boolean;
  readonly hasPhone: boolean;
  readonly hasConversation: boolean;
}

/**
 * Pure deterministic lead score calculation with linear recency decay.
 * Clamped to [0, 100]; topFactors sorted by absolute contribution descending, capped at 10.
 */
export function computeLeadScoreFromSignals(
  rules: readonly LeadScoreRuleConfig[],
  signals: readonly LeadScoreRawSignal[],
  now: Date = new Date(),
): ComputedLeadScore {
  const signalMap = new Map<LeadScoreSignalType, LeadScoreRawSignal>();
  for (const s of signals) {
    if (s.count <= 0) continue;
    const prev = signalMap.get(s.signalType);
    if (!prev) {
      signalMap.set(s.signalType, s);
    } else {
      signalMap.set(s.signalType, {
        signalType: s.signalType,
        count: Math.min(10_000, prev.count + s.count),
        lastOccurredAt:
          s.lastOccurredAt.getTime() > prev.lastOccurredAt.getTime()
            ? s.lastOccurredAt
            : prev.lastOccurredAt,
      });
    }
  }

  let rawTotal = 0;
  let lastSignalAt: Date | null = null;
  const factors: LeadScoreFactor[] = [];

  for (const rule of rules) {
    if (!rule.active || rule.points === 0) continue;
    const sig = signalMap.get(rule.signalType);
    if (!sig) continue;
    if (lastSignalAt === null || sig.lastOccurredAt.getTime() > lastSignalAt.getTime()) {
      lastSignalAt = sig.lastOccurredAt;
    }
    const ageMs = Math.max(0, now.getTime() - sig.lastOccurredAt.getTime());
    const ageDays = ageMs / 86_400_000;
    const rawDecay = ageDays >= rule.decayDays ? 0 : Math.max(0, 1 - ageDays / rule.decayDays);
    const decayFactor = Math.round(rawDecay * 1000) / 1000;
    const effectivePoints = Math.round(rule.points * decayFactor);
    if (effectivePoints === 0) continue;
    rawTotal += effectivePoints;
    factors.push({
      signalType: rule.signalType,
      points: effectivePoints,
      rawPoints: rule.points,
      decayFactor,
      count: Math.min(10_000, sig.count),
      lastOccurredAt: sig.lastOccurredAt.toISOString(),
    });
  }

  factors.sort(
    (a, b) =>
      Math.abs(b.points) - Math.abs(a.points) ||
      b.lastOccurredAt.localeCompare(a.lastOccurredAt) ||
      a.signalType.localeCompare(b.signalType),
  );

  const score = Math.max(LEAD_SCORE_MIN, Math.min(LEAD_SCORE_MAX, rawTotal));
  return {
    score,
    tier: tierForLeadScore(score),
    topFactors: factors.slice(0, LEAD_SCORE_TOP_FACTORS_MAX),
    lastSignalAt,
  };
}

function userOf(actor: Reader['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

function toDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIso(value: Date | string | null | undefined): string | null {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

function parseTopFactors(raw: unknown): LeadScoreFactor[] {
  if (!Array.isArray(raw)) return [];
  const out: LeadScoreFactor[] = [];
  for (const entry of raw) {
    const parsed = zLeadScoreFactor.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
    if (out.length >= LEAD_SCORE_TOP_FACTORS_MAX) break;
  }
  return out;
}

export async function loadEffectiveLeadScoreRules(ctx: Reader): Promise<{
  rules: LeadScoreRuleItem[];
  customized: boolean;
}> {
  const stored = await ctx.trx
    .selectFrom('ludy_crm.lead_score_rule')
    .select(['id', 'signal_type', 'points', 'decay_days', 'active', 'position', 'updated_at'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('position', 'asc')
    .orderBy('signal_type', 'asc')
    .execute();

  const bySignal = new Map(stored.map((r) => [r.signal_type, r]));
  const rules: LeadScoreRuleItem[] = DEFAULT_VN_LEAD_SCORE_RULES.map((seed) => {
    const custom = bySignal.get(seed.signalType);
    if (custom) {
      return zLeadScoreRuleItem.parse({
        id: custom.id,
        signalType: custom.signal_type,
        points: custom.points,
        decayDays: custom.decay_days,
        active: custom.active,
        position: custom.position,
        isDefault: false,
        updatedAt: toIso(custom.updated_at),
      });
    }
    return zLeadScoreRuleItem.parse({
      id: null,
      signalType: seed.signalType,
      points: seed.points,
      decayDays: seed.decayDays,
      active: seed.active,
      position: seed.position,
      isDefault: true,
      updatedAt: null,
    });
  });

  rules.sort((a, b) => a.position - b.position || a.signalType.localeCompare(b.signalType));
  return { rules, customized: stored.length > 0 };
}

interface PartyBasicRow {
  id: string;
  name: string;
  kind: 'person' | 'organization';
  email: string | null;
  phone: string | null;
}

async function loadCanonicalActiveParty(
  ctx: Reader,
  partyId: string,
): Promise<PartyBasicRow> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name', 'kind', 'email', 'phone', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();

  if (!row || row.erased_at !== null) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
  }

  const canonicalId = row.duplicate_of ?? row.id;
  if (canonicalId !== row.id) {
    const keeper = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'kind', 'email', 'phone', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', canonicalId)
      .executeTakeFirst();
    if (!keeper || keeper.erased_at !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ này');
    }
    return {
      id: keeper.id,
      name: keeper.name,
      kind: keeper.kind === 'organization' ? 'organization' : 'person',
      email: keeper.email,
      phone: keeper.phone,
    };
  }

  return {
    id: row.id,
    name: row.name,
    kind: row.kind === 'organization' ? 'organization' : 'person',
    email: row.email,
    phone: row.phone,
  };
}

/**
 * Collects deterministic signals across ludy_crm.* and ludy_kernel.* for a bounded set of canonical party IDs.
 * Automatically folds duplicate_of cluster members into their canonical keeper party.
 */
async function collectLeadSignalsForParties(
  ctx: Reader,
  canonicalPartyIds: readonly string[],
): Promise<Map<string, LeadScoreRawSignal[]>> {
  const result = new Map<string, LeadScoreRawSignal[]>();
  if (canonicalPartyIds.length === 0) return result;
  for (const pid of canonicalPartyIds) result.set(pid, []);

  // Resolve cluster map: member_id -> canonical_id for all active members in these clusters.
  const { rows: clusterRows } = await sql<{ member_id: string; canonical_id: string; email: string | null }>`
    SELECT p.id AS member_id,
           COALESCE(p.duplicate_of, p.id) AS canonical_id,
           p.email
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.erased_at IS NULL
      AND (p.id = ANY(${canonicalPartyIds}::uuid[]) OR p.duplicate_of = ANY(${canonicalPartyIds}::uuid[]))
  `.execute(ctx.trx);

  if (clusterRows.length === 0) return result;

  const memberToCanonical = new Map<string, string>();
  const allMemberIds: string[] = [];
  for (const r of clusterRows) {
    memberToCanonical.set(r.member_id, r.canonical_id);
    allMemberIds.push(r.member_id);
  }

  const pushSignal = (
    memberOrCanonicalId: string,
    signalType: LeadScoreSignalType,
    count: number,
    lastAt: Date | string | null,
  ) => {
    const canonical = memberToCanonical.get(memberOrCanonicalId) ?? memberOrCanonicalId;
    const occurred = toDate(lastAt);
    if (!occurred || count <= 0) return;
    const list = result.get(canonical);
    if (list) list.push({ signalType, count, lastOccurredAt: occurred });
  };

  // Run all signal aggregations in parallel within the same transaction/read context.
  const [
    inboxRes,
    checkoutRes,
    waitlistRes,
    bookingRes,
    emailEngRes,
    quoteViewRes,
    quoteReqRes,
    repeatOrderRes,
    bouncedRes,
  ] = await Promise.all([
    // 1. Recent inbound inbox replies (non-email chat/messenger/Zalo/FB/web chat).
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT c.party_id,
             COUNT(*)::text AS cnt,
             MAX(m.sent_at) AS last_at
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.conversation_message m
        ON m.org_id = c.org_id AND m.conversation_id = c.id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ANY(${allMemberIds}::uuid[])
        AND m.direction = 'in'
        AND m.kind <> 'email'
        AND m.platform_removed_at IS NULL
      GROUP BY c.party_id
    `.execute(ctx.trx),

    // 2. Mini-catalog checkout orders from landing pages.
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT o.party_id,
             COUNT(*)::text AS cnt,
             MAX(o.created_at) AS last_at
      FROM ludy_crm.sales_order o
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.party_id = ANY(${allMemberIds}::uuid[])
        AND o.cancelled_at IS NULL
        AND (o.landing_page_id IS NOT NULL OR o.source_channel = 'landing_page')
      GROUP BY o.party_id
    `.execute(ctx.trx),

    // 3. Restock waitlist joins.
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT w.party_id,
             COUNT(*)::text AS cnt,
             MAX(w.created_at) AS last_at
      FROM ludy_crm.restock_waitlist w
      WHERE w.org_id = ${ctx.orgId}::uuid
        AND w.party_id = ANY(${allMemberIds}::uuid[])
        AND w.status IN ('waiting', 'notified')
      GROUP BY w.party_id
    `.execute(ctx.trx),

    // 4. Verified scheduled bookings.
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT b.party_id,
             COUNT(*)::text AS cnt,
             MAX(b.created_at) AS last_at
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.party_id = ANY(${allMemberIds}::uuid[])
        AND b.party_unverified = false
        AND b.status IN ('pending', 'confirmed')
        AND b.cancelled_at IS NULL
      GROUP BY b.party_id
    `.execute(ctx.trx),

    // 5. Email engagement (inbound email replies, customer hub/order link views).
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT ev.party_id,
             COUNT(*)::text AS cnt,
             MAX(ev.occurred_at) AS last_at
      FROM (
        SELECT c.party_id, m.sent_at AS occurred_at
        FROM ludy_kernel.conversation c
        JOIN ludy_kernel.conversation_message m
          ON m.org_id = c.org_id AND m.conversation_id = c.id
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.party_id = ANY(${allMemberIds}::uuid[])
          AND m.direction = 'in'
          AND m.kind = 'email'
          AND m.platform_removed_at IS NULL
        UNION ALL
        SELECT cpl.party_id, cpl.last_viewed_at AS occurred_at
        FROM ludy_crm.customer_portal_link cpl
        WHERE cpl.org_id = ${ctx.orgId}::uuid
          AND cpl.party_id = ANY(${allMemberIds}::uuid[])
          AND cpl.views > 0
          AND cpl.last_viewed_at IS NOT NULL
        UNION ALL
        SELECT so.party_id, sol.first_viewed_at AS occurred_at
        FROM ludy_crm.sales_order_link sol
        JOIN ludy_crm.sales_order so
          ON so.org_id = sol.org_id AND so.id = sol.order_id
        WHERE sol.org_id = ${ctx.orgId}::uuid
          AND so.party_id = ANY(${allMemberIds}::uuid[])
          AND sol.views > 0
          AND sol.first_viewed_at IS NOT NULL
      ) ev
      GROUP BY ev.party_id
    `.execute(ctx.trx),

    // 6. Quote viewed by customer.
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT q.party_id,
             COUNT(*)::text AS cnt,
             MAX(q.first_viewed_at) AS last_at
      FROM ludy_crm.quote q
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND q.party_id = ANY(${allMemberIds}::uuid[])
        AND q.first_viewed_at IS NOT NULL
        AND q.status NOT IN ('declined', 'superseded')
      GROUP BY q.party_id
    `.execute(ctx.trx),

    // 7. Quote requested / active proposal created or sent.
    sql<{ party_id: string; cnt: string; last_at: Date | string }>`
      SELECT q.party_id,
             COUNT(*)::text AS cnt,
             MAX(q.created_at) AS last_at
      FROM ludy_crm.quote q
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND q.party_id = ANY(${allMemberIds}::uuid[])
        AND q.status IN ('draft', 'sent', 'accepted')
      GROUP BY q.party_id
    `.execute(ctx.trx),

    // 8. Repeat paid orders (aggregated across canonical cluster).
    sql<{ canonical_id: string; cnt: string; last_at: Date | string }>`
      SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id,
             COUNT(*)::text AS cnt,
             MAX(COALESCE(o.payment_paid_at, o.confirmed_at, o.created_at)) AS last_at
      FROM ludy_crm.sales_order o
      JOIN ludy_kernel.party p
        ON p.org_id = o.org_id AND p.id = o.party_id
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.party_id = ANY(${allMemberIds}::uuid[])
        AND o.status = 'confirmed'
        AND o.payment_status = 'paid'
        AND o.cancelled_at IS NULL
      GROUP BY COALESCE(p.duplicate_of, p.id)
      HAVING COUNT(*) >= 2
    `.execute(ctx.trx),

    // 9. Negative signal: hard-bounced or complained email suppression.
    sql<{ canonical_id: string; cnt: string; last_at: Date | string }>`
      SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id,
             COUNT(*)::text AS cnt,
             MAX(ms.created_at) AS last_at
      FROM ludy_kernel.party p
      JOIN ludy_kernel.mail_suppression ms
        ON ms.org_id = p.org_id
       AND ms.lifted_at IS NULL
       AND ms.reason IN ('hard_bounce', 'complaint')
       AND p.email IS NOT NULL
       AND pg_catalog.btrim(p.email) <> ''
       AND ms.to_hash = ludy_kernel.mail_address_hash(p.email)
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ANY(${allMemberIds}::uuid[])
        AND p.erased_at IS NULL
      GROUP BY COALESCE(p.duplicate_of, p.id)
    `.execute(ctx.trx),
  ]);

  for (const r of inboxRes.rows) pushSignal(r.party_id, 'inbox_reply', Number(r.cnt), r.last_at);
  for (const r of checkoutRes.rows) pushSignal(r.party_id, 'catalog_checkout', Number(r.cnt), r.last_at);
  for (const r of waitlistRes.rows) pushSignal(r.party_id, 'restock_waitlist', Number(r.cnt), r.last_at);
  for (const r of bookingRes.rows) pushSignal(r.party_id, 'booking_scheduled', Number(r.cnt), r.last_at);
  for (const r of emailEngRes.rows) pushSignal(r.party_id, 'email_engagement', Number(r.cnt), r.last_at);
  for (const r of quoteViewRes.rows) pushSignal(r.party_id, 'quote_viewed', Number(r.cnt), r.last_at);
  for (const r of quoteReqRes.rows) pushSignal(r.party_id, 'quote_requested', Number(r.cnt), r.last_at);
  for (const r of repeatOrderRes.rows) pushSignal(r.canonical_id, 'repeat_paid_order', Number(r.cnt), r.last_at);
  for (const r of bouncedRes.rows) pushSignal(r.canonical_id, 'email_bounced', Number(r.cnt), r.last_at);

  return result;
}

interface PartyDealConvContext {
  openDealCount: number;
  latestDealId: string | null;
  latestDealTitle: string | null;
  latestConversationId: string | null;
}

/**
 * Returns true only when the caller can read every conversation kind across all channels in the org
 * (system worker, owner/admin, or a member/viewer with direct.read and zero channel_access restrictions).
 * When false, queries MUST NOT read shared org-wide lead_score_snapshot rows because their score, tier,
 * top_factors, and last_signal_at may incorporate inbox_reply or email_engagement signals from hidden channels.
 */
async function callerHasFullConversationAccess(ctx: Reader): Promise<boolean> {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT COALESCE(ludy_kernel.conversation_access('direct', NULL::uuid, false), false) AS ok
  `.execute(ctx.trx);
  return Boolean(rows[0]?.ok);
}

async function loadPartyDealAndConvContext(
  ctx: Reader,
  partyIds: readonly string[],
): Promise<Map<string, PartyDealConvContext>> {
  const out = new Map<string, PartyDealConvContext>();
  if (partyIds.length === 0) return out;
  for (const pid of partyIds) {
    out.set(pid, {
      openDealCount: 0,
      latestDealId: null,
      latestDealTitle: null,
      latestConversationId: null,
    });
  }

  // Expand to canonical + merged-duplicate cluster members, matching collectLeadSignalsForParties.
  const { rows: clusterRows } = await sql<{ id: string }>`
    SELECT p.id
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.erased_at IS NULL
      AND (p.id = ANY(${partyIds}::uuid[]) OR p.duplicate_of = ANY(${partyIds}::uuid[]))
  `.execute(ctx.trx);

  const memberSet = new Set<string>(partyIds);
  for (const r of clusterRows) memberSet.add(r.id);
  const allMemberIds = Array.from(memberSet);

  const [dealsRes, convsRes] = await Promise.all([
    sql<{ canonical_id: string; open_cnt: string; latest_deal_id: string | null; latest_deal_title: string | null }>`
      SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id,
             COUNT(*) FILTER (WHERE d.closed_at IS NULL)::text AS open_cnt,
             (ARRAY_AGG(d.id ORDER BY (d.closed_at IS NOT NULL) ASC, d.updated_at DESC))[1] AS latest_deal_id,
             (ARRAY_AGG(d.title ORDER BY (d.closed_at IS NOT NULL) ASC, d.updated_at DESC))[1] AS latest_deal_title
      FROM ludy_crm.deal d
      JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.party_id = ANY(${allMemberIds}::uuid[])
      GROUP BY COALESCE(p.duplicate_of, p.id)
    `.execute(ctx.trx),
    sql<{ canonical_id: string; latest_conv_id: string | null }>`
      SELECT COALESCE(p.duplicate_of, p.id) AS canonical_id,
             (ARRAY_AGG(c.id ORDER BY COALESCE(c.last_message_at, c.opened_at) DESC))[1] AS latest_conv_id
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.party p
        ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ANY(${allMemberIds}::uuid[])
      GROUP BY COALESCE(p.duplicate_of, p.id)
    `.execute(ctx.trx),
  ]);

  for (const row of dealsRes.rows) {
    const entry = out.get(row.canonical_id);
    if (!entry) continue;
    entry.openDealCount = Number(row.open_cnt) || 0;
    entry.latestDealId = row.latest_deal_id;
    entry.latestDealTitle = row.latest_deal_title;
  }
  for (const row of convsRes.rows) {
    const entry = out.get(row.canonical_id);
    if (!entry) continue;
    entry.latestConversationId = row.latest_conv_id;
  }

  return out;
}

/**
 * Recomputes deterministic lead scores for a single canonical party or a bounded batch of active canonical parties,
 * upserting ludy_crm.lead_score_snapshot with previous_score and score_delta tracking.
 */
export async function recomputeLeadScoresInTx(
  ctx: CommandContext,
  options: {
    partyId?: string;
    limit?: number;
    onlyStaleBefore?: string;
    invalidateAllSnapshots?: boolean;
    now?: Date;
  } = {},
): Promise<LeadScoreRecomputeResult> {
  const now = options.now ?? new Date();
  const limit = Math.min(
    LEAD_SCORE_RECOMPUTE_BATCH_MAX,
    Math.max(1, options.limit ?? LEAD_SCORE_RECOMPUTE_BATCH_MAX),
  );

  // Serialize concurrent recomputes for the same org to avoid duplicate upserts or stale deltas.
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`crm.lead_scoring.recompute:${ctx.orgId}`}, 0)
    )
  `.execute(ctx.trx);

  const { rules } = await loadEffectiveLeadScoreRules(ctx);
  let targetPartyIds: string[] = [];

  if (options.partyId) {
    const party = await loadCanonicalActiveParty(ctx, options.partyId);
    targetPartyIds = [party.id];
  } else {
    // Clean up snapshots belonging to erased, merged, or archived parties first.
    await sql`
      DELETE FROM ludy_crm.lead_score_snapshot s
      USING ludy_kernel.party p
      LEFT JOIN ludy_crm.party_profile pp
        ON pp.org_id = p.org_id AND pp.party_id = p.id
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND p.org_id = s.org_id
        AND p.id = s.party_id
        AND (p.erased_at IS NOT NULL OR p.duplicate_of IS NOT NULL OR pp.archived_at IS NOT NULL)
    `.execute(ctx.trx);

    const whereStale = options.onlyStaleBefore
      ? sql`AND (s.computed_at IS NULL OR s.computed_at < ${options.onlyStaleBefore}::timestamptz)`
      : sql``;

    const { rows: partyRows } = await sql<{ id: string }>`
      SELECT p.id
      FROM ludy_kernel.party p
      LEFT JOIN ludy_crm.party_profile pp
        ON pp.org_id = p.org_id AND pp.party_id = p.id
      LEFT JOIN ludy_crm.lead_score_snapshot s
        ON s.org_id = p.org_id AND s.party_id = p.id
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND p.duplicate_of IS NULL
        AND pp.archived_at IS NULL
        ${whereStale}
      ORDER BY s.computed_at ASC NULLS FIRST, p.updated_at DESC, p.id ASC
      LIMIT ${limit}
    `.execute(ctx.trx);
    targetPartyIds = partyRows.map((r) => r.id);
  }

  if (targetPartyIds.length === 0) {
    if (options.invalidateAllSnapshots && !options.partyId) {
      await ctx.trx
        .deleteFrom('ludy_crm.lead_score_snapshot')
        .where('org_id', '=', ctx.orgId)
        .execute();
    }
    return { recomputed: 0, hotCount: 0, warmCount: 0, coldCount: 0 };
  }

  const [signalsByParty, existingSnaps] = await Promise.all([
    collectLeadSignalsForParties(ctx, targetPartyIds),
    ctx.trx
      .selectFrom('ludy_crm.lead_score_snapshot')
      .select(['party_id', 'score'])
      .where('org_id', '=', ctx.orgId)
      .where('party_id', 'in', targetPartyIds)
      .execute(),
  ]);

  if (options.invalidateAllSnapshots && !options.partyId) {
    // Drop every org snapshot after reading previous scores for the immediate batch so contacts beyond
    // LEAD_SCORE_RECOMPUTE_BATCH_MAX never keep stale scores computed under superseded rules.
    await ctx.trx
      .deleteFrom('ludy_crm.lead_score_snapshot')
      .where('org_id', '=', ctx.orgId)
      .execute();
  }

  const prevScoreMap = new Map(existingSnaps.map((s) => [s.party_id, s.score]));
  let hotCount = 0;
  let warmCount = 0;
  let coldCount = 0;

  for (const partyId of targetPartyIds) {
    const computed = computeLeadScoreFromSignals(
      rules,
      signalsByParty.get(partyId) ?? [],
      now,
    );
    const previousScore = prevScoreMap.get(partyId) ?? 0;
    const scoreDelta = Math.max(-100, Math.min(100, computed.score - previousScore));

    if (computed.tier === 'hot') hotCount += 1;
    else if (computed.tier === 'warm') warmCount += 1;
    else coldCount += 1;

    await ctx.trx
      .insertInto('ludy_crm.lead_score_snapshot')
      .values({
        org_id: ctx.orgId,
        id: randomUUID(),
        party_id: partyId,
        score: computed.score,
        previous_score: previousScore,
        score_delta: scoreDelta,
        tier: computed.tier,
        top_factors: JSON.stringify(computed.topFactors),
        last_signal_at: computed.lastSignalAt,
        computed_at: now,
        created_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'party_id']).doUpdateSet({
          previous_score: previousScore,
          score: computed.score,
          score_delta: scoreDelta,
          tier: computed.tier,
          top_factors: JSON.stringify(computed.topFactors),
          last_signal_at: computed.lastSignalAt,
          computed_at: now,
          updated_at: now,
        }),
      )
      .execute();
  }

  return zLeadScoreRecomputeResult.parse({
    recomputed: targetPartyIds.length,
    hotCount,
    warmCount,
    coldCount,
  });
}

// ============================================================================
// Queries
// ============================================================================

export const leadScoreRulesList = defineQuery({
  name: 'crm.lead_scoring.rules.list',
  input: zLeadScoreRulesListInput,
  access: ALL,
  handler: async (ctx): Promise<LeadScoreRulesListResult> => {
    const { rules, customized } = await loadEffectiveLeadScoreRules(ctx);
    return zLeadScoreRulesListResult.parse({ rules, customized });
  },
});

export const leadScoreQueueList = defineQuery({
  name: 'crm.lead_scoring.queue.list',
  input: zLeadScoreQueueListInput,
  access: ALL,
  handler: async (ctx, input): Promise<LeadScoreQueueListResult> => {
    const tierFilter = input.tier ?? 'all';
    const surgingOnly = input.surgingOnly ?? false;
    const search = input.search?.trim() ?? '';
    const limit = input.limit ?? LEAD_SCORE_QUEUE_LIMIT_DEFAULT;
    const offset = input.offset ?? 0;

    // Channel-restricted callers (missing direct.read or scoped via channel_access) must NEVER read
    // shared org-wide lead_score_snapshot rows, because snapshots include inbox/email signals from all channels.
    const fullConvAccess = await callerHasFullConversationAccess(ctx);

    let activeTotal = 0;
    let snapTotal = 0;
    let summaryRow:
      | {
          active_cnt: string;
          snap_cnt: string;
          hot_cnt: string;
          warm_cnt: string;
          cold_cnt: string;
          surging_cnt: string;
          last_computed_at: Date | string | null;
        }
      | undefined;

    if (fullConvAccess) {
      // Check total active canonical parties and materialized snapshots in one query.
      const snapSummary = await sql<{
        active_cnt: string;
        snap_cnt: string;
        hot_cnt: string;
        warm_cnt: string;
        cold_cnt: string;
        surging_cnt: string;
        last_computed_at: Date | string | null;
      }>`
        SELECT COUNT(*)::text AS active_cnt,
               COUNT(s.party_id)::text AS snap_cnt,
               COUNT(*) FILTER (WHERE COALESCE(s.tier, 'cold') = 'hot')::text AS hot_cnt,
               COUNT(*) FILTER (WHERE COALESCE(s.tier, 'cold') = 'warm')::text AS warm_cnt,
               COUNT(*) FILTER (WHERE COALESCE(s.tier, 'cold') = 'cold')::text AS cold_cnt,
               COUNT(*) FILTER (WHERE COALESCE(s.score_delta, 0) >= ${LEAD_SCORE_SURGE_DELTA_MIN})::text AS surging_cnt,
               MAX(s.computed_at) AS last_computed_at
        FROM ludy_kernel.party p
        LEFT JOIN ludy_crm.party_profile pp
          ON pp.org_id = p.org_id AND pp.party_id = p.id
        LEFT JOIN ludy_crm.lead_score_snapshot s
          ON s.org_id = p.org_id AND s.party_id = p.id
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.erased_at IS NULL
          AND p.duplicate_of IS NULL
          AND pp.archived_at IS NULL
      `.execute(ctx.trx);

      summaryRow = snapSummary.rows[0];
      activeTotal = Number(summaryRow?.active_cnt ?? '0');
      snapTotal = Number(summaryRow?.snap_cnt ?? '0');
    } else {
      const countRes = await sql<{ active_cnt: string }>`
        SELECT COUNT(*)::text AS active_cnt
        FROM ludy_kernel.party p
        LEFT JOIN ludy_crm.party_profile pp
          ON pp.org_id = p.org_id AND pp.party_id = p.id
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.erased_at IS NULL
          AND p.duplicate_of IS NULL
          AND pp.archived_at IS NULL
      `.execute(ctx.trx);
      activeTotal = Number(countRes.rows[0]?.active_cnt ?? '0');
    }

    if (activeTotal === 0) {
      return zLeadScoreQueueListResult.parse({
        items: [],
        counts: { all: 0, hot: 0, warm: 0, cold: 0, surging: 0 },
        total: 0,
        hasMore: false,
        nextOffset: null,
        lastComputedAt: null,
      });
    }

    // Fast indexed path when caller has full conversation visibility and every active canonical party has a snapshot.
    if (fullConvAccess && snapTotal > 0 && snapTotal >= activeTotal) {
      const searchPattern = search ? `%${search.replace(/[!%_]/g, '!$&')}%` : null;
      const whereTier = tierFilter === 'all' ? sql`TRUE` : sql`s.tier = ${tierFilter}`;
      const whereSurge = surgingOnly
        ? sql`s.score_delta >= ${LEAD_SCORE_SURGE_DELTA_MIN}`
        : sql`TRUE`;
      const whereSearch = searchPattern
        ? sql`(p.name ILIKE ${searchPattern} ESCAPE '!' OR COALESCE(p.email, '') ILIKE ${searchPattern} ESCAPE '!' OR COALESCE(p.phone, '') ILIKE ${searchPattern} ESCAPE '!')`
        : sql`TRUE`;

      const [pageRes, filteredCountRes] = await Promise.all([
        sql<{
          party_id: string;
          party_name: string;
          party_kind: string;
          email: string | null;
          phone: string | null;
          score: number;
          previous_score: number;
          score_delta: number;
          tier: LeadScoreTier;
          top_factors: unknown;
          last_signal_at: Date | string | null;
          computed_at: Date | string;
        }>`
          SELECT s.party_id,
                 p.name AS party_name,
                 p.kind AS party_kind,
                 p.email,
                 p.phone,
                 s.score,
                 s.previous_score,
                 s.score_delta,
                 s.tier,
                 s.top_factors,
                 s.last_signal_at,
                 s.computed_at
          FROM ludy_crm.lead_score_snapshot s
          JOIN ludy_kernel.party p
            ON p.org_id = s.org_id AND p.id = s.party_id
          LEFT JOIN ludy_crm.party_profile pp
            ON pp.org_id = p.org_id AND pp.party_id = p.id
          WHERE s.org_id = ${ctx.orgId}::uuid
            AND p.erased_at IS NULL
            AND p.duplicate_of IS NULL
            AND pp.archived_at IS NULL
            AND ${whereTier}
            AND ${whereSurge}
            AND ${whereSearch}
          ORDER BY s.score DESC, s.last_signal_at DESC NULLS LAST, s.party_id ASC
          LIMIT ${limit + 1}
          OFFSET ${offset}
        `.execute(ctx.trx),
        sql<{ cnt: string }>`
          SELECT COUNT(*)::text AS cnt
          FROM ludy_crm.lead_score_snapshot s
          JOIN ludy_kernel.party p
            ON p.org_id = s.org_id AND p.id = s.party_id
          LEFT JOIN ludy_crm.party_profile pp
            ON pp.org_id = p.org_id AND pp.party_id = p.id
          WHERE s.org_id = ${ctx.orgId}::uuid
            AND p.erased_at IS NULL
            AND p.duplicate_of IS NULL
            AND pp.archived_at IS NULL
            AND ${whereTier}
            AND ${whereSurge}
            AND ${whereSearch}
        `.execute(ctx.trx),
      ]);

      const hasMore = pageRes.rows.length > limit;
      const pageRows = hasMore ? pageRes.rows.slice(0, limit) : pageRes.rows;
      const extraCtx = await loadPartyDealAndConvContext(
        ctx,
        pageRows.map((r) => r.party_id),
      );

      const items: HotLeadQueueItem[] = pageRows.map((r) => {
        const extra = extraCtx.get(r.party_id);
        return zHotLeadQueueItem.parse({
          partyId: r.party_id,
          partyName: r.party_name,
          partyKind: r.party_kind === 'organization' ? 'organization' : 'person',
          email: r.email,
          phone: r.phone,
          score: r.score,
          previousScore: r.previous_score,
          scoreDelta: r.score_delta,
          tier: r.tier,
          topFactors: parseTopFactors(r.top_factors),
          lastSignalAt: toIso(r.last_signal_at),
          computedAt: toIso(r.computed_at) ?? new Date().toISOString(),
          openDealCount: extra?.openDealCount ?? 0,
          latestDealId: extra?.latestDealId ?? null,
          latestDealTitle: extra?.latestDealTitle ?? null,
          latestConversationId: extra?.latestConversationId ?? null,
        });
      });

      return zLeadScoreQueueListResult.parse({
        items,
        counts: {
          all: activeTotal,
          hot: Number(summaryRow?.hot_cnt ?? '0'),
          warm: Number(summaryRow?.warm_cnt ?? '0'),
          cold: Number(summaryRow?.cold_cnt ?? '0'),
          surging: Number(summaryRow?.surging_cnt ?? '0'),
        },
        total: Number(filteredCountRes.rows[0]?.cnt ?? '0'),
        hasMore,
        nextOffset: hasMore ? offset + limit : null,
        lastComputedAt: toIso(summaryRow?.last_computed_at),
      });
    }

    // Large org (> batch cap, whether un-snapshotted or partially snapshotted) for callers with full
    // conversation visibility: LEFT JOIN snapshots onto all active canonical parties so contacts beyond
    // the batch cap are never hidden from search, pagination, or counts.
    if (fullConvAccess && activeTotal > LEAD_SCORE_RECOMPUTE_BATCH_MAX) {
      const searchPattern = search ? `%${search.replace(/[!%_]/g, '!$&')}%` : null;
      const whereTier = tierFilter === 'all' ? sql`TRUE` : sql`COALESCE(s.tier, 'cold') = ${tierFilter}`;
      const whereSurge = surgingOnly
        ? sql`COALESCE(s.score_delta, 0) >= ${LEAD_SCORE_SURGE_DELTA_MIN}`
        : sql`TRUE`;
      const whereSearch = searchPattern
        ? sql`(p.name ILIKE ${searchPattern} ESCAPE '!' OR COALESCE(p.email, '') ILIKE ${searchPattern} ESCAPE '!' OR COALESCE(p.phone, '') ILIKE ${searchPattern} ESCAPE '!')`
        : sql`TRUE`;

      const [pageRes, filteredCountRes] = await Promise.all([
        sql<{
          party_id: string;
          party_name: string;
          party_kind: string;
          email: string | null;
          phone: string | null;
          score: number;
          previous_score: number;
          score_delta: number;
          tier: LeadScoreTier;
          top_factors: unknown;
          last_signal_at: Date | string | null;
          computed_at: Date | string | null;
        }>`
          SELECT p.id AS party_id,
                 p.name AS party_name,
                 p.kind AS party_kind,
                 p.email,
                 p.phone,
                 COALESCE(s.score, 0) AS score,
                 COALESCE(s.previous_score, 0) AS previous_score,
                 COALESCE(s.score_delta, 0) AS score_delta,
                 COALESCE(s.tier, 'cold') AS tier,
                 COALESCE(s.top_factors, '[]'::jsonb) AS top_factors,
                 s.last_signal_at,
                 s.computed_at
          FROM ludy_kernel.party p
          LEFT JOIN ludy_crm.party_profile pp
            ON pp.org_id = p.org_id AND pp.party_id = p.id
          LEFT JOIN ludy_crm.lead_score_snapshot s
            ON s.org_id = p.org_id AND s.party_id = p.id
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND p.erased_at IS NULL
            AND p.duplicate_of IS NULL
            AND pp.archived_at IS NULL
            AND ${whereTier}
            AND ${whereSurge}
            AND ${whereSearch}
          ORDER BY COALESCE(s.score, 0) DESC, s.last_signal_at DESC NULLS LAST, p.id ASC
          LIMIT ${limit + 1}
          OFFSET ${offset}
        `.execute(ctx.trx),
        sql<{ cnt: string }>`
          SELECT COUNT(*)::text AS cnt
          FROM ludy_kernel.party p
          LEFT JOIN ludy_crm.party_profile pp
            ON pp.org_id = p.org_id AND pp.party_id = p.id
          LEFT JOIN ludy_crm.lead_score_snapshot s
            ON s.org_id = p.org_id AND s.party_id = p.id
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND p.erased_at IS NULL
            AND p.duplicate_of IS NULL
            AND pp.archived_at IS NULL
            AND ${whereTier}
            AND ${whereSurge}
            AND ${whereSearch}
        `.execute(ctx.trx),
      ]);

      const hasMore = pageRes.rows.length > limit;
      const pageRows = hasMore ? pageRes.rows.slice(0, limit) : pageRes.rows;
      const extraCtx = await loadPartyDealAndConvContext(
        ctx,
        pageRows.map((r) => r.party_id),
      );
      const fallbackComputedAt = new Date().toISOString();

      const items: HotLeadQueueItem[] = pageRows.map((r) => {
        const extra = extraCtx.get(r.party_id);
        return zHotLeadQueueItem.parse({
          partyId: r.party_id,
          partyName: r.party_name,
          partyKind: r.party_kind === 'organization' ? 'organization' : 'person',
          email: r.email,
          phone: r.phone,
          score: r.score,
          previousScore: r.previous_score,
          scoreDelta: r.score_delta,
          tier: r.tier,
          topFactors: parseTopFactors(r.top_factors),
          lastSignalAt: toIso(r.last_signal_at),
          computedAt: toIso(r.computed_at) ?? fallbackComputedAt,
          openDealCount: extra?.openDealCount ?? 0,
          latestDealId: extra?.latestDealId ?? null,
          latestDealTitle: extra?.latestDealTitle ?? null,
          latestConversationId: extra?.latestConversationId ?? null,
        });
      });

      return zLeadScoreQueueListResult.parse({
        items,
        counts: {
          all: activeTotal,
          hot: Number(summaryRow?.hot_cnt ?? '0'),
          warm: Number(summaryRow?.warm_cnt ?? '0'),
          cold: Number(summaryRow?.cold_cnt ?? '0'),
          surging: Number(summaryRow?.surging_cnt ?? '0'),
        },
        total: Number(filteredCountRes.rows[0]?.cnt ?? '0'),
        hasMore,
        nextOffset: hasMore ? offset + limit : null,
        lastComputedAt: toIso(summaryRow?.last_computed_at),
      });
    }

    // Zero-setup, partial-snapshot, or channel-restricted live path:
    // - Full-access callers preserve materialized snapshots where present and compute live for un-snapshotted parties.
    // - Channel-restricted callers skip shared snapshots entirely and compute every score strictly under caller RLS.
    const now = new Date();
    const { rules } = await loadEffectiveLeadScoreRules(ctx);
    const liveSearchPattern =
      !fullConvAccess && activeTotal > LEAD_SCORE_RECOMPUTE_BATCH_MAX && search
        ? `%${search.replace(/[!%_]/g, '!$&')}%`
        : null;
    const whereLiveSearch = liveSearchPattern
      ? sql`AND (p.name ILIKE ${liveSearchPattern} ESCAPE '!' OR COALESCE(p.email, '') ILIKE ${liveSearchPattern} ESCAPE '!' OR COALESCE(p.phone, '') ILIKE ${liveSearchPattern} ESCAPE '!')`
      : sql``;
    const { rows: liveParties } = await sql<PartyBasicRow>`
      SELECT p.id, p.name, p.kind, p.email, p.phone
      FROM ludy_kernel.party p
      LEFT JOIN ludy_crm.party_profile pp
        ON pp.org_id = p.org_id AND pp.party_id = p.id
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND p.duplicate_of IS NULL
        AND pp.archived_at IS NULL
        ${whereLiveSearch}
      ORDER BY p.updated_at DESC, p.id ASC
      LIMIT ${LEAD_SCORE_RECOMPUTE_BATCH_MAX}
    `.execute(ctx.trx);

    if (liveParties.length === 0) {
      return zLeadScoreQueueListResult.parse({
        items: [],
        counts: { all: 0, hot: 0, warm: 0, cold: 0, surging: 0 },
        total: 0,
        hasMore: false,
        nextOffset: null,
        lastComputedAt: toIso(summaryRow?.last_computed_at),
      });
    }

    const existingSnaps = new Map<
      string,
      {
        score: number;
        previous_score: number;
        score_delta: number;
        tier: LeadScoreTier;
        top_factors: unknown;
        last_signal_at: Date | string | null;
        computed_at: Date | string;
      }
    >();
    if (fullConvAccess && snapTotal > 0) {
      const snapRows = await ctx.trx
        .selectFrom('ludy_crm.lead_score_snapshot')
        .select([
          'party_id',
          'score',
          'previous_score',
          'score_delta',
          'tier',
          'top_factors',
          'last_signal_at',
          'computed_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where(
          'party_id',
          'in',
          liveParties.map((p) => p.id),
        )
        .execute();
      for (const row of snapRows) {
        existingSnaps.set(row.party_id, {
          score: row.score,
          previous_score: row.previous_score,
          score_delta: row.score_delta,
          tier: row.tier as LeadScoreTier,
          top_factors: row.top_factors,
          last_signal_at: row.last_signal_at,
          computed_at: row.computed_at,
        });
      }
    }

    const unsnapshottedIds = liveParties
      .filter((p) => !existingSnaps.has(p.id))
      .map((p) => p.id);
    const signalsByParty =
      unsnapshottedIds.length > 0
        ? await collectLeadSignalsForParties(ctx, unsnapshottedIds)
        : new Map<string, LeadScoreRawSignal[]>();

    const computedAtIso = now.toISOString();
    const computedAll = liveParties.map((p) => {
      const existing = existingSnaps.get(p.id);
      if (existing) {
        return {
          party: p,
          score: existing.score,
          previousScore: existing.previous_score,
          scoreDelta: existing.score_delta,
          tier: existing.tier,
          topFactors: parseTopFactors(existing.top_factors),
          lastSignalAt: existing.last_signal_at ? new Date(existing.last_signal_at) : null,
          computedAt: toIso(existing.computed_at) ?? computedAtIso,
        };
      }
      const c = computeLeadScoreFromSignals(rules, signalsByParty.get(p.id) ?? [], now);
      return {
        party: p,
        score: c.score,
        previousScore: 0,
        scoreDelta: c.score,
        tier: c.tier,
        topFactors: c.topFactors,
        lastSignalAt: c.lastSignalAt,
        computedAt: computedAtIso,
      };
    });

    computedAll.sort(
      (a, b) =>
        b.score - a.score ||
        (b.lastSignalAt?.getTime() ?? -1) - (a.lastSignalAt?.getTime() ?? -1) ||
        a.party.id.localeCompare(b.party.id),
    );

    const counts = {
      all: computedAll.length,
      hot: computedAll.filter((x) => x.tier === 'hot').length,
      warm: computedAll.filter((x) => x.tier === 'warm').length,
      cold: computedAll.filter((x) => x.tier === 'cold').length,
      surging: computedAll.filter((x) => x.scoreDelta >= LEAD_SCORE_SURGE_DELTA_MIN).length,
    };

    const searchLower = search.toLowerCase();
    const filtered = computedAll.filter((x) => {
      if (tierFilter !== 'all' && x.tier !== tierFilter) return false;
      if (surgingOnly && x.scoreDelta < LEAD_SCORE_SURGE_DELTA_MIN) return false;
      if (searchLower) {
        const hay = `${x.party.name} ${x.party.email ?? ''} ${x.party.phone ?? ''}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });

    const slice = filtered.slice(offset, offset + limit);
    const hasMore = offset + limit < filtered.length;
    const extraCtx = await loadPartyDealAndConvContext(
      ctx,
      slice.map((x) => x.party.id),
    );

    const items: HotLeadQueueItem[] = slice.map((x) => {
      const extra = extraCtx.get(x.party.id);
      return zHotLeadQueueItem.parse({
        partyId: x.party.id,
        partyName: x.party.name,
        partyKind: x.party.kind === 'organization' ? 'organization' : 'person',
        email: x.party.email,
        phone: x.party.phone,
        score: x.score,
        previousScore: x.previousScore,
        scoreDelta: x.scoreDelta,
        tier: x.tier,
        topFactors: x.topFactors,
        lastSignalAt: x.lastSignalAt ? x.lastSignalAt.toISOString() : null,
        computedAt: x.computedAt,
        openDealCount: extra?.openDealCount ?? 0,
        latestDealId: extra?.latestDealId ?? null,
        latestDealTitle: extra?.latestDealTitle ?? null,
        latestConversationId: extra?.latestConversationId ?? null,
      });
    });

    return zLeadScoreQueueListResult.parse({
      items,
      counts,
      total: filtered.length,
      hasMore,
      nextOffset: hasMore ? offset + limit : null,
      lastComputedAt: toIso(summaryRow?.last_computed_at) ?? computedAtIso,
    });
  },
});

export const leadScorePartyGet = defineQuery({
  name: 'crm.lead_scoring.party.get',
  input: zLeadScorePartyGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<LeadScorePartyGetResult> => {
    const [party, fullConvAccess] = await Promise.all([
      loadCanonicalActiveParty(ctx, input.partyId),
      callerHasFullConversationAccess(ctx),
    ]);

    const snap = fullConvAccess
      ? await ctx.trx
          .selectFrom('ludy_crm.lead_score_snapshot')
          .select([
            'party_id',
            'score',
            'previous_score',
            'score_delta',
            'tier',
            'top_factors',
            'last_signal_at',
            'computed_at',
          ])
          .where('org_id', '=', ctx.orgId)
          .where('party_id', '=', party.id)
          .executeTakeFirst()
      : undefined;

    if (snap) {
      return zLeadScorePartyGetResult.parse({
        partyId: party.id,
        score: snap.score,
        previousScore: snap.previous_score,
        scoreDelta: snap.score_delta,
        tier: snap.tier,
        topFactors: parseTopFactors(snap.top_factors),
        lastSignalAt: toIso(snap.last_signal_at),
        computedAt: toIso(snap.computed_at) ?? new Date().toISOString(),
      });
    }

    const now = new Date();
    const { rules } = await loadEffectiveLeadScoreRules(ctx);
    const signals = await collectLeadSignalsForParties(ctx, [party.id]);
    const computed = computeLeadScoreFromSignals(rules, signals.get(party.id) ?? [], now);

    return zLeadScorePartyGetResult.parse({
      partyId: party.id,
      score: computed.score,
      previousScore: 0,
      scoreDelta: computed.score,
      tier: computed.tier,
      topFactors: computed.topFactors,
      lastSignalAt: computed.lastSignalAt ? computed.lastSignalAt.toISOString() : null,
      computedAt: now.toISOString(),
    });
  },
});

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
  return Boolean(killRes.rows[0]?.ai_stopped) || setting?.auto_draft === false;
}

export const leadScoreAiSource = defineQuery({
  name: 'crm.lead_scoring.ai_source',
  input: zLeadScoreSuggestFollowupInput,
  access: STAFF,
  handler: async (ctx, input): Promise<LeadScoreAiSource> => {
    const [aiBlocked, tenant, party, fullConvAccess] = await Promise.all([
      isCrmAiBlocked(ctx),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      loadCanonicalActiveParty(ctx, input.partyId),
      callerHasFullConversationAccess(ctx),
    ]);

    const locale: 'vi' | 'en' =
      input.locale ?? (tenant?.localization_pack === 'global' ? 'en' : 'vi');

    const [snap, extraCtx] = await Promise.all([
      fullConvAccess
        ? ctx.trx
            .selectFrom('ludy_crm.lead_score_snapshot')
            .select(['score', 'previous_score', 'score_delta', 'tier', 'top_factors'])
            .where('org_id', '=', ctx.orgId)
            .where('party_id', '=', party.id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
      loadPartyDealAndConvContext(ctx, [party.id]),
    ]);

    let score = snap?.score ?? 0;
    let previousScore = snap?.previous_score ?? 0;
    let scoreDelta = snap?.score_delta ?? 0;
    let tier: LeadScoreTier = snap?.tier ?? 'cold';
    let topFactors = snap ? parseTopFactors(snap.top_factors) : [];

    if (!snap) {
      const { rules } = await loadEffectiveLeadScoreRules(ctx);
      const signals = await collectLeadSignalsForParties(ctx, [party.id]);
      const computed = computeLeadScoreFromSignals(rules, signals.get(party.id) ?? [], new Date());
      score = computed.score;
      previousScore = 0;
      scoreDelta = computed.score;
      tier = computed.tier;
      topFactors = computed.topFactors;
    }

    const extra = extraCtx.get(party.id);
    return {
      aiBlocked,
      locale,
      orgName: tenant?.name?.trim() || 'Ludy',
      partyId: party.id,
      partyName: party.name,
      score,
      previousScore,
      scoreDelta,
      tier,
      topFactors,
      latestDealTitle: extra?.latestDealTitle ?? null,
      hasOpenDeal: (extra?.openDealCount ?? 0) > 0,
      hasEmail: Boolean(party.email?.trim()),
      hasPhone: Boolean(party.phone?.trim()),
      hasConversation: Boolean(extra?.latestConversationId),
    };
  },
});

// ============================================================================
// Commands (strictly through Runtime.execute())
// ============================================================================

export const leadScoreRulesSave = defineCommand({
  name: 'crm.lead_scoring.rules.save',
  input: zLeadScoreRulesSaveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<LeadScoreRulesSaveResult> => {
    const actorId = userOf(ctx.actor);
    const seen = new Set<LeadScoreSignalType>();
    for (const patch of input.rules) {
      if (seen.has(patch.signalType)) {
        throw new DomainError(
          'LEAD_SCORE_DUPLICATE_RULE',
          422,
          'Mỗi loại tín hiệu chỉ được cấu hình một quy tắc',
        );
      }
      seen.add(patch.signalType);
    }

    const now = new Date();
    const positionBySignal = new Map<LeadScoreSignalType, number>(
      DEFAULT_VN_LEAD_SCORE_RULES.map((r) => [r.signalType, r.position]),
    );

    // Ensure all 9 signal types are persisted when saving so org configuration stays explicit and deterministic.
    const patchMap = new Map(input.rules.map((r) => [r.signalType, r]));
    const { rules: existingRules } = await loadEffectiveLeadScoreRules(ctx);
    const existingBySignal = new Map(existingRules.map((r) => [r.signalType, r]));

    for (const signalType of LEAD_SCORE_SIGNAL_TYPES) {
      const patch = patchMap.get(signalType);
      const current = existingBySignal.get(signalType);
      const points = patch?.points ?? current?.points ?? 0;
      const decayDays = patch?.decayDays ?? current?.decayDays ?? 30;
      const active = patch?.active ?? current?.active ?? true;
      const position = positionBySignal.get(signalType) ?? 0;

      await ctx.trx
        .insertInto('ludy_crm.lead_score_rule')
        .values({
          org_id: ctx.orgId,
          id: randomUUID(),
          signal_type: signalType,
          points,
          decay_days: decayDays,
          active,
          position,
          created_at: now,
          updated_at: now,
          updated_by: actorId,
        })
        .onConflict((oc) =>
          oc.columns(['org_id', 'signal_type']).doUpdateSet({
            points,
            decay_days: decayDays,
            active,
            position,
            updated_at: now,
            updated_by: actorId,
          }),
        )
        .execute();
    }

    const recomputed = await recomputeLeadScoresInTx(ctx, { now, invalidateAllSnapshots: true });
    const { rules } = await loadEffectiveLeadScoreRules(ctx);

    ctx.audit({
      targetType: 'crm.lead_score_rule',
      targetId: rules[0]?.id ?? ctx.orgId,
      ruleCount: rules.length,
      recomputed: recomputed.recomputed,
    });

    return zLeadScoreRulesSaveResult.parse({
      rules,
      recomputed: recomputed.recomputed,
    });
  },
});

export const leadScoreRulesReset = defineCommand({
  name: 'crm.lead_scoring.rules.reset',
  input: zLeadScoreRulesResetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx): Promise<LeadScoreRulesResetResult> => {
    userOf(ctx.actor);
    const now = new Date();
    await ctx.trx
      .deleteFrom('ludy_crm.lead_score_rule')
      .where('org_id', '=', ctx.orgId)
      .execute();

    const recomputed = await recomputeLeadScoresInTx(ctx, { now, invalidateAllSnapshots: true });
    const { rules } = await loadEffectiveLeadScoreRules(ctx);

    ctx.audit({
      targetType: 'crm.lead_score_rule',
      targetId: ctx.orgId,
      resetToDefaults: true,
      recomputed: recomputed.recomputed,
    });

    return zLeadScoreRulesResetResult.parse({
      rules,
      recomputed: recomputed.recomputed,
    });
  },
});

export const leadScoreRecompute = defineCommand({
  name: 'crm.lead_scoring.recompute',
  input: zLeadScoreRecomputeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<LeadScoreRecomputeResult> => {
    const result = await recomputeLeadScoresInTx(ctx, {
      ...(input.partyId !== undefined ? { partyId: input.partyId } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.onlyStaleBefore !== undefined ? { onlyStaleBefore: input.onlyStaleBefore } : {}),
    });
    ctx.audit({
      targetType: 'crm.lead_score_snapshot',
      targetId: input.partyId ?? ctx.orgId,
      recomputed: result.recomputed,
      hotCount: result.hotCount,
      warmCount: result.warmCount,
      coldCount: result.coldCount,
    });
    return result;
  },
});

export const leadScoreCreateFollowupTask = defineCommand({
  name: 'crm.lead_scoring.create_followup_task',
  input: zLeadScoreCreateFollowupTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  handler: async (ctx, input): Promise<LeadScoreCreateFollowupTaskResult> => {
    userOf(ctx.actor);
    const party = await loadCanonicalActiveParty(ctx, input.partyId);

    let resolvedDealId: string | null = null;
    if (input.dealId) {
      const clusterRows = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where((eb) => eb.or([eb('id', '=', party.id), eb('duplicate_of', '=', party.id)]))
        .execute();
      const clusterIds = new Set(clusterRows.map((row) => row.id));
      const deal = await ctx.trx
        .selectFrom('ludy_crm.deal')
        .select(['id', 'party_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.dealId)
        .executeTakeFirst();
      if (!deal || !clusterIds.has(deal.party_id)) {
        throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội bán hàng này');
      }
      resolvedDealId = deal.id;
    }

    const created = await ctx.run<{ id: string }>('crm.activity.create', {
      kind: 'note',
      partyId: party.id,
      ...(resolvedDealId ? { dealId: resolvedDealId } : {}),
      title: input.title,
      summary: input.notes?.trim() || input.title,
      nextStepText: input.title,
      ...(input.dueOn ? { nextStepDueOn: input.dueOn } : {}),
      createNextStepTask: true,
    });

    ctx.audit({
      targetType: 'crm.lead_score_snapshot',
      targetId: party.id,
      activityId: created.id,
      hasDeal: Boolean(resolvedDealId),
    });

    return zLeadScoreCreateFollowupTaskResult.parse({
      activityId: created.id,
      partyId: party.id,
      dealId: resolvedDealId,
      title: input.title,
      dueOn: input.dueOn ?? null,
    });
  },
});

export const leadScoringQueries = [
  leadScoreRulesList,
  leadScoreQueueList,
  leadScorePartyGet,
  leadScoreAiSource,
] as const;

export const leadScoringCommands = [
  leadScoreRulesSave,
  leadScoreRulesReset,
  leadScoreRecompute,
  leadScoreCreateFollowupTask,
] as const;
