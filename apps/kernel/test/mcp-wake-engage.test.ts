// SPDX-License-Identifier: AGPL-3.0-only
// The plain helpers of Engage's wake feed (#3862, E3 of epic #3857): the reads' rows become events of the registered types with a key per item and window, amounts keep their own currency, and an item that does
// not fit (an amount of more than 18 digits) is left out instead of being sent wrong. The database side (each rule fires once, who is woken) is in mcp-wake-engage.db.test.ts.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { containsGoogleReviewLink, isSalesWeekWakeDue, previousCompletedSalesWeekStart, type AdsFlag } from '@ludy/kernel-contract';
import { LINE_WAKE_EVENTS, wakeBody } from '../src/mcp-wake-body.ts';
import { ORDER_MILESTONE_URGENCY_KEY_IDS, SHIPMENT_STATUS_KEY_IDS, adsAutoboostRefusalItems, adsAutopilotItems, adsItems, channelItems, commentLeadItems, contactShareItems, conversationItems, crmAffiliateSettlementItems, crmDueBackItems, crmGiftCardItems, crmGroupSessionItems, crmItems, crmLoyaltyItems, crmOrderMilestoneItems, crmReferralItems, crmReferralRewardItems, crmReviewAskItems, crmServicePackItems, crmShipmentItems, crmSignalItems, crmZnsUnknownItems, emailItems, emailWelcomeMissingItems, engageWakeFeed, leadItems, occasionItems, OCCASION_KEY_IDS, salesWeekItems, socialItems, wakeAmount, wakeKey } from '../src/mcp-wake-engage.ts';
import type { Runtime } from '@ludy/kernel-runtime';

const KEY = /^(engage|social|ads)(_[a-z]+)+(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}:\d{4}-\d{2}-\d{2}$/;
const head = (type: string) => ({ id: randomUUID(), type, created_at: '2026-11-19T03:00:00.000Z', org: randomUUID(), grant: randomUUID() });

describe('Engage wake feed helpers', () => {
  it('makes a key of the type\'s name (dots as underscores), the item and the day of its window', () => {
    const id = randomUUID();
    expect(wakeKey('engage.conversation_new', id, '2026-11-19')).toBe(`engage_conversation_new:${id}:2026-11-19`);
  });

  it('turns the inbox rows into events by Vietnam\'s day, each a body the builder accepts', () => {
    const [a, b, c, d, e] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = conversationItems({
      newInbound: [{ id: a, kind: 'direct', since: '2026-11-18T18:00:00.000Z' }],
      unanswered: [{ id: b, kind: 'email', since: '2026-11-18T10:00:00.000Z' }],
      replyWindow: [{ id: c, closesAt: '2026-11-19T05:00:00.000Z' }],
      comments: [{ id: d, since: '2026-11-19T02:00:00.000Z' }],
      reviews: [{ id: e, since: '2026-11-19T03:00:00.000Z' }],
    });
    expect(items.map((i) => [i.type, i.key])).toEqual([
      ['engage.conversation_new', `engage_conversation_new:${a}:2026-11-19`],
      ['engage.conversation_unanswered', `engage_conversation_unanswered:${b}:2026-11-18`],
      ['engage.reply_window_closing', `engage_reply_window_closing:${c}:2026-11-19`],
      ['social.post_comment_new', `social_post_comment_new:${d}:2026-11-19`],
      ['engage.review_new', `engage_review_new:${e}:2026-11-19`],
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns due/overdue order payment milestones into zero-PII engage.order_milestone_due events (#12627)', () => {
    const [orderA, msA, partyA, orderB, msB, partyB] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const items = crmOrderMilestoneItems({
      milestones: [
        { orderId: orderA, milestoneId: msA, partyId: partyA, dueOn: '2027-06-20', amount: '500000.0000', currency: 'VND', urgency: 'due_soon' },
        { orderId: orderB, milestoneId: msB, partyId: partyB, dueOn: '2027-06-15', amount: '250.5000', currency: 'USD', urgency: 'overdue' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.order_milestone_due',
        key: `engage_order_milestone_due:${msA}:${ORDER_MILESTONE_URGENCY_KEY_IDS.due_soon}:2027-06-20`,
        data: { order_id: orderA, milestone_id: msA, due_on: '2027-06-20', amount: '500000', currency: 'vnd', urgency: 'due_soon' },
      },
      {
        type: 'engage.order_milestone_due',
        key: `engage_order_milestone_due:${msB}:${ORDER_MILESTONE_URGENCY_KEY_IDS.overdue}:2027-06-15`,
        data: { order_id: orderB, milestone_id: msB, due_on: '2027-06-15', amount: '250.5', currency: 'usd', urgency: 'overdue' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns the CRM rows into events: the quote follow-up with its amount and currency, a booking tomorrow, a no-show booking, booking deposits, and a quiet past customer', () => {
    const [step, deal, booking, noShowBooking, eventType, party, quietDeal, conv, depPendingBooking, depPaidBooking] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmItems({
      quoteSteps: [{ stepId: step, dealId: deal, sinceOn: '2026-11-14', dealAmount: '15000000.00', currency: 'VND' }],
      bookingsTomorrow: [{ bookingId: booking, on: '2026-11-20' }],
      bookingsNoShow: [{ bookingId: noShowBooking, eventTypeId: eventType, on: '2026-11-19' }],
      bookingsDepositPending: [{ bookingId: depPendingBooking, eventTypeId: eventType, expiresOn: '2026-11-19', amount: '200000.0000', currency: 'VND' }],
      bookingsDepositConfirmed: [{ bookingId: depPaidBooking, eventTypeId: eventType, paidOn: '2026-11-19', amount: '200000.0000', currency: 'VND' }],
      quietCustomers: [{ partyId: party, dealId: quietDeal, conversationId: conv, channel: 'email', lastContactOn: '2026-09-10' }],
    });
    expect(items.map((i) => i.data)).toEqual([
      { deal_id: deal, next_step_id: step, since: '2026-11-14', deal_amount: '15000000', currency: 'vnd' },
      { booking_id: booking, on: '2026-11-20' },
      { booking_id: noShowBooking, event_type_id: eventType, on: '2026-11-19' },
      { booking_id: depPendingBooking, event_type_id: eventType, expires_on: '2026-11-19', amount: '200000', currency: 'vnd' },
      { booking_id: depPaidBooking, event_type_id: eventType, paid_on: '2026-11-19', amount: '200000', currency: 'vnd' },
      { party_id: party, deal_id: quietDeal, conversation_id: conv, channel: 'email', last_contact_on: '2026-09-10' },
    ]);
    expect(items[2]?.type).toBe('engage.booking_no_show');
    expect(items[2]?.key).toBe(`engage_booking_no_show:${noShowBooking}:2026-11-19`);
    expect(items[3]?.type).toBe('engage.booking_deposit_pending');
    expect(items[3]?.key).toBe(`engage_booking_deposit_pending:${depPendingBooking}:2026-11-19`);
    expect(items[4]?.type).toBe('engage.booking_deposit_confirmed');
    expect(items[4]?.key).toBe(`engage_booking_deposit_confirmed:${depPaidBooking}:2026-11-19`);
    expect(items[5]?.type).toBe('engage.customer_quiet');
    expect(items[5]?.key).toBe(`engage_customer_quiet:${party}:2026-09-10`);
    const withoutQuiet = crmItems(
      {
        quoteSteps: [],
        bookingsTomorrow: [{ bookingId: booking, on: '2026-11-20' }],
        bookingsNoShow: [],
        quietCustomers: [{ partyId: party, dealId: quietDeal, conversationId: conv, channel: 'email', lastContactOn: '2026-09-10' }],
      },
      { includeQuietCustomers: false },
    );
    expect(withoutQuiet.map((i) => i.type)).toEqual(['engage.booking_tomorrow']);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns pace and cap flags into events with the currency as a word, leaves cost-per-result alone, and uses the org itself for an org-wide flag', () => {
    const account = randomUUID();
    const org = randomUUID();
    const base = { accountName: 'Tài khoản 1', skippedAccounts: 0 };
    const flags: AdsFlag[] = [
      { ...base, kind: 'pace', scope: 'account', adAccountId: account, currency: 'USD', cap: '5000', spent: '3000', projected: '6200.456789', elapsedDays: 12, daysInMonth: 30, month: '2026-11-01' },
      { ...base, kind: 'pace', scope: 'org', adAccountId: null, accountName: null, currency: 'CHF', cap: '5000', spent: '3000', projected: '6200', elapsedDays: 12, daysInMonth: 30, month: '2026-10-01' },
      { ...base, kind: 'day', scope: 'account', adAccountId: account, currency: 'VND', period: 'daily', cap: '1000000', share: '33333', day: '2026-11-18', spend: '90000', ratio: '2.7' },
      { ...base, kind: 'day', scope: 'account', adAccountId: account, currency: 'VND', period: 'monthly', cap: '30000000', share: '1000000', day: '2026-11-18', spend: '2400000', ratio: '2.4' },
      { kind: 'cpr', adAccountId: account, accountName: 'x', campaignId: 'c', campaignName: 'x', currency: 'VND', day: '2026-11-18', recentCost: '1', medianCost: '1', ratio: '3', recentResults: '1', historyDays: 7 },
    ];
    const items = adsItems(flags, org);
    expect(items.map((i) => i.type)).toEqual(['ads.pace_over', 'ads.pace_over', 'ads.daily_cap_over', 'ads.monthly_cap_over']);
    expect(items[0]?.data).toEqual({ subject_id: account, scope: 'account', month: '2026-11-01', projected: '6200.4568', cap: '5000', currency: 'usd' });
    // An org-wide flag is about the org; a currency the list does not know is `other`.
    expect(items[1]?.data).toMatchObject({ subject_id: org, scope: 'org', currency: 'other' });
    // The month is the one the flag judged (in the ad account's calendar), so a flag of the month before keeps its own month and key, whatever day it is in Vietnam.
    expect(items[1]?.data).toMatchObject({ month: '2026-10-01' });
    expect(items[1]?.key).toBe(`ads_pace_over:${org}:2026-10-01`);
    // The daily and monthly share of one account on one day never meet in one key.
    expect(items[2]?.key).not.toBe(items[3]?.key);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns the Email read into events: a campaign sent in the last week by Vietnam\'s day, and the guard\'s pause, and nothing for a draft, an old send or a guard that is not paused', () => {
    const [sent, old, draft, org] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const now = new Date('2026-11-20T03:00:00.000Z');
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const read = {
      campaigns: [
        { id: sent, status: 'sent', sentAt: '2026-11-19T18:00:00.000Z' },
        { id: old, status: 'sent', sentAt: '2026-11-01T10:00:00.000Z' },
        { id: draft, status: 'draft', sentAt: null },
      ],
      guard: { paused: true, pausedAt: '2026-11-19T10:00:00.000Z' },
    };
    const items = emailItems(read, org, now);
    expect(items.map((i) => [i.type, i.key, i.data])).toEqual([
      ['engage.email_campaign_sent', `engage_email_campaign_sent:${sent}:2026-11-20`, { campaign_id: sent, sent_on: '2026-11-20' }],
      ['engage.email_marketing_paused', `engage_email_marketing_paused:${org}:2026-11-19`, { subject_id: org, paused_on: '2026-11-19' }],
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(emailItems({ campaigns: [], guard: { paused: false, pausedAt: null } }, org, now)).toEqual([]);
    // A guard that is paused with no instant is left out rather than sent with a made-up day.
    expect(emailItems({ campaigns: [], guard: { paused: true, pausedAt: null } }, org, now)).toEqual([]);
  });

  it('turns Email welcome-missing facts into engage.email_welcome_missing events with topic_id and on only (#8187)', () => {
    const topicId = randomUUID();
    const items = emailWelcomeMissingItems({ welcomeMissing: [{ topicId, on: '2026-12-07' }] });
    expect(items).toEqual([
      {
        type: 'engage.email_welcome_missing',
        key: `engage_email_welcome_missing:${topicId}:2026-12-07`,
        data: { topic_id: topicId, on: '2026-12-07' },
      },
    ]);
    expect(items[0]!.key).toMatch(KEY);
    expect(Object.hasOwn(LINE_WAKE_EVENTS, items[0]!.type)).toBe(true);
    expect(() => wakeBody({ ...head(items[0]!.type), data: items[0]!.data })).not.toThrow();
    expect(emailWelcomeMissingItems({ welcomeMissing: [] })).toEqual([]);
  });

  it('turns the wave 2 reads into events: one key per item and window, Vietnam\'s day, the same key on a repeat, each a body the builder accepts (#6818)', () => {
    const [quote, deal, step, variant, post, queue, channel] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const crm = { quotesViewed: [{ quoteId: quote, dealId: deal, viewedAt: '2026-11-19T18:00:00.000Z' }], dealsStale: [{ stepId: step, dealId: deal, reason: 'past_close' as const, sinceOn: '2026-11-10' }] };
    const social = { postsFailed: [{ variantId: variant, postId: post, failedAt: '2026-11-19T18:00:00.000Z' }], queuesLow: [{ queueId: queue, alertedAt: '2026-11-19T10:00:00.000Z' }] };
    const channels = { channels: [{ connectionId: channel, status: 'error' as const, sinceAt: '2026-11-19T10:00:00.000Z' }] };
    const items = [...crmSignalItems(crm), ...socialItems(social), ...channelItems(channels)];
    expect(items.map((i) => [i.type, i.key, i.data])).toEqual([
      ['engage.quote_viewed', `engage_quote_viewed:${quote}:2026-11-20`, { quote_id: quote, deal_id: deal, viewed_on: '2026-11-20' }],
      ['engage.deal_stale', `engage_deal_stale:${step}:2026-11-10`, { deal_id: deal, next_step_id: step, reason: 'past_close', since: '2026-11-10' }],
      ['social.post_failed', `social_post_failed:${variant}:2026-11-20`, { post_id: post, variant_id: variant, failed_on: '2026-11-20' }],
      ['social.queue_low', `social_queue_low:${queue}:2026-11-19`, { queue_id: queue, alerted_on: '2026-11-19' }],
      ['engage.channel_broken', `engage_channel_broken:${channel}:2026-11-19`, { connection_id: channel, status: 'error', since: '2026-11-19' }],
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    // A repeat inside the window gives the same keys (the sweep sends a key once), and an empty read gives nothing.
    expect([...crmSignalItems(crm), ...socialItems(social), ...channelItems(channels)].map((i) => i.key)).toEqual(items.map((i) => i.key));
    expect(crmSignalItems({ quotesViewed: [], dealsStale: [] })).toEqual([]);
    expect(socialItems({ postsFailed: [], queuesLow: [] })).toEqual([]);
    expect(channelItems({ channels: [] })).toEqual([]);
  });

  it('wakes the occasion pack three weeks ahead from the date rules: Tết 2027 on 2027-01-16 (Vietnam), once, with the occasion word and the day only (#8177)', () => {
    // 2027-01-15T18:00Z is 01:00 on 2027-01-16 in Vietnam.
    const items = occasionItems(new Date('2027-01-15T18:00:00.000Z'));
    expect(items).toEqual([
      { type: 'social.occasion_ahead', key: `social_occasion_ahead:${OCCASION_KEY_IDS.tet}:2027-02-06`, data: { occasion: 'tet', on: '2027-02-06' } },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.keys(i.data).sort()).toEqual(['occasion', 'on']);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    // The same key a day later while the window is open (the sweep sends a key once), none the day before the window and none after it.
    expect(occasionItems(new Date('2027-01-20T05:00:00.000Z')).map((i) => i.key)).toEqual(items.map((i) => i.key));
    expect(occasionItems(new Date('2027-01-14T18:00:00.000Z'))).toEqual([]);
    expect(occasionItems(new Date('2027-01-24T05:00:00.000Z'))).toEqual([]);
    // 8/3, 20/10 and Black Friday of 2027 each wake once on their own day's key.
    expect(occasionItems(new Date('2027-02-15T05:00:00.000Z')).map((i) => i.data)).toEqual([{ occasion: 'women_day', on: '2027-03-08' }]);
    expect(occasionItems(new Date('2027-09-29T05:00:00.000Z')).map((i) => i.data)).toEqual([{ occasion: 'vietnam_women_day', on: '2027-10-20' }]);
    expect(occasionItems(new Date('2027-11-05T05:00:00.000Z')).map((i) => i.data)).toEqual([{ occasion: 'black_friday', on: '2027-11-26' }]);
    // A year later the same occasion is a new key, so it wakes again.
    expect(occasionItems(new Date('2028-01-05T05:00:00.000Z')).map((i) => i.key)).toEqual([`social_occasion_ahead:${OCCASION_KEY_IDS.tet}:2028-01-26`]);
    // Per-org off switches (#8318): switched-off occasions emit nothing while others still wake.
    expect(occasionItems(new Date('2027-01-15T18:00:00.000Z'), ['tet'])).toEqual([]);
    expect(occasionItems(new Date('2027-01-15T18:00:00.000Z'), new Set(['black_friday']))).toEqual(items);
  });

  it('fails closed on social.occasion_ahead when social.wake.occasions errors or returns a malformed payload (#8318)', async () => {
    const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    const plan = { kind: 'company' as const, scopes: ['ludy.read', 'ludy.social.draft'], appsOff: [], unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 };
    const at = () => new Date('2027-01-16T05:00:00.000Z');
    const makeRuntime = (occasionsReply: () => Promise<unknown>) =>
      ({
        query: async (name: string) => {
          if (name === 'kernel.wake.conversations') return { newInbound: [], unanswered: [], replyWindow: [], comments: [], reviews: [] };
          if (name === 'social.wake.facts') return { postsFailed: [], queuesLow: [] };
          if (name === 'social.wake.occasions') return occasionsReply();
          throw new Error(`unexpected query ${name}`);
        },
      }) as unknown as Runtime;

    // Empty off list emits Tết 2027.
    expect((await engageWakeFeed(makeRuntime(async () => ({ off: [] })), at).read(grant, plan)).map((i) => i.data)).toEqual([{ occasion: 'tet', on: '2027-02-06' }]);
    // Switched off emits nothing.
    expect(await engageWakeFeed(makeRuntime(async () => ({ off: ['tet'] })), at).read(grant, plan)).toEqual([]);
    // Read error fails closed (emits nothing).
    expect(await engageWakeFeed(makeRuntime(async () => { throw new Error('db unavailable'); }), at).read(grant, plan)).toEqual([]);
    // Malformed payload fails closed (emits nothing).
    expect(await engageWakeFeed(makeRuntime(async () => ({ off: ['unknown_occasion'] })), at).read(grant, plan)).toEqual([]);
  });

  it('turns shipment tracking updates into distinct keys per (shipment, status) and unshipped orders into one key per order (#8176)', () => {
    const [order, shipment, unshippedOrder] = [randomUUID(), randomUUID(), randomUUID()];
    const items = crmShipmentItems({
      shipmentUpdates: [
        { orderId: order, shipmentId: shipment, status: 'delivering', on: '2026-12-12' },
        { orderId: order, shipmentId: shipment, status: 'delivery_failed', on: '2026-12-12' },
      ],
      ordersUnshipped: [{ orderId: unshippedOrder, confirmedOn: '2026-12-10' }],
    });
    expect(items).toHaveLength(3);
    expect(items[0]?.key).toBe(`engage_shipment_update:${shipment}:${SHIPMENT_STATUS_KEY_IDS.delivering}:2026-12-12`);
    expect(items[1]?.key).toBe(`engage_shipment_update:${shipment}:${SHIPMENT_STATUS_KEY_IDS.delivery_failed}:2026-12-12`);
    expect(items[0]?.key).not.toBe(items[1]?.key);
    expect(items[2]?.key).toBe(`engage_order_unshipped:${unshippedOrder}:2026-12-10`);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmShipmentItems({ shipmentUpdates: [], ordersUnshipped: [] })).toEqual([]);
  });

  it('turns newly arrived Meta Lead Ads rows into engage.lead_new events by Vietnam calendar day (#8175)', () => {
    const leadId = randomUUID();
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = leadItems({ leads: [{ id: leadId, since: '2026-12-12T18:00:00.000Z' }] });
    expect(items).toEqual([
      {
        type: 'engage.lead_new',
        key: `engage_lead_new:${leadId}:2026-12-13`,
        data: { conversation_id: leadId, since: '2026-12-13' },
      },
    ]);
    expect(items[0]!.key).toMatch(KEY);
    expect(Object.hasOwn(LINE_WAKE_EVENTS, items[0]!.type)).toBe(true);
    expect(() => wakeBody({ ...head(items[0]!.type), data: items[0]!.data })).not.toThrow();
    expect(leadItems({ leads: [] })).toEqual([]);
  });

  it('turns Zalo OA share-info consent rows into engage.contact_shared events with ids and Vietnam calendar day only (#8183)', () => {
    const [shareId, conversationId, partyId] = [randomUUID(), randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = contactShareItems({ shares: [{ shareId, conversationId, partyId, sharedAt: '2026-12-12T18:00:00.000Z' }] });
    expect(items).toEqual([
      {
        type: 'engage.contact_shared',
        key: `engage_contact_shared:${shareId}:2026-12-13`,
        data: { conversation_id: conversationId, party_id: partyId, on: '2026-12-13' },
      },
    ]);
    expect(items[0]!.key).toMatch(KEY);
    expect(Object.hasOwn(LINE_WAKE_EVENTS, items[0]!.type)).toBe(true);
    expect(() => wakeBody({ ...head(items[0]!.type), data: items[0]!.data })).not.toThrow();
    expect(contactShareItems({ shares: [] })).toEqual([]);
  });

  it('turns auto-hidden phone comment leads into engage.comment_phone_lead events with ids and Vietnam calendar day only (#12845)', () => {
    const [logId, conversationId] = [randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = commentLeadItems({ leads: [{ logId, conversationId, detectedAt: '2026-12-12T18:00:00.000Z' }] });
    expect(items).toEqual([
      {
        type: 'engage.comment_phone_lead',
        key: `engage_comment_phone_lead:${logId}:2026-12-13`,
        data: { conversation_id: conversationId, log_id: logId, on: '2026-12-13' },
      },
    ]);
    expect(items[0]!.key).toMatch(KEY);
    expect(Object.hasOwn(LINE_WAKE_EVENTS, items[0]!.type)).toBe(true);
    expect(() => wakeBody({ ...head(items[0]!.type), data: items[0]!.data })).not.toThrow();
    expect(commentLeadItems({ leads: [] })).toEqual([]);
  });

  it('turns Google review ask rows into engage.review_ask_due events keyed by party and completion day (#8180)', () => {
    const [partyA, convA, orderId, partyB, convB, bookingId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmReviewAskItems({
      items: [
        { partyId: partyA, conversationId: convA, source: 'order', sourceId: orderId, on: '2026-12-09' },
        { partyId: partyB, conversationId: convB, source: 'booking', sourceId: bookingId, on: '2026-12-11' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.review_ask_due',
        key: `engage_review_ask_due:${partyA}:2026-12-09`,
        data: { party_id: partyA, conversation_id: convA, source: 'order', source_id: orderId, on: '2026-12-09' },
      },
      {
        type: 'engage.review_ask_due',
        key: `engage_review_ask_due:${partyB}:2026-12-11`,
        data: { party_id: partyB, conversation_id: convB, source: 'booking', source_id: bookingId, on: '2026-12-11' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmReviewAskItems({ items: [] })).toEqual([]);
  });

  it('turns customer due-back rows into engage.customer_due_back events keyed by party, event type, and due day (#8179)', () => {
    const [partyA, typeA, bookingA, typeB, bookingB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmDueBackItems({
      items: [
        { partyId: partyA, eventTypeId: typeA, lastBookingId: bookingA, dueOn: '2026-12-12' },
        { partyId: partyA, eventTypeId: typeB, lastBookingId: bookingB, dueOn: '2026-12-12' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.customer_due_back',
        key: `engage_customer_due_back:${partyA}:${typeA}:2026-12-12`,
        data: { party_id: partyA, event_type_id: typeA, last_booking_id: bookingA, due_on: '2026-12-12' },
      },
      {
        type: 'engage.customer_due_back',
        key: `engage_customer_due_back:${partyA}:${typeB}:2026-12-12`,
        data: { party_id: partyA, event_type_id: typeB, last_booking_id: bookingB, due_on: '2026-12-12' },
      },
    ]);
    expect(items[0]!.key).not.toBe(items[1]!.key);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmDueBackItems({ items: [] })).toEqual([]);
  });

  it('turns won referred deals into engage.referral_won events keyed by deal and won day (#8184)', () => {
    const [dealA, refA, dealB, refB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmReferralItems({
      items: [
        { dealId: dealA, referrerPartyId: refA, wonOn: '2026-12-13' },
        { dealId: dealB, referrerPartyId: refB, wonOn: '2026-12-12' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.referral_won',
        key: `engage_referral_won:${dealA}:2026-12-13`,
        data: { deal_id: dealA, referrer_party_id: refA, won_on: '2026-12-13' },
      },
      {
        type: 'engage.referral_won',
        key: `engage_referral_won:${dealB}:2026-12-12`,
        data: { deal_id: dealB, referrer_party_id: refB, won_on: '2026-12-12' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmReferralItems({ items: [] })).toEqual([]);
  });

  it('turns unknown ZNS sends into engage.zns_send_unknown events with ids and target kind only (#8428)', () => {
    const [sendA, bookingA, sendB, orderB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmZnsUnknownItems({
      items: [
        { sendId: sendA, targetKind: 'booking', targetId: bookingA, on: '2026-12-13' },
        { sendId: sendB, targetKind: 'order', targetId: orderB, on: '2026-12-12' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.zns_send_unknown',
        key: `engage_zns_send_unknown:${sendA}:2026-12-13`,
        data: { send_id: sendA, target_kind: 'booking', target_id: bookingA, on: '2026-12-13' },
      },
      {
        type: 'engage.zns_send_unknown',
        key: `engage_zns_send_unknown:${sendB}:2026-12-12`,
        data: { send_id: sendB, target_kind: 'order', target_id: orderB, on: '2026-12-12' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmZnsUnknownItems({ items: [] })).toEqual([]);
  });

  it('matches Google review links across query suffixes, fragments, param order, and case without prefix false positives (#8180)', () => {
    const placeId = 'ChIJN1t_tDeuEmsRUsoyG83fr8180';
    const allowed = new Set([placeId]);
    expect(containsGoogleReviewLink(`Mời bạn đánh giá: https://search.google.com/local/writereview?placeid=${placeId}`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`Link: https://search.google.com/local/writereview?placeid=${placeId}&hl=vi`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`Link: https://search.google.com/local/writereview?placeid=${placeId}#review`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`Link: https://search.google.com/local/writereview?hl=vi&placeid=${placeId}`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`(http://Search.Google.Com/Local/WriteReview?hl=vi&PLACEID=${placeId}&utm_source=ludy#top).`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`https://search.google.com:443/local/writereview?placeid=${placeId}`, allowed)).toBe(true);
    expect(containsGoogleReviewLink(`http://search.google.com:80/local/writereview?placeid=${placeId}`, allowed)).toBe(true);
    // Reject non-default port, prefix match, wrong Place ID case, wrong host, or unlisted Place ID.
    expect(containsGoogleReviewLink(`https://search.google.com:8443/local/writereview?placeid=${placeId}`, allowed)).toBe(false);
    expect(containsGoogleReviewLink(`https://search.google.com/local/writereview?placeid=${placeId}EXTRA`, allowed)).toBe(false);
    expect(containsGoogleReviewLink(`https://search.google.com/local/writereview?placeid=${placeId.toLowerCase()}`, allowed)).toBe(false);
    expect(containsGoogleReviewLink(`https://evil.example/local/writereview?placeid=${placeId}`, allowed)).toBe(false);
    expect(containsGoogleReviewLink('https://search.google.com/local/writereview?placeid=ChIJOtherLocation123456', allowed)).toBe(false);
  });

  it('emits engage.sales_week_ready on Monday at or after 07:00 Vietnam time with { week_start } only (#8181)', () => {
    const orgId = randomUUID();
    // Monday 2026-12-14 06:59 Vietnam time = 2026-12-13T23:59:00Z -> not due yet.
    const beforeSeven = new Date('2026-12-13T23:59:00.000Z');
    expect(isSalesWeekWakeDue(beforeSeven)).toEqual({ due: false, weekStart: '2026-12-07' });
    expect(salesWeekItems(beforeSeven, orgId)).toEqual([]);

    // Monday 2026-12-14 07:00 Vietnam time = 2026-12-14T00:00:00Z -> due for 2026-12-07..2026-12-13.
    const atSeven = new Date('2026-12-14T00:00:00.000Z');
    expect(isSalesWeekWakeDue(atSeven)).toEqual({ due: true, weekStart: '2026-12-07' });
    const items = salesWeekItems(atSeven, orgId);
    expect(items).toEqual([
      {
        type: 'engage.sales_week_ready',
        key: `engage_sales_week_ready:${orgId}:2026-12-07`,
        data: { week_start: '2026-12-07' },
      },
    ]);
    expect(items[0]!.key).toMatch(KEY);
    expect(Object.hasOwn(LINE_WAKE_EVENTS, 'engage.sales_week_ready')).toBe(true);
    expect(() => wakeBody({ ...head('engage.sales_week_ready'), data: items[0]!.data })).not.toThrow();

    // Tuesday 2026-12-15 07:00 Vietnam time -> not due; Sunday 2026-12-13 23:00 VN resolves to previous completed week 2026-11-30.
    expect(salesWeekItems(new Date('2026-12-15T00:00:00.000Z'), orgId)).toEqual([]);
    expect(previousCompletedSalesWeekStart(new Date('2026-12-13T16:00:00.000Z'))).toBe('2026-11-30');
  });

  it('turns actionable automated Boost refusals into ads.autoboost_refused events keyed per (rule, post, Vietnam day) (#8427)', () => {
    const [ruleA, ruleB, accA, accB, postId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = adsAutoboostRefusalItems({
      refusals: [
        { ruleId: ruleA, adAccountId: accA, postId, reason: 'link_needed', refusedAt: '2026-12-12T18:00:00.000Z' },
        { ruleId: ruleB, adAccountId: accB, postId, reason: 'missing_field', refusedAt: '2026-12-13T05:00:00.000Z' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'ads.autoboost_refused',
        key: `ads_autoboost_refused:${ruleA}:${postId}:2026-12-13`,
        data: { rule_id: ruleA, ad_account_id: accA, post_id: postId, reason: 'link_needed', refused_on: '2026-12-13' },
      },
      {
        type: 'ads.autoboost_refused',
        key: `ads_autoboost_refused:${ruleB}:${postId}:2026-12-13`,
        data: { rule_id: ruleB, ad_account_id: accB, post_id: postId, reason: 'missing_field', refused_on: '2026-12-13' },
      },
    ]);
    expect(items[0]!.key).not.toBe(items[1]!.key);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(adsAutoboostRefusalItems({ refusals: [] })).toEqual([]);
  });

  it('turns Uy Autopilot stop-loss pauses and escalations into zero-PII ads.autopilot_paused and ads.autopilot_escalation events (#13209)', () => {
    const [actionA, actionB, policyA, accA] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    // 18:00 UTC is 01:00 the next day in Vietnam.
    const items = adsAutopilotItems({
      paused: [
        {
          policyId: policyA,
          adAccountId: accA,
          actionId: actionA,
          reasonCode: 'zero_result_bleeder',
          pausedAt: '2026-12-12T18:00:00.000Z',
        },
      ],
      escalations: [
        {
          policyId: policyA,
          adAccountId: accA,
          actionId: actionB,
          kind: 'escalate_cap_raise',
          escalatedAt: '2026-12-13T05:00:00.000Z',
        },
      ],
    });
    expect(items).toEqual([
      {
        type: 'ads.autopilot_paused',
        key: `ads_autopilot_paused:${actionA}:2026-12-13`,
        data: {
          policy_id: policyA,
          ad_account_id: accA,
          action_id: actionA,
          reason_code: 'zero_result_bleeder',
          paused_on: '2026-12-13',
        },
      },
      {
        type: 'ads.autopilot_escalation',
        key: `ads_autopilot_escalation:${actionB}:2026-12-13`,
        data: {
          policy_id: policyA,
          ad_account_id: accA,
          action_id: actionB,
          kind: 'escalate_cap_raise',
          escalated_on: '2026-12-13',
        },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(adsAutopilotItems({ paused: [], escalations: [] })).toEqual([]);
  });

  it('keeps an amount to four decimals and leaves out one that does not fit', () => {
    expect(wakeAmount('1250000.5')).toBe('1250000.5');
    expect(wakeAmount('0.12345')).toBe('0.1235');
    expect(wakeAmount('1234567890123456789')).toBeNull();
    expect(wakeAmount('không phải số')).toBeNull();
  });

  it('turns quote paid and overdue CRM wake facts into zero-PII engage.quote_paid and engage.quote_overdue events (#6822)', () => {
    const [paidQuoteId, overdueQuoteId, dealId] = [randomUUID(), randomUUID(), randomUUID()];
    const items = crmItems({
      quoteSteps: [],
      bookingsTomorrow: [],
      bookingsNoShow: [],
      quietCustomers: [],
      quotesPaid: [{ quoteId: paidQuoteId, dealId, paidOn: '2026-12-18', amount: '3300000.0000', currency: 'VND' }],
      quotesOverdue: [{ quoteId: overdueQuoteId, dealId, validUntil: '2026-12-15', amount: '1250.50', currency: 'USD' }],
    });
    expect(items).toEqual([
      {
        type: 'engage.quote_paid',
        key: `engage_quote_paid:${paidQuoteId}:2026-12-18`,
        data: { quote_id: paidQuoteId, deal_id: dealId, paid_on: '2026-12-18', amount: '3300000', currency: 'vnd' },
      },
      {
        type: 'engage.quote_overdue',
        key: `engage_quote_overdue:${overdueQuoteId}:2026-12-15`,
        data: { quote_id: overdueQuoteId, deal_id: dealId, valid_until: '2026-12-15', amount: '1250.5', currency: 'usd' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns due/overdue order payment milestones into zero-PII engage.order_milestone_due events (#12627)', () => {
    const [orderA, msA, partyA, orderB, msB, partyB] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const items = crmOrderMilestoneItems({
      milestones: [
        { orderId: orderA, milestoneId: msA, partyId: partyA, dueOn: '2027-06-20', amount: '500000.0000', currency: 'VND', urgency: 'due_soon' },
        { orderId: orderB, milestoneId: msB, partyId: partyB, dueOn: '2027-06-15', amount: '250.5000', currency: 'USD', urgency: 'overdue' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.order_milestone_due',
        key: `engage_order_milestone_due:${msA}:${ORDER_MILESTONE_URGENCY_KEY_IDS.due_soon}:2027-06-20`,
        data: { order_id: orderA, milestone_id: msA, due_on: '2027-06-20', amount: '500000', currency: 'vnd', urgency: 'due_soon' },
      },
      {
        type: 'engage.order_milestone_due',
        key: `engage_order_milestone_due:${msB}:${ORDER_MILESTONE_URGENCY_KEY_IDS.overdue}:2027-06-15`,
        data: { order_id: orderB, milestone_id: msB, due_on: '2027-06-15', amount: '250.5', currency: 'usd', urgency: 'overdue' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns unpaid sales order CRM wake facts into zero-PII engage.order_unpaid events (#12303)', () => {
    const orderId = randomUUID();
    const items = crmItems({
      quoteSteps: [],
      bookingsTomorrow: [],
      bookingsNoShow: [],
      quietCustomers: [],
      ordersUnpaid: [{ orderId, confirmedOn: '2026-12-18', amount: '2200000.0000', currency: 'VND' }],
    });
    expect(items).toEqual([
      {
        type: 'engage.order_unpaid',
        key: `engage_order_unpaid:${orderId}:2026-12-18`,
        data: { order_id: orderId, confirmed_on: '2026-12-18', amount: '2200000', currency: 'vnd' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
  });

  it('turns customer loyalty tier upgrades and near-next-tier signals into zero-PII wake events with composite keys (#12391)', () => {
    const [partyA, tierGold, partyB, tierVip] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmLoyaltyItems({
      upgraded: [{ partyId: partyA, tierId: tierGold, ltv: '22500000.0000', currency: 'VND', upgradedOn: '2026-12-20' }],
      nearTier: [{ partyId: partyB, nextTierId: tierVip, remaining: '150.5000', currency: 'USD', asOf: '2026-12-21' }],
    });
    expect(items).toEqual([
      {
        type: 'engage.customer_tier_upgraded',
        key: `engage_customer_tier_upgraded:${partyA}:${tierGold}:2026-12-20`,
        data: { party_id: partyA, tier_id: tierGold, ltv: '22500000', currency: 'vnd', upgraded_on: '2026-12-20' },
      },
      {
        type: 'engage.customer_near_tier',
        key: `engage_customer_near_tier:${partyB}:${tierVip}:2026-12-21`,
        data: { party_id: partyB, next_tier_id: tierVip, remaining: '150.5', currency: 'usd', as_of: '2026-12-21' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmLoyaltyItems({ upgraded: [], nearTier: [] })).toEqual([]);
  });

  it('turns newly issued referral reward vouchers into zero-PII wake events with composite keys (#12507)', () => {
    const [conversionId, referrerPartyId, promoCodeId] = [randomUUID(), randomUUID(), randomUUID()];
    const items = crmReferralRewardItems({
      items: [
        {
          conversionId,
          referrerPartyId,
          promoCodeId,
          rewardValue: '50000.0000',
          currency: 'VND',
          rewardedOn: '2026-12-22',
        },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.referral_reward_earned',
        key: `engage_referral_reward_earned:${conversionId}:2026-12-22`,
        data: {
          conversion_id: conversionId,
          referrer_party_id: referrerPartyId,
          promo_code_id: promoCodeId,
          reward_value: '50000',
          currency: 'vnd',
          rewarded_on: '2026-12-22',
        },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmReferralRewardItems({ items: [] })).toEqual([]);
  });

  it('turns low-session and expiring service packs into zero-PII engage.pack_low_or_expiring events and fail-closed filters suppressed parties (#12506)', async () => {
    const [packA, partyA, packB, partyB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmServicePackItems({
      packs: [
        { packId: packA, partyId: partyA, reason: 'low_sessions', asOf: '2026-12-24' },
        { packId: packB, partyId: partyB, reason: 'both', asOf: '2026-12-24' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.pack_low_or_expiring',
        key: `engage_pack_low_or_expiring:${packA}:${partyA}:2026-12-24`,
        data: { pack_id: packA, party_id: partyA, reason: 'low_sessions', as_of: '2026-12-24' },
      },
      {
        type: 'engage.pack_low_or_expiring',
        key: `engage_pack_low_or_expiring:${packB}:${partyB}:2026-12-24`,
        data: { pack_id: packB, party_id: partyB, reason: 'both', as_of: '2026-12-24' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmServicePackItems({ packs: [] })).toEqual([]);

    const fakeRuntime = (suppressed: readonly string[] | 'throw') =>
      ({
        query: async (name: string) => {
          if (name === 'crm.wake.service_packs') {
            return {
              packs: [
                { packId: packA, partyId: partyA, reason: 'low_sessions', asOf: '2026-12-24' },
                { packId: packB, partyId: partyB, reason: 'expiring_soon', asOf: '2026-12-24' },
              ],
            };
          }
          if (name === 'kernel.mail.suppressed_parties') {
            if (suppressed === 'throw') throw new Error('suppression check failed');
            return { suppressedPartyIds: suppressed };
          }
          return undefined;
        },
      }) as unknown as Runtime;

    const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    const plan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: ['social'],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const at = () => new Date('2026-12-24T05:00:00.000Z');
    const filtered = await engageWakeFeed(fakeRuntime([partyA]), at).read(grant, plan);
    expect(filtered.filter((i) => i.type === 'engage.pack_low_or_expiring').map((i) => i.data.pack_id)).toEqual([packB]);

    // Fail-closed: if suppression lookup errors, emit zero pack renewal wake events.
    const failClosed = await engageWakeFeed(fakeRuntime('throw'), at).read(grant, plan);
    expect(failClosed.filter((i) => i.type === 'engage.pack_low_or_expiring')).toEqual([]);
  });

  it('turns group session cancellation waitlist openings into zero-PII engage.session_waitlist_opening events and fail-closed filters suppressed parties (#12628)', async () => {
    const [sessionA, etA, regA, partyA, sessionB, etB, regB, partyB] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const items = crmGroupSessionItems({
      openings: [
        { sessionId: sessionA, eventTypeId: etA, registrationId: regA, partyId: partyA, openedOn: '2026-12-25' },
        { sessionId: sessionB, eventTypeId: etB, registrationId: regB, partyId: null, openedOn: '2026-12-25' },
      ],
      underbooked48h: [],
    });
    expect(items).toEqual([
      {
        type: 'engage.session_waitlist_opening',
        key: `engage_session_waitlist_opening:${regA}:2026-12-25`,
        data: { session_id: sessionA, event_type_id: etA, registration_id: regA, opened_on: '2026-12-25' },
      },
      {
        type: 'engage.session_waitlist_opening',
        key: `engage_session_waitlist_opening:${regB}:2026-12-25`,
        data: { session_id: sessionB, event_type_id: etB, registration_id: regB, opened_on: '2026-12-25' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmGroupSessionItems({ openings: [], underbooked48h: [] })).toEqual([]);

    const fakeRuntime = (suppressed: readonly string[] | 'throw') =>
      ({
        query: async (name: string) => {
          if (name === 'crm.wake.group_sessions') {
            return {
              openings: [
                { sessionId: sessionA, eventTypeId: etA, registrationId: regA, partyId: partyA, openedOn: '2026-12-25' },
                { sessionId: sessionB, eventTypeId: etB, registrationId: regB, partyId: partyB, openedOn: '2026-12-25' },
              ],
              underbooked48h: [],
            };
          }
          if (name === 'crm.group_session.waitlist_candidates_eligible') {
            if (suppressed === 'throw') throw new Error('suppression check failed');
            return {
              nextBySessionId: {
                [sessionA]: suppressed.includes(partyA) ? null : { registrationId: regA, partyId: partyA },
                [sessionB]: suppressed.includes(partyB) ? null : { registrationId: regB, partyId: partyB },
              },
            };
          }
          return undefined;
        },
      }) as unknown as Runtime;

    const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    const plan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: ['social'],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const at = () => new Date('2026-12-25T05:00:00.000Z');
    const filtered = await engageWakeFeed(fakeRuntime([partyA]), at).read(grant, plan);
    expect(filtered.filter((i) => i.type === 'engage.session_waitlist_opening').map((i) => i.data.registration_id)).toEqual([regB]);

    // Fail-closed: if suppression lookup errors, drop openings tied to a partyId.
    const failClosed = await engageWakeFeed(fakeRuntime('throw'), at).read(grant, plan);
    expect(failClosed.filter((i) => i.type === 'engage.session_waitlist_opening')).toEqual([]);
  });

  it('turns expiring gift cards into zero-PII engage.gift_card_expiring events and fail-closed filters suppressed parties (#12629)', async () => {
    const [cardA, partyA, cardB, partyB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmGiftCardItems({
      cards: [
        { giftCardId: cardA, partyId: partyA, kind: 'gift_card', balanceAmount: '500000.0000', currency: 'VND', expiresOn: '2027-01-05', asOf: '2026-12-25' },
        { giftCardId: cardB, partyId: partyB, kind: 'store_credit', balanceAmount: '250000.0000', currency: 'VND', expiresOn: '2027-01-06', asOf: '2026-12-25' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.gift_card_expiring',
        key: `engage_gift_card_expiring:${cardA}:${partyA}:2026-12-25`,
        data: { gift_card_id: cardA, party_id: partyA, kind: 'gift_card', balance: '500000', currency: 'vnd', expires_on: '2027-01-05' },
      },
      {
        type: 'engage.gift_card_expiring',
        key: `engage_gift_card_expiring:${cardB}:${partyB}:2026-12-25`,
        data: { gift_card_id: cardB, party_id: partyB, kind: 'store_credit', balance: '250000', currency: 'vnd', expires_on: '2027-01-06' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmGiftCardItems({ cards: [] })).toEqual([]);

    const fakeRuntime = (suppressed: readonly string[] | 'throw') =>
      ({
        query: async (name: string) => {
          if (name === 'crm.wake.gift_cards') {
            return {
              cards: [
                { giftCardId: cardA, partyId: partyA, kind: 'gift_card', balanceAmount: '500000.0000', currency: 'VND', expiresOn: '2027-01-05', asOf: '2026-12-25' },
                { giftCardId: cardB, partyId: partyB, kind: 'store_credit', balanceAmount: '250000.0000', currency: 'VND', expiresOn: '2027-01-06', asOf: '2026-12-25' },
              ],
            };
          }
          if (name === 'kernel.mail.suppressed_parties') {
            if (suppressed === 'throw') throw new Error('suppression check failed');
            return { suppressedPartyIds: suppressed };
          }
          return undefined;
        },
      }) as unknown as Runtime;

    const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    const plan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: ['social'],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const at = () => new Date('2026-12-25T05:00:00.000Z');
    const filtered = await engageWakeFeed(fakeRuntime([partyA]), at).read(grant, plan);
    expect(filtered.filter((i) => i.type === 'engage.gift_card_expiring').map((i) => i.data.gift_card_id)).toEqual([cardB]);

    // Fail-closed: if suppression lookup errors, emit zero gift card expiry wake events.
    const failClosed = await engageWakeFeed(fakeRuntime('throw'), at).read(grant, plan);
    expect(failClosed.filter((i) => i.type === 'engage.gift_card_expiring')).toEqual([]);
  });

  it('turns unsettled affiliate commission statements into zero-PII engage.affiliate_settlement_due events and fail-closed filters suppressed parties (#12847)', async () => {
    const [partnerA, partyA, partnerB, partyB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const items = crmAffiliateSettlementItems({
      due: [
        { affiliatePartnerId: partnerA, partyId: partyA, periodStart: '2026-12-01', netPayable: '350000', currency: 'VND', clawbackFlag: 'none' },
        { affiliatePartnerId: partnerB, partyId: partyB, periodStart: '2026-12-01', netPayable: '180000', currency: 'VND', clawbackFlag: 'present' },
      ],
    });
    expect(items).toEqual([
      {
        type: 'engage.affiliate_settlement_due',
        key: `engage_affiliate_settlement_due:${partnerA}:${partyA}:2026-12-01`,
        data: { affiliate_partner_id: partnerA, party_id: partyA, period_start: '2026-12-01', net_payable: '350000', currency: 'vnd', clawback_flag: 'none' },
      },
      {
        type: 'engage.affiliate_settlement_due',
        key: `engage_affiliate_settlement_due:${partnerB}:${partyB}:2026-12-01`,
        data: { affiliate_partner_id: partnerB, party_id: partyB, period_start: '2026-12-01', net_payable: '180000', currency: 'vnd', clawback_flag: 'present' },
      },
    ]);
    for (const i of items) {
      expect(i.key).toMatch(KEY);
      expect(Object.hasOwn(LINE_WAKE_EVENTS, i.type)).toBe(true);
      expect(() => wakeBody({ ...head(i.type), data: i.data })).not.toThrow();
    }
    expect(crmAffiliateSettlementItems({ due: [] })).toEqual([]);

    const fakeRuntime = (suppressed: readonly string[] | 'throw') =>
      ({
        query: async (name: string) => {
          if (name === 'crm.wake.affiliates') {
            return {
              due: [
                { affiliatePartnerId: partnerA, partyId: partyA, periodStart: '2026-12-01', netPayable: '350000', currency: 'VND', clawbackFlag: 'none' },
                { affiliatePartnerId: partnerB, partyId: partyB, periodStart: '2026-12-01', netPayable: '180000', currency: 'VND', clawbackFlag: 'present' },
              ],
            };
          }
          if (name === 'kernel.mail.suppressed_parties') {
            if (suppressed === 'throw') throw new Error('suppression check failed');
            return { suppressedPartyIds: suppressed };
          }
          return undefined;
        },
      }) as unknown as Runtime;

    const grant = { orgId: randomUUID(), grantId: randomUUID(), userId: randomUUID() };
    const plan = {
      kind: 'company' as const,
      scopes: ['ludy.read', 'ludy.engage.write'],
      appsOff: ['social'],
      unansweredHours: 4,
      replyWindowHours: 3,
      quoteDays: 5,
    };
    const at = () => new Date('2026-12-25T05:00:00.000Z');
    const filtered = await engageWakeFeed(fakeRuntime([partyA]), at).read(grant, plan);
    expect(filtered.filter((i) => i.type === 'engage.affiliate_settlement_due').map((i) => i.data.affiliate_partner_id)).toEqual([partnerB]);

    // Fail-closed: if suppression lookup errors, emit zero affiliate settlement wake events.
    const failClosed = await engageWakeFeed(fakeRuntime('throw'), at).read(grant, plan);
    expect(failClosed.filter((i) => i.type === 'engage.affiliate_settlement_due')).toEqual([]);
  });
});
