// SPDX-License-Identifier: AGPL-3.0-only
// Google review ask rule (`crm.wake.review_asks` / `crm.review_asks.list`, #8180; extends #6827; ADR-0051 decision 13):
// Deterministic, zero-AI, strictly non-gated rule (Google policy forbids review gating and incentives):
//   1. The org has the Social inbox enabled and at least one active Google Business Profile connection with a valid `place_id`.
//   2. A canonical customer (`COALESCE(party.duplicate_of, party.id)`, non-erased) becomes eligible when either:
//      - a confirmed sales order's goods lines (`kind = 'item'`) are all delivered (non-reversed) at least 3 days ago, OR
//      - a confirmed booking with a verified party (`party_unverified = false`) ended at least 1 day ago.
//   3. No rule input reads sentiment, rating, star score, or message text: every eligible customer is selected identically.
//   4. Customer has not been asked in the last 180 days (no `engage.review_ask_sent` activity on any member of the canonical party,
//      and no in-flight review-ask reply currently queued/sending/unknown).
//   5. Customer has a live, verified, repliable thread:
//      - Messenger within 24 hours of `last_inbound_at` (never Meta's 7-day `HUMAN_AGENT` support window),
//      - Zalo OA within `reply_window_until`,
//      - Telegram with `chat_state = 'on'` (non-business), OR
//      - Email,
//      with a non-erased `conversation_identity` (and `conversation_access(..., true)` for browser queries).
//   6. Customer is not opted out (for browser queries: checked directly against `ludy_kernel.mail_suppression` + Email subscriptions;
//      for `crm.wake.review_asks` under `mcp_company`, `apps/kernel/src/mcp-wake-engage.ts` additionally post-filters through
//      the SYSTEM-only `kernel.mail.suppressed_parties` read, fail-closed on error, because `mail_suppression` has `mcp_sealed_closed`).
import { sql } from 'kysely';
import { activeGoogleReviewLinks } from '@ludy/kernel';
import {
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  GOOGLE_REVIEW_LINK_PREFIX,
  REVIEW_ASK_ACTIVITY_KIND,
  REVIEW_ASK_BOOKING_DELAY_DAYS,
  REVIEW_ASK_COOLDOWN_DAYS,
  REVIEW_ASK_ORDER_DELAY_DAYS,
  vietnamToday,
  zReviewAsksList,
  zReviewAsksListInput,
  type ReviewAskChannel,
  type ReviewAskSource,
  type ReviewAsksList,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const DAY_MS = 86_400_000;
const UI_REVIEW_ASK_LOOKBACK_DAYS = 30;

interface DueReviewAskRow {
  partyId: string;
  conversationId: string;
  source: ReviewAskSource;
  sourceId: string;
  on: string;
  channel: ReviewAskChannel;
}

interface RawReviewAskRow {
  party_id: string;
  conversation_id: string;
  source: ReviewAskSource;
  source_id: string;
  on_day: string;
  channel: ReviewAskChannel;
}

async function isSocialInboxAvailable(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'appEnabled'>,
  requireInstalledModule: boolean,
): Promise<boolean> {
  if (requireInstalledModule) {
    if (ctx.appEnabled) return ctx.appEnabled('social');
    if (!ctx.installed('social')) return false;
  }
  const res = await sql<{ on: boolean }>`SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'social') AS on`.execute(ctx.trx);
  return res.rows[0]?.on === true;
}

export async function queryDueReviewAsks(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'appEnabled'>,
  opts: {
    limit?: number;
    offset?: number;
    now?: Date;
    lookbackDays?: number;
    includeMailSuppression: boolean;
    requireSocialApp?: boolean;
    requireConversationWriteAccess?: boolean;
    viewerUserId?: string;
    source?: ReviewAskSource;
    sourceIds?: readonly string[];
  },
): Promise<DueReviewAskRow[]> {
  if (opts.sourceIds !== undefined && opts.sourceIds.length === 0) return [];

  if (!(await isSocialInboxAvailable(ctx, opts.requireSocialApp === true))) return [];

  const now = opts.now ?? new Date();
  const lookbackDays = opts.lookbackDays ?? ENGAGE_WAKE_LOOKBACK_DAYS;
  const limit = Math.min(Math.max(1, opts.limit ?? ENGAGE_WAKE_ROWS_MAX), ENGAGE_WAKE_ROWS_MAX);
  const offset = Math.max(0, opts.offset ?? 0);

  // Fast exit when the org has no active Google Business Profile location with a verified Place ID.
  const gbpCheck = await sql<{ ok: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = ${ctx.orgId}::uuid
        AND cc.provider = 'google_business'
        AND cc.status = 'active'
        AND cc.place_id IS NOT NULL
    ) AS ok`.execute(ctx.trx);
  if (!gbpCheck.rows[0]?.ok) return [];

  const orderMaxDay = vietnamToday(new Date(now.getTime() - REVIEW_ASK_ORDER_DELAY_DAYS * DAY_MS));
  const orderMinDay = vietnamToday(new Date(now.getTime() - (REVIEW_ASK_ORDER_DELAY_DAYS + lookbackDays) * DAY_MS));
  const bookingMaxAt = new Date(now.getTime() - REVIEW_ASK_BOOKING_DELAY_DAYS * DAY_MS);
  const bookingMinAt = new Date(now.getTime() - (REVIEW_ASK_BOOKING_DELAY_DAYS + lookbackDays) * DAY_MS);
  const cooldownCutoff = new Date(now.getTime() - REVIEW_ASK_COOLDOWN_DAYS * DAY_MS);
  const viewerId = opts.viewerUserId ?? null;
  const includeOrders = opts.source === undefined || opts.source === 'order';
  const includeBookings = opts.source === undefined || opts.source === 'booking';
  const uniqueSourceIds = opts.sourceIds ? [...new Set(opts.sourceIds)] : null;

  const orderScopeSql = !includeOrders
    ? sql`AND FALSE`
    : uniqueSourceIds !== null
      ? sql`AND o.id = ANY(${uniqueSourceIds}::uuid[])`
      : sql``;

  const bookingScopeSql = !includeBookings
    ? sql`AND FALSE`
    : uniqueSourceIds !== null
      ? sql`AND b.id = ANY(${uniqueSourceIds}::uuid[])`
      : sql``;

  const suppressionSql = opts.includeMailSuppression
    ? sql`
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND pm.member_email IS NOT NULL
           AND pg_catalog.btrim(pm.member_email) <> ''
           AND ms.to_hash = ludy_kernel.mail_address_hash(pm.member_email)
          WHERE pm.canonical_party_id = cd.party_id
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
           AND ms.scope IN ('all', 'marketing')
           AND ms.to_hash = ludy_kernel.mail_address_hash(cp.value_norm)
          WHERE pm.canonical_party_id = cd.party_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          JOIN ludy_kernel.conversation_identity ci
            ON ci.org_id = ${ctx.orgId}::uuid
           AND ci.party_id = pm.member_party_id
           AND ci.provider = 'email'
           AND ci.erased_at IS NULL
           AND ci.external_user_id IS NOT NULL
           AND pg_catalog.btrim(ci.external_user_id) <> ''
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
          WHERE pm.canonical_party_id = cd.party_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM party_conversations pc
          INNER JOIN ludy_kernel.conversation_identity ci
            ON ci.org_id = ${ctx.orgId}::uuid
           AND ci.id = pc.identity_id
           AND ci.provider = 'email'
           AND ci.erased_at IS NULL
           AND ci.external_user_id IS NOT NULL
           AND pg_catalog.btrim(ci.external_user_id) <> ''
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
          WHERE pc.party_id = cd.party_id
        )`
    : sql``;

  // Filter Email unsubscriptions directly in SQL before LIMIT/OFFSET so pagination stays exact without drift (#8180).
  const emailUnsubSql = ctx.installed('email')
    ? sql`
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          JOIN ludy_kernel.contact_point cp
            ON cp.org_id = ${ctx.orgId}::uuid
           AND cp.party_id = pm.member_party_id
           AND cp.kind = 'email'
           AND cp.erased_at IS NULL
          JOIN ludy_email.subscription sub
            ON sub.org_id = cp.org_id
           AND sub.contact_point_id = cp.id
           AND sub.status = 'unsubscribed'
          WHERE pm.canonical_party_id = cd.party_id
        )`
    : sql``;

  const writeAccessSql = opts.requireConversationWriteAccess
    ? sql`AND ludy_kernel.conversation_access(pc.kind, pc.channel_connection_id, true)`
    : sql``;

  const { rows } = await sql<RawReviewAskRow>`
    WITH candidate_orders AS (
      SELECT o.id, o.org_id, o.party_id
      FROM ludy_crm.sales_order o
      JOIN ludy_crm.deal dl
        ON dl.org_id = o.org_id AND dl.id = o.deal_id
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.status = 'confirmed'
        AND (${viewerId}::uuid IS NULL OR dl.owner_user_id = ${viewerId}::uuid)
        ${orderScopeSql}
        AND EXISTS (
          SELECT 1
          FROM ludy_crm.sales_order_delivery d
          WHERE d.org_id = o.org_id
            AND d.order_id = o.id
            AND d.kind = 'delivery'
            AND d.delivered_on >= ${orderMinDay}::date
            AND d.delivered_on <= ${orderMaxDay}::date
        )
    ),
    delivered_orders AS (
      SELECT
        kp.id AS party_id,
        'order'::text AS source,
        co.id AS source_id,
        od.last_delivered_on::text AS on_day,
        ((od.last_delivered_on::text || 'T00:00:00+07:00')::timestamptz) AS sort_at
      FROM candidate_orders co
      JOIN ludy_kernel.party p
        ON p.org_id = co.org_id AND p.id = co.party_id AND p.erased_at IS NULL
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      JOIN LATERAL (
        SELECT
          COUNT(*)::int AS goods_count,
          COUNT(ad.delivered_on)::int AS delivered_count,
          MAX(ad.delivered_on) AS last_delivered_on
        FROM ludy_crm.sales_order_line l
        LEFT JOIN LATERAL (
          SELECT d.delivered_on
          FROM ludy_crm.sales_order_delivery d
          WHERE d.org_id = l.org_id
            AND d.order_id = l.order_id
            AND d.line_no = l.line_no
            AND d.kind = 'delivery'
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_crm.sales_order_delivery r
              WHERE r.org_id = d.org_id
                AND r.reverses_id = d.id
                AND r.kind = 'reversal'
            )
          ORDER BY d.created_at DESC, d.id DESC
          LIMIT 1
        ) ad ON true
        WHERE l.org_id = co.org_id
          AND l.order_id = co.id
          AND l.kind = 'item'
      ) od ON true
      WHERE od.goods_count > 0
        AND od.delivered_count = od.goods_count
        AND od.last_delivered_on <= ${orderMaxDay}::date
        AND od.last_delivered_on >= ${orderMinDay}::date
    ),
    attended_bookings AS (
      SELECT
        kp.id AS party_id,
        'booking'::text AS source,
        b.id AS source_id,
        (b.ends_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS on_day,
        b.ends_at AS sort_at
      FROM ludy_crm.booking b
      JOIN ludy_crm.event_type et
        ON et.org_id = b.org_id AND et.id = b.event_type_id
      LEFT JOIN ludy_kernel.calendar_event ev
        ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
      JOIN ludy_kernel.party p
        ON p.org_id = b.org_id AND p.id = b.party_id AND p.erased_at IS NULL
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'confirmed'
        AND b.party_id IS NOT NULL
        AND b.party_unverified = false
        AND b.ends_at <= ${bookingMaxAt}::timestamptz
        AND b.ends_at >= ${bookingMinAt}::timestamptz
        ${bookingScopeSql}
        AND (
          ${viewerId}::uuid IS NULL
          OR et.host_user_id = ${viewerId}::uuid
          OR ev.user_id = ${viewerId}::uuid
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.calendar_event h
            WHERE h.org_id = b.org_id
              AND h.id = ANY (b.hold_event_ids)
              AND h.user_id = ${viewerId}::uuid
          )
        )
    ),
    all_candidates AS (
      SELECT * FROM delivered_orders
      UNION ALL
      SELECT * FROM attended_bookings
    ),
    -- One eligible source per canonical customer (newest completion first), never gated by sentiment or rating.
    candidates AS (
      SELECT DISTINCT ON (ac.party_id)
        ac.party_id,
        ac.source,
        ac.source_id,
        ac.on_day,
        ac.sort_at
      FROM all_candidates ac
      ORDER BY ac.party_id, ac.sort_at DESC, ac.source_id DESC
    ),
    party_members AS (
      SELECT
        cd.party_id AS canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM candidates cd
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.erased_at IS NULL
       AND (
         COALESCE(p.duplicate_of, p.id) = cd.party_id
         OR p.company_id = cd.party_id
       )
    ),
    party_conversations AS (
      SELECT
        pm.canonical_party_id AS party_id,
        c.id AS conversation_id,
        c.channel_connection_id,
        c.kind,
        c.external_thread_id,
        c.identity_id,
        c.sender_unverified,
        c.last_inbound_at,
        c.reply_window_until,
        cc.provider,
        cc.status AS connection_status,
        cc.chat_state,
        COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at) AS thread_last_at
      FROM party_members pm
      JOIN ludy_kernel.conversation c
        ON c.org_id = ${ctx.orgId}::uuid
       AND c.party_id = pm.member_party_id
      JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    ),
    -- Exclude any customer asked within the last 180 days, with an in-flight review ask, or opted out.
    eligible_parties AS (
      SELECT
        cd.party_id,
        cd.source,
        cd.source_id,
        cd.on_day,
        cd.sort_at
      FROM candidates cd
      WHERE NOT EXISTS (
        SELECT 1
        FROM party_members pm
        JOIN ludy_kernel.activity a
          ON a.org_id = ${ctx.orgId}::uuid
         AND a.record_type = 'kernel.party'
         AND a.record_id = pm.member_party_id
         AND a.kind = ${REVIEW_ASK_ACTIVITY_KIND}
         AND a.occurred_at >= ${cooldownCutoff}::timestamptz
        WHERE pm.canonical_party_id = cd.party_id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM party_conversations pc
        JOIN ludy_kernel.conversation_message m
          ON m.org_id = ${ctx.orgId}::uuid
         AND m.conversation_id = pc.conversation_id
         AND m.direction = 'out'
         AND m.send_state IN ('queued', 'sending', 'unknown')
         AND m.body LIKE ${`%${GOOGLE_REVIEW_LINK_PREFIX}%`}
        WHERE pc.party_id = cd.party_id
      )
      ${suppressionSql}
      ${emailUnsubSql}
    ),
    -- Repliable Messenger (24h window only, never HUMAN_AGENT 7d), Zalo OA (within window), Telegram (chat on), or Email thread with live identity.
    repliable_thread AS (
      SELECT DISTINCT ON (pc.party_id)
        pc.party_id,
        pc.conversation_id,
        pc.provider AS channel
      FROM party_conversations pc
      JOIN eligible_parties ep ON ep.party_id = pc.party_id
      INNER JOIN ludy_kernel.conversation_identity ci
        ON ci.org_id = ${ctx.orgId}::uuid
       AND ci.id = pc.identity_id
       AND ci.erased_at IS NULL
      WHERE pc.connection_status = 'active'
        AND pc.sender_unverified = false
        AND (pc.external_thread_id NOT LIKE 'private:%' OR pc.last_inbound_at IS NOT NULL)
        ${writeAccessSql}
        AND (
          (
            pc.kind = 'email'
            AND pc.provider = 'email'
            AND (pc.reply_window_until IS NULL OR pc.reply_window_until > ${now}::timestamptz)
          )
          OR (
            pc.kind = 'direct'
            AND pc.provider = 'facebook_page'
            AND pc.last_inbound_at IS NOT NULL
            AND pc.last_inbound_at + interval '24 hours' > ${now}::timestamptz
            AND pc.reply_window_until IS NOT NULL
            AND pc.reply_window_until > ${now}::timestamptz
          )
          OR (
            pc.kind = 'direct'
            AND pc.provider = 'zalo_oa'
            AND pc.reply_window_until IS NOT NULL
            AND pc.reply_window_until > ${now}::timestamptz
          )
          OR (
            pc.kind = 'direct'
            AND pc.provider = 'telegram'
            AND pc.chat_state = 'on'
            AND pc.external_thread_id NOT LIKE 'b:%'
            AND (pc.reply_window_until IS NULL OR pc.reply_window_until > ${now}::timestamptz)
          )
        )
      ORDER BY
        pc.party_id,
        pc.thread_last_at DESC NULLS LAST,
        pc.conversation_id DESC
    )
    SELECT
      ep.party_id,
      rt.conversation_id,
      ep.source,
      ep.source_id,
      ep.on_day,
      rt.channel
    FROM eligible_parties ep
    JOIN repliable_thread rt ON rt.party_id = ep.party_id
    ORDER BY ep.sort_at DESC, ep.party_id ASC
    LIMIT ${limit} OFFSET ${offset}`.execute(ctx.trx);

  return rows.map((r) => ({
    partyId: r.party_id,
    conversationId: r.conversation_id,
    source: r.source,
    sourceId: r.source_id,
    on: r.on_day,
    channel: r.channel,
  }));
}

// Browser-only query for the order and booking screens ("Mời đánh giá" button, works with AI off, #8180).
// Scoped to the whole org for owners/admins and to own deals/bookings + writable conversations for members. Refuses MCP grants.
const crmReviewAsksList = defineQuery({
  name: 'crm.review_asks.list',
  input: zReviewAsksListInput,
  access: STAFF,
  handler: async (ctx, input): Promise<ReviewAsksList> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên trình duyệt mới dùng được truy vấn này');
    }
    if (!(await isSocialInboxAvailable(ctx, true))) {
      return zReviewAsksList.parse({ items: [], reviewLinks: [] });
    }
    const reviewLinks = await activeGoogleReviewLinks(ctx);
    if (reviewLinks.length === 0) {
      return zReviewAsksList.parse({ items: [], reviewLinks: [] });
    }
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    const items = await queryDueReviewAsks(ctx, {
      limit: ENGAGE_WAKE_ROWS_MAX,
      offset: 0,
      lookbackDays: UI_REVIEW_ASK_LOOKBACK_DAYS,
      includeMailSuppression: true,
      requireSocialApp: true,
      requireConversationWriteAccess: true,
      ...(isManager ? {} : { viewerUserId: ctx.actor.userId }),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.sourceIds !== undefined ? { sourceIds: input.sourceIds } : {}),
    });
    return zReviewAsksList.parse({ items, reviewLinks });
  },
});

export const reviewAskQueries = [crmReviewAsksList];
