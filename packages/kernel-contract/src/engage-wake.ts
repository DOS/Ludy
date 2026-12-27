// SPDX-License-Identifier: AGPL-3.0-only
// Engage's wake rules (#3862, E3 of epic #3857; ADR-0051 decision 13): the deterministic rules, with no model, that tell an AI coworker (Dy, Uy) there is work, as a colleague is told. The same rules show on Home with
// no agent connected. This file is the one place the numbers and the shapes of those rules live; the reads (kernel, CRM), the sweep that wakes a grant and Home all import it.
//
// What a rule gives is ids, dates, amounts and enum words and nothing else: never a customer's name, a message, a subject or a note. The row shapes below hold nothing more, and the wake body is checked again
// by the builder and the database (apps/kernel/src/mcp-wake-body.ts, ludy_kernel.mcp_wake_body_ok).
import { z } from 'zod';
import { zId } from './schemas.ts';

// The org's N for the three rules that have one, with the product's defaults. Set in Settings by an owner or admin (kernel.conversation.wake_rules_set); with no choice the defaults apply.
//   unansweredHours   a customer message nobody answered for this many hours is `engage.conversation_unanswered`
//   replyWindowHours  a platform's reply window that closes within this many hours is `engage.reply_window_closing`
//   quoteDays         a sent quote with no answer for this many days raises the follow-up `engage.quote_unanswered` (the CRM's next step, which is also what Home shows)
export const ENGAGE_WAKE_DEFAULTS = Object.freeze({ unansweredHours: 4, replyWindowHours: 3, quoteDays: 5 });
export const ENGAGE_WAKE_BOUNDS = Object.freeze({ unansweredHours: [1, 72], replyWindowHours: [1, 23], quoteDays: [2, 30] } as const);

export const zEngageWakeRules = z.strictObject({
  unansweredHours: z.number().int().min(ENGAGE_WAKE_BOUNDS.unansweredHours[0]).max(ENGAGE_WAKE_BOUNDS.unansweredHours[1]),
  replyWindowHours: z.number().int().min(ENGAGE_WAKE_BOUNDS.replyWindowHours[0]).max(ENGAGE_WAKE_BOUNDS.replyWindowHours[1]),
  quoteDays: z.number().int().min(ENGAGE_WAKE_BOUNDS.quoteDays[0]).max(ENGAGE_WAKE_BOUNDS.quoteDays[1]),
});
export type EngageWakeRules = z.infer<typeof zEngageWakeRules>;
// Closed list of Engage/Social/Ads wake reads whose repeated faults are persisted and surfaced on Settings (#8428).
export const ENGAGE_WAKE_READ_NAMES = [
  'kernel.wake.conversations',
  'kernel.wake.channels',
  'kernel.wake.leads',
  'kernel.wake.contact_shares',
  'kernel.wake.comment_leads',
  'crm.wake.facts',
  'crm.wake.signals',
  'crm.wake.shipments',
  'crm.wake.review_asks',
  'crm.wake.due_back',
  'crm.wake.referrals',
  'crm.wake.referral_rewards',
  'crm.wake.zns_unknown',
  'crm.wake.loyalty',
  'crm.wake.service_packs',
  'crm.wake.group_sessions',
  'crm.wake.gift_cards',
  'crm.wake.affiliates',
  'crm.wake.lifecycle_due',
  'crm.wake.csat_low',
  'crm.wake.order_milestones',
  'crm.wake.order_return_claims',
  'email.mcp.campaigns',
  'email.wake.facts',
  'social.wake.facts',
  'social.wake.occasions',
  'ads.mcp.flags',
  'ads.wake.autopilot',
] as const;
export type EngageWakeReadName = (typeof ENGAGE_WAKE_READ_NAMES)[number];
export const zEngageWakeReadName = z.enum(ENGAGE_WAKE_READ_NAMES);
// A single transient glitch stays silent on Settings; show a status notice once a read fails repeatedly within the window.
export const WAKE_READ_FAULT_NOTICE_MIN = 2;
export const WAKE_READ_FAULT_STALE_HOURS = 24;
const ENGAGE_WAKE_COWORKERS = ['sales', 'marketing'] as const;
type EngageWakeCoworker = (typeof ENGAGE_WAKE_COWORKERS)[number];
export function wakeReadCoworkerOf(read: EngageWakeReadName): EngageWakeCoworker {
  return read.startsWith('social.') || read.startsWith('ads.') ? 'marketing' : 'sales';
}
const zEngageWakeReadFault = z.strictObject({
  read: zEngageWakeReadName,
  coworker: z.enum(ENGAGE_WAKE_COWORKERS),
  kind: z.enum(['refused', 'parse']),
  count: z.number().int().min(1).max(1_000_000),
  lastAt: z.iso.datetime({ offset: true }),
});
export type EngageWakeReadFault = z.infer<typeof zEngageWakeReadFault>;
export const zEngageWakeRulesView = zEngageWakeRules.extend({
  isDefault: z.boolean(),
  readFaults: z.array(zEngageWakeReadFault).max(ENGAGE_WAKE_READ_NAMES.length).optional(),
});
export type EngageWakeRulesView = z.infer<typeof zEngageWakeRulesView>;

// How far back a rule looks, so a rule that is switched on late, or a wake-up connected late, does not wake the coworker about the whole backlog: an old item is a person's to clear, not news.
export const ENGAGE_WAKE_LOOKBACK_DAYS = 7;
// A new inbound conversation and a new comment are news for a day.
export const ENGAGE_WAKE_FRESH_HOURS = 24;
// The most items one read returns for each rule (newest first).
export const ENGAGE_WAKE_ROWS_MAX = 100;
// The most pages the sweep reads of a rule in a pass (so at most 500 rows of a rule); a longer list is a person's to clear, and Home shows the first page.
export const ENGAGE_WAKE_PAGES_MAX = 5;

export const ENGAGE_WAKE_KINDS = ['direct', 'email'] as const;

// Quiet past customer rule (#6831): won deal, no contact for 60 days, active email or Telegram thread, not opted out.
export const QUIET_CUSTOMER_DAYS = 60;
export const QUIET_CUSTOMER_CHANNELS = ['email', 'telegram'] as const;
export type QuietCustomerChannel = (typeof QUIET_CUSTOMER_CHANNELS)[number];

// Customer due-back reminder per booking type (#8179; plan docs/plan/crm.md section 12):
// Deterministic rule: >= 2 attended bookings of the same type, no upcoming booking, overdue past previous gap by 7+ days
// (or optional event_type.due_back_days overriding personal gap, even after 1 booking), with a 60-day due-window lookback.
export const DUE_BACK_OVERDUE_BUFFER_DAYS = 7;
export const DUE_BACK_LOOKBACK_DAYS = 60;
export const DUE_BACK_SNOOZE_DAYS = [7, 14, 30] as const;
export type DueBackSnoozeDays = (typeof DUE_BACK_SNOOZE_DAYS)[number];

// Deal referral tracking (#8184; plan docs/plan/crm.md section 13): timeline activity kind written once on the referrer's party timeline when a referred deal first wins.
export const REFERRAL_WON_ACTIVITY_KIND = 'deal.referral_won';

// Google review ask rule (#8180; extends #6827): deterministic, strictly non-gated (zero sentiment/rating inputs).
// A customer becomes due 3 days after all goods lines of a sales order are delivered, or 1 day after an attended booking ends,
// with a 180-day cooldown recorded on the party timeline (`engage.review_ask_sent`).
export const REVIEW_ASK_ORDER_DELAY_DAYS = 3;
export const REVIEW_ASK_BOOKING_DELAY_DAYS = 1;
export const REVIEW_ASK_COOLDOWN_DAYS = 180;
export const REVIEW_ASK_SOURCES = ['order', 'booking'] as const;
export type ReviewAskSource = (typeof REVIEW_ASK_SOURCES)[number];
const REVIEW_ASK_CHANNELS = ['facebook_page', 'zalo_oa', 'telegram', 'email'] as const;
export type ReviewAskChannel = (typeof REVIEW_ASK_CHANNELS)[number];
export const REVIEW_ASK_ACTIVITY_KIND = 'engage.review_ask_sent';
export const GOOGLE_PLACE_ID_RE = /^[A-Za-z0-9_-]{10,255}$/;
export const GOOGLE_REVIEW_LINK_PREFIX = 'https://search.google.com/local/writereview?placeid=';
export const GOOGLE_REVIEW_LINK_SQL_PATTERN = '%/local/writereview%';
const GOOGLE_REVIEW_URL_RE = /https?:\/\/[^\s<>"'`)\]}]+/gi;
const TRAILING_URL_PUNCTUATION = '.,!?;:)]}"\'>';

export function googleReviewLinkOf(placeId: string): string {
  if (!GOOGLE_PLACE_ID_RE.test(placeId)) throw new Error('invalid Google Place ID');
  return `${GOOGLE_REVIEW_LINK_PREFIX}${placeId}`;
}

export function hasGoogleReviewLinkMarker(body: string): boolean {
  return body.toLowerCase().includes('/local/writereview');
}

// True when `body` contains a Google review write URL whose `placeid` query parameter exactly matches one of the org's
// active Place IDs (#8180). Case-insensitive on scheme, host, path, and parameter name; handles arbitrary parameter order
// (`?hl=vi&placeid=...`), trailing query/fragment suffixes (`&hl=vi`, `#review`), default ports (`:80`, `:443`), and
// trailing prose punctuation while keeping Place ID matching exact and case-sensitive so prefix matches
// (`?placeid=<id>EXTRA`) never match.
export function containsGoogleReviewLink(body: string, allowedPlaceIds: ReadonlySet<string>): boolean {
  if (allowedPlaceIds.size === 0 || !hasGoogleReviewLinkMarker(body)) return false;
  GOOGLE_REVIEW_URL_RE.lastIndex = 0;
  for (const match of body.matchAll(GOOGLE_REVIEW_URL_RE)) {
    let end = match[0].length;
    while (end > 0 && TRAILING_URL_PUNCTUATION.includes(match[0][end - 1]!)) end -= 1;
    const raw = match[0].slice(0, end);
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
    if (parsed.hostname.toLowerCase() !== 'search.google.com' || parsed.port !== '') continue;
    if (parsed.pathname.toLowerCase() !== '/local/writereview') continue;
    for (const [key, value] of parsed.searchParams.entries()) {
      if (key.toLowerCase() === 'placeid' && GOOGLE_PLACE_ID_RE.test(value) && allowedPlaceIds.has(value)) {
        return true;
      }
    }
  }
  return false;
}

// What the conversation read answers (kernel.wake.conversations): instants, never text. The sweep turns an instant into a day in Vietnam's calendar.
const zInstant = z.iso.datetime({ offset: true });
const zReadKind = z.enum(['direct', 'email', 'comment_thread']);
export const zEngageWakeConversations = z.strictObject({
  // Direct and email threads nobody has answered yet that started in the last day.
  newInbound: z.array(z.strictObject({ id: zId, kind: zReadKind, since: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  // Direct and email threads whose oldest customer message waits for more than N hours (and less than a week).
  unanswered: z.array(z.strictObject({ id: zId, kind: zReadKind, since: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  // Threads whose customer waits for an answer and whose platform reply window closes within N hours.
  replyWindow: z.array(z.strictObject({ id: zId, closesAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  // Comment threads under a published post that got their first comment in the last day and nobody has answered.
  comments: z.array(z.strictObject({ id: zId, since: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  // Google Maps reviews on a connected Google Business Profile location that arrived in the last day and nobody has answered (#6827).
  reviews: z.array(z.strictObject({ id: zId, since: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeConversations = z.infer<typeof zEngageWakeConversations>;
export const zEngageWakeConversationsInput = z.strictObject({
  unansweredHours: zEngageWakeRules.shape.unansweredHours,
  replyWindowHours: zEngageWakeRules.shape.replyWindowHours,
  // Where in each list to start: a read gives at most ENGAGE_WAKE_ROWS_MAX rows of a rule, so the sweep asks for the next page (the same offset for every list) while a list came back full.
  offset: z.number().int().min(0).max(ENGAGE_WAKE_PAGES_MAX * ENGAGE_WAKE_ROWS_MAX).default(0),
});

// What the CRM's read answers (crm.wake.facts).
export const zEngageWakeCrm = z.strictObject({
  // Open next steps of a sent quote nobody answered: the step, its deal, the day the quote was sent (Vietnam's calendar), and the DEAL's amount (not the quote's total) as a decimal string in the deal's own currency (ISO 4217).
  quoteSteps: z.array(z.strictObject({ stepId: zId, dealId: zId, sinceOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), dealAmount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/), currency: z.string().regex(/^[A-Z]{3}$/) })).max(ENGAGE_WAKE_ROWS_MAX),
  // Confirmed bookings that start tomorrow (Vietnam's calendar).
  bookingsTomorrow: z.array(z.strictObject({ bookingId: zId, on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).max(ENGAGE_WAKE_ROWS_MAX),
  // Bookings marked no-show in the last 7 days (#8185): ids + Vietnam booking date only (zero customer PII).
  bookingsNoShow: z.array(z.strictObject({ bookingId: zId, eventTypeId: zId, on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).max(ENGAGE_WAKE_ROWS_MAX),
  // Past customers (won deal) with no contact for 60+ days, an active email or Telegram thread, and no opt-out (#6831):
  // one row per canonical customer; ids, channel enum and day of last contact only (never names, titles or messages).
  // Returned in a single bounded pass on page 0 (at most ENGAGE_WAKE_ROWS_MAX * ENGAGE_WAKE_PAGES_MAX rows, #8203).
  quietCustomers: z
    .array(
      z.strictObject({
        partyId: zId,
        dealId: zId,
        conversationId: zId,
        channel: z.enum(QUIET_CUSTOMER_CHANNELS),
        lastContactOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX * ENGAGE_WAKE_PAGES_MAX),
  // Sent/accepted quotes confirmed paid by a person in the last 7 days (#6822): ids, Vietnam day, decimal amount, currency.
  quotesPaid: z
    .array(
      z.strictObject({
        quoteId: zId,
        dealId: zId,
        paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX)
    .optional(),
  // Sent/accepted unpaid quotes whose validity date passed in the last 7 days (#6822): ids, validity date, decimal amount, currency.
  quotesOverdue: z
    .array(
      z.strictObject({
        quoteId: zId,
        dealId: zId,
        validUntil: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX)
    .optional(),
  // Confirmed unpaid sales orders confirmed > 24h ago within the 7-day lookback (#12303): ids, Vietnam day, decimal amount, currency (zero PII).
  ordersUnpaid: z
    .array(
      z.strictObject({
        orderId: zId,
        confirmedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX)
    .optional(),
  // Active awaiting_deposit bookings with pending deposit approaching expiry or waiting > 15m (#12388): ids, Vietnam day, decimal amount, currency (zero PII).
  bookingsDepositPending: z
    .array(
      z.strictObject({
        bookingId: zId,
        eventTypeId: zId,
        expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX)
    .optional(),
  // Bookings whose deposit was confirmed paid by a person in the last 7 days (#12388): ids, Vietnam day, decimal amount, currency (zero PII).
  bookingsDepositConfirmed: z
    .array(
      z.strictObject({
        bookingId: zId,
        eventTypeId: zId,
        paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX)
    .optional(),
});
export type EngageWakeCrm = z.infer<typeof zEngageWakeCrm>;
export const zEngageWakeCrmInput = z.strictObject({
  offset: z.number().int().min(0).max(ENGAGE_WAKE_PAGES_MAX * ENGAGE_WAKE_ROWS_MAX).default(0),
  includeQuietCustomers: z.boolean().optional(),
});

// What the Email read answers for the wake rules (the existing `email.mcp.campaigns`, called for the sent campaigns): only the fields the rules need, never a name, a subject or a recipient, which the strict
// shape of the event could not carry anyway. A campaign counts as finished when its status is `sent`, at `sentAt`; the org's marketing guard is paused since `guard.pausedAt`.
export const zEngageWakeEmail = z.object({
  campaigns: z.array(z.object({ id: zId, status: z.string(), sentAt: zInstant.nullable() })).max(ENGAGE_WAKE_ROWS_MAX),
  guard: z.object({ paused: z.boolean(), pausedAt: zInstant.nullable() }),
});
export type EngageWakeEmail = z.infer<typeof zEngageWakeEmail>;

// email.wake.facts (#8187): ids-and-week-Monday-only wake read for active topics that gained confirmed
// subscribers in the last 7 days while having no active published welcome template. Zero PII; company grants alone.
export const zEngageWakeEmailFacts = z.strictObject({
  welcomeMissing: z
    .array(
      z.strictObject({
        topicId: zId,
        on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeEmailFacts = z.infer<typeof zEngageWakeEmailFacts>;

// Wave 2 (#6818, epic #3857): three more small reads for the wake sweep, each the ids-only twin of a rule a person already sees on Home or in an inbox. A read gives at most ENGAGE_WAKE_ROWS_MAX rows of each list from
// `offset`, and never a name, a title, a number, a link or a word a person typed; each answer goes through its strict schema before it leaves. They answer a company grant alone: a person's own session and a member-bound
// grant are refused, because the rules are the org's and the human screens (Home, the attention list) already show them to people.
export const zEngageWakeOffsetInput = z.strictObject({ offset: z.number().int().min(0).max(ENGAGE_WAKE_PAGES_MAX * ENGAGE_WAKE_ROWS_MAX).default(0) });
export type EngageWakeOffsetInput = z.infer<typeof zEngageWakeOffsetInput>;

// crm.wake.signals: the sent quotes (of a deal still open) a customer opened in the last week, with the instant of the first opening; and the deals whose follow-up step the CRM raised in the last week because the deal
// went quiet (`no_activity`) or passed its expected close (`past_close`), with the day the rule counts from (Vietnam's calendar).
export const ENGAGE_WAKE_STALE_REASONS = ['no_activity', 'past_close'] as const;
export const zEngageWakeCrmSignals = z.strictObject({
  quotesViewed: z.array(z.strictObject({ quoteId: zId, dealId: zId, viewedAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  dealsStale: z.array(z.strictObject({ stepId: zId, dealId: zId, reason: z.enum(ENGAGE_WAKE_STALE_REASONS), sinceOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmSignals = z.infer<typeof zEngageWakeCrmSignals>;

// social.wake.facts: the channels' posts that failed in the last week (the variant, its post and the instant it failed) and the queues that dipped low and told the team (`low_alerted_at`, set by the queue check of
// #1079, only for queues with `low_days` set), with the instant of the dip.
export const zEngageWakeSocial = z.strictObject({
  postsFailed: z.array(z.strictObject({ variantId: zId, postId: zId, failedAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
  queuesLow: z.array(z.strictObject({ queueId: zId, alertedAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeSocial = z.infer<typeof zEngageWakeSocial>;

// crm.wake.shipments (#8176): ids-only wake read for GHN shipment status updates and confirmed orders unshipped >24h.
// Never returns customer names, tracking codes, addresses, or notes. Company grants alone.
export const ENGAGE_WAKE_SHIPMENT_STATUSES = [
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
] as const;
export type EngageWakeShipmentStatus = (typeof ENGAGE_WAKE_SHIPMENT_STATUSES)[number];
export const zEngageWakeCrmShipments = z.strictObject({
  shipmentUpdates: z
    .array(
      z.strictObject({
        shipmentId: zId,
        orderId: zId,
        status: z.enum(ENGAGE_WAKE_SHIPMENT_STATUSES),
        on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
  ordersUnshipped: z
    .array(
      z.strictObject({
        orderId: zId,
        confirmedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmShipments = z.infer<typeof zEngageWakeCrmShipments>;

// crm.wake.review_asks (#8180): ids-only wake read for `engage.review_ask_due`.
// Never returns customer names, review links, messages, ratings, or sentiment. Company grants alone.
const zEngageWakeCrmReviewAskItem = z.strictObject({
  partyId: zId,
  conversationId: zId,
  source: z.enum(REVIEW_ASK_SOURCES),
  sourceId: zId,
  on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmReviewAsks = z.strictObject({
  items: z.array(zEngageWakeCrmReviewAskItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmReviewAsks = z.infer<typeof zEngageWakeCrmReviewAsks>;

// crm.wake.due_back (#8179): ids-only wake read for `engage.customer_due_back`.
// Never returns customer names, contact details, booking notes, or event type titles. Company grants alone.
const zEngageWakeCrmDueBackItem = z.strictObject({
  partyId: zId,
  eventTypeId: zId,
  lastBookingId: zId,
  dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmDueBack = z.strictObject({
  items: z.array(zEngageWakeCrmDueBackItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmDueBack = z.infer<typeof zEngageWakeCrmDueBack>;

// crm.wake.referrals (#8184): ids and Vietnam wonOn calendar day only for `engage.referral_won`.
// Never returns customer names, referrer names, deal titles, amounts, or messages. Company grants alone.
const zEngageWakeCrmReferralItem = z.strictObject({
  dealId: zId,
  referrerPartyId: zId,
  wonOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmReferrals = z.strictObject({
  items: z.array(zEngageWakeCrmReferralItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmReferrals = z.infer<typeof zEngageWakeCrmReferrals>;

// crm.wake.zns_unknown (#8428): ids and Vietnam settled calendar day only for Zalo ZNS sends settled as `unknown`
// in the last 7 days so Dy can alert the owner to verify delivery by hand. Never returns phone numbers, recipient
// names, template params, or error details. Company grants alone.
export const ZNS_UNKNOWN_TARGET_KINDS = ['booking', 'order'] as const;
const zEngageWakeCrmZnsUnknownItem = z.strictObject({
  sendId: zId,
  targetKind: z.enum(ZNS_UNKNOWN_TARGET_KINDS),
  targetId: zId,
  on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmZnsUnknown = z.strictObject({
  items: z.array(zEngageWakeCrmZnsUnknownItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmZnsUnknown = z.infer<typeof zEngageWakeCrmZnsUnknown>;

// crm.wake.loyalty (#12391): ids, decimal amounts, currency, and Vietnam calendar day only for
// `engage.customer_tier_upgraded` and `engage.customer_near_tier`. Never returns customer names, tier names,
// override reasons, emails, or phones. Company grants alone.
const zEngageWakeCrmLoyaltyUpgradedItem = z.strictObject({
  partyId: zId,
  tierId: zId,
  ltv: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  upgradedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
const zEngageWakeCrmLoyaltyNearTierItem = z.strictObject({
  partyId: zId,
  nextTierId: zId,
  remaining: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmLoyalty = z.strictObject({
  upgraded: z.array(zEngageWakeCrmLoyaltyUpgradedItem).max(ENGAGE_WAKE_ROWS_MAX),
  nearTier: z.array(zEngageWakeCrmLoyaltyNearTierItem).max(ENGAGE_WAKE_ROWS_MAX),
  hasMore: z.boolean().optional(),
});
export type EngageWakeCrmLoyalty = z.infer<typeof zEngageWakeCrmLoyalty>;

// crm.wake.referral_rewards (#12507, Wave G3): ids, decimal reward value, currency, and Vietnam calendar day only for
// `engage.referral_reward_earned`. Never returns customer names, emails, phones, or free-text notes. Company grants alone.
const zEngageWakeCrmReferralRewardItem = z.strictObject({
  conversionId: zId,
  referrerPartyId: zId,
  promoCodeId: zId,
  rewardValue: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
  currency: z.string().regex(/^[A-Z]{3}$/),
  rewardedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmReferralRewards = z.strictObject({
  items: z.array(zEngageWakeCrmReferralRewardItem).max(ENGAGE_WAKE_ROWS_MAX),
  hasMore: z.boolean().optional(),
});
export type EngageWakeCrmReferralRewards = z.infer<typeof zEngageWakeCrmReferralRewards>;

// crm.wake.csat_low (#12508, Wave G4): ids, source enum, closed rating word ('one'|'two'|'three'), and Vietnam
// submittedOn calendar day only for `engage.csat_low_received`. Never returns comments, customer names, phones,
// emails, or recovery notes. Company grants alone.
export const ENGAGE_WAKE_CSAT_LOW_RATINGS = ['one', 'two', 'three'] as const;
export type EngageWakeCsatLowRating = (typeof ENGAGE_WAKE_CSAT_LOW_RATINGS)[number];
const zEngageWakeCrmCsatLowItem = z.strictObject({
  feedbackId: zId,
  partyId: zId,
  source: z.enum(['order', 'booking']),
  sourceId: zId,
  rating: z.enum(ENGAGE_WAKE_CSAT_LOW_RATINGS),
  submittedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmCsatLow = z.strictObject({
  items: z.array(zEngageWakeCrmCsatLowItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmCsatLow = z.infer<typeof zEngageWakeCrmCsatLow>;

// crm.wake.order_return_claims (#12631, Wave H5): ids, closed claimType/warrantyState enums, and Vietnam
// submittedOn calendar day only for `engage.order_return_claim_received`. Never returns reason, evidence_note,
// resolution_note, customer names, phones, or emails. Company grants alone.
export const ENGAGE_WAKE_RETURN_CLAIM_TYPES = ['return', 'exchange', 'warranty'] as const;
export type EngageWakeReturnClaimType = (typeof ENGAGE_WAKE_RETURN_CLAIM_TYPES)[number];
export const ENGAGE_WAKE_RETURN_WARRANTY_STATES = ['valid', 'expired', 'none'] as const;
export type EngageWakeReturnWarrantyState = (typeof ENGAGE_WAKE_RETURN_WARRANTY_STATES)[number];
const zEngageWakeCrmOrderReturnClaimItem = z.strictObject({
  claimId: zId,
  orderId: zId,
  partyId: zId,
  claimType: z.enum(ENGAGE_WAKE_RETURN_CLAIM_TYPES),
  warrantyState: z.enum(ENGAGE_WAKE_RETURN_WARRANTY_STATES),
  submittedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export const zEngageWakeCrmOrderReturnClaims = z.strictObject({
  items: z.array(zEngageWakeCrmOrderReturnClaimItem).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCrmOrderReturnClaims = z.infer<typeof zEngageWakeCrmOrderReturnClaims>;

// Org's active Google Business Profile location review links (#8180): connectionId, plainLine displayName, and verified reviewUrl only.
// plainLine caps at 120 Unicode code points (up to 240 UTF-16 code units with astral emoji), so Zod allows 240 UTF-16 units.
const zReviewLinkItem = z.strictObject({
  connectionId: zId,
  displayName: z.string().min(1).max(240),
  reviewUrl: z.string().startsWith(GOOGLE_REVIEW_LINK_PREFIX).max(320),
});
export type ReviewLinkItem = z.infer<typeof zReviewLinkItem>;
export const zMcpReviewLinks = z.strictObject({
  locations: z.array(zReviewLinkItem).max(50),
  tainted: z.literal(true),
});
export type McpReviewLinks = z.infer<typeof zMcpReviewLinks>;

// Browser-only list of review-ask candidates for the order and booking screens (works with AI off, #8180).
export const zReviewAsksListInput = z.strictObject({
  source: z.enum(REVIEW_ASK_SOURCES).optional(),
  sourceIds: z.array(zId).max(ENGAGE_WAKE_ROWS_MAX).optional(),
});
export type ReviewAsksListInput = z.infer<typeof zReviewAsksListInput>;
const zReviewAskCandidate = z.strictObject({
  partyId: zId,
  conversationId: zId,
  source: z.enum(REVIEW_ASK_SOURCES),
  sourceId: zId,
  on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  channel: z.enum(REVIEW_ASK_CHANNELS),
});
export type ReviewAskCandidate = z.infer<typeof zReviewAskCandidate>;
export const zReviewAsksList = z.strictObject({
  items: z.array(zReviewAskCandidate).max(ENGAGE_WAKE_ROWS_MAX),
  reviewLinks: z.array(zReviewLinkItem).max(50),
});
export type ReviewAsksList = z.infer<typeof zReviewAsksList>;

// kernel.wake.channels: the Social and messaging channels whose sign-in expired or broke, with the instant it did (the status last changed); the same list as the Today flag, never a channel's name or an account.
export const ENGAGE_WAKE_CHANNEL_STATUSES = ['expired', 'error'] as const;
export const zEngageWakeChannels = z.strictObject({
  channels: z.array(z.strictObject({ connectionId: zId, status: z.enum(ENGAGE_WAKE_CHANNEL_STATUSES), sinceAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeChannels = z.infer<typeof zEngageWakeChannels>;

// The occasions of the campaign pack (#8177): the wake `social.occasion_ahead` carries one of these words and the day of the occasion, nothing else. The rules that date them (the lunar calendar included) are in
// modules/social/src/domain/occasions.ts, which takes this list as its own.
export const SOCIAL_PACK_OCCASIONS = ['tet', 'women_day', 'vietnam_women_day', 'black_friday'] as const;
export type SocialPackOccasion = (typeof SOCIAL_PACK_OCCASIONS)[number];
export const zSocialPackOccasion = z.enum(SOCIAL_PACK_OCCASIONS);

// social.wake.occasions (#8318): ids-only list of campaign pack occasions the org switched off (default ON), for a company grant of an owner or admin only.
export const zEngageWakeOccasions = z.strictObject({
  off: z.array(zSocialPackOccasion).max(SOCIAL_PACK_OCCASIONS.length),
});
export type EngageWakeOccasions = z.infer<typeof zEngageWakeOccasions>;

// kernel.wake.leads (#8175 PR 2): newly arrived open Meta Lead Ads threads (`kind = 'lead'`) in the last 24 hours,
// returning conversation id and opened timestamp only (never customer name, phone, email, or form answers). Company grants alone.
export const zEngageWakeLeads = z.strictObject({
  leads: z.array(z.strictObject({ id: zId, since: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeLeads = z.infer<typeof zEngageWakeLeads>;

// kernel.wake.contact_shares (#8183): ids-only wake read for Zalo OA share-info submissions in the last 7 days
// (shareId, conversationId, partyId, sharedAt only; never phone, name, address, or purpose text). Company grants alone.
export const zEngageWakeContactShares = z.strictObject({
  shares: z.array(z.strictObject({ shareId: zId, conversationId: zId, partyId: zId, sharedAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeContactShares = z.infer<typeof zEngageWakeContactShares>;

// kernel.wake.comment_leads (#12845, Wave I1): zero-PII company-grant wake read for FB/IG comments auto-hidden
// because they contained a Vietnamese phone number and still await human follow-up (ids and timestamp only).
export const zEngageWakeCommentLeads = z.strictObject({
  leads: z.array(z.strictObject({ logId: zId, conversationId: zId, detectedAt: zInstant })).max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeCommentLeads = z.infer<typeof zEngageWakeCommentLeads>;

// ads.wake.autoboost_refusals (#8427): ids-only company-grant wake read for posts refused by an active automated Boost rule
// for an actionable reason (`link_needed` or `missing_field`) in the last 7 days. Never returns post text, headlines, links, or account names.
export const ADS_AUTOBOOST_ACTIONABLE_REFUSALS = ['link_needed', 'missing_field'] as const;
export type AdsAutoboostActionableRefusal = (typeof ADS_AUTOBOOST_ACTIONABLE_REFUSALS)[number];
export const zEngageWakeAdsAutoboostRefusals = z.strictObject({
  refusals: z
    .array(
      z.strictObject({
        ruleId: zId,
        adAccountId: zId,
        postId: zId,
        reason: z.enum(ADS_AUTOBOOST_ACTIONABLE_REFUSALS),
        refusedAt: zInstant,
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeAdsAutoboostRefusals = z.infer<typeof zEngageWakeAdsAutoboostRefusals>;

// crm.wake.self_service_orders (#12504, Wave G1): ids-and-amount-only company-grant wake read for
// pending/unpaid self-service landing-page orders in the last 7 days (zero customer PII).
export const SELF_SERVICE_ORDER_WAKE_TYPE = 'engage.self_service_order_placed';
export const SELF_SERVICE_ORDER_VIP_TIERS = ['none', 'member', 'silver', 'gold', 'platinum', 'vip', 'custom'] as const;
export type SelfServiceOrderVipTier = (typeof SELF_SERVICE_ORDER_VIP_TIERS)[number];
const SELF_SERVICE_ORDER_VIP_SET = new Set<string>(SELF_SERVICE_ORDER_VIP_TIERS);
export function normalizeSelfServiceOrderVipTier(tierCode: string | null | undefined): SelfServiceOrderVipTier {
  if (!tierCode) return 'none';
  const normalized = tierCode.trim().toLowerCase();
  if (SELF_SERVICE_ORDER_VIP_SET.has(normalized)) return normalized as SelfServiceOrderVipTier;
  return 'custom';
}
export const zEngageWakeSelfServiceOrders = z.strictObject({
  orders: z
    .array(
      z.strictObject({
        orderId: zId,
        pageId: zId,
        status: z.enum(['pending_confirmation', 'confirmed']),
        paymentStatus: z.enum(['unpaid', 'proposed', 'paid']),
        placedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        vipTier: z.enum(SELF_SERVICE_ORDER_VIP_TIERS),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeSelfServiceOrders = z.infer<typeof zEngageWakeSelfServiceOrders>;

export const ORDER_MILESTONE_WAKE_URGENCIES = ['due_soon', 'overdue'] as const;
export type OrderMilestoneWakeUrgency = (typeof ORDER_MILESTONE_WAKE_URGENCIES)[number];
// crm.wake.order_milestones (#12627, Wave H1): ids, due day, amount, currency, and urgency enum only (zero PII).
export const zEngageWakeOrderMilestones = z.strictObject({
  milestones: z
    .array(
      z.strictObject({
        orderId: zId,
        milestoneId: zId,
        partyId: zId,
        dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        amount: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        urgency: z.enum(ORDER_MILESTONE_WAKE_URGENCIES),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeOrderMilestones = z.infer<typeof zEngageWakeOrderMilestones>;

export const zEngageWakeAffiliateSettlements = z.strictObject({
  due: z
    .array(
      z.strictObject({
        affiliatePartnerId: zId,
        partyId: zId,
        periodStart: z.string().regex(/^\d{4}-\d{2}-01$/),
        netPayable: z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/),
        currency: z.string().regex(/^[A-Z]{3}$/),
        clawbackFlag: z.enum(['none', 'present']),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeAffiliateSettlements = z.infer<typeof zEngageWakeAffiliateSettlements>;

// The day in Vietnam's calendar (UTC+7, no daylight saving) an instant falls on.
export const vietnamDayOf = (instant: string | Date): string => new Date((typeof instant === 'string' ? Date.parse(instant) : instant.getTime()) + 7 * 3_600_000).toISOString().slice(0, 10);

// The wake types of the rules, in one list: the type, the scope a grant must hold to be woken by it, and the rule's short name used in Home's message keys. The registry in apps/kernel/src/mcp-wake-body.ts
// holds the fields; a test keeps that, the database's catalog and this list equal.
export const ENGAGE_WAKE_RULES = [
  { type: 'engage.conversation_new', scope: 'ludy.engage.write' },
  { type: 'engage.conversation_unanswered', scope: 'ludy.engage.write' },
  { type: 'engage.reply_window_closing', scope: 'ludy.engage.write' },
  { type: 'engage.quote_unanswered', scope: 'ludy.engage.write' },
  { type: 'engage.quote_paid', scope: 'ludy.engage.write' },
  { type: 'engage.quote_overdue', scope: 'ludy.engage.write' },
  { type: 'engage.booking_tomorrow', scope: 'ludy.engage.write' },
  { type: 'engage.booking_no_show', scope: 'ludy.engage.write' },
  { type: 'engage.booking_deposit_pending', scope: 'ludy.engage.write' },
  { type: 'engage.booking_deposit_confirmed', scope: 'ludy.engage.write' },
  { type: 'engage.email_campaign_sent', scope: 'ludy.engage.write' },
  { type: 'engage.email_marketing_paused', scope: 'ludy.engage.write' },
  { type: 'engage.email_welcome_missing', scope: 'ludy.engage.write' },
  { type: 'engage.review_new', scope: 'ludy.engage.write' },
  { type: 'engage.customer_quiet', scope: 'ludy.engage.write' },
  { type: 'engage.quote_viewed', scope: 'ludy.engage.write' },
  { type: 'engage.deal_stale', scope: 'ludy.engage.write' },
  { type: 'engage.channel_broken', scope: 'ludy.engage.write' },
  { type: 'engage.shipment_update', scope: 'ludy.engage.write' },
  { type: 'engage.order_unshipped', scope: 'ludy.engage.write' },
  { type: 'engage.order_unpaid', scope: 'ludy.engage.write' },
  { type: 'engage.order_milestone_due', scope: 'ludy.engage.write' },
  { type: 'engage.lead_new', scope: 'ludy.engage.write' },
  { type: 'engage.review_ask_due', scope: 'ludy.engage.write' },
  { type: 'engage.contact_shared', scope: 'ludy.engage.write' },
  { type: 'engage.comment_phone_lead', scope: 'ludy.engage.write' },
  { type: 'engage.customer_due_back', scope: 'ludy.engage.write' },
  { type: 'engage.referral_won', scope: 'ludy.engage.write' },
  { type: 'engage.referral_reward_earned', scope: 'ludy.engage.write' },
  { type: 'engage.zns_send_unknown', scope: 'ludy.engage.write' },
  { type: 'engage.customer_tier_upgraded', scope: 'ludy.engage.write' },
  { type: 'engage.customer_near_tier', scope: 'ludy.engage.write' },
  { type: 'engage.pack_low_or_expiring', scope: 'ludy.engage.write' },
  { type: 'engage.session_waitlist_opening', scope: 'ludy.engage.write' },
  { type: 'engage.gift_card_expiring', scope: 'ludy.engage.write' },
  { type: 'engage.affiliate_settlement_due', scope: 'ludy.engage.write' },
  { type: 'engage.customer_lifecycle_due', scope: 'ludy.engage.write' },
  { type: 'engage.csat_low_received', scope: 'ludy.engage.write' },
  { type: 'engage.order_return_claim_received', scope: 'ludy.engage.write' },
  { type: 'engage.sales_week_ready', scope: 'ludy.engage.write' },
  { type: 'social.post_comment_new', scope: 'ludy.social.draft' },
  { type: 'social.post_failed', scope: 'ludy.social.draft' },
  { type: 'social.queue_low', scope: 'ludy.social.draft' },
  { type: 'social.occasion_ahead', scope: 'ludy.social.draft' },
  { type: 'ads.pace_over', scope: 'ludy.ads.draft' },
  { type: 'ads.daily_cap_over', scope: 'ludy.ads.draft' },
  { type: 'ads.monthly_cap_over', scope: 'ludy.ads.draft' },
  { type: 'ads.autoboost_refused', scope: 'ludy.ads.draft' },
  { type: 'ads.autopilot_paused', scope: 'ludy.ads.draft' },
  { type: 'ads.autopilot_escalation', scope: 'ludy.ads.draft' },
] as const;
export type EngageWakeType = (typeof ENGAGE_WAKE_RULES)[number]['type'];

// Uy Autopilot wake events (#13209, Wave K4): ids, closed reason/kind words, and Vietnam calendar day only (zero PII, names, or AI notes).
export const ADS_AUTOPILOT_WAKE_PAUSE_REASONS = ['zero_result_bleeder', 'cpa_stop_loss', 'roas_stop_loss', 'kill_switch_halt'] as const;
export type AdsAutopilotWakePauseReason = (typeof ADS_AUTOPILOT_WAKE_PAUSE_REASONS)[number];
export const ADS_AUTOPILOT_WAKE_ESCALATION_KINDS = ['escalate_cap_raise', 'escalate_fatigue'] as const;
export type AdsAutopilotWakeEscalationKind = (typeof ADS_AUTOPILOT_WAKE_ESCALATION_KINDS)[number];
export const zEngageWakeAdsAutopilot = z.strictObject({
  paused: z
    .array(
      z.strictObject({
        policyId: zId,
        adAccountId: zId,
        actionId: zId,
        reasonCode: z.enum(ADS_AUTOPILOT_WAKE_PAUSE_REASONS),
        pausedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
  escalations: z
    .array(
      z.strictObject({
        policyId: zId,
        adAccountId: zId,
        actionId: zId,
        kind: z.enum(ADS_AUTOPILOT_WAKE_ESCALATION_KINDS),
        escalatedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      }),
    )
    .max(ENGAGE_WAKE_ROWS_MAX),
});
export type EngageWakeAdsAutopilot = z.infer<typeof zEngageWakeAdsAutopilot>;

// A person's decision on a proposal that a connected AI app made (#6817, ADR-0051 decisions 10 and 13): approve, reject and expiry each raise one outbox event, `kernel.proposal.decided`, for a proposal that has a
// grant (`requested_by_grant`), and the worker turns it into the wake `engage.proposal_decided` for that grant alone. The event and the wake carry the proposal's id, one of three outcome words and the day (Vietnam's calendar);
// never the person's note, the title, the command or the payload. The coworker reads the outcome and the note back through `ludy_my_proposals`, where the note is cut and marked as tainted data.
export const PROPOSAL_DECIDED_EVENT = 'kernel.proposal.decided';
export const PROPOSAL_DECIDED_WAKE_TYPE = 'engage.proposal_decided';
export const PROPOSAL_DECIDED_OUTCOMES = ['approved', 'rejected', 'expired'] as const;
export type ProposalDecidedOutcome = (typeof PROPOSAL_DECIDED_OUTCOMES)[number];
// An old decision is not news: a wake whose event is older than this when the worker handles it is dropped (the coworker still finds the outcome in the read).
export const PROPOSAL_DECIDED_WAKE_MAX_AGE_MS = 24 * 3_600_000;
export const zProposalDecidedEvent = z.strictObject({
  proposalId: zId,
  grantId: zId,
  outcome: z.enum(PROPOSAL_DECIDED_OUTCOMES),
  decidedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
export type ProposalDecidedEvent = z.infer<typeof zProposalDecidedEvent>;

// The read of a grant's own proposals (`kernel.mcp.my_proposals`, tool `ludy_my_proposals`).
export const MCP_MY_PROPOSALS_MAX = 20;
export const MCP_MY_PROPOSALS_NOTE_MAX = 500;
export const MCP_MY_PROPOSALS_STATES = ['pending', 'approved', 'rejected', 'expired', 'failed'] as const;
