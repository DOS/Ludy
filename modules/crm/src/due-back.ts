// SPDX-License-Identifier: AGPL-3.0-only
// Customer due-back reminder per booking type (`crm.wake.due_back`, `crm.due_back.list`, `crm.due_back.snooze`, #8179;
// plan docs/plan/crm.md section 12; ADR-0051 decision 13):
// Deterministic, zero-AI rule identifying canonical customers (`COALESCE(party.duplicate_of, party.id)`, non-erased)
// who are due back for an active booking event type:
//   1. Confirmed, ended bookings (`status = 'confirmed'`, `ends_at <= now()`, `party_unverified = false`) on an active
//      event type, collapsed by distinct Vietnam calendar visit day so same-day double bookings never produce a 0-day gap.
//   2. No upcoming confirmed verified booking (`status = 'confirmed'`, `party_unverified = false`, `ends_at > now()`)
//      for that event type across any party in the canonical cluster (requiring `party_unverified = false` prevents
//      unauthenticated public-page spoofing from suppressing legitimate due-back reminders).
//   3. Latest attended booking is not snoozed (`due_back_snoozed_until IS NULL OR due_back_snoozed_until <= now()`).
//   4. Due day (`due_on`, Vietnam calendar):
//      - When `event_type.due_back_days` is set: `last_visit_day + due_back_days` (works even after 1 attended visit).
//      - Otherwise (zero setup): requires >= 2 distinct visit days; `last_visit_day + (last_visit_day - prev_visit_day) + 7`.
//   5. Due window: `due_on <= today_vn` and `due_on >= today_vn - 60` (60-day lookback so an old backlog is not news;
//      `due_on` never moves during the window, so Dy is woken at most once per customer and type per due window).
//   6. Excludes PDPL-erased contacts and opted-out contacts:
//      - Email unsubscriptions (`ludy_email.subscription.status = 'unsubscribed'`) filtered directly in SQL via
//        `notUnsubscribedEmailSql` before `LIMIT`/`OFFSET`.
//      - Mail suppression (`ludy_kernel.mail_suppression`, scope `all`/`marketing`) filtered directly in SQL for browser
//        queries (`includeMailSuppression: true`), and post-filtered fail-closed outside `mcp_company` via SYSTEM-only
//        `kernel.mail.suppressed_parties` in `apps/kernel/src/mcp-wake-engage.ts` because `mail_suppression` carries
//        `mcp_sealed_closed`.
import { sql } from 'kysely';
import { z } from 'zod';
import { notUnsubscribedEmailSql } from '@ludy/kernel';
import {
  DUE_BACK_LOOKBACK_DAYS,
  DUE_BACK_OVERDUE_BUFFER_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  vietnamToday,
  zDueBackCustomersList,
  zDueBackSnoozeInput,
  zDueBackSnoozed,
  type DueBackCustomerItem,
  type DueBackCustomersList,
  type DueBackSnoozed,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;

export interface DueBackCustomerRow {
  partyId: string;
  partyName: string;
  eventTypeId: string;
  eventTypeTitle: string;
  lastBookingId: string;
  lastVisitOn: string;
  dueOn: string;
  daysOverdue: number;
  visitCount: number;
  expectedGapDays: number;
  usesTypeDefault: boolean;
  conversationId: string | null;
}

interface RawDueBackRow {
  party_id: string;
  party_name: string;
  event_type_id: string;
  event_type_title: string;
  last_booking_id: string;
  last_visit_on: string;
  due_on: string;
  days_overdue: number;
  visit_count: number;
  expected_gap_days: number;
  uses_type_default: boolean;
  conversation_id: string | null;
}

export async function queryDueBackCustomers(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed'>,
  opts: {
    limit?: number;
    offset?: number;
    now?: Date;
    includeMailSuppression?: boolean;
    includeConversation?: boolean;
  } = {},
): Promise<DueBackCustomerRow[]> {
  const now = opts.now ?? new Date();
  const todayVn = vietnamToday(now);
  const limit = Math.min(Math.max(1, opts.limit ?? ENGAGE_WAKE_ROWS_MAX), ENGAGE_WAKE_ROWS_MAX);
  const offset = Math.max(0, opts.offset ?? 0);
  const includeMailSuppression = opts.includeMailSuppression !== false;
  const includeConversation = opts.includeConversation === true;
  const messengerCutoff = new Date(now.getTime() - DAY_MS);

  const mailSuppressionFilter = includeMailSuppression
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
          WHERE pm.canonical_party_id = dc.party_id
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
          WHERE pm.canonical_party_id = dc.party_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM party_members pm
          JOIN ludy_kernel.conversation c
            ON c.org_id = ${ctx.orgId}::uuid
           AND c.party_id = pm.member_party_id
          JOIN ludy_kernel.conversation_identity ci
            ON ci.org_id = c.org_id
           AND ci.id = c.identity_id
           AND ci.erased_at IS NULL
           AND ci.provider = 'email'
           AND ci.external_user_id IS NOT NULL
           AND pg_catalog.btrim(ci.external_user_id) <> ''
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND ms.to_hash = ludy_kernel.mail_address_hash(ci.external_user_id)
          WHERE pm.canonical_party_id = dc.party_id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_crm.booking sb
          JOIN party_members pm
            ON pm.canonical_party_id = dc.party_id
           AND pm.member_party_id = sb.party_id
          JOIN ludy_kernel.mail_suppression ms
            ON ms.org_id = ${ctx.orgId}::uuid
           AND ms.lifted_at IS NULL
           AND ms.scope IN ('all', 'marketing')
           AND sb.email IS NOT NULL
           AND pg_catalog.btrim(sb.email) <> ''
           AND ms.to_hash = ludy_kernel.mail_address_hash(sb.email)
          WHERE sb.org_id = ${ctx.orgId}::uuid
            AND sb.status = 'confirmed'
            AND sb.party_unverified = false
        )`
    : sql``;

  const conversationSelect = includeConversation
    ? sql`
        (
          SELECT c.id
          FROM party_members pm
          JOIN ludy_kernel.conversation c
            ON c.org_id = ${ctx.orgId}::uuid
           AND c.party_id = pm.member_party_id
          JOIN ludy_kernel.channel_connection cc
            ON cc.org_id = c.org_id
           AND cc.id = c.channel_connection_id
          JOIN ludy_kernel.conversation_identity ci
            ON ci.org_id = c.org_id
           AND ci.id = c.identity_id
           AND ci.erased_at IS NULL
          WHERE pm.canonical_party_id = dc.party_id
            AND cc.status = 'active'
            AND c.sender_unverified = false
            AND ludy_kernel.conversation_access(c.kind, c.channel_connection_id, true)
            AND (
              (c.kind = 'email' AND cc.provider = 'email')
              OR (c.kind = 'direct' AND cc.provider = 'telegram' AND cc.chat_state = 'on' AND c.external_thread_id NOT LIKE 'b:%')
              OR (c.kind = 'direct' AND cc.provider = 'zalo_oa' AND c.reply_window_until IS NOT NULL AND c.reply_window_until > ${now}::timestamptz)
              OR (c.kind = 'direct' AND cc.provider = 'facebook_page' AND c.last_inbound_at IS NOT NULL AND c.last_inbound_at > ${messengerCutoff}::timestamptz)
            )
          ORDER BY
            COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at) DESC NULLS LAST,
            c.id DESC
          LIMIT 1
        ) AS conversation_id`
    : sql`NULL::uuid AS conversation_id`;

  const { rows } = await sql<RawDueBackRow>`
    WITH attended_bookings AS (
      SELECT
        kp.id AS party_id,
        kp.name AS party_name,
        b.event_type_id,
        et.title AS event_type_title,
        et.due_back_days,
        b.id AS booking_id,
        (b.ends_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS visit_day,
        b.ends_at,
        b.due_back_snoozed_until
      FROM ludy_crm.booking b
      JOIN ludy_crm.event_type et
        ON et.org_id = b.org_id
       AND et.id = b.event_type_id
       AND et.active = true
      JOIN ludy_kernel.party p
        ON p.org_id = b.org_id
       AND p.id = b.party_id
       AND p.erased_at IS NULL
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'confirmed'
        AND b.party_id IS NOT NULL
        AND b.party_unverified = false
        AND b.ends_at <= ${now}::timestamptz
    ),
    visit_days AS (
      SELECT DISTINCT ON (ab.party_id, ab.event_type_id, ab.visit_day)
        ab.party_id,
        ab.party_name,
        ab.event_type_id,
        ab.event_type_title,
        ab.due_back_days,
        ab.booking_id,
        ab.visit_day,
        ab.ends_at,
        ab.due_back_snoozed_until
      FROM attended_bookings ab
      ORDER BY ab.party_id, ab.event_type_id, ab.visit_day DESC, ab.ends_at DESC, ab.booking_id DESC
    ),
    ranked_visits AS (
      SELECT
        vd.*,
        ROW_NUMBER() OVER (PARTITION BY vd.party_id, vd.event_type_id ORDER BY vd.visit_day DESC) AS rn,
        COUNT(*) OVER (PARTITION BY vd.party_id, vd.event_type_id)::int AS visit_count,
        LEAD(vd.visit_day) OVER (PARTITION BY vd.party_id, vd.event_type_id ORDER BY vd.visit_day DESC) AS prev_visit_day
      FROM visit_days vd
    ),
    due_candidates AS (
      SELECT
        rv.party_id,
        rv.party_name,
        rv.event_type_id,
        rv.event_type_title,
        rv.booking_id AS last_booking_id,
        rv.visit_day AS last_visit_day,
        rv.visit_count,
        CASE
          WHEN rv.due_back_days IS NOT NULL THEN rv.due_back_days
          ELSE (rv.visit_day - rv.prev_visit_day)
        END AS expected_gap_days,
        (rv.due_back_days IS NOT NULL) AS uses_type_default,
        CASE
          WHEN rv.due_back_days IS NOT NULL THEN (rv.visit_day + rv.due_back_days)
          ELSE (rv.visit_day + (rv.visit_day - rv.prev_visit_day) + ${DUE_BACK_OVERDUE_BUFFER_DAYS}::int)
        END AS due_on
      FROM ranked_visits rv
      WHERE rv.rn = 1
        AND (rv.due_back_snoozed_until IS NULL OR rv.due_back_snoozed_until <= ${now}::timestamptz)
        AND (
          rv.due_back_days IS NOT NULL
          OR (rv.prev_visit_day IS NOT NULL AND (rv.visit_day - rv.prev_visit_day) >= 1)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_crm.booking ub
          JOIN ludy_kernel.party up
            ON up.org_id = ub.org_id
           AND up.id = ub.party_id
           AND up.erased_at IS NULL
          WHERE ub.org_id = ${ctx.orgId}::uuid
            AND ub.event_type_id = rv.event_type_id
            AND ub.status = 'confirmed'
            AND ub.party_id IS NOT NULL
            AND ub.party_unverified = false
            AND ub.ends_at > ${now}::timestamptz
            AND COALESCE(up.duplicate_of, up.id) = rv.party_id
        )
    ),
    in_window AS (
      SELECT dc.*
      FROM due_candidates dc
      WHERE dc.due_on <= ${todayVn}::date
        AND dc.due_on >= (${todayVn}::date - ${DUE_BACK_LOOKBACK_DAYS}::int)
    ),
    party_members AS (
      SELECT DISTINCT
        iw.party_id AS canonical_party_id,
        p.id AS member_party_id,
        p.email AS member_email
      FROM in_window iw
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid
       AND p.erased_at IS NULL
       AND (
         COALESCE(p.duplicate_of, p.id) = iw.party_id
         OR p.company_id = iw.party_id
       )
    )
    SELECT
      dc.party_id,
      dc.party_name,
      dc.event_type_id,
      dc.event_type_title,
      dc.last_booking_id,
      dc.last_visit_day::text AS last_visit_on,
      dc.due_on::text AS due_on,
      GREATEST(0, (${todayVn}::date - dc.due_on))::int AS days_overdue,
      dc.visit_count,
      dc.expected_gap_days::int AS expected_gap_days,
      dc.uses_type_default,
      ${conversationSelect}
    FROM in_window dc
    WHERE true
      ${notUnsubscribedEmailSql(ctx, sql.raw('dc.party_id'))}
      ${mailSuppressionFilter}
    ORDER BY dc.due_on DESC, dc.party_id ASC, dc.event_type_id ASC
    LIMIT ${limit} OFFSET ${offset}`.execute(ctx.trx);

  return rows.map((r) => ({
    partyId: r.party_id,
    partyName: r.party_name,
    eventTypeId: r.event_type_id,
    eventTypeTitle: r.event_type_title,
    lastBookingId: r.last_booking_id,
    lastVisitOn: r.last_visit_on,
    dueOn: r.due_on,
    daysOverdue: r.days_overdue,
    visitCount: r.visit_count,
    expectedGapDays: r.expected_gap_days,
    usesTypeDefault: r.uses_type_default,
    conversationId: r.conversation_id,
  }));
}

// Browser query for owners and admins on the CRM Deals -> Next Steps screen (#8179): works with AI off.
export const crmDueBackCustomersList = defineQuery({
  name: 'crm.due_back.list',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<DueBackCustomersList> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới dùng được truy vấn này');
    }
    const items: DueBackCustomerItem[] = await queryDueBackCustomers(ctx, {
      limit: ENGAGE_WAKE_ROWS_MAX,
      offset: 0,
      includeMailSuppression: true,
      includeConversation: true,
    });
    return zDueBackCustomersList.parse({
      items,
      overdueBufferDays: DUE_BACK_OVERDUE_BUFFER_DAYS,
      lookbackDays: DUE_BACK_LOOKBACK_DAYS,
    });
  },
});

// Browser command for owners and admins to snooze a due-back customer item for 7, 14, or 30 days (#8179).
// Updates `due_back_snoozed_until` on the customer's latest attended booking; audit records ids and days only (zero PII).
export const crmDueBackSnooze = defineCommand({
  name: 'crm.due_back.snooze',
  input: zDueBackSnoozeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.booking', id: input.bookingId }),
  handler: async (ctx, input): Promise<DueBackSnoozed> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới dùng được lệnh này');
    }
    const booking = await ctx.trx
      .selectFrom('ludy_crm.booking')
      .select(['id', 'party_id', 'event_type_id', 'status', 'ends_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.bookingId)
      .where('status', '=', 'confirmed')
      .where('party_id', 'is not', null)
      .where('party_unverified', '=', false)
      .where('ends_at', '<=', ctx.now)
      .forUpdate()
      .executeTakeFirst();
    if (!booking || booking.party_id === null) {
      throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
    }
    const { rows: canonicalRows } = await sql<{ canonical_party_id: string }>`
      SELECT kp.id AS canonical_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ${booking.party_id}::uuid
        AND p.erased_at IS NULL
      LIMIT 1`.execute(ctx.trx);
    const canonicalPartyId = canonicalRows[0]?.canonical_party_id;
    if (!canonicalPartyId) {
      throw new DomainError('BOOKING_NOT_FOUND', 404, 'Không tìm thấy lịch hẹn này');
    }
    const { rows: newerRows } = await sql<{ id: string }>`
      SELECT nb.id
      FROM ludy_crm.booking nb
      JOIN ludy_kernel.party np
        ON np.org_id = nb.org_id
       AND np.id = nb.party_id
       AND np.erased_at IS NULL
      WHERE nb.org_id = ${ctx.orgId}::uuid
        AND nb.event_type_id = ${booking.event_type_id}::uuid
        AND nb.status = 'confirmed'
        AND nb.party_id IS NOT NULL
        AND nb.party_unverified = false
        AND COALESCE(np.duplicate_of, np.id) = ${canonicalPartyId}::uuid
        AND nb.id <> ${booking.id}::uuid
        AND (
          nb.ends_at > ${ctx.now}::timestamptz
          OR (
            nb.ends_at <= ${ctx.now}::timestamptz
            AND (
              (nb.ends_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
              nb.ends_at,
              nb.id
            ) > (
              (${booking.ends_at}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
              ${booking.ends_at}::timestamptz,
              ${booking.id}::uuid
            )
          )
        )
      LIMIT 1`.execute(ctx.trx);
    if (newerRows.length > 0) {
      throw new DomainError('DUE_BACK_BOOKING_STALE', 409, 'Khách hàng đã có lịch hẹn mới hơn cho loại dịch vụ này; hãy tải lại danh sách');
    }
    const snoozedUntil = new Date(ctx.now.getTime() + input.days * DAY_MS);
    await ctx.trx
      .updateTable('ludy_crm.booking')
      .set({ due_back_snoozed_until: snoozedUntil })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', booking.id)
      .execute();
    ctx.audit({
      bookingId: booking.id,
      partyId: booking.party_id,
      eventTypeId: booking.event_type_id,
      days: input.days,
    });
    return zDueBackSnoozed.parse({
      bookingId: booking.id,
      snoozedUntil: snoozedUntil.toISOString(),
    });
  },
});

export const dueBackCommands = [crmDueBackSnooze];
export const dueBackQueries = [crmDueBackCustomersList];
