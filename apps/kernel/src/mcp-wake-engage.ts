// SPDX-License-Identifier: AGPL-3.0-only
// Engage's wake rules, the part the sweep runs (#3862, E3 of epic #3857; ADR-0051 decision 13): the deterministic rules, with no model, that tell the AI coworkers (Dy for Engage, Uy for Social and Ads) there is work.
// The sweep (mcp-wake-sweep.ts) offers this feed to every company grant whose wake-up is due; for each it reads the rules' answers AS THE GRANT (an MCP actor holding the grant's own scopes, so each read runs in the
// grant's sealed read-only context and the database's own policies decide what it may see), turns them into events of the types registered in mcp-wake-body.ts, and the sweep sends each only if it is new for the
// grant (the item's own "seen" rule: an item, the day of its window, kept with the event: ludy_kernel.mcp_wake_line_check and mcp_wake_enqueue).
//
// What an event carries is ids, a day, an amount and enum words: never a customer's name, a message, a subject, a deal's title, a booking's guest or a note. This file builds the data from the reads' strict
// shapes (packages/kernel-contract/src/engage-wake.ts), and the builder (mcp-wake-body.ts) and the database refuse anything else.
//   engage.conversation_new         a direct or email thread nobody has answered, started in the last day              window: the day it started
//   engage.conversation_unanswered  a customer who waited more than N hours (N set in Settings, default 4)             window: the day the wait started
//   engage.reply_window_closing     the platform's reply window closes within N hours (default 3)                     window: the day it closes
//   engage.quote_unanswered         the follow-up of a sent quote, raised after N days (default 5), with the deal's amount and currency   window: the day the quote was sent
//   engage.booking_tomorrow         a confirmed booking that starts tomorrow                                          window: the day of the booking
//   engage.booking_no_show          an ended booking marked no-show in the last week                                  window: the day of the booking
//   engage.email_campaign_sent      an Email campaign that finished sending in the last week (from email.mcp.campaigns)  window: the day it finished
//   engage.email_marketing_paused   the org's marketing guard paused all campaigns (from email.mcp.campaigns)               window: the day it paused
//   social.post_comment_new         a comment under a published post, in the last day                                 window: the day it arrived
//   engage.quote_viewed             a sent quote a customer opened (crm.wake.signals), in the last week               window: the day of the first opening
//   engage.deal_stale               a deal whose follow-up the CRM raised as quiet or past its close (crm.wake.signals)   window: the day the rule counts from
//   engage.channel_broken           a Social or messaging channel whose sign-in expired or broke (kernel.wake.channels)  window: the day the status changed
//   social.post_failed              a post a channel failed to publish, in the last week (social.wake.facts)           window: the day it failed
//   social.queue_low                a queue that ran low and told the team (social.wake.facts)                         window: the day of the dip
//   social.occasion_ahead           an occasion of the campaign pack (Tết, 8/3, 20/10, Black Friday) is three weeks away (social.wake.occasions filters switched-off occasions)   window: the occasion's day
//   ads.pace_over                   a monthly cap on course to be passed (from ads.mcp.flags, as the Ads screen)       window: the month
//   ads.daily_cap_over              a day that spent more than its share of a daily cap (from ads.mcp.flags)           window: the day
//   ads.monthly_cap_over            a day that spent more than its share of a monthly cap (from ads.mcp.flags)         window: the day
//   ads.autoboost_refused           an autoboost rule refused a post for link_needed or missing_field (ads.wake.autoboost_refusals)  window: the day it was refused
import { money, toMoney } from '@ludy/l10n-vn';
import { packOccasionsDue } from '@ludy/mod-social';
import {
  ENGAGE_WAKE_LOOKBACK_DAYS,
  ENGAGE_WAKE_PAGES_MAX,
  ENGAGE_WAKE_READ_NAMES,
  ENGAGE_WAKE_ROWS_MAX,
  isSalesWeekWakeDue,
  vietnamDayOf,
  zEngageWakeChannels,
  zEngageWakeCommentLeads,
  zEngageWakeContactShares,
  zEngageWakeConversations,
  zEngageWakeCrm,
  zEngageWakeCrmCsatLow,
  zEngageWakeCrmDueBack,
  zEngageWakeCrmLoyalty,
  zEngageWakeCrmOrderReturnClaims,
  zEngageWakeCrmReferralRewards,
  zEngageWakeCrmReferrals,
  zEngageWakeCrmReviewAsks,
  zEngageWakeCrmShipments,
  zEngageWakeCrmSignals,
  zEngageWakeCrmZnsUnknown,
  zEngageWakeEmail,
  zEngageWakeEmailFacts,
  zEngageWakeGroupSessions,
  zEngageWakeLeads,
  zEngageWakeOccasions,
  zEngageWakeAffiliateSettlements,
  zEngageWakeGiftCards,
  zEngageWakeLifecycleDue,
  zEngageWakeOrderMilestones,
  zEngageWakeServicePacks,
  zEngageWakeSocial,
  zEngageWakeAdsAutoboostRefusals,
  zEngageWakeAdsAutopilot,
  zAdsFlag,
  type AdsFlag,
  type EngageWakeAdsAutoboostRefusals,
  type EngageWakeAdsAutopilot,
  type EngageWakeChannels,
  type EngageWakeCommentLeads,
  type EngageWakeContactShares,
  type EngageWakeConversations,
  type EngageWakeCrm,
  type EngageWakeCrmCsatLow,
  type EngageWakeCrmDueBack,
  type EngageWakeCrmLoyalty,
  type EngageWakeCrmOrderReturnClaims,
  type EngageWakeCrmReferralRewards,
  type EngageWakeCrmReferrals,
  type EngageWakeCrmReviewAsks,
  type EngageWakeCrmShipments,
  type EngageWakeCrmSignals,
  type EngageWakeCrmZnsUnknown,
  type EngageWakeEmail,
  type EngageWakeEmailFacts,
  type EngageWakeGroupSessions,
  type EngageWakeLeads,
  type EngageWakeOrderMilestones,
  type EngageWakeReadName,
  type EngageWakeAffiliateSettlements,
  type EngageWakeGiftCards,
  type EngageWakeLifecycleDue,
  type EngageWakeServicePacks,
  type EngageWakeShipmentStatus,
  type EngageWakeSocial,
  type LifecycleReminderKind,
  type OrderMilestoneWakeUrgency,
  type SocialPackOccasion,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { McpWakeLinePlan } from '@ludy/kernel';
import type { LineWakeFeed, LineWakeItem, WakeGrant } from './mcp-wake-sweep.ts';
import { WAKE_CURRENCIES } from './mcp-wake-body.ts';

const ENGAGE_SCOPE = 'ludy.engage.write';
const SOCIAL_SCOPE = 'ludy.social.draft';
const ADS_SCOPE = 'ludy.ads.draft';
const SUPPRESSED_PARTIES_CHUNK_MAX = 500;
const WAKE_ENGAGE_SYSTEM = { type: 'system' as const, component: 'mcp-wake-engage' };

// The key of an item: the type's name (dots as underscores), the id the item is about and the day of its window. Nothing a person typed.
export const wakeKey = (type: string, id: string, day: string): string => `${type.replaceAll('.', '_')}:${id}:${day}`;
const item = (type: string, id: string, day: string, data: Record<string, string>): LineWakeItem => ({ type, key: wakeKey(type, id, day), data });

// A decimal string a wake body may carry (four decimals at most, at most 18 digits), or null when the figure does not fit: the item is then left out rather than sent with a wrong number.
export function wakeAmount(value: string): string | null {
  try {
    const out = toMoney(money(value));
    return /^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/.test(out) ? out : null;
  } catch {
    return null;
  }
}
const currencyWord = (code: string): string => {
  const word = code.toLowerCase();
  return (WAKE_CURRENCIES as readonly string[]).includes(word) ? word : 'other';
};

// The four conversation rules (the inbox's read) as events.
export function conversationItems(read: EngageWakeConversations): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const r of read.newInbound) out.push(item('engage.conversation_new', r.id, vietnamDayOf(r.since), { conversation_id: r.id, kind: r.kind, since: vietnamDayOf(r.since) }));
  for (const r of read.unanswered) out.push(item('engage.conversation_unanswered', r.id, vietnamDayOf(r.since), { conversation_id: r.id, kind: r.kind, since: vietnamDayOf(r.since) }));
  for (const r of read.replyWindow) out.push(item('engage.reply_window_closing', r.id, vietnamDayOf(r.closesAt), { conversation_id: r.id, closes_on: vietnamDayOf(r.closesAt) }));
  for (const r of read.comments) out.push(item('social.post_comment_new', r.id, vietnamDayOf(r.since), { conversation_id: r.id, since: vietnamDayOf(r.since) }));
  for (const r of read.reviews) out.push(item('engage.review_new', r.id, vietnamDayOf(r.since), { conversation_id: r.id, since: vietnamDayOf(r.since) }));
  return out;
}

// The CRM's rules (a sent quote with no answer, a booking tomorrow, a quiet past customer) as events.
export function crmItems(read: EngageWakeCrm, opts: { includeQuietCustomers?: boolean } = {}): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const s of read.quoteSteps) {
    // The deal's amount in the deal's own currency (the quote's total is the quote's, and Ludy's deals are VND today): the field says so.
    const dealAmount = wakeAmount(s.dealAmount);
    if (dealAmount !== null) out.push(item('engage.quote_unanswered', s.stepId, s.sinceOn, { deal_id: s.dealId, next_step_id: s.stepId, since: s.sinceOn, deal_amount: dealAmount, currency: currencyWord(s.currency) }));
  }
  for (const b of read.bookingsTomorrow) out.push(item('engage.booking_tomorrow', b.bookingId, b.on, { booking_id: b.bookingId, on: b.on }));
  for (const b of read.bookingsNoShow) out.push(item('engage.booking_no_show', b.bookingId, b.on, { booking_id: b.bookingId, event_type_id: b.eventTypeId, on: b.on }));
  for (const q of read.quotesPaid ?? []) {
    const amount = wakeAmount(q.amount);
    if (amount !== null) out.push(item('engage.quote_paid', q.quoteId, q.paidOn, { quote_id: q.quoteId, deal_id: q.dealId, paid_on: q.paidOn, amount, currency: currencyWord(q.currency) }));
  }
  for (const q of read.quotesOverdue ?? []) {
    const amount = wakeAmount(q.amount);
    if (amount !== null) out.push(item('engage.quote_overdue', q.quoteId, q.validUntil, { quote_id: q.quoteId, deal_id: q.dealId, valid_until: q.validUntil, amount, currency: currencyWord(q.currency) }));
  }
  for (const o of read.ordersUnpaid ?? []) {
    const amount = wakeAmount(o.amount);
    if (amount !== null) out.push(item('engage.order_unpaid', o.orderId, o.confirmedOn, { order_id: o.orderId, confirmed_on: o.confirmedOn, amount, currency: currencyWord(o.currency) }));
  }
  for (const b of read.bookingsDepositPending ?? []) {
    const amount = wakeAmount(b.amount);
    if (amount !== null) out.push(item('engage.booking_deposit_pending', b.bookingId, b.expiresOn, { booking_id: b.bookingId, event_type_id: b.eventTypeId, expires_on: b.expiresOn, amount, currency: currencyWord(b.currency) }));
  }
  for (const b of read.bookingsDepositConfirmed ?? []) {
    const amount = wakeAmount(b.amount);
    if (amount !== null) out.push(item('engage.booking_deposit_confirmed', b.bookingId, b.paidOn, { booking_id: b.bookingId, event_type_id: b.eventTypeId, paid_on: b.paidOn, amount, currency: currencyWord(b.currency) }));
  }
  if (opts.includeQuietCustomers !== false) {
    for (const q of read.quietCustomers) {
      // Keyed by (partyId, lastContactOn) so each quiet customer wakes Dy at most once per 60-day quiet window (#6831).
      out.push(
        item('engage.customer_quiet', q.partyId, q.lastContactOn, {
          party_id: q.partyId,
          deal_id: q.dealId,
          conversation_id: q.conversationId,
          channel: q.channel,
          last_contact_on: q.lastContactOn,
        }),
      );
    }
  }
  return out;
}

// The CRM's wave 2 rules (crm.wake.signals): a sent quote a customer opened, and a deal that went quiet or passed its close. The quote's window is the day of its first opening, which never moves, so a quote wakes once.
export function crmSignalItems(read: EngageWakeCrmSignals): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const v of read.quotesViewed) {
    const on = vietnamDayOf(v.viewedAt);
    out.push(item('engage.quote_viewed', v.quoteId, on, { quote_id: v.quoteId, deal_id: v.dealId, viewed_on: on }));
  }
  for (const s of read.dealsStale) out.push(item('engage.deal_stale', s.stepId, s.sinceOn, { deal_id: s.dealId, next_step_id: s.stepId, reason: s.reason, since: s.sinceOn }));
  return out;
}

// Deterministic UUID per closed tracking status (#8176) so engage.shipment_update's seen-key fits
// `^engage_shipment_update(:<uuid>){1,3}:<yyyy-mm-dd>$` and fires once per shipment per status even when two
// transitions happen on the same Vietnam calendar day.
export const SHIPMENT_STATUS_KEY_IDS: Readonly<Record<EngageWakeShipmentStatus, string>> = Object.freeze({
  picking: '00000000-0000-4000-8000-000000000001',
  in_transit: '00000000-0000-4000-8000-000000000002',
  delivering: '00000000-0000-4000-8000-000000000003',
  delivery_failed: '00000000-0000-4000-8000-000000000004',
  delivered: '00000000-0000-4000-8000-000000000005',
  returning: '00000000-0000-4000-8000-000000000006',
  returned: '00000000-0000-4000-8000-000000000007',
  cancelled: '00000000-0000-4000-8000-000000000008',
  lost: '00000000-0000-4000-8000-000000000009',
});

// GHN shipment tracking wake rules (crm.wake.shipments, #8176):
// - engage.shipment_update: once per (shipment, status) window.
// - engage.order_unshipped: once per confirmed order unshipped after 24h (confirmedOn never moves).
export function crmShipmentItems(read: EngageWakeCrmShipments): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const u of read.shipmentUpdates) {
    out.push({
      type: 'engage.shipment_update',
      key: `engage_shipment_update:${u.shipmentId}:${SHIPMENT_STATUS_KEY_IDS[u.status]}:${u.on}`,
      data: { order_id: u.orderId, shipment_id: u.shipmentId, status: u.status, on: u.on },
    });
  }
  for (const o of read.ordersUnshipped) {
    out.push(item('engage.order_unshipped', o.orderId, o.confirmedOn, { order_id: o.orderId, confirmed_on: o.confirmedOn }));
  }
  return out;
}

// Google review ask wake rule (crm.wake.review_asks, #8180): once per (party, completion day) window.
export function crmReviewAskItems(read: EngageWakeCrmReviewAsks): LineWakeItem[] {
  return read.items.map((r) =>
    item('engage.review_ask_due', r.partyId, r.on, {
      party_id: r.partyId,
      conversation_id: r.conversationId,
      source: r.source,
      source_id: r.sourceId,
      on: r.on,
    }),
  );
}

// Customer due-back wake rule (crm.wake.due_back, #8179): once per (party, event type, due window) via composite seen-key.
export function crmDueBackItems(read: EngageWakeCrmDueBack): LineWakeItem[] {
  return read.items.map((r) => ({
    type: 'engage.customer_due_back',
    key: `engage_customer_due_back:${r.partyId}:${r.eventTypeId}:${r.dueOn}`,
    data: {
      party_id: r.partyId,
      event_type_id: r.eventTypeId,
      last_booking_id: r.lastBookingId,
      due_on: r.dueOn,
    },
  }));
}

// Customer loyalty tier upgrade and near-next-tier wake rules (crm.wake.loyalty, #12391): zero-PII ids, decimal amount, currency word, and Vietnam day only.
export function crmLoyaltyItems(read: EngageWakeCrmLoyalty): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const u of read.upgraded) {
    const ltv = wakeAmount(u.ltv);
    if (ltv !== null) {
      out.push({
        type: 'engage.customer_tier_upgraded',
        key: `engage_customer_tier_upgraded:${u.partyId}:${u.tierId}:${u.upgradedOn}`,
        data: {
          party_id: u.partyId,
          tier_id: u.tierId,
          ltv,
          currency: currencyWord(u.currency),
          upgraded_on: u.upgradedOn,
        },
      });
    }
  }
  for (const n of read.nearTier) {
    const remaining = wakeAmount(n.remaining);
    if (remaining !== null) {
      out.push({
        type: 'engage.customer_near_tier',
        key: `engage_customer_near_tier:${n.partyId}:${n.nextTierId}:${n.asOf}`,
        data: {
          party_id: n.partyId,
          next_tier_id: n.nextTierId,
          remaining,
          currency: currencyWord(n.currency),
          as_of: n.asOf,
        },
      });
    }
  }
  return out;
}

// Customer referral reward voucher issued wake rule (crm.wake.referral_rewards, #12507, Wave G3): zero-PII ids, decimal reward value, currency word, and Vietnam day only.
export function crmReferralRewardItems(read: EngageWakeCrmReferralRewards): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const r of read.items) {
    const rewardValue = wakeAmount(r.rewardValue);
    if (rewardValue !== null) {
      out.push({
        type: 'engage.referral_reward_earned',
        key: `engage_referral_reward_earned:${r.conversionId}:${r.rewardedOn}`,
        data: {
          conversion_id: r.conversionId,
          referrer_party_id: r.referrerPartyId,
          promo_code_id: r.promoCodeId,
          reward_value: rewardValue,
          currency: currencyWord(r.currency),
          rewarded_on: r.rewardedOn,
        },
      });
    }
  }
  return out;
}

// Deterministic UUIDs per urgency level so the seen-key fits `^engage_order_milestone_due(:<uuid>){1,3}:<yyyy-mm-dd>$`
// and a milestone wakes once when due_soon and once again if it later becomes overdue (#12627, Wave H1).
export const ORDER_MILESTONE_URGENCY_KEY_IDS: Readonly<Record<OrderMilestoneWakeUrgency, string>> = Object.freeze({
  due_soon: '00000000-0000-4000-8000-0000000000b1',
  overdue: '00000000-0000-4000-8000-0000000000b2',
});

// Sales order payment milestone due soon or overdue wake rule (crm.wake.order_milestones, #12627, Wave H1):
// zero-PII ids, due day, decimal tranche amount, currency word, and urgency enum only.
export function crmOrderMilestoneItems(read: EngageWakeOrderMilestones): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const m of read.milestones) {
    const amount = wakeAmount(m.amount);
    if (amount !== null) {
      out.push({
        type: 'engage.order_milestone_due',
        key: `engage_order_milestone_due:${m.milestoneId}:${ORDER_MILESTONE_URGENCY_KEY_IDS[m.urgency]}:${m.dueOn}`,
        data: {
          order_id: m.orderId,
          milestone_id: m.milestoneId,
          due_on: m.dueOn,
          amount,
          currency: currencyWord(m.currency),
          urgency: m.urgency,
        },
      });
    }
  }
  return out;
}

// Prepaid service pack low-sessions or expiring-soon wake rule (crm.wake.service_packs, #12506): zero-PII pack id, party id, closed reason word, and Vietnam week Monday date only.
export function crmServicePackItems(read: EngageWakeServicePacks): LineWakeItem[] {
  return read.packs.map((p) => ({
    type: 'engage.pack_low_or_expiring',
    key: `engage_pack_low_or_expiring:${p.packId}:${p.partyId}:${p.asOf}`,
    data: {
      pack_id: p.packId,
      party_id: p.partyId,
      reason: p.reason,
      as_of: p.asOf,
    },
  }));
}

// Group session waitlist seat-opening wake rule (crm.wake.group_sessions, #12628, Wave H2): zero-PII ids and Vietnam day only.
export function crmGroupSessionItems(read: EngageWakeGroupSessions): LineWakeItem[] {
  return read.openings.map((o) =>
    item('engage.session_waitlist_opening', o.registrationId, o.openedOn, {
      session_id: o.sessionId,
      event_type_id: o.eventTypeId,
      registration_id: o.registrationId,
      opened_on: o.openedOn,
    }),
  );
}

// Digital gift card / store credit expiring-soon wake rule (crm.wake.gift_cards, #12629, Wave H3):
// zero-PII gift card id, canonical party id, kind word, decimal balance, currency word, and Vietnam expiry date only.
export function crmGiftCardItems(read: EngageWakeGiftCards): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const c of read.cards) {
    const balance = wakeAmount(c.balanceAmount);
    if (!balance) continue;
    out.push({
      type: 'engage.gift_card_expiring',
      key: `engage_gift_card_expiring:${c.giftCardId}:${c.partyId}:${c.asOf}`,
      data: {
        gift_card_id: c.giftCardId,
        party_id: c.partyId,
        kind: c.kind,
        balance,
        currency: currencyWord(c.currency),
        expires_on: c.expiresOn,
      },
    });
  }
  return out;
}

// Monthly CTV / KOC affiliate commission statement ready wake rule (crm.wake.affiliates, #12847, Wave I3):
// zero-PII partner id, canonical party id, period_start date (YYYY-MM-01), net payable amount, currency word, and clawback flag only.
export function crmAffiliateSettlementItems(read: EngageWakeAffiliateSettlements): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const row of read.due) {
    const netPayable = wakeAmount(row.netPayable);
    if (!netPayable) continue;
    out.push({
      type: 'engage.affiliate_settlement_due',
      key: `engage_affiliate_settlement_due:${row.affiliatePartnerId}:${row.partyId}:${row.periodStart}`,
      data: {
        affiliate_partner_id: row.affiliatePartnerId,
        party_id: row.partyId,
        period_start: row.periodStart,
        net_payable: netPayable,
        currency: currencyWord(row.currency),
        clawback_flag: row.clawbackFlag,
      },
    });
  }
  return out;
}

// Deterministic UUID per closed lifecycle reminder kind (#12846) so engage.customer_lifecycle_due's seen-key
// strictly fits `^engage_customer_lifecycle_due(:<uuid>){1,3}:<yyyy-mm-dd>$` enforced by mcp_wake_line_check.
export const LIFECYCLE_KIND_KEY_IDS: Readonly<Record<LifecycleReminderKind, string>> = Object.freeze({
  birthday: '00000000-0000-4000-8000-000000000011',
  reorder: '00000000-0000-4000-8000-000000000012',
});

// Customer birthday perk & consumable product reorder due wake rule (crm.wake.lifecycle_due, #12846, Wave I2):
// zero-PII canonical party id, closed kind word (birthday | reorder), and Vietnam due_on date only.
export function crmLifecycleDueItems(read: EngageWakeLifecycleDue): LineWakeItem[] {
  return read.items.map((r) => ({
    type: 'engage.customer_lifecycle_due',
    key:
      r.kind === 'reorder' && r.quotePresetId && r.sourceOrderId
        ? `engage_customer_lifecycle_due:${r.partyId}:${r.quotePresetId}:${r.sourceOrderId}:${r.dueOn}`
        : `engage_customer_lifecycle_due:${r.partyId}:${LIFECYCLE_KIND_KEY_IDS[r.kind]}:${r.dueOn}`,
    data: {
      party_id: r.partyId,
      kind: r.kind,
      due_on: r.dueOn,
    },
  }));
}

// Low post-order / post-booking CSAT recovery wake rule (crm.wake.csat_low, #12508, Wave G4):
// zero-PII ids, closed source & rating enums, and Vietnam day only; never customer name, comment, phone, or email.
export function crmCsatLowItems(read: EngageWakeCrmCsatLow): LineWakeItem[] {
  return read.items.map((r) =>
    item('engage.csat_low_received', r.feedbackId, r.submittedOn, {
      feedback_id: r.feedbackId,
      party_id: r.partyId,
      source: r.source,
      source_id: r.sourceId,
      rating: r.rating,
      submitted_on: r.submittedOn,
    }),
  );
}

// Sales Order return/exchange/warranty claim wake rule (crm.wake.order_return_claims, #12631, Wave H5):
// zero-PII ids, closed claim_type & warranty_state enums, and Vietnam day only; never reason, evidence_note, or PII.
export function crmOrderReturnClaimItems(read: EngageWakeCrmOrderReturnClaims): LineWakeItem[] {
  return read.items.map((r) =>
    item('engage.order_return_claim_received', r.claimId, r.submittedOn, {
      claim_id: r.claimId,
      order_id: r.orderId,
      party_id: r.partyId,
      claim_type: r.claimType,
      warranty_state: r.warrantyState,
      submitted_on: r.submittedOn,
    }),
  );
}

// Deal referral won wake rule (crm.wake.referrals, #8184): once per referred deal's first win day (`referral_won_at`).
export function crmReferralItems(read: EngageWakeCrmReferrals): LineWakeItem[] {
  return read.items.map((r) =>
    item('engage.referral_won', r.dealId, r.wonOn, {
      deal_id: r.dealId,
      referrer_party_id: r.referrerPartyId,
      won_on: r.wonOn,
    }),
  );
}

// Zalo ZNS send settled as unknown (crm.wake.zns_unknown, #8428): once per send id and Vietnam settled day so Dy
// can alert the owner to verify delivery by hand (zero PII).
export function crmZnsUnknownItems(read: EngageWakeCrmZnsUnknown): LineWakeItem[] {
  return read.items.map((r) =>
    item('engage.zns_send_unknown', r.sendId, r.on, {
      send_id: r.sendId,
      target_kind: r.targetKind,
      target_id: r.targetId,
      on: r.on,
    }),
  );
}

// Dy's weekly sales note wake rule (#8181): Monday 07:00+ Vietnam time, once per (org, grant, week_start), body `{ week_start }` only.
export function salesWeekItems(now: Date, orgId: string): LineWakeItem[] {
  const { due, weekStart } = isSalesWeekWakeDue(now);
  if (!due) return [];
  return [item('engage.sales_week_ready', orgId, weekStart, { week_start: weekStart })];
}

// Social's wave 2 rules (social.wake.facts): a failed post (one wake per channel's variant and day) and a queue that dipped (a new dip after a refill is a new instant, so a new window).
export function socialItems(read: EngageWakeSocial): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const f of read.postsFailed) {
    const on = vietnamDayOf(f.failedAt);
    out.push(item('social.post_failed', f.variantId, on, { post_id: f.postId, variant_id: f.variantId, failed_on: on }));
  }
  for (const q of read.queuesLow) {
    const on = vietnamDayOf(q.alertedAt);
    out.push(item('social.queue_low', q.queueId, on, { queue_id: q.queueId, alerted_on: on }));
  }
  return out;
}

// A deterministic id per occasion of the campaign pack (#8177), so the item's seen-key fits `^social_occasion_ahead(:<uuid>){1,3}:<yyyy-mm-dd>$` and an occasion wakes a grant once per year: the key's day is the occasion's own day.
export const OCCASION_KEY_IDS: Readonly<Record<SocialPackOccasion, string>> = Object.freeze({
  tet: '00000000-0000-4000-8000-0000000000a1',
  women_day: '00000000-0000-4000-8000-0000000000a2',
  vietnam_women_day: '00000000-0000-4000-8000-0000000000a3',
  black_friday: '00000000-0000-4000-8000-0000000000a4',
});

// The occasion campaign pack (#8177, #8318): the occasions whose wake is open on `now`'s day in Vietnam (three weeks ahead, and a week more for a late sweep), from the pure date rules of the Social module (the lunar
// calendar included, no date typed by hand), skipping any occasion the org switched off. The "seen" rule sends each occasion once: the carried data is the occasion word and its day.
export function occasionItems(now: Date, off: ReadonlySet<SocialPackOccasion> | readonly SocialPackOccasion[] = []): LineWakeItem[] {
  const muted = off instanceof Set ? off : new Set(off);
  return packOccasionsDue(vietnamDayOf(now))
    .filter((o) => !muted.has(o.id))
    .map((o) => ({ type: 'social.occasion_ahead', key: wakeKey('social.occasion_ahead', OCCASION_KEY_IDS[o.id], o.date), data: { occasion: o.id, on: o.date } }));
}

// A channel whose sign-in expired or broke (kernel.wake.channels), once for the day its status changed.
export function channelItems(read: EngageWakeChannels): LineWakeItem[] {
  return read.channels.map((c) => {
    const on = vietnamDayOf(c.sinceAt);
    return item('engage.channel_broken', c.connectionId, on, { connection_id: c.connectionId, status: c.status, since: on });
  });
}

// A newly arrived Meta Lead Ads submission (kernel.wake.leads, #8175 PR 2), once for the Vietnam day it arrived.
export function leadItems(read: EngageWakeLeads): LineWakeItem[] {
  return read.leads.map((lead) => {
    const since = vietnamDayOf(lead.since);
    return item('engage.lead_new', lead.id, since, { conversation_id: lead.id, since });
  });
}

// A customer shared contact details via the Zalo OA share-info card (kernel.wake.contact_shares, #8183),
// once per consent record and Vietnam day (ids and day only; never phone, name, address, or purpose text).
export function contactShareItems(read: EngageWakeContactShares): LineWakeItem[] {
  return read.shares.map((s) => {
    const on = vietnamDayOf(s.sharedAt);
    return item('engage.contact_shared', s.shareId, on, { conversation_id: s.conversationId, party_id: s.partyId, on });
  });
}

// A customer phone comment auto-hidden for anti-sniping follow-up (kernel.wake.comment_leads, #12845),
// once per log record and Vietnam detection day (ids and day only; zero phone numbers, names, or comment text).
export function commentLeadItems(read: EngageWakeCommentLeads): LineWakeItem[] {
  return read.leads.map((l) => {
    const detectedOn = vietnamDayOf(l.detectedAt);
    return item('engage.comment_phone_lead', l.logId, detectedOn, {
      log_id: l.logId,
      conversation_id: l.conversationId,
      on: detectedOn,
    });
  });
}

// The Email campaigns' read as events: a campaign that finished sending (status `sent`) in the last ENGAGE_WAKE_LOOKBACK_DAYS days, and the guard's pause (the org's marketing is stopped until a person resumes it). Neither
// carries a name, a subject or a number: the coworker reads the detail back through `ludy_email_campaigns` and `ludy_email_campaign_results`. The guard's subject is the org's own id; a pause that a person resumed and
// the guard raised again on another day is a new window. `now` is the sweep's clock.
export function emailItems(read: EngageWakeEmail, orgId: string, now: Date): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  const since = now.getTime() - ENGAGE_WAKE_LOOKBACK_DAYS * 86_400_000;
  for (const c of read.campaigns) {
    if (c.status !== 'sent' || c.sentAt === null || Date.parse(c.sentAt) < since) continue;
    const sentOn = vietnamDayOf(c.sentAt);
    out.push(item('engage.email_campaign_sent', c.id, sentOn, { campaign_id: c.id, sent_on: sentOn }));
  }
  if (read.guard.paused && read.guard.pausedAt !== null) {
    const pausedOn = vietnamDayOf(read.guard.pausedAt);
    out.push(item('engage.email_marketing_paused', orgId, pausedOn, { subject_id: orgId, paused_on: pausedOn }));
  }
  return out;
}

// Active topics with confirmed subscribers this week and no active published welcome template (#8187): topic_id + Vietnam week Monday only.
export function emailWelcomeMissingItems(read: EngageWakeEmailFacts): LineWakeItem[] {
  return read.welcomeMissing.map((row) => item('engage.email_welcome_missing', row.topicId, row.on, { topic_id: row.topicId, on: row.on }));
}

// The Ads screen's flags (the same read, ads.mcp.flags) as events: a cap on course to be passed this month, and a day over its share of a cap. The cost-per-result flags are not about pace or a cap and are left to the
// owner's Home. An org-wide flag is about the org itself, so its subject is the org's own id.
export function adsItems(flags: readonly AdsFlag[], orgId: string): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const f of flags) {
    if (f.kind === 'cpr') continue;
    const subject = f.adAccountId ?? orgId;
    const scope = f.adAccountId === null ? 'org' : 'account';
    const cap = wakeAmount(f.cap);
    if (cap === null) continue;
    if (f.kind === 'pace') {
      const projected = wakeAmount(f.projected);
      // The month is the one the flag judged, in the ad account's own calendar, never Vietnam's: on the first of a month here and the last of the one before there, the key still names the right month.
      const month = f.month;
      if (projected !== null) out.push(item('ads.pace_over', subject, month, { subject_id: subject, scope, month, projected, cap, currency: currencyWord(f.currency) }));
    } else {
      const spend = wakeAmount(f.spend);
      // The daily and the monthly share of one account on one day are two types, so their keys never meet.
      const type = f.period === 'daily' ? 'ads.daily_cap_over' : 'ads.monthly_cap_over';
      if (spend !== null) out.push(item(type, subject, f.day, { subject_id: subject, scope, day: f.day, spend, cap, currency: currencyWord(f.currency) }));
    }
  }
  return out;
}

// Automated Boost actionable post refusals (`ads.wake.autoboost_refusals`, #8427): once per (rule, post, refusal day in Vietnam), so Uy can ask the owner for the missing link or field.
export function adsAutoboostRefusalItems(read: EngageWakeAdsAutoboostRefusals): LineWakeItem[] {
  return read.refusals.map((r) => {
    const on = vietnamDayOf(r.refusedAt);
    return {
      type: 'ads.autoboost_refused',
      key: `ads_autoboost_refused:${r.ruleId}:${r.postId}:${on}`,
      data: {
        rule_id: r.ruleId,
        ad_account_id: r.adAccountId,
        post_id: r.postId,
        reason: r.reason,
        refused_on: on,
      },
    };
  });
}

// Uy Autopilot stop-loss pauses and escalation candidates (`ads.wake.autopilot`, #13209, Wave K4):
// once per (actionId, Vietnam calendar day), strictly UUIDs + closed enums + dates (zero campaign names or notes).
export function adsAutopilotItems(read: EngageWakeAdsAutopilot): LineWakeItem[] {
  const out: LineWakeItem[] = [];
  for (const p of read.paused) {
    const pausedOn = vietnamDayOf(p.pausedAt);
    out.push(
      item('ads.autopilot_paused', p.actionId, pausedOn, {
        policy_id: p.policyId,
        ad_account_id: p.adAccountId,
        action_id: p.actionId,
        reason_code: p.reasonCode,
        paused_on: pausedOn,
      }),
    );
  }
  for (const e of read.escalations) {
    const escalatedOn = vietnamDayOf(e.escalatedAt);
    out.push(
      item('ads.autopilot_escalation', e.actionId, escalatedOn, {
        policy_id: e.policyId,
        ad_account_id: e.adAccountId,
        action_id: e.actionId,
        kind: e.kind,
        escalated_on: escalatedOn,
      }),
    );
  }
  return out;
}

// The grant as an actor: the consenting user and the scopes the grant holds, in the worker's own sealed entry (the runtime's `mcpEntry: 'worker'`).
function grantActor(grant: WakeGrant, plan: McpWakeLinePlan): UserActor {
  return { type: 'user', userId: grant.userId, aal: 'aal1', mcp: { grantId: grant.grantId, clientId: 'wake-up', clientName: 'Wake-up', scopes: plan.scopes } };
}

// A read that is not available (the module is off, the grant may not read it) gives nothing; any other fault is logged and counted, by the read's name and the error's code and never a value (#8201, C6),
// and the other reads still run. A read that answers but no longer fits the wake contract is logged and counted the same way (`parse`): without that, a refused 422 after a contract change, or a changed
// shape, would end the feed for the line with no sign and the coworker would simply stop being woken. The count is per process and per read and kind, for the log and the tests.
const readFaults = new Map<string, number>();
// Per-grant log throttle keyed by (grantId, read, kind, code) so one noisy grant never hides faults on other grants (#8428).
// Bounded to WAKE_FAULT_LOG_MAX_ENTRIES with expired-entry sweep and LRU eviction so memory stays bounded across restarts/grants.
const faultLoggedAt = new Map<string, number>();
// Orgs already verified to have zero persisted wake read faults in this process, avoiding no-op command writes on healthy sweeps.
const orgFaultClean = new Set<string>();
// One log line per grant, read, kind and code each ten minutes (the sweep runs every minute for every grant; the count still counts every one).
const FAULT_LOG_EVERY_MS = 600_000;
export const WAKE_FAULT_LOG_MAX_ENTRIES = 4096;
const ORG_FAULT_CLEAN_MAX = 4096;
const TRACKED_WAKE_READS = new Set<string>(ENGAGE_WAKE_READ_NAMES);

function isTrackedWakeRead(name: string): name is EngageWakeReadName {
  return TRACKED_WAKE_READS.has(name);
}

function sanitizeFaultCode(code: string): string {
  const cleaned = code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : 'ERROR';
}

interface PassFaultTracker {
  failed: Map<EngageWakeReadName, { kind: 'refused' | 'parse'; code: string }>;
  succeeded: Set<EngageWakeReadName>;
}

function markOrgClean(orgId: string): void {
  if (orgFaultClean.has(orgId)) return;
  if (orgFaultClean.size >= ORG_FAULT_CLEAN_MAX) {
    const oldest = orgFaultClean.values().next().value;
    if (oldest !== undefined) orgFaultClean.delete(oldest);
  }
  orgFaultClean.add(orgId);
}

export function noteWakeReadFault(name: string, kind: 'refused' | 'parse', code: string, grant: WakeGrant, now: number = Date.now()): void {
  const key = `${name}|${kind}|${code}`;
  readFaults.set(key, (readFaults.get(key) ?? 0) + 1);
  const logKey = `${grant.grantId}|${key}`;
  const last = faultLoggedAt.get(logKey);
  if (last !== undefined && now - last < FAULT_LOG_EVERY_MS) return;
  if (last !== undefined) faultLoggedAt.delete(logKey);
  if (faultLoggedAt.size >= WAKE_FAULT_LOG_MAX_ENTRIES) {
    for (const [entryKey, ts] of faultLoggedAt) {
      if (now - ts >= FAULT_LOG_EVERY_MS) faultLoggedAt.delete(entryKey);
    }
    while (faultLoggedAt.size >= WAKE_FAULT_LOG_MAX_ENTRIES) {
      const oldest = faultLoggedAt.keys().next().value;
      if (oldest === undefined) break;
      faultLoggedAt.delete(oldest);
    }
  }
  faultLoggedAt.set(logKey, now);
  console.warn(`[mcp-wake-engage] ${name} for ${grant.grantId.slice(0, 8)}: ${kind === 'parse' ? 'answer does not fit the wake contract' : 'read failed'} (${code})`);
}

// What the reads failed with since the process started: `<read>|<refused|parse>|<code>` and how many times.
export function wakeReadFaultCounts(): Record<string, number> {
  return Object.fromEntries(readFaults);
}

// Current entries in the per-grant log throttle cache (for bounded-memory tests).
export function wakeFaultLogCacheSize(): number {
  return faultLoggedAt.size;
}

// The tests start from none.
export function resetWakeReadFaults(): void {
  readFaults.clear();
  faultLoggedAt.clear();
  orgFaultClean.clear();
}

// An error that says nothing is wrong: the app is off for the org (MODULE_OFF), or the grant does not hold the wake type's scope (MCP_WAKE_SCOPE), which is how a coworker without the line's scope is left out, or the module is not installed on this deployment (QUERY_NOT_FOUND, LUDY_MODULES).
const expectedRefusal = (error: unknown): boolean => error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MCP_WAKE_SCOPE' || error.code === 'QUERY_NOT_FOUND');

async function readOrNull<T>(runtime: Runtime, name: string, input: unknown, grant: WakeGrant, plan: McpWakeLinePlan, tracker?: PassFaultTracker): Promise<T | null> {
  try {
    const answer = await runtime.query<T>(name, input, { actor: grantActor(grant, plan), orgId: grant.orgId });
    // An answer of nothing is not a read that was refused: null is how the caller tells those apart, so it is counted as an answer that does not fit.
    if (answer === null || answer === undefined) {
      noteWakeReadFault(name, 'parse', 'EMPTY', grant);
      if (tracker && isTrackedWakeRead(name)) tracker.failed.set(name, { kind: 'parse', code: 'EMPTY' });
      return null;
    }
    return answer;
  } catch (error) {
    if (!expectedRefusal(error)) {
      const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';
      noteWakeReadFault(name, 'refused', code, grant);
      if (tracker && isTrackedWakeRead(name)) tracker.failed.set(name, { kind: 'refused', code: sanitizeFaultCode(code) });
    }
    return null;
  }
}

// An answer held to its contract: the data, or null with a log line and a count when it does not fit (the shape's issue paths are not logged: they could name a field of a person's data, so only the read's name).
function parsedOrNote<T>(name: string, grant: WakeGrant, schema: { safeParse: (raw: unknown) => { success: true; data: T } | { success: false } }, raw: unknown, tracker?: PassFaultTracker): T | null {
  const parsed = schema.safeParse(raw);
  if (parsed.success) {
    if (tracker && isTrackedWakeRead(name)) tracker.succeeded.add(name);
    return parsed.data;
  }
  noteWakeReadFault(name, 'parse', 'CONTRACT', grant);
  if (tracker && isTrackedWakeRead(name)) tracker.failed.set(name, { kind: 'parse', code: 'CONTRACT' });
  return null;
}

// A read gives one page of at most ENGAGE_WAKE_ROWS_MAX rows of each list, so the next page is asked for while any list came back full (at most ENGAGE_WAKE_PAGES_MAX pages), and the pages are put together: no
// qualifying thread, quote or booking is hidden behind the first hundred. `lists` names the lists of the answer; `parse` holds it to the contract.
async function readPages<T>(runtime: Runtime, name: string, base: Record<string, unknown>, grant: WakeGrant, plan: McpWakeLinePlan, parse: (raw: unknown) => T | null, merge: (pages: T[]) => T, full: (page: T) => boolean, tracker?: PassFaultTracker): Promise<T | null> {
  const pages: T[] = [];
  for (let page = 0; page < ENGAGE_WAKE_PAGES_MAX; page += 1) {
    const raw = await readOrNull<unknown>(runtime, name, { ...base, offset: page * ENGAGE_WAKE_ROWS_MAX }, grant, plan, tracker);
    const parsed = raw === null ? null : parse(raw);
    if (parsed === null) break;
    pages.push(parsed);
    if (!full(parsed)) break;
  }
  return pages.length === 0 ? null : merge(pages);
}

// `now` is the clock of the date rules (the occasion pack); a test pins it so a rule that depends on the calendar does not change its answer with the day the test runs.
export function engageWakeFeed(runtime: Runtime, now: () => Date = () => new Date()): LineWakeFeed {
  return {
    types: ['engage.conversation_new', 'engage.conversation_unanswered', 'engage.reply_window_closing', 'engage.quote_unanswered', 'engage.quote_paid', 'engage.quote_overdue', 'engage.order_unpaid', 'engage.order_milestone_due', 'engage.booking_tomorrow', 'engage.booking_no_show', 'engage.booking_deposit_pending', 'engage.booking_deposit_confirmed', 'engage.email_campaign_sent', 'engage.email_marketing_paused', 'engage.email_welcome_missing', 'engage.review_new', 'engage.customer_quiet', 'engage.quote_viewed', 'engage.deal_stale', 'engage.channel_broken', 'engage.shipment_update', 'engage.order_unshipped', 'engage.lead_new', 'engage.review_ask_due', 'engage.contact_shared', 'engage.comment_phone_lead', 'engage.customer_due_back', 'engage.customer_tier_upgraded', 'engage.customer_near_tier', 'engage.pack_low_or_expiring', 'engage.session_waitlist_opening', 'engage.customer_lifecycle_due', 'engage.csat_low_received', 'engage.order_return_claim_received', 'engage.referral_won', 'engage.referral_reward_earned', 'engage.zns_send_unknown', 'engage.sales_week_ready', 'social.post_comment_new', 'social.post_failed', 'social.queue_low', 'social.occasion_ahead', 'ads.pace_over', 'ads.daily_cap_over', 'ads.monthly_cap_over', 'ads.autoboost_refused', 'ads.autopilot_paused', 'ads.autopilot_escalation'],
    read: async (grant, plan) => {
      const out: LineWakeItem[] = [];
      const tracker: PassFaultTracker = { failed: new Map(), succeeded: new Set() };
      const scopes = plan.scopes;
      const engage = scopes.includes(ENGAGE_SCOPE);
      const social = scopes.includes(SOCIAL_SCOPE);
      const ads = scopes.includes(ADS_SCOPE);
      // An app the org switched off wakes no coworker (ADR-0053): the inbox's rules and the comments are the Social app's, and the CRM's and Ads' own reads are refused by the runtime when their app is off.
      const inboxOn = !plan.appsOff.includes('social');
      if ((engage || social) && inboxOn) {
        // The inbox's rules: one read for the four (and so one scan of the threads).
        const read = await readPages<EngageWakeConversations>(
          runtime,
          'kernel.wake.conversations',
          { unansweredHours: plan.unansweredHours, replyWindowHours: plan.replyWindowHours },
          grant,
          plan,
          (raw) => parsedOrNote('kernel.wake.conversations', grant, zEngageWakeConversations, raw, tracker),
          (pages) => ({ newInbound: pages.flatMap((p) => p.newInbound), unanswered: pages.flatMap((p) => p.unanswered), replyWindow: pages.flatMap((p) => p.replyWindow), comments: pages.flatMap((p) => p.comments), reviews: pages.flatMap((p) => p.reviews) }),
          (p) => [p.newInbound, p.unanswered, p.replyWindow, p.comments, p.reviews].some((list) => list.length >= ENGAGE_WAKE_ROWS_MAX),
          tracker,
        );
        if (read) {
          for (const it of conversationItems(read)) {
            if (it.type.startsWith('engage.') ? engage : social) out.push(it);
          }
        }
      }
      if (engage) {
        // Quiet customers are returned in a single bounded pass on page 0 (at most ENGAGE_WAKE_ROWS_MAX * ENGAGE_WAKE_PAGES_MAX
        // rows) and skipped when Social is off, so `queryQuietCustomers` runs at most once per wake pass per grant (#8203).
        const crm = await readPages<EngageWakeCrm>(
          runtime,
          'crm.wake.facts',
          inboxOn ? {} : { includeQuietCustomers: false },
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.facts', grant, zEngageWakeCrm, raw, tracker),
          (pages) => ({
            quoteSteps: pages.flatMap((p) => p.quoteSteps),
            bookingsTomorrow: pages.flatMap((p) => p.bookingsTomorrow),
            bookingsNoShow: pages.flatMap((p) => p.bookingsNoShow),
            quietCustomers: pages.flatMap((p) => p.quietCustomers),
            quotesPaid: pages.flatMap((p) => p.quotesPaid ?? []),
            quotesOverdue: pages.flatMap((p) => p.quotesOverdue ?? []),
            ordersUnpaid: pages.flatMap((p) => p.ordersUnpaid ?? []),
            bookingsDepositPending: pages.flatMap((p) => p.bookingsDepositPending ?? []),
            bookingsDepositConfirmed: pages.flatMap((p) => p.bookingsDepositConfirmed ?? []),
          }),
          (p) =>
            p.quoteSteps.length >= ENGAGE_WAKE_ROWS_MAX ||
            p.bookingsTomorrow.length >= ENGAGE_WAKE_ROWS_MAX ||
            p.bookingsNoShow.length >= ENGAGE_WAKE_ROWS_MAX ||
            (p.quotesPaid?.length ?? 0) >= ENGAGE_WAKE_ROWS_MAX ||
            (p.quotesOverdue?.length ?? 0) >= ENGAGE_WAKE_ROWS_MAX ||
            (p.ordersUnpaid?.length ?? 0) >= ENGAGE_WAKE_ROWS_MAX ||
            (p.bookingsDepositPending?.length ?? 0) >= ENGAGE_WAKE_ROWS_MAX ||
            (p.bookingsDepositConfirmed?.length ?? 0) >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (crm) {
          // `ludy_kernel.mail_suppression` carries `mcp_sealed_closed` (hidden from `mcp_company`), so filter quiet
          // customers through the SYSTEM-only `kernel.mail.suppressed_parties` read outside `mcp_company`. Fail-closed
          // on error so Dy is never woken for an opted-out customer (#6831).
          let includeQuiet = inboxOn;
          let filteredCrm = crm;
          if (includeQuiet && crm.quietCustomers.length > 0) {
            const uniquePartyIds = [...new Set(crm.quietCustomers.map((q) => q.partyId))];
            const suppressed = new Set<string>();
            try {
              for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
                const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
                const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                  'kernel.mail.suppressed_parties',
                  { partyIds: chunk },
                  { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
                );
                for (const id of res.suppressedPartyIds) suppressed.add(id);
              }
              filteredCrm = {
                ...crm,
                quietCustomers: crm.quietCustomers.filter((q) => !suppressed.has(q.partyId)),
              };
            } catch {
              console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping quiet customers`);
              includeQuiet = false;
            }
          }
          out.push(...crmItems(filteredCrm, { includeQuietCustomers: includeQuiet }));
        }
        // Wave 2 (#6818): the quotes a customer opened and the deals that went quiet, from the CRM's company-grant read.
        const signals = await readPages<EngageWakeCrmSignals>(
          runtime,
          'crm.wake.signals',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.signals', grant, zEngageWakeCrmSignals, raw, tracker),
          (pages) => ({ quotesViewed: pages.flatMap((p) => p.quotesViewed), dealsStale: pages.flatMap((p) => p.dealsStale) }),
          (p) => p.quotesViewed.length >= ENGAGE_WAKE_ROWS_MAX || p.dealsStale.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (signals) out.push(...crmSignalItems(signals));
        // GHN shipment tracking (#8176): status updates and confirmed orders unshipped after 24h.
        const shipments = await readPages<EngageWakeCrmShipments>(
          runtime,
          'crm.wake.shipments',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.shipments', grant, zEngageWakeCrmShipments, raw, tracker),
          (pages) => ({
            shipmentUpdates: pages.flatMap((p) => p.shipmentUpdates),
            ordersUnshipped: pages.flatMap((p) => p.ordersUnshipped),
          }),
          (p) => p.shipmentUpdates.length >= ENGAGE_WAKE_ROWS_MAX || p.ordersUnshipped.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (shipments) out.push(...crmShipmentItems(shipments));
        // Google review ask (#8180): eligible delivered orders (3 days) and attended bookings (1 day).
        // `ludy_kernel.mail_suppression` carries `mcp_sealed_closed`, so post-filter partyIds through SYSTEM-only
        // `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        if (inboxOn) {
          const reviewAsks = await readPages<EngageWakeCrmReviewAsks>(
            runtime,
            'crm.wake.review_asks',
            {},
            grant,
            plan,
            (raw) => parsedOrNote('crm.wake.review_asks', grant, zEngageWakeCrmReviewAsks, raw, tracker),
            (pages) => ({ items: pages.flatMap((p) => p.items) }),
            (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
            tracker,
          );
          if (reviewAsks && reviewAsks.items.length > 0) {
            const uniquePartyIds = [...new Set(reviewAsks.items.map((r) => r.partyId))];
            const suppressed = new Set<string>();
            let suppressionOk = true;
            try {
              for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
                const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
                const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                  'kernel.mail.suppressed_parties',
                  { partyIds: chunk },
                  { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
                );
                for (const id of res.suppressedPartyIds) suppressed.add(id);
              }
            } catch {
              console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping review asks`);
              suppressionOk = false;
            }
            if (suppressionOk) {
              out.push(...crmReviewAskItems({ items: reviewAsks.items.filter((r) => !suppressed.has(r.partyId)) }));
            }
          }
        }
        // Customer due-back reminder per booking type (#8179): ids and dueOn calendar day only.
        // `ludy_kernel.mail_suppression` carries `mcp_sealed_closed`, so post-filter partyIds through SYSTEM-only
        // `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const dueBack = await readPages<EngageWakeCrmDueBack>(
          runtime,
          'crm.wake.due_back',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.due_back', grant, zEngageWakeCrmDueBack, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (dueBack && dueBack.items.length > 0) {
          const uniquePartyIds = [...new Set(dueBack.items.map((r) => r.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping due-back customers`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(...crmDueBackItems({ items: dueBack.items.filter((r) => !suppressed.has(r.partyId)) }));
          }
        }
        // Customer loyalty tier upgrades & near-next-tier signals (#12391): zero-PII ids, amounts, and Vietnam day only.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const loyalty = await readPages<EngageWakeCrmLoyalty>(
          runtime,
          'crm.wake.loyalty',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.loyalty', grant, zEngageWakeCrmLoyalty, raw, tracker),
          (pages) => ({
            upgraded: pages.flatMap((p) => p.upgraded),
            nearTier: pages.flatMap((p) => p.nearTier),
          }),
          (p) => p.hasMore === true || p.upgraded.length >= ENGAGE_WAKE_ROWS_MAX || p.nearTier.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (loyalty && (loyalty.upgraded.length > 0 || loyalty.nearTier.length > 0)) {
          const uniquePartyIds = [
            ...new Set([...loyalty.upgraded.map((u) => u.partyId), ...loyalty.nearTier.map((n) => n.partyId)]),
          ];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping loyalty wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(
              ...crmLoyaltyItems({
                upgraded: loyalty.upgraded.filter((u) => !suppressed.has(u.partyId)),
                nearTier: loyalty.nearTier.filter((n) => !suppressed.has(n.partyId)),
              }),
            );
          }
        }
        // Prepaid service packs low on sessions or expiring soon (#12506, Wave G2): zero-PII ids, closed reason enum, and Monday date.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const rawServicePacks = await readOrNull<unknown>(runtime, 'crm.wake.service_packs', {}, grant, plan, tracker);
        const servicePacks =
          rawServicePacks === null ? null : parsedOrNote('crm.wake.service_packs', grant, zEngageWakeServicePacks, rawServicePacks, tracker);
        if (servicePacks && servicePacks.packs.length > 0) {
          const uniquePartyIds = [...new Set(servicePacks.packs.map((p) => p.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping service pack wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(...crmServicePackItems({ packs: servicePacks.packs.filter((p) => !suppressed.has(p.partyId)) }));
          }
        }
        // Group session waitlist seat openings (#12628, Wave H2): zero-PII ids and Vietnam openedOn date only.
        // Resolve the first non-suppressed/non-unsubscribed waitlisted candidate per open session outside `mcp_company`
        // via SYSTEM-only `crm.group_session.waitlist_candidates_eligible` (fail-closed on error) so both linked and
        // unlinked (`party_id IS NULL`) suppressed emails are skipped and never woken for waitlist offers.
        const rawGroupSessions = await readOrNull<unknown>(runtime, 'crm.wake.group_sessions', {}, grant, plan, tracker);
        const groupSessions =
          rawGroupSessions === null
            ? null
            : parsedOrNote('crm.wake.group_sessions', grant, zEngageWakeGroupSessions, rawGroupSessions, tracker);
        if (groupSessions && (groupSessions.openings.length > 0 || groupSessions.underbooked48h.length > 0)) {
          const eligibleOpenings: EngageWakeGroupSessions['openings'] = [];
          if (groupSessions.openings.length > 0) {
            const sessionIds = [...new Set(groupSessions.openings.map((o) => o.sessionId))];
            const nextBySessionId: Record<string, { registrationId: string; partyId: string | null } | null> = {};
            let suppressionOk = true;
            try {
              for (let i = 0; i < sessionIds.length; i += 100) {
                const chunk = sessionIds.slice(i, i + 100);
                const res = await runtime.query<{
                  nextBySessionId: Record<string, { registrationId: string; partyId: string | null } | null>;
                }>(
                  'crm.group_session.waitlist_candidates_eligible',
                  { sessionIds: chunk },
                  { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
                );
                Object.assign(nextBySessionId, res.nextBySessionId);
              }
            } catch {
              console.warn(
                `[mcp-wake-engage] crm.group_session.waitlist_candidates_eligible failed for ${grant.grantId.slice(0, 8)}: skipping group session waitlist wake items`,
              );
              suppressionOk = false;
            }
            if (suppressionOk) {
              for (const opening of groupSessions.openings) {
                const eligible = nextBySessionId[opening.sessionId] ?? null;
                if (!eligible) continue;
                eligibleOpenings.push({
                  ...opening,
                  registrationId: eligible.registrationId,
                  partyId: eligible.partyId,
                });
              }
            }
          }
          if (eligibleOpenings.length > 0 || groupSessions.underbooked48h.length > 0) {
            out.push(
              ...crmGroupSessionItems({
                openings: eligibleOpenings,
                underbooked48h: groupSessions.underbooked48h,
              }),
            );
          }
        }
        // Digital gift cards & prepaid store credit expiring soon (#12629, Wave H3): zero-PII ids, kind, balance, currency, and expiry date.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const rawGiftCards = await readOrNull<unknown>(runtime, 'crm.wake.gift_cards', {}, grant, plan, tracker);
        const giftCards =
          rawGiftCards === null ? null : parsedOrNote('crm.wake.gift_cards', grant, zEngageWakeGiftCards, rawGiftCards, tracker);
        if (giftCards && giftCards.cards.length > 0) {
          const uniquePartyIds = [...new Set(giftCards.cards.map((c) => c.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping gift card wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(...crmGiftCardItems({ cards: giftCards.cards.filter((c) => !suppressed.has(c.partyId)) }));
          }
        }
        // Monthly CTV / KOC affiliate commission statements due for review/settlement (#12847, Wave I3): zero-PII ids, periodStart, netPayable, currency, and clawbackFlag.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so suppressed collaborators are never woken.
        const affiliateSettlements = await readOrNull<unknown>(runtime, 'crm.wake.affiliates', {}, grant, plan, tracker);
        const parsedAffiliates =
          affiliateSettlements === null
            ? null
            : parsedOrNote('crm.wake.affiliates', grant, zEngageWakeAffiliateSettlements, affiliateSettlements, tracker);
        if (parsedAffiliates && parsedAffiliates.due.length > 0) {
          const uniquePartyIds = [...new Set(parsedAffiliates.due.map((d) => d.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(
              `[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping affiliate settlement wake items`,
            );
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(
              ...crmAffiliateSettlementItems({
                due: parsedAffiliates.due.filter((d) => !suppressed.has(d.partyId)),
              }),
            );
          }
        }
        // Customer birthday perks & consumable product reorder cadence (#12846, Wave I2): zero-PII party_id, kind, and due_on.
        // Page through up to ENGAGE_WAKE_PAGES_MAX * ENGAGE_WAKE_ROWS_MAX rows before post-filtering through SYSTEM-only
        // `kernel.mail.suppressed_parties` (fail-closed on error) so suppressed rows cannot starve unsuppressed contacts.
        const lifecycleDue = await readPages<EngageWakeLifecycleDue>(
          runtime,
          'crm.wake.lifecycle_due',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.lifecycle_due', grant, zEngageWakeLifecycleDue, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (lifecycleDue && lifecycleDue.items.length > 0) {
          const uniquePartyIds = [...new Set(lifecycleDue.items.map((r) => r.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping lifecycle due wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(...crmLifecycleDueItems({ items: lifecycleDue.items.filter((r) => !suppressed.has(r.partyId)) }));
          }
        }
        // Low post-order / post-booking CSAT (1-3 stars, #12508, Wave G4): zero-PII ids, closed source/rating, and Vietnam day.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const csatLow = await readPages<EngageWakeCrmCsatLow>(
          runtime,
          'crm.wake.csat_low',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.csat_low', grant, zEngageWakeCrmCsatLow, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (csatLow && csatLow.items.length > 0) {
          const uniquePartyIds = [...new Set(csatLow.items.map((r) => r.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping low CSAT wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(...crmCsatLowItems({ items: csatLow.items.filter((r) => !suppressed.has(r.partyId)) }));
          }
        }
        // Sales Order return, exchange, and warranty claims (#12631, Wave H5): zero-PII ids, closed claimType/warrantyState, and Vietnam day.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const orderReturnClaims = await readPages<EngageWakeCrmOrderReturnClaims>(
          runtime,
          'crm.wake.order_return_claims',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.order_return_claims', grant, zEngageWakeCrmOrderReturnClaims, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (orderReturnClaims && orderReturnClaims.items.length > 0) {
          const uniquePartyIds = [...new Set(orderReturnClaims.items.map((r) => r.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(`[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping order return claim wake items`);
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(
              ...crmOrderReturnClaimItems({
                items: orderReturnClaims.items.filter((r) => !suppressed.has(r.partyId)),
              }),
            );
          }
        }
        // Deal referral won (#8184): ids and first-win Vietnam day only; wakes Dy once per referred deal so Dy can propose a thank-you.
        const referrals = await readPages<EngageWakeCrmReferrals>(
          runtime,
          'crm.wake.referrals',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.referrals', grant, zEngageWakeCrmReferrals, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (referrals) out.push(...crmReferralItems(referrals));
        // Customer referral reward voucher earned (#12507, Wave G3): zero-PII ids, reward value, currency word, and Vietnam day only.
        // Post-filter referrerPartyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const referralRewards = await readPages<EngageWakeCrmReferralRewards>(
          runtime,
          'crm.wake.referral_rewards',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.referral_rewards', grant, zEngageWakeCrmReferralRewards, raw, tracker),
          (pages) => ({
            items: pages.flatMap((p) => p.items),
          }),
          (p) => p.hasMore === true || p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (referralRewards && referralRewards.items.length > 0) {
          const uniqueReferrerIds = [...new Set(referralRewards.items.map((r) => r.referrerPartyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniqueReferrerIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniqueReferrerIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(
              `[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping referral reward wake items`,
            );
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(
              ...crmReferralRewardItems({
                items: referralRewards.items.filter((r) => !suppressed.has(r.referrerPartyId)),
              }),
            );
          }
        }
        // Zalo ZNS sends settled as unknown (#8428): ids and Vietnam settled day only; wakes Dy so the owner can verify by hand.
        const znsUnknown = await readPages<EngageWakeCrmZnsUnknown>(
          runtime,
          'crm.wake.zns_unknown',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.zns_unknown', grant, zEngageWakeCrmZnsUnknown, raw, tracker),
          (pages) => ({ items: pages.flatMap((p) => p.items) }),
          (p) => p.items.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (znsUnknown) out.push(...crmZnsUnknownItems(znsUnknown));
        // Sales order payment milestones due soon or overdue (#12627, Wave H1): zero-PII ids, due date, amount, currency, and urgency.
        // Post-filter partyIds through SYSTEM-only `kernel.mail.suppressed_parties` (fail-closed on error) so opted-out customers are never woken.
        const orderMilestones = await readPages<EngageWakeOrderMilestones>(
          runtime,
          'crm.wake.order_milestones',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('crm.wake.order_milestones', grant, zEngageWakeOrderMilestones, raw, tracker),
          (pages) => ({ milestones: pages.flatMap((p) => p.milestones) }),
          (p) => p.milestones.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (orderMilestones && orderMilestones.milestones.length > 0) {
          const uniquePartyIds = [...new Set(orderMilestones.milestones.map((m) => m.partyId))];
          const suppressed = new Set<string>();
          let suppressionOk = true;
          try {
            for (let i = 0; i < uniquePartyIds.length; i += SUPPRESSED_PARTIES_CHUNK_MAX) {
              const chunk = uniquePartyIds.slice(i, i + SUPPRESSED_PARTIES_CHUNK_MAX);
              const res = await runtime.query<{ suppressedPartyIds: string[] }>(
                'kernel.mail.suppressed_parties',
                { partyIds: chunk },
                { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
              );
              for (const id of res.suppressedPartyIds) suppressed.add(id);
            }
          } catch {
            console.warn(
              `[mcp-wake-engage] kernel.mail.suppressed_parties failed for ${grant.grantId.slice(0, 8)}: skipping order milestone wake items`,
            );
            suppressionOk = false;
          }
          if (suppressionOk) {
            out.push(
              ...crmOrderMilestoneItems({
                milestones: orderMilestones.milestones.filter((m) => !suppressed.has(m.partyId)),
              }),
            );
          }
        }
        // Dy's weekly sales note (#8181): Monday 07:00+ Vietnam time, once per org per week, skipped when CRM or Notes is switched off.
        if (!plan.appsOff.includes('crm') && !plan.appsOff.includes('notes')) {
          out.push(...salesWeekItems(now(), grant.orgId));
        }
      }
      // A channel's sign-in is the Social app's: with it off no coworker is woken about one (ADR-0053). The engage-scope grant hears it, as the Home flag shows it to the owner.
      if (engage && inboxOn) {
        const channels = await readPages<EngageWakeChannels>(
          runtime,
          'kernel.wake.channels',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('kernel.wake.channels', grant, zEngageWakeChannels, raw, tracker),
          (pages) => ({ channels: pages.flatMap((p) => p.channels) }),
          (p) => p.channels.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (channels) out.push(...channelItems(channels));
        // Meta Lead Ads (#8175 PR 2): newly arrived open lead threads in the last 24 hours.
        const leads = await readPages<EngageWakeLeads>(
          runtime,
          'kernel.wake.leads',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('kernel.wake.leads', grant, zEngageWakeLeads, raw, tracker),
          (pages) => ({ leads: pages.flatMap((p) => p.leads) }),
          (p) => p.leads.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (leads) out.push(...leadItems(leads));
        // Zalo OA share-info submissions (#8183): ids-only wake for customer contact shares in the last 7 days.
        const contactShares = await readPages<EngageWakeContactShares>(
          runtime,
          'kernel.wake.contact_shares',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('kernel.wake.contact_shares', grant, zEngageWakeContactShares, raw, tracker),
          (pages) => ({ shares: pages.flatMap((p) => p.shares) }),
          (p) => p.shares.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (contactShares) out.push(...contactShareItems(contactShares));
        // Auto-hidden phone comment leads (#12845, Wave I1): ids-only wake for pending hidden-phone comment leads in the last 7 days.
        const commentLeads = await readPages<EngageWakeCommentLeads>(
          runtime,
          'kernel.wake.comment_leads',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('kernel.wake.comment_leads', grant, zEngageWakeCommentLeads, raw, tracker),
          (pages) => ({ leads: pages.flatMap((p) => p.leads) }),
          (p) => p.leads.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (commentLeads) out.push(...commentLeadItems(commentLeads));
      }
      if (social && inboxOn) {
        const facts = await readPages<EngageWakeSocial>(
          runtime,
          'social.wake.facts',
          {},
          grant,
          plan,
          (raw) => parsedOrNote('social.wake.facts', grant, zEngageWakeSocial, raw, tracker),
          (pages) => ({ postsFailed: pages.flatMap((p) => p.postsFailed), queuesLow: pages.flatMap((p) => p.queuesLow) }),
          (p) => p.postsFailed.length >= ENGAGE_WAKE_ROWS_MAX || p.queuesLow.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (facts) out.push(...socialItems(facts));
        // The campaign pack's occasions (#8177, #8318): read the org's off switches only when a pack wake window is open;
        // fail closed when the read is unavailable (including Social module off/unentitled) or malformed so a switched-off occasion never wakes Uy.
        const current = now();
        if (packOccasionsDue(vietnamDayOf(current)).length > 0) {
          const raw = await readOrNull<unknown>(runtime, 'social.wake.occasions', {}, grant, plan, tracker);
          const parsed = raw === null ? null : parsedOrNote('social.wake.occasions', grant, zEngageWakeOccasions, raw, tracker);
          if (parsed) out.push(...occasionItems(current, parsed.off));
        }
      }
      // Email: the sent campaigns of the week, the guard's state, and topics missing a welcome template (#8187).
      if (engage && !plan.appsOff.includes('email')) {
        const raw = await readOrNull<unknown>(runtime, 'email.mcp.campaigns', { status: 'sent', limit: 50 }, grant, plan, tracker);
        // A read that answered but no longer fits the contract would stop these wakes without a sign: it is logged and counted (the read's name only, never the data).
        const parsed = raw === null ? null : parsedOrNote('email.mcp.campaigns', grant, zEngageWakeEmail, raw, tracker);
        if (parsed) out.push(...emailItems(parsed, grant.orgId, new Date()));
        const emailFacts = await readPages<EngageWakeEmailFacts>(
          runtime,
          'email.wake.facts',
          {},
          grant,
          plan,
          (rawFacts) => parsedOrNote('email.wake.facts', grant, zEngageWakeEmailFacts, rawFacts, tracker),
          (pages) => ({ welcomeMissing: pages.flatMap((p) => p.welcomeMissing) }),
          (p) => p.welcomeMissing.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (emailFacts) out.push(...emailWelcomeMissingItems(emailFacts));
      }
      if (ads && !plan.appsOff.includes('ads')) {
        const raw = await readOrNull<{ flags?: unknown }>(runtime, 'ads.mcp.flags', {}, grant, plan, tracker);
        // An empty list is a valid answer; an answer without the list is not.
        if (raw !== null && !Array.isArray(raw.flags)) {
          noteWakeReadFault('ads.mcp.flags', 'parse', 'CONTRACT', grant);
          tracker.failed.set('ads.mcp.flags', { kind: 'parse', code: 'CONTRACT' });
        }
        const flags = Array.isArray(raw?.flags) ? raw.flags.flatMap((f) => parsedOrNote('ads.mcp.flags', grant, zAdsFlag, f, tracker) ?? []) : [];
        if (Array.isArray(raw?.flags) && !tracker.failed.has('ads.mcp.flags')) tracker.succeeded.add('ads.mcp.flags');
        out.push(...adsItems(flags, grant.orgId));
        const refusals = await readPages<EngageWakeAdsAutoboostRefusals>(
          runtime,
          'ads.wake.autoboost_refusals',
          {},
          grant,
          plan,
          (rawRefusals) => parsedOrNote('ads.wake.autoboost_refusals', grant, zEngageWakeAdsAutoboostRefusals, rawRefusals, tracker),
          (pages) => ({ refusals: pages.flatMap((p) => p.refusals) }),
          (p) => p.refusals.length >= ENGAGE_WAKE_ROWS_MAX,
          tracker,
        );
        if (refusals) out.push(...adsAutoboostRefusalItems(refusals));
        // Uy Autopilot stop-loss pauses and escalations (#13209, Wave K4): read in system context once the
        // grant's `ludy.ads.draft` scope and active Ads app gate have been verified above.
        const autopilotPages: EngageWakeAdsAutopilot[] = [];
        for (let page = 0; page < ENGAGE_WAKE_PAGES_MAX; page += 1) {
          let rawAutopilot: unknown = null;
          try {
            rawAutopilot = await runtime.query<unknown>(
              'ads.wake.autopilot',
              { offset: page * ENGAGE_WAKE_ROWS_MAX },
              { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
            );
          } catch (error) {
            if (!expectedRefusal(error)) {
              const code = error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';
              noteWakeReadFault('ads.wake.autopilot', 'refused', code, grant);
              tracker.failed.set('ads.wake.autopilot', { kind: 'refused', code: sanitizeFaultCode(code) });
            }
            break;
          }
          const parsedAutopilot = parsedOrNote('ads.wake.autopilot', grant, zEngageWakeAdsAutopilot, rawAutopilot, tracker);
          if (!parsedAutopilot) break;
          autopilotPages.push(parsedAutopilot);
          if (parsedAutopilot.paused.length < ENGAGE_WAKE_ROWS_MAX && parsedAutopilot.escalations.length < ENGAGE_WAKE_ROWS_MAX) break;
        }
        if (autopilotPages.length > 0) {
          out.push(
            ...adsAutopilotItems({
              paused: autopilotPages.flatMap((p) => p.paused),
              escalations: autopilotPages.flatMap((p) => p.escalations),
            }),
          );
        }
      }
      if (typeof runtime.execute === 'function' && (tracker.failed.size > 0 || (tracker.succeeded.size > 0 && !orgFaultClean.has(grant.orgId)))) {
        if (tracker.failed.size > 0) orgFaultClean.delete(grant.orgId);
        try {
          const res = await runtime.execute<{ changed: boolean; activeCount: number }>(
            'kernel.conversation.wake_read_faults_record',
            {
              failed: [...tracker.failed.entries()].map(([read, info]) => ({ read, kind: info.kind, code: info.code })),
              succeeded: [...tracker.succeeded],
            },
            { actor: WAKE_ENGAGE_SYSTEM, orgId: grant.orgId },
          );
          if (tracker.failed.size === 0 && res.activeCount === 0) markOrgClean(grant.orgId);
        } catch (error) {
          console.warn(`[mcp-wake-engage] wake_read_faults_record failed for ${grant.grantId.slice(0, 8)}`, error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error');
        }
      }
      return out;
    },
  };
}
