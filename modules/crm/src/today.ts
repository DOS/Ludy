// SPDX-License-Identifier: AGPL-3.0-only
// The CRM's part of Home's "Hôm nay cần bạn" (issues #2381 and #2383): one small R0 read that answers the member's own items, in the shape every line
// shares (packages/kernel-contract/src/today.ts). It reads three things and writes nothing:
//   - the member's open next steps from the stale-deal rule (a deal nobody changed for N days: a flag; a deal past its expected close: a deadline),
//   - the member's own open deals whose expected close is today (a deadline, at the end of the day),
//   - the member's own bookings today that have not ended (a deadline at the booking's start), and tomorrow (the wake rule's day). A booking Dy has prepared a brief for (#6512, only when the org turned
//     it on) says so in its title, a key with a time: the brief itself stays on the booking, read under the member's own rules.
// "The member's own" is the screens' rule: the deals they own and the next steps raised for them (for an owner or admin also those of deals nobody
// owns), and the bookings of the types they lead or hold on their calendar. Another member's deals and bookings never appear.
// Nothing a person typed goes into an item: no deal title, no contact's name, no event type's title, no visitor's words. A title is a message key with
// numbers (days, a clock time), and the screen where the item is acted on is `href`, an in-app path relative to the org's screens (MODULE_SCREENS.crm).
// The amount is the deal's, a decimal string in the deal's currency.
import { sql } from 'kysely';
import { ENGAGE_WAKE_LOOKBACK_DAYS, ENGAGE_WAKE_ROWS_MAX, vietnamToday, zTodayItems, type TodayItem } from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { z } from 'zod';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { bookingsOfDay, countRecentlyEndedConfirmedBookings } from './bookings.ts';
import { queryDueBackCustomers } from './due-back.ts';
import { queryLifecycleDueSummary } from './lifecycle.ts';
import { countNextSteps, loadNextSteps } from './next-steps.ts';
import { openDiscountRequests } from './quote-discount.ts';
import { queryDueReviewAsks } from './review-asks.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// Items of each kind one read lists; a longer next step list ends with one grouped item that carries the rest as a count (a read groups before it lists).
const NEXT_STEP_ITEMS = 20;
const DEAL_ITEMS = 20;
const BOOKING_ITEMS = 20;
const VIETNAM_OFFSET = '+07:00';
const DAY_MS = 86_400_000;

// Whole days from one Vietnam calendar day to a later one.
const daysBetween = (from: string, to: string): number => Math.max(0, Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS));
// The clock time in Vietnam (no daylight saving), "14:30".
const clockTime = (instant: Date): string => new Date(instant.getTime() + 7 * 3_600_000).toISOString().slice(11, 16);

export const crmToday = defineQuery({
  name: 'crm.today',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<TodayItem[]> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
    const me = ctx.actor.userId;
    const now = new Date();
    const today = vietnamToday(now);
    const items: TodayItem[] = [];

    const steps = await loadNextSteps(ctx, 'mine', null, NEXT_STEP_ITEMS);
    for (const step of steps.items) {
      const days = daysBetween(step.sinceOn, today);
      if (step.reason === 'quote_unanswered' || step.reason === 'quote_expiring') {
        // The follow-up of a sent quote (#2699): a reminder of the deal, with no quote number or amount in it.
        const expiring = step.reason === 'quote_expiring';
        items.push({
          kind: expiring ? 'deadline' : 'flag',
          app: 'crm',
          id: `next-step:${step.id}`,
          title: { key: expiring ? 'crm.quoteExpiring' : 'crm.quoteUnanswered', params: { days } },
          amount: step.amount,
          currency: step.currency,
          ...(expiring ? { dueAt: `${step.sinceOn}T23:59:00${VIETNAM_OFFSET}` } : { severity: 'info' as const }),
          href: '/deals?tab=next',
        });
      } else if (step.reason === 'past_close') {
        items.push({
          kind: 'deadline',
          app: 'crm',
          id: `next-step:${step.id}`,
          title: { key: 'crm.pastClose', params: { days } },
          amount: step.amount,
          currency: step.currency,
          dueAt: `${step.sinceOn}T00:00:00${VIETNAM_OFFSET}`,
          href: '/deals?tab=next',
        });
      } else {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: `next-step:${step.id}`,
          title: { key: 'crm.noActivity', params: { days } },
          amount: step.amount,
          currency: step.currency,
          severity: 'info',
          href: '/deals?tab=next',
        });
      }
    }
    if (steps.next) {
      const rest = (await countNextSteps(ctx)).mine - steps.items.length;
      if (rest > 0) items.push({ kind: 'flag', app: 'crm', id: 'next-steps-more', title: { key: 'crm.nextStepsMore', params: { count: rest } }, count: rest, severity: 'info', href: '/deals?tab=next' });
    }

    // The member's own open deals that are to close today.
    const closing = await ctx.trx
      .selectFrom('ludy_crm.deal as d')
      .select(['d.id', 'd.amount', 'd.currency'])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.owner_user_id', '=', me)
      .where('d.closed_at', 'is', null)
      .where('d.expected_close', '=', today)
      .orderBy('d.id')
      .limit(DEAL_ITEMS)
      .execute();
    for (const deal of closing) {
      items.push({
        kind: 'deadline',
        app: 'crm',
        id: `deal-closes:${deal.id}`,
        title: { key: 'crm.dealClosesToday' },
        amount: deal.amount,
        currency: deal.currency,
        dueAt: `${today}T23:59:00${VIETNAM_OFFSET}`,
        href: '/deals',
      });
    }

    // The member's own bookings today that have not ended: the types they lead or hold on their calendar.
    const from = new Date(`${today}T00:00:00${VIETNAM_OFFSET}`);
    const to = new Date(from.getTime() + DAY_MS);
    const bookings = (await bookingsOfDay(ctx, me, from, to)).slice(0, BOOKING_ITEMS);
    const tomorrowFrom = to;
    const tomorrow = (await bookingsOfDay(ctx, me, tomorrowFrom, new Date(tomorrowFrom.getTime() + DAY_MS))).slice(0, BOOKING_ITEMS);
    // The bookings of these two days that carry a brief made for their current start time (one read for both lists).
    const briefIds = [...bookings, ...tomorrow].map((b) => b.id);
    const prepared = new Set<string>(
      briefIds.length === 0
        ? []
        : (
            await ctx.trx
              .selectFrom('ludy_crm.booking')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', briefIds)
              .where(sql<boolean>`prep_state IN ('plain', 'ai') AND prep_starts_at = starts_at`)
              .execute()
          ).map((r) => r.id),
    );
    for (const booking of bookings) {
      items.push({
        kind: 'deadline',
        app: 'crm',
        id: `booking:${booking.id}`,
        title: { key: prepared.has(booking.id) ? 'crm.bookingPrepared' : 'crm.booking', params: { time: clockTime(new Date(booking.startsAt)) } },
        dueAt: booking.startsAt,
        href: '/bookings',
      });
    }
    // The member's own bookings tomorrow (Engage's wake rule "a booking tomorrow", #3862: the same rule tells a coworker, with a day's notice).
    for (const booking of tomorrow) {
      items.push({
        kind: 'deadline',
        app: 'crm',
        id: `booking-tomorrow:${booking.id}`,
        title: { key: prepared.has(booking.id) ? 'crm.bookingTomorrowPrepared' : 'crm.bookingTomorrow', params: { time: clockTime(new Date(booking.startsAt)) } },
        dueAt: booking.startsAt,
        href: '/bookings',
      });
    }

    // Multi-carrier shipment alerts (#8176, #12305): failed deliveries and carrier-delivered orders that still have unmarked goods lines.
    // Scoped to the org for owner/admin and to the member's own deals for member; viewers see none.
    if (ctx.role !== 'viewer') {
      // Ended confirmed bookings in the last 24h (#8185): Home prompt asking whether the customer showed up.
      const endedNoShowCheck = await countRecentlyEndedConfirmedBookings(ctx, me, new Date(now.getTime() - DAY_MS), now);
      if (endedNoShowCheck > 0) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: 'bookings-ended-no-show-check',
          title: { key: 'crm.bookingEndedNoShowCheck' },
          count: endedNoShowCheck,
          severity: 'info',
          href: '/bookings?period=past',
        });
      }
      const isManager = ctx.role === 'owner' || ctx.role === 'admin';
      // Discounts above the org's threshold that a member asked an owner or an admin to approve (#11936): drafts asked about as they now stand, oldest first.
      if (isManager) {
        const asked = await openDiscountRequests(ctx, DEAL_ITEMS);
        for (const quote of asked) {
          items.push({
            kind: 'flag',
            app: 'crm',
            id: `quote-discount:${quote.id}`,
            title: { key: 'crm.quoteDiscountApproval' },
            severity: 'warn',
            amount: quote.total,
            currency: quote.currency,
            href: `/deals/${quote.deal_id}?quote=${quote.id}`,
          });
        }
      }
      const shipmentCounts = await sql<{ failed_orders: string; delivered_unmarked_orders: string }>`
        SELECT
          COUNT(DISTINCT CASE WHEN s.status = 'delivery_failed' THEN o.id END)::text AS failed_orders,
          COUNT(DISTINCT CASE
            WHEN s.status = 'delivered' AND EXISTS (
              SELECT 1 FROM ludy_crm.sales_order_line l
              WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item'
                AND l.quantity IS NOT NULL
                AND (
                  SELECT COALESCE(pg_catalog.sum(dl.quantity), 0)
                  FROM ludy_crm.sales_order_delivery dl
                  WHERE dl.org_id = l.org_id AND dl.order_id = l.order_id AND dl.line_no = l.line_no AND dl.kind = 'delivery'
                    AND NOT EXISTS (
                      SELECT 1 FROM ludy_crm.sales_order_delivery rv
                      WHERE rv.org_id = dl.org_id AND rv.reverses_id = dl.id AND rv.kind = 'reversal'
                    )
                ) < l.quantity
            ) THEN o.id END)::text AS delivered_unmarked_orders
        FROM ludy_crm.sales_order_shipment s
        JOIN ludy_crm.sales_order o ON o.org_id = s.org_id AND o.id = s.order_id
        LEFT JOIN ludy_crm.deal d ON d.org_id = o.org_id AND d.id = o.deal_id
        WHERE s.org_id = ${ctx.orgId}::uuid
          AND s.carrier IN ('ghn', 'ghtk', 'viettel_post')
          AND s.status IN ('delivery_failed', 'delivered')
          AND o.status = 'confirmed'
          AND (${isManager}::boolean OR COALESCE(d.owner_user_id, o.created_by) = ${me}::uuid)`.execute(ctx.trx);
      const counts = shipmentCounts.rows[0];
      const failedCount = Number(counts?.failed_orders ?? 0);
      const deliveredUnmarkedCount = Number(counts?.delivered_unmarked_orders ?? 0);
      if (failedCount > 0) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: 'shipments-delivery-failed',
          title: { key: 'crm.shipmentsDeliveryFailed', params: { count: failedCount } },
          count: failedCount,
          severity: 'warn',
          href: '/deals',
        });
      }
      if (deliveredUnmarkedCount > 0) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: 'shipments-delivered-unmarked',
          title: { key: 'crm.shipmentsDeliveredUnmarked', params: { count: deliveredUnmarkedCount } },
          count: deliveredUnmarkedCount,
          severity: 'info',
          href: '/deals',
        });
      }

      // Uncontacted Meta Lead Ads leads (#8175): open `lead` threads older than 1 hour with no note, task, quote, or booking.
      // Runs in the member's own transaction under RLS (ludy_kernel.conversation_access filters private lead visibility).
      const leadCutoff = new Date(now.getTime() - 3_600_000);
      const { rows: leadRows } = await sql<{ n: string }>`
        SELECT pg_catalog.count(*)::text AS n
        FROM ludy_kernel.conversation c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.kind = 'lead'
          AND c.status IN ('new', 'pending')
          AND c.opened_at <= ${leadCutoff}::timestamptz
          AND NOT EXISTS (
            SELECT 1 FROM ludy_kernel.conversation_note n
            WHERE n.org_id = c.org_id AND n.conversation_id = c.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_kernel.task t
            WHERE t.org_id = c.org_id
              AND t.source_ref @> pg_catalog.jsonb_build_object('type', 'kernel.conversation', 'id', c.id::text)
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.deal d
            INNER JOIN ludy_crm.quote q ON q.org_id = d.org_id AND q.deal_id = d.id
            WHERE d.org_id = c.org_id AND d.source_conversation_id = c.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.quote q
            WHERE q.org_id = c.org_id
              AND c.party_id IS NOT NULL
              AND q.party_id = c.party_id
              AND q.created_at >= c.opened_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.deal d
            INNER JOIN ludy_crm.booking b ON b.org_id = d.org_id AND b.deal_id = d.id
            WHERE d.org_id = c.org_id
              AND d.source_conversation_id = c.id
              AND b.status <> 'cancelled'
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.booking b
            WHERE b.org_id = c.org_id
              AND b.status <> 'cancelled'
              AND c.party_id IS NOT NULL
              AND b.party_id = c.party_id
              AND b.created_at >= c.opened_at
          )`.execute(ctx.trx);
      const uncontactedLeads = Number(leadRows[0]?.n ?? 0);
      if (uncontactedLeads > 0) {
        items.push({
          kind: 'message',
          app: 'crm',
          id: 'uncontacted-leads',
          title: { key: 'crm.uncontactedLeads', params: { count: uncontactedLeads } },
          count: uncontactedLeads,
          href: '/social/inbox?kind=lead',
        });
      }

      // Google review asks due (#8180): deterministic, non-gated rule matching `engage.review_ask_due`, works with AI off.
      // Scoped to org for owner/admin and own deals/bookings + writable conversations for member; viewers see none.
      const dueReviewAsks = await queryDueReviewAsks(ctx, {
        limit: ENGAGE_WAKE_ROWS_MAX,
        offset: 0,
        now,
        includeMailSuppression: true,
        requireSocialApp: true,
        requireConversationWriteAccess: true,
        ...(isManager ? {} : { viewerUserId: me }),
      });
      if (dueReviewAsks.length > 0) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: 'review-asks-due',
          title: { key: 'crm.reviewAsksDue', params: { count: dueReviewAsks.length } },
          count: dueReviewAsks.length,
          severity: 'info',
          href: dueReviewAsks.some((r) => r.source === 'order') ? '/deals' : '/bookings',
        });
      }

      // Won deals with a referrer (#8184): one Home line ("Cảm ơn người giới thiệu") per referred deal won in the last 7 days,
      // keyed on `deal_id` and `referral_won_at` (stamped once so moving back and forth never raises it twice). Works with AI off.
      const referralSince = new Date(now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * DAY_MS);
      const { rows: referralWonRows } = await sql<{ deal_id: string; referrer_party_id: string }>`
        SELECT d.id AS deal_id, d.referred_by_party_id AS referrer_party_id
        FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
        JOIN ludy_kernel.party rp ON rp.org_id = d.org_id AND rp.id = d.referred_by_party_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.referred_by_party_id IS NOT NULL
          AND d.referral_won_at IS NOT NULL
          AND d.referral_won_at >= ${referralSince}::timestamptz
          AND s.kind = 'won'
          AND rp.erased_at IS NULL
          AND (${isManager}::boolean OR d.owner_user_id = ${me}::uuid)
        ORDER BY d.referral_won_at DESC, d.id
        LIMIT ${DEAL_ITEMS}`.execute(ctx.trx);
      for (const r of referralWonRows) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: `referral-won:${r.deal_id}`,
          title: { key: 'crm.referralThankYou' },
          severity: 'info',
          href: `/contacts?c=${r.referrer_party_id}`,
        });
      }

      // Customers due back per booking type (#8179): deterministic rule matching `engage.customer_due_back`, works with AI off.
      // Shown to owners and admins, matching the "Khách đến hẹn quay lại" section on CRM Next steps.
      if (isManager) {
        const dueBack = await queryDueBackCustomers(ctx, {
          limit: ENGAGE_WAKE_ROWS_MAX,
          offset: 0,
          now,
          includeMailSuppression: true,
          includeConversation: false,
        });
        if (dueBack.length > 0) {
          items.push({
            kind: 'flag',
            app: 'crm',
            id: 'customers-due-back',
            title: { key: 'crm.customersDueBack', params: { count: dueBack.length } },
            count: dueBack.length,
            severity: 'info',
            href: '/deals?tab=next',
          });
        }
        // Upcoming customer birthdays and consumable product reorders due (#12846, Wave I2): 100% AI-off deterministic Home flag.
        const lifecycleSummary = await queryLifecycleDueSummary(ctx, { now, includeMailSuppression: true });
        if (lifecycleSummary.total > 0) {
          items.push({
            kind: 'flag',
            app: 'crm',
            id: 'lifecycle-due',
            title: { key: 'crm.lifecycleDue', params: { count: lifecycleSummary.total } },
            count: lifecycleSummary.total,
            severity: 'info',
            href: '/deals?tab=next',
          });
        }
      }

      // Customer public quote revision requests and recent declines (#11935): zero-PII Home attention flags with
      // full AI-off parity, scoped to org for owner/admin and own deals for member; clears once a newer revision exists.
      const declinedSince = new Date(now.getTime() - 14 * DAY_MS);
      const { rows: quoteResponseRows } = await sql<{
        quote_id: string;
        deal_id: string;
        action: 'decline' | 'request_revision';
        total: string;
        currency: string;
      }>`
        SELECT q.id AS quote_id, q.deal_id, q.customer_response_action AS action, pg_catalog.trim_scale(q.total)::text AS total, q.currency
        FROM ludy_crm.quote q
        JOIN ludy_crm.deal d ON d.org_id = q.org_id AND d.id = q.deal_id
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND q.customer_response_action IS NOT NULL
          AND q.customer_response_at IS NOT NULL
          AND (
            (q.status = 'sent' AND q.customer_response_action = 'request_revision' AND q.payment_status <> 'paid' AND d.closed_at IS NULL)
            OR (q.status = 'declined' AND q.customer_response_action = 'decline' AND q.customer_response_at >= ${declinedSince}::timestamptz)
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.quote r
            WHERE r.org_id = q.org_id AND r.revises_id = q.id AND r.status <> 'superseded'
          )
          AND (${isManager}::boolean OR d.owner_user_id = ${me}::uuid)
        ORDER BY (q.customer_response_action = 'request_revision') DESC, q.customer_response_at DESC, q.id
        LIMIT ${DEAL_ITEMS}`.execute(ctx.trx);
      for (const r of quoteResponseRows) {
        const isRevision = r.action === 'request_revision';
        items.push({
          kind: 'flag',
          app: 'crm',
          id: isRevision ? `quote-revision-requested:${r.quote_id}` : `quote-declined:${r.quote_id}`,
          title: { key: isRevision ? 'crm.quoteRevisionRequested' : 'crm.quoteDeclined' },
          severity: isRevision ? 'warn' : 'info',
          amount: r.total,
          currency: r.currency,
          href: `/deals?deal=${r.deal_id}&quote=${r.quote_id}`,
        });
      }

      // Wake-driven Dy pre-meeting brief drafts (#9751): zero-text Home count flag for upcoming briefs visible to this member.
      const visibleBriefsRes = await ctx.query<{ items: Array<{ id: string }> }>('crm.pre_meeting_brief.list', { status: 'pending', limit: 20 });
      const visibleBriefItems = visibleBriefsRes.status === 'ok' ? visibleBriefsRes.value.items : [];
      if (visibleBriefItems.length > 0) {
        items.push({
          kind: 'flag',
          app: 'crm',
          id: 'pre-meeting-briefs-ready',
          title: { key: 'crm.preMeetingBriefReady', params: { count: visibleBriefItems.length } },
          count: visibleBriefItems.length,
          severity: 'info',
          href: '/deals',
        });
      }
    }
    return zTodayItems.parse(items);
  },
});
