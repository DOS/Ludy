// SPDX-License-Identifier: AGPL-3.0-only
// The CRM's side of Engage's wake rules (#3862, E3 of epic #3857; contract in packages/kernel-contract/src/engage-wake.ts): one small R0 read, `crm.wake.facts`, that the wake sweep runs as an AI coworker's grant
// (in its sealed context, a company grant's consenting owner or admin) and that answers only ids, a day and an amount:
//   - the open follow-ups of a sent quote nobody answered (`quote_unanswered`, the CRM's next step raised N days after the quote was sent, N set in Settings; the same step Home lists in "Hôm nay cần bạn"):
//     the step, its deal, the day the quote was sent and the DEAL's amount (not the quote's total) with the deal's own currency, raised in the last week (so connecting a wake-up late does not wake the coworker about old steps);
//   - the confirmed bookings that start tomorrow (Vietnam's calendar).
// A read gives at most ENGAGE_WAKE_ROWS_MAX rows of each list from `offset`; the sweep asks for the next page while a list came back full. Never a customer's name, a contact, a deal's title, a quote number, a note, a guest's words or a link: the answer goes through the contract's strict schema before it leaves. It writes nothing and calls no model.
import { sql } from 'kysely';
import {
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_ROWS_MAX,
  ENGAGE_WAKE_SHIPMENT_STATUSES,
  ORDER_UNPAID_WAKE_HOURS,
  normalizeSelfServiceOrderVipTier,
  vietnamToday,
  zEngageWakeCrm,
  zEngageWakeCrmCsatLow,
  zEngageWakeCrmDueBack,
  zEngageWakeCrmInput,
  zEngageWakeCrmOrderReturnClaims,
  zEngageWakeCrmReferrals,
  zEngageWakeCrmReviewAsks,
  zEngageWakeCrmShipments,
  zEngageWakeCrmSignals,
  zEngageWakeCrmZnsUnknown,
  zEngageWakeOffsetInput,
  zEngageWakeSelfServiceOrders,
  type EngageWakeCrm,
  type EngageWakeCrmCsatLow,
  type EngageWakeCrmDueBack,
  type EngageWakeCrmOrderReturnClaims,
  type EngageWakeCrmReferrals,
  type EngageWakeCrmReviewAsks,
  type EngageWakeCrmShipments,
  type EngageWakeCrmSignals,
  type EngageWakeCrmZnsUnknown,
  type EngageWakeSelfServiceOrders,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineQuery, requireMcpGrant } from '@ludy/kernel-runtime';
import { queryDueBackCustomers } from './due-back.ts';
import { queryQuietCustomers, QUIET_CUSTOMERS_MAX, quietCustomerDays } from './quiet-customers.ts';
import { queryDueReviewAsks } from './review-asks.ts';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const VIETNAM_OFFSET = '+07:00';

export const crmWakeFacts = defineQuery({
  name: 'crm.wake.facts',
  input: zEngageWakeCrmInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrm> => {
    // A company grant's alone: the CRM's whole book is the owner's and admin's, so a member-bound grant (and a member) has no way in.
    if (ctx.actor.type !== 'user' || ctx.actor.mcp?.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty hoặc chủ sở hữu, quản trị viên mới dùng được truy vấn này');
    const now = new Date();
    const todayVn = vietnamToday(now);
    const tomorrow = vietnamToday(new Date(now.getTime() + DAY_MS));
    const from = new Date(`${tomorrow}T00:00:00${VIETNAM_OFFSET}`);
    const to = new Date(from.getTime() + DAY_MS);
    const raisedSince = new Date(now.getTime() - 7 * DAY_MS);
    const overdueSince = vietnamToday(new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS));

    const steps = await sql<{ step_id: string; deal_id: string; since_on: string; amount: string; currency: string }>`
      SELECT n.id AS step_id, n.deal_id, n.since_on::text AS since_on, d.amount::text AS amount, d.currency
      FROM ludy_crm.deal_next_step n
      JOIN ludy_crm.deal d ON d.org_id = n.org_id AND d.id = n.deal_id
      WHERE n.org_id = ${ctx.orgId}::uuid AND n.status = 'open' AND n.reason = 'quote_unanswered'
        AND (n.snoozed_until IS NULL OR n.snoozed_until <= ${now}::timestamptz)
        AND n.raised_at >= ${raisedSince}::timestamptz AND d.closed_at IS NULL
        AND EXISTS (
          SELECT 1 FROM ludy_crm.quote q
          WHERE q.org_id = d.org_id AND q.deal_id = d.id AND q.status = 'sent' AND q.customer_response_at IS NULL
        )
      ORDER BY n.since_on DESC, n.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const bookings = await sql<{ booking_id: string; on: string }>`
      SELECT b.id AS booking_id, (b.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS on
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid AND b.status = 'confirmed' AND b.starts_at >= ${from}::timestamptz AND b.starts_at < ${to}::timestamptz
      ORDER BY b.starts_at, b.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const noShowBookings = await sql<{ booking_id: string; event_type_id: string; on: string }>`
      SELECT b.id AS booking_id, b.event_type_id, (b.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS on
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'no_show'
        AND b.no_show_at >= ${raisedSince}::timestamptz
      ORDER BY b.no_show_at DESC, b.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    // Compute the full bounded quiet-customer candidate list at most once per wake pass (on page 0, and never
    // when the caller disabled it, e.g. Social app off, #8203). Mail suppression is hidden by `mcp_sealed_closed`
    // inside `mcp_company` and post-filtered by the sweep via SYSTEM-only `kernel.mail.suppressed_parties`.
    const quietThresholdDays =
      input.offset === 0 && input.includeQuietCustomers !== false ? (await quietCustomerDays(ctx)).quietCustomerDays : undefined;
    const quiet =
      input.offset === 0 && input.includeQuietCustomers !== false
        ? await queryQuietCustomers(ctx, {
            limit: QUIET_CUSTOMERS_MAX,
            offset: 0,
            now,
            includeMailSuppression: ctx.actor.mcp === undefined,
            thresholdDays: quietThresholdDays,
          })
        : [];

    const paidQuotes = await sql<{ quote_id: string; deal_id: string; paid_on: string; amount: string; currency: string }>`
      SELECT q.id AS quote_id,
             q.deal_id,
             (q.payment_paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS paid_on,
             pg_catalog.trim_scale(COALESCE(q.payment_paid_amount, q.total))::text AS amount,
             q.currency
      FROM ludy_crm.quote q
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND q.status IN ('sent', 'accepted')
        AND q.payment_status = 'paid'
        AND q.payment_paid_at IS NOT NULL
        AND q.payment_paid_at >= ${raisedSince}::timestamptz
      ORDER BY q.payment_paid_at DESC, q.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const overdueQuotes = await sql<{ quote_id: string; deal_id: string; valid_until: string; amount: string; currency: string }>`
      SELECT q.id AS quote_id,
             q.deal_id,
             q.valid_until::text AS valid_until,
             pg_catalog.trim_scale(
               CASE
                 WHEN q.status = 'accepted' AND lo.id IS NOT NULL
                   THEN GREATEST(lo.total - COALESCE(lo.gift_card_applied_amount, 0), 0)
                 ELSE GREATEST(q.total - COALESCE(q.gift_card_applied_amount, 0), 0)
               END
             )::text AS amount,
             q.currency
      FROM ludy_crm.quote q
      JOIN ludy_crm.deal d ON d.org_id = q.org_id AND d.id = q.deal_id
      LEFT JOIN ludy_crm.sales_order lo
        ON lo.org_id = q.org_id AND lo.quote_id = q.id AND lo.status <> 'cancelled'
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND q.status IN ('sent', 'accepted')
        AND q.payment_status = 'unpaid'
        AND q.valid_until < ${todayVn}::date
        AND q.valid_until >= ${overdueSince}::date
        AND NOT (q.status = 'sent' AND q.customer_response_at IS NOT NULL)
        AND (d.closed_at IS NULL OR q.status = 'accepted')
        AND NOT (
          q.status = 'accepted'
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order o
            WHERE o.org_id = q.org_id AND o.quote_id = q.id AND (o.status = 'cancelled' OR o.payment_status <> 'unpaid')
          )
        )
        AND (
          CASE
            WHEN q.status = 'accepted' AND lo.id IS NOT NULL
              THEN GREATEST(lo.total - COALESCE(lo.gift_card_applied_amount, 0), 0)
            ELSE GREATEST(q.total - COALESCE(q.gift_card_applied_amount, 0), 0)
          END
        ) > 0
      ORDER BY q.valid_until DESC, q.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const unpaidOrderBefore = new Date(now.getTime() - ORDER_UNPAID_WAKE_HOURS * 3_600_000);
    const unpaidOrders = await sql<{ order_id: string; confirmed_on: string; amount: string; currency: string }>`
      SELECT o.id AS order_id,
             (o.confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS confirmed_on,
             pg_catalog.trim_scale(GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0))::text AS amount,
             o.currency
      FROM ludy_crm.sales_order o
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = o.org_id AND q.id = o.quote_id
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.status = 'confirmed'
        AND o.payment_status = 'unpaid'
        AND o.total > 0
        AND (q.id IS NULL OR q.payment_status = 'unpaid')
        AND GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0) > 0
        AND NOT EXISTS (
          SELECT 1 FROM ludy_crm.sales_order_payment_milestone m
          WHERE m.org_id = o.org_id AND m.order_id = o.id
        )
        AND o.confirmed_at <= ${unpaidOrderBefore}::timestamptz
        AND o.confirmed_at >= ${raisedSince}::timestamptz
      ORDER BY o.confirmed_at DESC, o.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    // Booking deposit wake facts (#12388, Wave F2): zero-PII ids, Vietnam days, and VND amounts only.
    const depositPendingBefore = new Date(now.getTime() - 15 * 60_000);
    const bookingsDepositPending = await sql<{
      booking_id: string;
      event_type_id: string;
      expires_on: string;
      amount: string;
      currency: string;
    }>`
      SELECT b.id AS booking_id,
             b.event_type_id,
             (b.deposit_expires_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS expires_on,
             pg_catalog.trim_scale(b.deposit_amount)::text AS amount,
             b.deposit_currency AS currency
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'awaiting_deposit'
        AND b.deposit_status = 'pending'
        AND b.deposit_amount IS NOT NULL
        AND b.deposit_currency IS NOT NULL
        AND b.deposit_expires_at IS NOT NULL
        AND b.deposit_expires_at > ${now}::timestamptz
        AND b.created_at <= ${depositPendingBefore}::timestamptz
        AND b.created_at >= ${raisedSince}::timestamptz
      ORDER BY b.deposit_expires_at ASC, b.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const bookingsDepositConfirmed = await sql<{
      booking_id: string;
      event_type_id: string;
      paid_on: string;
      amount: string;
      currency: string;
    }>`
      SELECT b.id AS booking_id,
             b.event_type_id,
             (b.deposit_paid_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS paid_on,
             pg_catalog.trim_scale(COALESCE(b.deposit_paid_amount, b.deposit_amount))::text AS amount,
             b.deposit_currency AS currency
      FROM ludy_crm.booking b
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'confirmed'
        AND b.deposit_status = 'paid'
        AND b.deposit_paid_at IS NOT NULL
        AND b.deposit_currency IS NOT NULL
        AND b.deposit_paid_at >= ${raisedSince}::timestamptz
      ORDER BY b.deposit_paid_at DESC, b.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    // Held to the contract before it leaves: ids, days, channel enum and an amount; never names, titles or messages.
    return zEngageWakeCrm.parse({
      quoteSteps: steps.rows.map((r) => ({ stepId: r.step_id, dealId: r.deal_id, sinceOn: r.since_on, dealAmount: r.amount, currency: r.currency })),
      bookingsTomorrow: bookings.rows.map((r) => ({ bookingId: r.booking_id, on: r.on })),
      bookingsNoShow: noShowBookings.rows.map((r) => ({ bookingId: r.booking_id, eventTypeId: r.event_type_id, on: r.on })),
      quietCustomers: quiet.map((q) => ({
        partyId: q.partyId,
        dealId: q.dealId,
        conversationId: q.conversationId,
        channel: q.channel,
        lastContactOn: q.lastContactOn,
      })),
      quotesPaid: paidQuotes.rows.map((r) => ({
        quoteId: r.quote_id,
        dealId: r.deal_id,
        paidOn: r.paid_on,
        amount: r.amount,
        currency: r.currency,
      })),
      quotesOverdue: overdueQuotes.rows.map((r) => ({
        quoteId: r.quote_id,
        dealId: r.deal_id,
        validUntil: r.valid_until,
        amount: r.amount,
        currency: r.currency,
      })),
      ordersUnpaid: unpaidOrders.rows.map((r) => ({
        orderId: r.order_id,
        confirmedOn: r.confirmed_on,
        amount: r.amount,
        currency: r.currency,
      })),
      bookingsDepositPending: bookingsDepositPending.rows.map((r) => ({
        bookingId: r.booking_id,
        eventTypeId: r.event_type_id,
        expiresOn: r.expires_on,
        amount: r.amount,
        currency: r.currency,
      })),
      bookingsDepositConfirmed: bookingsDepositConfirmed.rows.map((r) => ({
        bookingId: r.booking_id,
        eventTypeId: r.event_type_id,
        paidOn: r.paid_on,
        amount: r.amount,
        currency: r.currency,
      })),
    });
  },
});

const instantOf = (value: Date | string): string => new Date(value).toISOString();

// The CRM's two more rules for the wake (#6818, wave 2): a sent quote the customer opened (`engage.quote_viewed`; the attention query that Home uses is per person and refuses agents, so this is its ids-only twin) and a
// deal whose follow-up step the CRM raised because it went quiet or passed its expected close (`engage.deal_stale`, the same step the daily rule raises and Home lists). Both look back a week, so connecting a wake-up late
// does not wake the coworker about old news. Ids, a reason word, an instant and a day: never a deal's title, a quote's number or a customer. Company grants alone, as `crm.wake.facts`; it writes nothing and calls no model.
export const crmWakeSignals = defineQuery({
  name: 'crm.wake.signals',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmSignals> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);

    // The first opening of a sent quote of a deal that is still open: on the quote itself or on any of its links, the earlier of the two (the instant never moves, so the wake's key never changes; LEAST ignores a NULL, so a
    // quote opened only through a link counts). Only quotes opened in the last week are grouped; an older first opening is filtered again after the grouping.
    const viewed = await sql<{ quote_id: string; deal_id: string; viewed_at: Date }>`
      SELECT v.quote_id, v.deal_id, v.viewed_at
      FROM (
        SELECT q.id AS quote_id, q.deal_id, LEAST(q.first_viewed_at, pg_catalog.min(ql.first_viewed_at)) AS viewed_at
        FROM ludy_crm.quote q
        JOIN ludy_crm.deal d ON d.org_id = q.org_id AND d.id = q.deal_id
        LEFT JOIN ludy_crm.quote_link ql ON ql.org_id = q.org_id AND ql.quote_id = q.id AND ql.first_viewed_at IS NOT NULL
        WHERE q.org_id = ${ctx.orgId}::uuid AND q.status = 'sent' AND q.customer_response_at IS NULL AND q.number IS NOT NULL AND d.closed_at IS NULL
          AND (q.first_viewed_at >= ${since}::timestamptz OR EXISTS (
            SELECT 1 FROM ludy_crm.quote_link w WHERE w.org_id = q.org_id AND w.quote_id = q.id AND w.first_viewed_at >= ${since}::timestamptz))
        GROUP BY q.id, q.deal_id, q.first_viewed_at
      ) v
      WHERE v.viewed_at IS NOT NULL AND v.viewed_at >= ${since}::timestamptz
      ORDER BY v.viewed_at DESC, v.quote_id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const stale = await sql<{ step_id: string; deal_id: string; reason: string; since_on: string }>`
      SELECT n.id AS step_id, n.deal_id, n.reason, n.since_on::text AS since_on
      FROM ludy_crm.deal_next_step n
      JOIN ludy_crm.deal d ON d.org_id = n.org_id AND d.id = n.deal_id
      WHERE n.org_id = ${ctx.orgId}::uuid AND n.status = 'open' AND n.reason IN ('no_activity', 'past_close')
        AND (n.snoozed_until IS NULL OR n.snoozed_until <= ${now}::timestamptz)
        AND n.raised_at >= ${since}::timestamptz AND d.closed_at IS NULL
      ORDER BY n.raised_at DESC, n.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    return zEngageWakeCrmSignals.parse({
      quotesViewed: viewed.rows.map((r) => ({ quoteId: r.quote_id, dealId: r.deal_id, viewedAt: instantOf(r.viewed_at) })),
      dealsStale: stale.rows.map((r) => ({ stepId: r.step_id, dealId: r.deal_id, reason: r.reason, sinceOn: r.since_on })),
    });
  },
});

// Shipment tracking wake facts (#8176): ids, a closed tracking status word, and Vietnam calendar days only.
// Never returns tracking codes, recipient names, phone numbers, addresses, or money. Company grants alone.
export const crmWakeShipments = defineQuery({
  name: 'crm.wake.shipments',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmShipments> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const unshippedBefore = new Date(now.getTime() - DAY_MS);

    const updates = await sql<{ order_id: string; shipment_id: string; status: string; on: string }>`
      SELECT s.order_id, s.id AS shipment_id, s.status,
             (s.status_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS on
      FROM ludy_crm.sales_order_shipment s
      JOIN ludy_crm.sales_order o ON o.org_id = s.org_id AND o.id = s.order_id
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.carrier IN ('ghn', 'ghtk', 'viettel_post')
        AND s.status IN (${sql.join(ENGAGE_WAKE_SHIPMENT_STATUSES.map((st) => sql`${st}`))})
        AND (s.status <> 'cancelled' OR s.tracking_code IS NOT NULL)
        AND s.status_at IS NOT NULL
        AND s.status_at >= ${since}::timestamptz
        AND o.status = 'confirmed'
      ORDER BY s.status_at DESC, s.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    const unshipped = await sql<{ order_id: string; confirmed_on: string }>`
      SELECT o.id AS order_id,
             (o.confirmed_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS confirmed_on
      FROM ludy_crm.sales_order o
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.status = 'confirmed'
        AND o.confirmed_at <= ${unshippedBefore}::timestamptz
        AND o.confirmed_at >= ${since}::timestamptz
        AND EXISTS (
          SELECT 1 FROM ludy_crm.shipping_carrier_config cfg
          WHERE cfg.org_id = o.org_id AND cfg.carrier IN ('ghn', 'ghtk', 'viettel_post') AND cfg.enabled = true
        )
        AND EXISTS (
          SELECT 1 FROM ludy_crm.sales_order_line l
          WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item'
            AND l.quantity IS NOT NULL
            AND (
              SELECT COALESCE(pg_catalog.sum(d.quantity), 0)
              FROM ludy_crm.sales_order_delivery d
              WHERE d.org_id = l.org_id AND d.order_id = l.order_id AND d.line_no = l.line_no AND d.kind = 'delivery'
                AND NOT EXISTS (
                  SELECT 1 FROM ludy_crm.sales_order_delivery r
                  WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
                )
            ) < l.quantity
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_crm.sales_order_shipment s
          WHERE s.org_id = o.org_id AND s.order_id = o.id
            AND s.status NOT IN ('quoting', 'quoted', 'failed', 'cancelled')
        )
      ORDER BY o.confirmed_at DESC, o.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    return zEngageWakeCrmShipments.parse({
      shipmentUpdates: updates.rows.map((r) => ({ orderId: r.order_id, shipmentId: r.shipment_id, status: r.status, on: r.on })),
      ordersUnshipped: unshipped.rows.map((r) => ({ orderId: r.order_id, confirmedOn: r.confirmed_on })),
    });
  },
});

// Google review ask wake facts (#8180, ADR-0051 decision 13): ids, closed source enum, and Vietnam calendar day only.
// Never returns customer names, review links, messages, ratings, or sentiment. Company grants of owner/admin alone.
// Mail suppression is post-filtered outside `mcp_company` via `kernel.mail.suppressed_parties` in `mcp-wake-engage.ts` (fail-closed).
const crmWakeReviewAsks = defineQuery({
  name: 'crm.wake.review_asks',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmReviewAsks> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const items = await queryDueReviewAsks(ctx, {
      limit: ENGAGE_WAKE_ROWS_MAX,
      offset: input.offset,
      includeMailSuppression: false,
    });
    return zEngageWakeCrmReviewAsks.parse({
      items: items.map((r) => ({
        partyId: r.partyId,
        conversationId: r.conversationId,
        source: r.source,
        sourceId: r.sourceId,
        on: r.on,
      })),
    });
  },
});

// Customer due-back wake facts (#8179, ADR-0051 decision 13): ids and Vietnam calendar dueOn day only.
// Never returns customer names, contact details, booking notes, or event type titles. Company grants of owner/admin alone.
// Mail suppression is post-filtered outside `mcp_company` via `kernel.mail.suppressed_parties` in `mcp-wake-engage.ts` (fail-closed).
const crmWakeDueBack = defineQuery({
  name: 'crm.wake.due_back',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmDueBack> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const items = await queryDueBackCustomers(ctx, {
      limit: ENGAGE_WAKE_ROWS_MAX,
      offset: input.offset,
      includeMailSuppression: false,
      includeConversation: false,
    });
    return zEngageWakeCrmDueBack.parse({
      items: items.map((r) => ({
        partyId: r.partyId,
        eventTypeId: r.eventTypeId,
        lastBookingId: r.lastBookingId,
        dueOn: r.dueOn,
      })),
    });
  },
});

// Deal referral won wake facts (#8184, ADR-0051 decision 13): ids and Vietnam wonOn calendar day only.
// Never returns customer names, referrer names, deal titles, amounts, or messages. Company grants of owner/admin alone.
// Uses `referral_won_at` (stamped once on first win) so moving a deal back and forth never raises `engage.referral_won` twice.
const crmWakeReferrals = defineQuery({
  name: 'crm.wake.referrals',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmReferrals> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp === undefined || ctx.actor.mcp.kind === 'member') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
    }
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const { rows } = await sql<{ deal_id: string; referrer_party_id: string; won_on: string }>`
      SELECT d.id AS deal_id,
             d.referred_by_party_id AS referrer_party_id,
             (d.referral_won_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS won_on
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      JOIN ludy_kernel.party rp ON rp.org_id = d.org_id AND rp.id = d.referred_by_party_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.referred_by_party_id IS NOT NULL
        AND d.referral_won_at IS NOT NULL
        AND d.referral_won_at >= ${since}::timestamptz
        AND s.kind = 'won'
        AND rp.erased_at IS NULL
      ORDER BY d.referral_won_at DESC, d.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);
    return zEngageWakeCrmReferrals.parse({
      items: rows.map((r) => ({
        dealId: r.deal_id,
        referrerPartyId: r.referrer_party_id,
        wonOn: r.won_on,
      })),
    });
  },
});

// Zalo ZNS unknown-send wake facts (#8428; follow-up to #8201 / #8366; ADR-0051 decision 13):
// ids, closed targetKind enum ('booking' | 'order'), and Vietnam settled calendar day only.
// Never returns phone numbers, phone hashes, customer names, template text, error text, or provider IDs.
// Company grants of owner/admin alone.
const crmWakeZnsUnknown = defineQuery({
  name: 'crm.wake.zns_unknown',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmZnsUnknown> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const { rows } = await sql<{ send_id: string; booking_id: string | null; order_id: string | null; on: string }>`
      SELECT s.id AS send_id,
             s.booking_id,
             s.order_id,
             (s.settled_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS on
      FROM ludy_crm.booking_zns_send s
      WHERE s.org_id = ${ctx.orgId}::uuid
        AND s.status = 'unknown'
        AND s.settled_at IS NOT NULL
        AND s.settled_at >= ${since}::timestamptz
        AND (s.booking_id IS NOT NULL OR s.order_id IS NOT NULL)
      ORDER BY s.settled_at DESC, s.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);
    return zEngageWakeCrmZnsUnknown.parse({
      items: rows
        .map((r) => {
          const targetKind = r.booking_id !== null ? ('booking' as const) : ('order' as const);
          const targetId = r.booking_id ?? r.order_id;
          return targetId ? { sendId: r.send_id, targetKind, targetId, on: r.on } : null;
        })
        .filter((item): item is { sendId: string; targetKind: 'booking' | 'order'; targetId: string; on: string } => item !== null),
    });
  },
});

// Self-service landing-page order wake facts (#12504, Wave G1; ADR-0051 decision 13):
// ids, closed status/payment/tier enums, Vietnam placed date, decimal amount, and currency only (ZERO customer PII).
// Company grants of owner/admin alone.
const crmWakeSelfServiceOrders = defineQuery({
  name: 'crm.wake.self_service_orders',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeSelfServiceOrders> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const { rows } = await sql<{
      order_id: string;
      page_id: string;
      status: string;
      payment_status: string;
      placed_on: string;
      amount: string;
      currency: string;
      tier_code: string | null;
    }>`
      SELECT o.id AS order_id,
             o.landing_page_id AS page_id,
             o.status,
             o.payment_status,
             (o.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS placed_on,
             o.total::text AS amount,
             o.currency,
             pl.effective_tier_code AS tier_code
      FROM ludy_crm.sales_order o
      LEFT JOIN ludy_crm.party_loyalty pl
        ON pl.org_id = o.org_id AND pl.party_id = o.party_id
      WHERE o.org_id = ${ctx.orgId}::uuid
        AND o.source_channel = 'landing_page'
        AND o.landing_page_id IS NOT NULL
        AND o.status IN ('pending_confirmation', 'confirmed')
        AND (o.status = 'pending_confirmation' OR o.payment_status <> 'paid')
        AND o.created_at >= ${since}::timestamptz
      ORDER BY o.created_at DESC, o.id
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);
    return zEngageWakeSelfServiceOrders.parse({
      orders: rows.map((r) => ({
        orderId: r.order_id,
        pageId: r.page_id,
        status: r.status as 'pending_confirmation' | 'confirmed',
        paymentStatus: r.payment_status as 'unpaid' | 'proposed' | 'paid',
        placedOn: r.placed_on,
        amount: money(r.amount).toFixed(),
        currency: r.currency,
        vipTier: normalizeSelfServiceOrderVipTier(r.tier_code),
      })),
    });
  },
});

// Low CSAT alert wake facts (#12508, Wave G4, ADR-0051 decision 13):
// ids, closed source enum ('order' | 'booking'), closed rating word ('one' | 'two' | 'three'), and Vietnam
// submittedOn calendar day only for open 1-3 star customer feedback received in the last 7 days.
// Never returns customer names, comments, display names, phones, emails, or recovery notes. Company grants alone.
const RATING_WORDS: Record<number, 'one' | 'two' | 'three'> = {
  1: 'one',
  2: 'two',
  3: 'three',
};

const crmWakeCsatLow = defineQuery({
  name: 'crm.wake.csat_low',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmCsatLow> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const { rows } = await sql<{
      feedback_id: string;
      party_id: string;
      source_kind: string;
      source_id: string | null;
      rating: number;
      submitted_on: string;
    }>`
      SELECT cf.id AS feedback_id,
             cf.party_id,
             cf.source_kind,
             COALESCE(cf.sales_order_id, cf.booking_id) AS source_id,
             cf.rating,
             (cf.submitted_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS submitted_on
      FROM ludy_crm.customer_feedback cf
      JOIN ludy_kernel.party p ON p.org_id = cf.org_id AND p.id = cf.party_id
      WHERE cf.org_id = ${ctx.orgId}::uuid
        AND cf.submitted_at IS NOT NULL
        AND cf.submitted_at >= ${since}::timestamptz
        AND cf.erased_at IS NULL
        AND p.erased_at IS NULL
        AND cf.rating BETWEEN 1 AND 3
        AND cf.recovery_status = 'open'
      ORDER BY cf.submitted_at DESC, cf.id DESC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    return zEngageWakeCrmCsatLow.parse({
      items: rows
        .map((r) => {
          const ratingWord = RATING_WORDS[Number(r.rating)];
          if (!ratingWord || !r.source_id || (r.source_kind !== 'order' && r.source_kind !== 'booking')) return null;
          return {
            feedbackId: r.feedback_id,
            partyId: r.party_id,
            source: r.source_kind,
            sourceId: r.source_id,
            rating: ratingWord,
            submittedOn: r.submitted_on,
          };
        })
        .filter((item): item is EngageWakeCrmCsatLow['items'][number] => item !== null),
    });
  },
});

// Order return, exchange, and warranty claim wake facts (#12631, Wave H5, ADR-0051 decision 13):
// ids, closed claimType ('return' | 'exchange' | 'warranty'), closed warrantyState ('valid' | 'expired' | 'none'),
// and Vietnam submittedOn calendar day only for submitted claims received in the last 7 days.
// Never returns reason, evidence_note, resolution_note, customer names, phones, or emails. Company grants alone.
// Mail suppression is post-filtered outside `mcp_company` via `kernel.mail.suppressed_parties` in `mcp-wake-engage.ts` (fail-closed).
const crmWakeOrderReturnClaims = defineQuery({
  name: 'crm.wake.order_return_claims',
  input: zEngageWakeOffsetInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<EngageWakeCrmOrderReturnClaims> => {
    requireMcpGrant(ctx, { companyOnly: true });
    const now = new Date();
    const since = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
    const { rows } = await sql<{
      claim_id: string;
      order_id: string;
      party_id: string;
      claim_type: string;
      warranty_state: string;
      submitted_on: string;
    }>`
      SELECT c.id AS claim_id,
             c.sales_order_id AS order_id,
             c.party_id,
             c.claim_type,
             CASE
               WHEN c.warranty_expires_on IS NULL THEN 'none'
               WHEN (c.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= c.warranty_expires_on THEN 'valid'
               ELSE 'expired'
             END AS warranty_state,
             (c.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS submitted_on
      FROM ludy_crm.order_return_claim c
      JOIN ludy_kernel.party p ON p.org_id = c.org_id AND p.id = c.party_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.status = 'submitted'
        AND c.created_at >= ${since}::timestamptz
        AND c.erased_at IS NULL
        AND p.erased_at IS NULL
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${ENGAGE_WAKE_ROWS_MAX} OFFSET ${input.offset}`.execute(ctx.trx);

    return zEngageWakeCrmOrderReturnClaims.parse({
      items: rows
        .map((r) => {
          if (
            (r.claim_type !== 'return' && r.claim_type !== 'exchange' && r.claim_type !== 'warranty') ||
            (r.warranty_state !== 'valid' && r.warranty_state !== 'expired' && r.warranty_state !== 'none')
          ) {
            return null;
          }
          return {
            claimId: r.claim_id,
            orderId: r.order_id,
            partyId: r.party_id,
            claimType: r.claim_type,
            warrantyState: r.warranty_state,
            submittedOn: r.submitted_on,
          };
        })
        .filter((item): item is EngageWakeCrmOrderReturnClaims['items'][number] => item !== null),
    });
  },
});

export const crmWakeQueries = [crmWakeFacts, crmWakeSignals, crmWakeShipments, crmWakeReviewAsks, crmWakeDueBack, crmWakeReferrals, crmWakeZnsUnknown, crmWakeSelfServiceOrders, crmWakeCsatLow, crmWakeOrderReturnClaims];
