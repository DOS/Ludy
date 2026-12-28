// SPDX-License-Identifier: AGPL-3.0-only
// The only builder of a wake-up's body (ADR-0051 decision 4, issue #3024): ids, an event type, instants, dates, a day count and decimal-string amounts, and
// nothing else. A body is checked against a strict schema, key by key and value by value, so a name, a note, a message or a bank account cannot ride in any
// field whatever it is called: an unknown key is refused, and every value must be an id, a date, a number or one of a few fixed words. The delivery sends what
// this function returns, the sweep stores what it checks, and the database holds the same shapes (ludy_kernel.mcp_wake_body_ok). The invariant suite
// (test/invariant/mcp-wake.test.ts) feeds this function hostile input.
import { z } from 'zod';
import { DEAL_WITHOUT_INVOICE_READ, RECEIVABLE_WITH_OPEN_DEAL_READ, SUPPLIER_BANK_CHANGED_READ } from '@ludy/kernel';
import {
  ADS_AUTOBOOST_ACTIONABLE_REFUSALS,
  ADS_AUTOPILOT_WAKE_ESCALATION_KINDS,
  ADS_AUTOPILOT_WAKE_PAUSE_REASONS,
  CATALOG_RESTOCKED_WAKE_TYPE,
  ENGAGE_WAKE_CSAT_LOW_RATINGS,
  ENGAGE_WAKE_RETURN_CLAIM_TYPES,
  ENGAGE_WAKE_RETURN_WARRANTY_STATES,
  ENGAGE_WAKE_SHIPMENT_STATUSES,
  GIFT_CARD_KINDS,
  LIFECYCLE_REMINDER_KINDS,
  MINUTES_WAKE_TYPE,
  ORDER_MILESTONE_WAKE_URGENCIES,
  SOCIAL_PACK_OCCASIONS,
  PROJECTS_AUTOMATION_WAKE_TYPE,
  PROJECT_AUTOMATION_TASK_STATUSES,
  PROPOSAL_DECIDED_OUTCOMES,
  PROJECT_TASK_PRIORITIES,
  QUOTE_DECLINE_REASON_CODES,
  REVIEW_ASK_SOURCES,
  SELF_SERVICE_ORDER_VIP_TIERS,
  SELF_SERVICE_ORDER_WAKE_TYPE,
  SERVICE_PACK_WAKE_REASONS,
  VY_ROUTINE_STARTER_KINDS,
  VY_ROUTINE_WAKE_TYPE,
  ZNS_UNKNOWN_TARGET_KINDS,
  zProjectAutomationTriggerEvent,
} from '@ludy/kernel-contract';

// The rules the kernel runs: a new rule is a change here, in the database function and in the invariant test.
export const WAKE_RULES = [DEAL_WITHOUT_INVOICE_READ, RECEIVABLE_WITH_OPEN_DEAL_READ, SUPPLIER_BANK_CHANGED_READ] as const;
export const WAKE_ITEMS_MAX = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const zId = z.string().regex(UUID);
const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const zInstant = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/);
// A decimal string with no leading zero, so an account number is no amount.
const zAmount = z.string().regex(/^-?(0|[1-9]\d{0,17})(\.\d{1,4})?$/);
// A rule's short name and the ids it is about: lower-case words, then one to three ids.
const zKey = z.string().regex(/^[a-z]+(_[a-z]+)*(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}$/);

const zItemBase = z.strictObject({
  rule: z.enum(WAKE_RULES),
  key: zKey,
  severity: z.enum(['info', 'warn', 'block']),
  party_id: zId.optional(),
  deal_id: zId.optional(),
  invoice_id: zId.optional(),
  amount: zAmount.optional(),
  // The unit of the amount (ISO 4217), present only with one; Home leaves VND out, so a missing currency in a Home item is VND and is sent as such.
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  due_on: zDate.optional(),
  days: z.number().int().min(0).max(3650).optional(),
});
const zItem = zItemBase.refine((item) => item.currency === undefined || item.amount !== undefined, { message: 'a currency needs an amount' });

const head = { id: zId, created_at: zInstant, org: zId, grant: zId };
const zEvent = z.discriminatedUnion('type', [
  z.strictObject({ ...head, type: z.literal('signal.fired'), data: z.strictObject({ items: z.array(zItem).min(1).max(WAKE_ITEMS_MAX) }) }),
  z.strictObject({ ...head, type: z.literal('schedule.due'), data: z.strictObject({ date: zDate }) }),
  z.strictObject({ ...head, type: z.literal('ping'), data: z.strictObject({}) }),
  // The minutes of an org-visible meeting were published (#3803): the meeting's id and the instant, nothing a person typed. The agent reads the minutes with ludy_meeting_minutes.
  z.strictObject({ ...head, type: z.literal(MINUTES_WAKE_TYPE), data: z.strictObject({ meeting_id: zId, published_at: zInstant }) }),
  // Projects automation wake (#6621, ADR-0066 D-3): strictly IDs, fixed enums, and ISO instant (zero titles, text, or PII).
  z.strictObject({
    ...head,
    type: z.literal(PROJECTS_AUTOMATION_WAKE_TYPE),
    data: z.strictObject({
      project_id: zId,
      task_id: zId.optional(),
      rule_id: zId,
      trigger_event: zProjectAutomationTriggerEvent,
      priority: z.enum(PROJECT_TASK_PRIORITIES).optional(),
      status: z.enum(PROJECT_AUTOMATION_TASK_STATUSES).optional(),
      triggered_at: zInstant,
    }),
  }),
  // Vy Routines Mode B fixed wake (#13418, Refs #13366): strictly IDs, closed starter_kind enum, and YYYY-MM-DD scheduled_on (zero PII).
  z.strictObject({
    ...head,
    type: z.literal(VY_ROUTINE_WAKE_TYPE),
    data: z.strictObject({
      routine_id: zId,
      run_id: zId,
      starter_kind: z.enum(VY_ROUTINE_STARTER_KINDS),
      scheduled_on: zDate,
    }),
  }),
]);

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Line events (#3858 slice e, ADR-0051 decision 13): a line (Engage, Ads, Social) registers an event type for the wake-up of a grant that holds one of its write scopes: a name in the line's own namespace
// (`engage.conversation_unanswered`) and the fields of its `data`, each an id, a date, an amount or one of a fixed list of words, every field present and no other key. Nothing else can ride in it: no name, note,
// message or free text, whatever a field is called. The registry is code the line ships (a test pins it equal to the database's ludy_kernel.mcp_wake_event_type, which holds the same list and the scope), a grant
// cannot register a type, and a body with an unregistered type or an unlisted field is not built, so it is not stored (the delivery table's CHECK) and not sent. Engage's, Social's and Ads' wake rules register theirs below (#3862).
// ---------------------------------------------------------------------------------------------------------------------------------------------
// An `amount` field is a bare decimal string with no unit: a line that needs one registers an enum field for it (a currency code as a word, for example `vnd`, `usd`).
export type LineFieldKind = 'id' | 'date' | 'amount' | readonly string[];
export const LINE_WAKE_SCOPES = ['ludy.social.draft', 'ludy.engage.write', 'ludy.ads.draft'] as const;
export interface LineWakeEventType {
  // The write scope a grant must hold to be woken by this type (its line's: `ludy.engage.write` is `engage`).
  scope: (typeof LINE_WAKE_SCOPES)[number];
  fields: Readonly<Record<string, LineFieldKind>>;
}
export type LineWakeRegistry = Readonly<Record<string, LineWakeEventType>>;
// The currencies of an amount (an ad's, a deal's), as words (an `amount` field has no unit of its own, N5 of the #4025 review: a line that needs one registers an enum field for it); any other currency is `other`.
export const WAKE_CURRENCIES = ['vnd', 'usd', 'eur', 'gbp', 'jpy', 'krw', 'cny', 'thb', 'sgd', 'myr', 'idr', 'php', 'aud', 'twd', 'other'] as const;
const ENGAGE = 'ludy.engage.write' as const;
const SOCIAL = 'ludy.social.draft' as const;
const ADS = 'ludy.ads.draft' as const;
// Engage's wake rules (#3862, E3 of epic #3857): what each event carries is ids, days, amounts and enum words (the migration 20270122200000 registers the same list in the catalog, and a test keeps the two equal).
// The rules, their windows and the "seen" key of each are in mcp-wake-engage.ts.
export const LINE_WAKE_EVENTS: LineWakeRegistry = Object.freeze({
  'engage.conversation_new': { scope: ENGAGE, fields: { conversation_id: 'id', kind: ['direct', 'email'], since: 'date' } },
  'engage.conversation_unanswered': { scope: ENGAGE, fields: { conversation_id: 'id', kind: ['direct', 'email'], since: 'date' } },
  'engage.reply_window_closing': { scope: ENGAGE, fields: { conversation_id: 'id', closes_on: 'date' } },
  'engage.quote_unanswered': { scope: ENGAGE, fields: { deal_id: 'id', next_step_id: 'id', since: 'date', deal_amount: 'amount', currency: WAKE_CURRENCIES } },
  // Human-confirmed quote paid and overdue unpaid quote wakes (#6822): ids, day, decimal amount, currency word only (zero PII).
  'engage.quote_paid': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', paid_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES } },
  'engage.quote_overdue': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', valid_until: 'date', amount: 'amount', currency: WAKE_CURRENCIES } },
  // Confirmed sales order remaining unpaid past 24h (#12303, Wave E1): order id, confirmed date, amount, and currency word only (zero PII).
  'engage.order_unpaid': { scope: ENGAGE, fields: { order_id: 'id', confirmed_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES } },
  // Sales order payment milestone due soon or overdue (#12627, Wave H1): ids, due day, tranche amount, currency word, and urgency enum only (zero PII).
  'engage.order_milestone_due': {
    scope: ENGAGE,
    fields: { order_id: 'id', milestone_id: 'id', due_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES, urgency: ORDER_MILESTONE_WAKE_URGENCIES },
  },
  // Self-service landing-page mini-catalog order placed (#12504, Wave G1): ids, Vietnam placed_on day, decimal amount, currency word, and VIP tier word only (zero PII). Not a sweep rule (ENGAGE_WAKE_RULES).
  [SELF_SERVICE_ORDER_WAKE_TYPE]: { scope: ENGAGE, fields: { order_id: 'id', page_id: 'id', placed_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES, vip_tier: SELF_SERVICE_ORDER_VIP_TIERS } },
  // Sold-out mini-catalog item restocked with opted-in waitlist contacts (#12849, Wave I5): page id, catalog item id, and Vietnam restocked_on day only (zero PII, no plain count). Not a sweep rule (ENGAGE_WAKE_RULES).
  [CATALOG_RESTOCKED_WAKE_TYPE]: { scope: ENGAGE, fields: { page_id: 'id', catalog_item_id: 'id', restocked_on: 'date' } },
  // Customer loyalty tier upgrade & near-next-tier signals (#12391, Wave F5): ids, decimal amount, currency word, and Vietnam day only (zero PII).
  'engage.customer_tier_upgraded': { scope: ENGAGE, fields: { party_id: 'id', tier_id: 'id', ltv: 'amount', currency: WAKE_CURRENCIES, upgraded_on: 'date' } },
  'engage.customer_near_tier': { scope: ENGAGE, fields: { party_id: 'id', next_tier_id: 'id', remaining: 'amount', currency: WAKE_CURRENCIES, as_of: 'date' } },
  // Prepaid service pack low sessions or expiring soon (#12506, Wave G2): pack id, canonical party id, closed reason enum, and Vietnam week Monday date only (zero PII).
  'engage.pack_low_or_expiring': { scope: ENGAGE, fields: { pack_id: 'id', party_id: 'id', reason: SERVICE_PACK_WAKE_REASONS, as_of: 'date' } },
  // Group session waitlist seat opening (#12628, Wave H2): session id, event type id, next waitlisted registration id, and Vietnam calendar day only (zero PII).
  'engage.session_waitlist_opening': { scope: ENGAGE, fields: { session_id: 'id', event_type_id: 'id', registration_id: 'id', opened_on: 'date' } },
  // Digital gift card / prepaid store credit expiring soon (#12629, Wave H3): gift card id, canonical party id, kind enum, remaining balance, currency word, and Vietnam expiry date only (zero PII, zero code).
  'engage.gift_card_expiring': { scope: ENGAGE, fields: { gift_card_id: 'id', party_id: 'id', kind: GIFT_CARD_KINDS, balance: 'amount', currency: WAKE_CURRENCIES, expires_on: 'date' } },
  // Monthly CTV / KOC affiliate commission statement ready for review/settlement (#12847, Wave I3): partner id, canonical party id, month start date (YYYY-MM-01), net payable amount, currency word, and clawback flag enum only (zero PII, zero code).
  'engage.affiliate_settlement_due': { scope: ENGAGE, fields: { affiliate_partner_id: 'id', party_id: 'id', period_start: 'date', net_payable: 'amount', currency: WAKE_CURRENCIES, clawback_flag: ['none', 'present'] } },
  // Customer birthday perk or consumable product reorder due (#12846, Wave I2): canonical party id, closed kind enum (birthday | reorder), and Vietnam due_on date only (zero PII).
  'engage.customer_lifecycle_due': { scope: ENGAGE, fields: { party_id: 'id', kind: LIFECYCLE_REMINDER_KINDS, due_on: 'date' } },
  // Low post-order / post-booking CSAT (1-3 stars, #12508, Wave G4): ids, closed source enum, closed rating enum, and Vietnam day only (zero PII, zero comment text).
  'engage.csat_low_received': { scope: ENGAGE, fields: { feedback_id: 'id', party_id: 'id', source: ['order', 'booking'], source_id: 'id', rating: ENGAGE_WAKE_CSAT_LOW_RATINGS, submitted_on: 'date' } },
  // Sales Order return, exchange, and warranty claim received (#12631, Wave H5): ids, closed claim_type and warranty_state enums, and Vietnam day only (zero PII, zero reason/evidence text).
  'engage.order_return_claim_received': { scope: ENGAGE, fields: { claim_id: 'id', order_id: 'id', party_id: 'id', claim_type: ENGAGE_WAKE_RETURN_CLAIM_TYPES, warranty_state: ENGAGE_WAKE_RETURN_WARRANTY_STATES, submitted_on: 'date' } },
  'engage.booking_tomorrow': { scope: ENGAGE, fields: { booking_id: 'id', on: 'date' } },
  'engage.booking_no_show': { scope: ENGAGE, fields: { booking_id: 'id', event_type_id: 'id', on: 'date' } },
  // Booking deposit pending and human-confirmed paid wakes (#12388, Wave F2): ids, date, decimal amount, currency word only (zero PII).
  'engage.booking_deposit_pending': { scope: ENGAGE, fields: { booking_id: 'id', event_type_id: 'id', expires_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES } },
  'engage.booking_deposit_confirmed': { scope: ENGAGE, fields: { booking_id: 'id', event_type_id: 'id', paid_on: 'date', amount: 'amount', currency: WAKE_CURRENCIES } },
  'engage.email_campaign_sent': { scope: ENGAGE, fields: { campaign_id: 'id', sent_on: 'date' } },
  'engage.email_marketing_paused': { scope: ENGAGE, fields: { subject_id: 'id', paused_on: 'date' } },
  // Active topic gained confirmed subscribers this week with no published welcome template (#8187): topic id + Vietnam week Monday only.
  'engage.email_welcome_missing': { scope: ENGAGE, fields: { topic_id: 'id', on: 'date' } },
  'engage.review_new': { scope: ENGAGE, fields: { conversation_id: 'id', since: 'date' } },
  'engage.customer_quiet': { scope: ENGAGE, fields: { party_id: 'id', deal_id: 'id', conversation_id: 'id', channel: ['email', 'telegram'], last_contact_on: 'date' } },
  // Wave 2 (#6818; the migration 20270510030000 registers the same): a sent quote a customer opened, a deal that went quiet or passed its close, a Social or messaging channel whose sign-in expired or broke, a post a channel
  // failed to publish and a queue that ran low. Ids, days and enum words only.
  'engage.quote_viewed': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', viewed_on: 'date' } },
  'engage.deal_stale': { scope: ENGAGE, fields: { deal_id: 'id', next_step_id: 'id', reason: ['no_activity', 'past_close'], since: 'date' } },
  'engage.channel_broken': { scope: ENGAGE, fields: { connection_id: 'id', status: ['expired', 'error'], since: 'date' } },
  // GHN shipment tracking (#8176; migration 20270516130000): ids, closed status word, and Vietnam calendar day only.
  'engage.shipment_update': { scope: ENGAGE, fields: { order_id: 'id', shipment_id: 'id', status: ENGAGE_WAKE_SHIPMENT_STATUSES, on: 'date' } },
  'engage.order_unshipped': { scope: ENGAGE, fields: { order_id: 'id', confirmed_on: 'date' } },
  // Meta Lead Ads (#8175 PR 2; migration 20270516170000): conversation id and Vietnam calendar day only; zero customer PII.
  'engage.lead_new': { scope: ENGAGE, fields: { conversation_id: 'id', since: 'date' } },
  // Google review ask (#8180; migration 20270517230000): ids, closed source enum, and Vietnam calendar day only; zero links, names, messages, ratings, or sentiment.
  'engage.review_ask_due': { scope: ENGAGE, fields: { party_id: 'id', conversation_id: 'id', source: REVIEW_ASK_SOURCES, source_id: 'id', on: 'date' } },
  // Zalo OA share-info submission (#8183; migration 20270521090000): conversation id, party id, and Vietnam calendar day only; zero phone, name, address, or purpose text.
  'engage.contact_shared': { scope: ENGAGE, fields: { conversation_id: 'id', party_id: 'id', on: 'date' } },
  // Hidden customer phone comment lead (#12845, Wave I1; migration 20270609210000): log id, conversation id, and Vietnam calendar day only; zero phone number, commenter name, or comment text.
  'engage.comment_phone_lead': { scope: ENGAGE, fields: { log_id: 'id', conversation_id: 'id', on: 'date' } },
  // Customer due-back reminder per booking type (#8179; migration 20270522190000): ids and Vietnam due_on calendar day only; zero customer names, contact details, notes, or event type titles.
  'engage.customer_due_back': { scope: ENGAGE, fields: { party_id: 'id', event_type_id: 'id', last_booking_id: 'id', due_on: 'date' } },
  // Deal referral won (#8184; migration 20270523210000): deal id, referrer party id, and Vietnam won_on calendar day only; zero names, titles, amounts, or messages.
  'engage.referral_won': { scope: ENGAGE, fields: { deal_id: 'id', referrer_party_id: 'id', won_on: 'date' } },
  // Customer referral reward voucher issued (#12507, Wave G3): ids, decimal reward value, currency word, and Vietnam day only; zero customer PII or codes.
  'engage.referral_reward_earned': { scope: ENGAGE, fields: { conversion_id: 'id', referrer_party_id: 'id', promo_code_id: 'id', reward_value: 'amount', currency: WAKE_CURRENCIES, rewarded_on: 'date' } },
  // Zalo ZNS send settled as unknown (#8428; migration 20270525050000): send id, target kind enum, target id, and Vietnam settled day only; zero phone, name, or template params.
  'engage.zns_send_unknown': { scope: ENGAGE, fields: { send_id: 'id', target_kind: ZNS_UNKNOWN_TARGET_KINDS, target_id: 'id', on: 'date' } },
  // Dy's weekly sales note (#8181; migration 20270523170000): Monday 07:00 Vietnam time wake with week_start date only; zero PII or figures.
  'engage.sales_week_ready': { scope: ENGAGE, fields: { week_start: 'date' } },
  // A person decided a proposal this grant made (#6817): the proposal's id, the outcome word and the day; the person's note is read through ludy_my_proposals, never carried here. Not a sweep rule (ENGAGE_WAKE_RULES).
  'engage.proposal_decided': { scope: ENGAGE, fields: { proposal_id: 'id', outcome: PROPOSAL_DECIDED_OUTCOMES, decided_on: 'date' } },
  // A user requested Tier 2 external MCP deep web research on a partner company dossier (#9552): dossier id and Vietnam request day only; zero company names, URLs, or PII. Not a sweep rule (ENGAGE_WAKE_RULES).
  'engage.dossier_requested': { scope: ENGAGE, fields: { dossier_id: 'id', requested_on: 'date' } },
  // A customer self-accepted a sent quote on its public link (#9750): quote, deal, and sales order ids plus Vietnam acceptance day only; zero customer names, notes, or amounts. Not a sweep rule (ENGAGE_WAKE_RULES).
  'engage.quote_accepted': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', order_id: 'id', accepted_on: 'date' } },
  // A customer declined or requested a revision on a sent quote via its public link (#11935): quote and deal ids, closed reason enum, and Vietnam response day only; zero customer names, emails, or free-text notes.
  'engage.quote_declined': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', reason_code: QUOTE_DECLINE_REASON_CODES, responded_on: 'date' } },
  'engage.quote_revision_requested': { scope: ENGAGE, fields: { quote_id: 'id', deal_id: 'id', reason_code: QUOTE_DECLINE_REASON_CODES, responded_on: 'date' } },
  'social.post_comment_new': { scope: SOCIAL, fields: { conversation_id: 'id', since: 'date' } },
  'social.post_failed': { scope: SOCIAL, fields: { post_id: 'id', variant_id: 'id', failed_on: 'date' } },
  'social.queue_low': { scope: SOCIAL, fields: { queue_id: 'id', alerted_on: 'date' } },
  // The occasion campaign pack (#8177; migration 20270517090000): one of four occasion words and the day of the occasion, three weeks ahead. The coworker reads the rest through ludy_social_occasions.
  'social.occasion_ahead': { scope: SOCIAL, fields: { occasion: SOCIAL_PACK_OCCASIONS, on: 'date' } },
  'ads.pace_over': { scope: ADS, fields: { subject_id: 'id', scope: ['org', 'account'], month: 'date', projected: 'amount', cap: 'amount', currency: WAKE_CURRENCIES } },
  'ads.daily_cap_over': { scope: ADS, fields: { subject_id: 'id', scope: ['org', 'account'], day: 'date', spend: 'amount', cap: 'amount', currency: WAKE_CURRENCIES } },
  'ads.monthly_cap_over': { scope: ADS, fields: { subject_id: 'id', scope: ['org', 'account'], day: 'date', spend: 'amount', cap: 'amount', currency: WAKE_CURRENCIES } },
  // Automated Boost actionable post refusal for Uy (#8427; migration 20270525030100): ids, closed refusal reason word (`link_needed` | `missing_field`), and Vietnam calendar day only; zero post text or PII.
  'ads.autoboost_refused': { scope: ADS, fields: { rule_id: 'id', ad_account_id: 'id', post_id: 'id', reason: ADS_AUTOBOOST_ACTIONABLE_REFUSALS, refused_on: 'date' } },
  // Uy Autopilot autonomous stop-loss pause and escalation signals (#13209, Wave K4; migration 20270611050000): ids, closed enum words, and Vietnam calendar day only; zero campaign names, notes, or PII.
  'ads.autopilot_paused': { scope: ADS, fields: { policy_id: 'id', ad_account_id: 'id', action_id: 'id', reason_code: ADS_AUTOPILOT_WAKE_PAUSE_REASONS, paused_on: 'date' } },
  'ads.autopilot_escalation': { scope: ADS, fields: { policy_id: 'id', ad_account_id: 'id', action_id: 'id', kind: ADS_AUTOPILOT_WAKE_ESCALATION_KINDS, escalated_on: 'date' } },
});

const LINE_TYPE = /^[a-z]+(\.[a-z_]+){1,3}$/;
const FIELD_NAME = /^[a-z][a-z_]{0,30}$/;
const FIXED_TYPES: readonly string[] = ['signal.fired', 'schedule.due', 'ping', MINUTES_WAKE_TYPE, PROJECTS_AUTOMATION_WAKE_TYPE, VY_ROUTINE_WAKE_TYPE];

// Whether a registry entry is well formed: the type in the namespace of the scope's line and not a fixed type, one to twelve fields, each of a known kind.
export function lineTypeProblem(type: string, entry: LineWakeEventType): string | null {
  if (!LINE_TYPE.test(type) || FIXED_TYPES.includes(type)) return 'the type is not a line type';
  if (type.split('.')[0] !== entry.scope.split('.')[1]) return 'the type is not in the namespace of its scope';
  const names = Object.keys(entry.fields);
  if (names.length < 1 || names.length > 12) return 'a type has one to twelve fields';
  for (const name of names) {
    if (!FIELD_NAME.test(name)) return `field ${name}: not a plain name`;
    const kind = entry.fields[name] as LineFieldKind;
    if (typeof kind === 'string') {
      if (kind !== 'id' && kind !== 'date' && kind !== 'amount') return `field ${name}: unknown kind`;
    } else if (!Array.isArray(kind) || kind.length < 1 || kind.length > 16 || kind.some((w) => typeof w !== 'string' || !FIELD_NAME.test(w))) {
      return `field ${name}: an enum is one to sixteen plain words`;
    }
  }
  return null;
}

function lineSchema(type: string, entry: LineWakeEventType) {
  const problem = lineTypeProblem(type, entry);
  if (problem) throw new Error(`line wake type ${type}: ${problem}`);
  const fields: Record<string, z.ZodType<string>> = {};
  for (const [name, kind] of Object.entries(entry.fields)) fields[name] = kind === 'id' ? zId : kind === 'date' ? zDate : kind === 'amount' ? zAmount : z.enum(kind as [string, ...string[]]);
  return z.strictObject({ ...head, type: z.literal(type), data: z.strictObject(fields) });
}

export interface LineWakeEventBody {
  id: string;
  type: string;
  created_at: string;
  org: string;
  grant: string;
  data: Record<string, string>;
}
export type WakeEvent = z.infer<typeof zEvent> | LineWakeEventBody;
export type WakeItem = z.infer<typeof zItem>;

// The event as a plain object, in the order the receiver reads it, or a throw naming the first thing that does not fit. A type that is none of the fixed ones must be in the registry (`registry` is
// the line registry; a test passes its own), else it is refused.
export function wakeEvent(input: unknown, registry: LineWakeRegistry = LINE_WAKE_EVENTS): WakeEvent {
  const type = typeof input === 'object' && input !== null ? (input as { type?: unknown }).type : undefined;
  if (typeof type === 'string' && !FIXED_TYPES.includes(type) && Object.hasOwn(registry, type)) {
    const parsed = lineSchema(type, registry[type] as LineWakeEventType).parse(input);
    return { id: parsed.id, type: parsed.type, created_at: parsed.created_at, org: parsed.org, grant: parsed.grant, data: parsed.data as Record<string, string> };
  }
  const parsed = zEvent.parse(input);
  return { id: parsed.id, type: parsed.type, created_at: parsed.created_at, org: parsed.org, grant: parsed.grant, data: parsed.data } as WakeEvent;
}

// The text the receiver gets, and the delivery signs.
export function wakeBody(input: unknown, registry: LineWakeRegistry = LINE_WAKE_EVENTS): string {
  return JSON.stringify(wakeEvent(input, registry));
}
