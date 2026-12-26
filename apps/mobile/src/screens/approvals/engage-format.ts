// SPDX-License-Identifier: AGPL-3.0-only
// Typed Vietnamese/English formatters, UUID redaction, decimal money formatting, and safety gates for Dy/Uy Engage approval cards on mobile (issue #13112, Wave J5).

import type { MessageKey, Translate } from '../../i18n.ts';
import { formatDateShort, formatDateTimeShort, formatMoney, type Locale } from './format.ts';
import type { InboxDetail } from './model.ts';

export interface EngageCardRow {
  key: string;
  label: string;
  value: string;
  long?: boolean;
}

export interface EngageCardWarning {
  id: string;
  severity: 'warn' | 'danger';
  text: string;
}

export interface EngageProposalCardView {
  kindLabel: string;
  noticeText: string;
  aboutRows: EngageCardRow[];
  fieldRows: EngageCardRow[];
  warnings: EngageCardWarning[];
  blocksApprove: boolean;
  statusNotice: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const ABOUT_AMOUNT_RE = /^(-?\d+(?:\.\d+)?)(?: ([A-Z]{3}))?(?: (\(.*\)))?$/;

const KIND_I18N_MAP: Readonly<Record<string, MessageKey>> = {
  'kernel.conversation_reply': 'approvals.engage.kind.kernel_conversation_reply',
  'kernel.conversation_reply_privately': 'approvals.engage.kind.kernel_conversation_reply_privately',
  'kernel.conversation_hide': 'approvals.engage.kind.kernel_conversation_hide',
  'kernel.conversation_follow_up': 'approvals.engage.kind.kernel_conversation_follow_up',
  'kernel.conversation_request_info': 'approvals.engage.kind.kernel_conversation_request_info',
  'kernel.party_fill_contact': 'approvals.engage.kind.kernel_party_fill_contact',
  'kernel.zalo_broadcast_send': 'approvals.engage.kind.kernel_zalo_broadcast_send',
  'crm.quote_send': 'approvals.engage.kind.crm_quote_send',
  'crm.quote_accept': 'approvals.engage.kind.crm_quote_accept',
  'crm.event_type_create': 'approvals.engage.kind.crm_event_type_create',
  'crm.booking_create': 'approvals.engage.kind.crm_booking_create',
  'crm.booking_move': 'approvals.engage.kind.crm_booking_move',
  'crm.booking_cancel': 'approvals.engage.kind.crm_booking_cancel',
  'crm.booking_rebook_invite': 'approvals.engage.kind.crm_booking_rebook_invite',
  'crm.booking_deposit_reminder_send': 'approvals.engage.kind.crm_booking_deposit_reminder_send',
  'crm.booking_zns_remind': 'approvals.engage.kind.crm_booking_zns_remind',
  'crm.order_zns_notify': 'approvals.engage.kind.crm_order_zns_notify',
  'crm.whatsapp_template_send': 'approvals.engage.kind.crm_whatsapp_template_send',
  'crm.order_shipment_create': 'approvals.engage.kind.crm_order_shipment_create',
  'crm.sales_order_create_direct': 'approvals.engage.kind.crm_sales_order_create_direct',
  'crm.sales_order_confirm': 'approvals.engage.kind.crm_sales_order_confirm',
  'crm.sales_order_deliver': 'approvals.engage.kind.crm_sales_order_deliver',
  'crm.sales_order_cancel': 'approvals.engage.kind.crm_sales_order_cancel',
  'crm.order_payment_link_send': 'approvals.engage.kind.crm_order_payment_link_send',
  'crm.custom_field_fill': 'approvals.engage.kind.crm_custom_field_fill',
  'crm.retainer_renewal': 'approvals.engage.kind.crm_retainer_renewal',
  'crm.service_pack_renewal_send': 'approvals.engage.kind.crm_service_pack_renewal_send',
  'crm.group_session_waitlist_offer_send': 'approvals.engage.kind.crm_group_session_waitlist_offer_send',
  'crm.gift_card_expiry_reminder_send': 'approvals.engage.kind.crm_gift_card_expiry_reminder_send',
  'crm.affiliate_settlement_notice_send': 'approvals.engage.kind.crm_affiliate_settlement_notice_send',
  'crm.lifecycle_reminder_send': 'approvals.engage.kind.crm_lifecycle_reminder_send',
  'crm.restock_waitlist_notice_send': 'approvals.engage.kind.crm_restock_waitlist_notice_send',
  'social.post_submit': 'approvals.engage.kind.social_post_submit',
  'social.variant_schedule': 'approvals.engage.kind.social_variant_schedule',
  'social.occasion_pack_apply': 'approvals.engage.kind.social_occasion_pack_apply',
  'email.campaign_schedule': 'approvals.engage.kind.email_campaign_schedule',
  'email.contact_invite': 'approvals.engage.kind.email_contact_invite',
  'email.reply_suppress': 'approvals.engage.kind.email_reply_suppress',
  'email.sequence_create': 'approvals.engage.kind.email_sequence_create',
  'email.sequence_pause': 'approvals.engage.kind.email_sequence_pause',
  'email.campaign_pause': 'approvals.engage.kind.email_campaign_pause',
  'ads.launch_stop': 'approvals.engage.kind.ads_launch_stop',
  'ads.pause_all': 'approvals.engage.kind.ads_pause_all',
  'ads.object_pause': 'approvals.engage.kind.ads_object_pause',
  'ads.object_archive': 'approvals.engage.kind.ads_object_archive',
  'ads.budget_lower': 'approvals.engage.kind.ads_budget_lower',
  'ads.schedule_shorten': 'approvals.engage.kind.ads_schedule_shorten',
  'ads.manage_cancel': 'approvals.engage.kind.ads_manage_cancel',
};

const ABOUT_I18N_MAP: Readonly<Record<string, MessageKey>> = {
  channel: 'approvals.engage.about.channel',
  contact: 'approvals.engage.about.contact',
  customerMessage: 'approvals.engage.about.customerMessage',
  guest: 'approvals.engage.about.guest',
  guestEmail: 'approvals.engage.about.guestEmail',
  eventType: 'approvals.engage.about.eventType',
  bookingLink: 'approvals.engage.about.bookingLink',
  bookingTime: 'approvals.engage.about.bookingTime',
  quote: 'approvals.engage.about.quote',
  quoteStatus: 'approvals.engage.about.quoteStatus',
  quoteTotal: 'approvals.engage.about.quoteTotal',
  party: 'approvals.engage.about.party',
  partyEmail: 'approvals.engage.about.partyEmail',
  post: 'approvals.engage.about.post',
  channels: 'approvals.engage.about.channels',
  launch: 'approvals.engage.about.launch',
  adAccount: 'approvals.engage.about.adAccount',
  launchState: 'approvals.engage.about.launchState',
  launchBudget: 'approvals.engage.about.launchBudget',
  launchEnds: 'approvals.engage.about.launchEnds',
  changeKind: 'approvals.engage.about.changeKind',
  changeState: 'approvals.engage.about.changeState',
  changeTo: 'approvals.engage.about.changeTo',
  assignee: 'approvals.engage.about.assignee',
  assigneeState: 'approvals.engage.about.assigneeState',
  campaign: 'approvals.engage.about.campaign',
  campaignSubject: 'approvals.engage.about.campaignSubject',
  campaignState: 'approvals.engage.about.campaignState',
  campaignRevision: 'approvals.engage.about.campaignRevision',
  campaignAudience: 'approvals.engage.about.campaignAudience',
  order: 'approvals.engage.about.order',
  carrier: 'approvals.engage.about.carrier',
  quotedFee: 'approvals.engage.about.quotedFee',
  shipmentRecipient: 'approvals.engage.about.shipmentRecipient',
  shipmentPhone: 'approvals.engage.about.shipmentPhone',
  shipmentAddress: 'approvals.engage.about.shipmentAddress',
  shipmentCod: 'approvals.engage.about.shipmentCod',
  shipmentWeight: 'approvals.engage.about.shipmentWeight',
  noticeType: 'approvals.engage.about.noticeType',
  znsConsent: 'approvals.engage.about.znsConsent',
  znsCost: 'approvals.engage.about.znsCost',
  whatsappNoticeType: 'approvals.engage.about.whatsappNoticeType',
  whatsappTemplate: 'approvals.engage.about.whatsappTemplate',
  whatsappTemplatePreview: 'approvals.engage.about.whatsappTemplatePreview',
  whatsappConsent: 'approvals.engage.about.whatsappConsent',
  whatsappPayment: 'approvals.engage.about.whatsappPayment',
  whatsappCost: 'approvals.engage.about.whatsappCost',
  campaignTopic: 'approvals.engage.about.campaignTopic',
  campaignAi: 'approvals.engage.about.campaignAi',
  sequenceName: 'approvals.engage.about.sequenceName',
  sequenceState: 'approvals.engage.about.sequenceState',
  sequenceStepCount: 'approvals.engage.about.sequenceStepCount',
  citationState: 'approvals.engage.about.citationState',
  targetComment: 'approvals.engage.about.targetComment',
  threadLinkState: 'approvals.engage.about.threadLinkState',
  fillEvidence: 'approvals.engage.about.fillEvidence',
  zaloBroadcastText: 'approvals.engage.about.zaloBroadcastText',
  zaloBroadcastImage: 'approvals.engage.about.zaloBroadcastImage',
  zaloBroadcastButton: 'approvals.engage.about.zaloBroadcastButton',
  zaloBroadcastAudience: 'approvals.engage.about.zaloBroadcastAudience',
  zaloBroadcastCost: 'approvals.engage.about.zaloBroadcastCost',
  zaloBroadcastCap: 'approvals.engage.about.zaloBroadcastCap',
  zaloBroadcastCooldown: 'approvals.engage.about.zaloBroadcastCooldown',
  packPosts: 'approvals.engage.about.packPosts',
  packNotes: 'approvals.engage.about.packNotes',
  packIdeas: 'approvals.engage.about.packIdeas',
  shareInfoTitle: 'approvals.engage.about.shareInfoTitle',
  shareInfoSubtitle: 'approvals.engage.about.shareInfoSubtitle',
  suppressionDetector: 'approvals.engage.about.suppressionDetector',
  itemFiguresCheck: 'approvals.engage.about.itemFiguresCheck',
  orderItems: 'approvals.engage.about.orderItems',
  orderTotal: 'approvals.engage.about.orderTotal',
  customFieldTarget: 'approvals.engage.about.customFieldTarget',
  customFieldUpdates: 'approvals.engage.about.customFieldUpdates',
  paymentStatus: 'approvals.engage.about.paymentStatus',
  paymentCode: 'approvals.engage.about.paymentCode',
  retainerTitle: 'approvals.engage.about.retainerTitle',
  retainerCadence: 'approvals.engage.about.retainerCadence',
  renewalDate: 'approvals.engage.about.renewalDate',
  renewalDeal: 'approvals.engage.about.renewalDeal',
  renewalLines: 'approvals.engage.about.renewalLines',
  renewalCheckin: 'approvals.engage.about.renewalCheckin',
  servicePack: 'approvals.engage.about.servicePack',
  servicePackRemaining: 'approvals.engage.about.servicePackRemaining',
  servicePackExpiresAt: 'approvals.engage.about.servicePackExpiresAt',
  groupSession: 'approvals.engage.about.groupSession',
  groupSessionStartsAt: 'approvals.engage.about.groupSessionStartsAt',
  groupSessionCapacity: 'approvals.engage.about.groupSessionCapacity',
  giftCard: 'approvals.engage.about.giftCard',
  giftCardBalance: 'approvals.engage.about.giftCardBalance',
  giftCardExpiresAt: 'approvals.engage.about.giftCardExpiresAt',
  affiliatePartner: 'approvals.engage.about.affiliatePartner',
  statementMonth: 'approvals.engage.about.statementMonth',
  lifecycleKind: 'approvals.engage.about.lifecycleKind',
  dueOn: 'approvals.engage.about.dueOn',
  product: 'approvals.engage.about.product',
  promoCode: 'approvals.engage.about.promoCode',
  checkoutPath: 'approvals.engage.about.checkoutPath',
  restockItem: 'approvals.engage.about.restockItem',
  restockPage: 'approvals.engage.about.restockPage',
  restockWaitlistStatus: 'approvals.engage.about.restockWaitlistStatus',
};

const FIELD_I18N_MAP: Readonly<Record<string, MessageKey>> = {
  body: 'approvals.engage.field.body',
  message: 'approvals.engage.field.message',
  subject: 'approvals.engage.field.subject',
  title: 'approvals.engage.field.title',
  note: 'approvals.engage.field.note',
  reason: 'approvals.engage.field.reason',
  to: 'approvals.engage.field.to',
  via: 'approvals.engage.field.via',
  startsAt: 'approvals.engage.field.startsAt',
  at: 'approvals.engage.field.at',
  sendAt: 'approvals.engage.field.sendAt',
  due: 'approvals.engage.field.due',
  dailyBudget: 'approvals.engage.field.dailyBudget',
  endOn: 'approvals.engage.field.endOn',
  lines: 'approvals.engage.field.lines',
  buyerName: 'approvals.engage.field.buyerName',
  buyerPhone: 'approvals.engage.field.buyerPhone',
  buyerAddress: 'approvals.engage.field.buyerAddress',
  buyerEmail: 'approvals.engage.field.buyerEmail',
  recipientName: 'approvals.engage.field.recipientName',
  recipientPhone: 'approvals.engage.field.recipientPhone',
  recipientAddress: 'approvals.engage.field.recipientAddress',
  quotedFeeVnd: 'approvals.engage.field.quotedFeeVnd',
  codAmountVnd: 'approvals.engage.field.codAmountVnd',
  expectedNetPayableVnd: 'approvals.engage.field.expectedNetPayableVnd',
  statementMonth: 'approvals.engage.field.statementMonth',
  email: 'approvals.engage.field.email',
  phone: 'approvals.engage.field.phone',
  quantity: 'approvals.engage.field.quantity',
  deliveredOn: 'approvals.engage.field.deliveredOn',
  acceptedOn: 'approvals.engage.field.acceptedOn',
  acceptedVia: 'approvals.engage.field.acceptedVia',
  currency: 'approvals.engage.field.currency',
  orderDate: 'approvals.engage.field.orderDate',
  name: 'approvals.engage.field.name',
  description: 'approvals.engage.field.description',
  durationMin: 'approvals.engage.field.durationMin',
  slug: 'approvals.engage.field.slug',
  checkoutSlug: 'approvals.engage.field.checkoutSlug',
  dueOn: 'approvals.engage.field.dueOn',
  kind: 'approvals.engage.field.kind',
  cadence: 'approvals.engage.field.cadence',
  renewalDate: 'approvals.engage.field.renewalDate',
  validUntil: 'approvals.engage.field.validUntil',
  createQuote: 'approvals.engage.field.createQuote',
  checkinDraft: 'approvals.engage.field.checkinDraft',
  hidden: 'approvals.engage.field.hidden',
};

const STATE_I18N_MAP: Readonly<Record<string, MessageKey>> = {
  draft: 'approvals.engage.value.stateDraft',
  sent: 'approvals.engage.value.stateSent',
  active: 'approvals.engage.value.stateActive',
  paused: 'approvals.engage.value.statePaused',
  waiting: 'approvals.engage.value.stateWaiting',
  notified: 'approvals.engage.value.stateNotified',
  cancelled: 'approvals.engage.value.stateCancelled',
  scheduled: 'approvals.engage.value.stateScheduled',
  pending_approval: 'approvals.engage.value.statePendingApproval',
  accepted: 'approvals.engage.value.stateAccepted',
  declined: 'approvals.engage.value.stateDeclined',
  stopped: 'approvals.engage.value.stateStopped',
  live: 'approvals.engage.value.stateLive',
  failed: 'approvals.engage.value.stateFailed',
  archived: 'approvals.engage.value.stateArchived',
};

const CITATION_I18N_MAP: Readonly<Record<string, MessageKey>> = {
  ok: 'approvals.engage.value.citationOk',
  missing: 'approvals.engage.value.citationMissing',
  wrong_thread: 'approvals.engage.value.citationWrongThread',
  not_customer: 'approvals.engage.value.citationNotCustomer',
  before_send: 'approvals.engage.value.citationBeforeSend',
  linked_by_app: 'approvals.engage.value.citationLinkedByApp',
};

const ABOUT_MONEY_LABELS = new Set([
  'quoteTotal',
  'orderTotal',
  'quotedFee',
  'launchBudget',
  'changeTo',
  'shipmentCod',
  'zaloBroadcastCost',
  'zaloBroadcastCap',
  'whatsappCost',
  'giftCardBalance',
]);

const ABOUT_TIME_LABELS = new Set([
  'bookingTime',
  'zaloBroadcastCooldown',
  'groupSessionStartsAt',
  'servicePackExpiresAt',
  'giftCardExpiresAt',
  'renewalDate',
  'dueOn',
]);

const DONG_FIELDS = new Set(['quotedFeeVnd', 'codAmountVnd', 'expectedNetPayableVnd']);
const BOOLEAN_FIELDS = new Set(['hidden', 'queue', 'stopOnReply', 'stopOnUnsubscribe', 'utmEnabled', 'createQuote']);
const TIME_FIELDS = new Set(['startsAt', 'at', 'slotAt', 'due', 'sendAt']);
const DATE_FIELDS = new Set(['deliveredOn', 'acceptedOn', 'orderDate', 'endOn', 'dueOn', 'renewalDate', 'validUntil']);
const OPAQUE_ID_FIELDS = new Set(['draftId', 'savedReplyId', 'idempotencyKey']);

const HIDDEN_ABOUT_LABELS = new Set([
  'recipientMismatch',
  'requiresDiscountApproval',
  'conversationMoved',
  'contactEmailTrust',
  'contactPhoneTrust',
  'stockPromiseFlag',
  'orderStockLinks',
]);

const ID_FIELD_ABOUT: Readonly<Record<string, readonly string[]>> = {
  conversationId: ['contact', 'channel', 'customerMessage'],
  messageId: ['contact', 'channel', 'customerMessage', 'targetComment', 'citationState'],
  citedMessageId: ['customerMessage', 'citationState'],
  quoteId: ['quote', 'quoteStatus'],
  bookingId: ['guest', 'eventType', 'bookingTime'],
  partyId: ['party', 'contact', 'guest'],
  topicId: ['campaignTopic'],
  eventTypeId: ['eventType'],
  postId: ['post'],
  launchId: ['launch'],
  changeId: ['changeKind'],
  orderId: ['order'],
  assigneePositionId: ['assignee'],
  broadcastId: ['zaloBroadcastText', 'zaloBroadcastCost'],
  campaignId: ['campaign'],
  entityId: ['party', 'customFieldTarget'],
  id: ['campaign', 'sequenceName'],
  retainerId: ['retainerTitle'],
  cycleId: ['retainerTitle', 'renewalDate'],
  renewalDealId: ['renewalDeal'],
  packId: ['servicePack'],
  registrationId: ['guest', 'groupSession'],
  giftCardId: ['giftCard'],
  affiliatePartnerId: ['affiliatePartner'],
  waitlistId: ['restockItem'],
  quotePresetId: ['product'],
  sourceOrderId: ['order'],
  promoCodeId: ['promoCode'],
};

type OrderStockLinkEntry =
  | { line: number; status: 'ok'; code: string; name: string; unit: string }
  | { line: number; status: 'unit_mismatch'; code: string; name: string; unit: string; lineUnit: string }
  | { line: number; status: 'invalid' };

function parseOrderStockLinks(raw: string | undefined): Map<number, OrderStockLinkEntry> {
  const out = new Map<number, OrderStockLinkEntry>();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return out;
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) continue;
      const row = entry as Record<string, unknown>;
      if (typeof row.line !== 'number' || !Number.isInteger(row.line) || row.line < 1) continue;
      if (
        row.status === 'ok' &&
        typeof row.code === 'string' &&
        typeof row.name === 'string' &&
        typeof row.unit === 'string'
      ) {
        out.set(row.line, { line: row.line, status: 'ok', code: row.code, name: row.name, unit: row.unit });
      } else if (
        row.status === 'unit_mismatch' &&
        typeof row.code === 'string' &&
        typeof row.name === 'string' &&
        typeof row.unit === 'string' &&
        typeof row.lineUnit === 'string'
      ) {
        out.set(row.line, {
          line: row.line,
          status: 'unit_mismatch',
          code: row.code,
          name: row.name,
          unit: row.unit,
          lineUnit: row.lineUnit,
        });
      } else if (row.status === 'invalid') {
        out.set(row.line, { line: row.line, status: 'invalid' });
      }
    }
  } catch {
    return out;
  }
  return out;
}

function isUuidList(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string' && UUID_RE.test(item));
  } catch {
    return false;
  }
}

function parseScheduleTimes(value: string): string[] | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) return null;
      const at = (entry as { at?: unknown }).at;
      if (typeof at !== 'string') return null;
      out.push(at);
    }
    return out;
  } catch {
    return null;
  }
}

function humanizeKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._-]+/g, ' ')
    .trim();
  if (!spaced) return key;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Translates an Engage proposal kind (e.g. `crm.service_pack_renewal_send`) into a readable Vietnamese or English label.
 */
export function formatEngageKindLabel(kind: string, t: Translate): string {
  const messageKey = KIND_I18N_MAP[kind];
  return messageKey ? t(messageKey) : humanizeKey(kind);
}

function hasEngageOrderStockLinkIssue(detail: InboxDetail | null): boolean {
  if (!detail?.engage || detail.kind !== 'crm.sales_order_create_direct' || detail.status !== 'pending') {
    return false;
  }
  const orderStockLinks = parseOrderStockLinks(
    detail.engage.about.find((a) => a.label === 'orderStockLinks')?.value,
  );
  for (const link of orderStockLinks.values()) {
    if (link.status !== 'ok') {
      return true;
    }
  }
  const linesRaw = detail.engage.fields.find((f) => f.key === 'lines')?.value;
  if (!linesRaw) return false;
  try {
    const parsed: unknown = JSON.parse(linesRaw);
    if (!Array.isArray(parsed)) return false;
    for (let i = 0; i < parsed.length; i += 1) {
      const row = parsed[i];
      if (typeof row === 'object' && row !== null) {
        const stockId = (row as Record<string, unknown>).stockItemId;
        if (typeof stockId === 'string' && stockId.trim() !== '') {
          const link = orderStockLinks.get(i + 1);
          if (!link || link.status !== 'ok') {
            return true;
          }
        }
      }
    }
  } catch {
    // Ignore malformed JSON.
  }
  return false;
}

/**
 * Returns true when a pending Engage proposal carries a deterministic safety red flag
 * (`conversationMoved`, ungrounded/mismatched `itemFiguresCheck`, `stockPromiseFlag`,
 * or an invalid/mismatched `orderStockLinks` reference) that blocks one-tap mobile approval.
 */
export function isEngageBlockingWarning(detail: InboxDetail | null): boolean {
  if (!detail?.engage || detail.status !== 'pending') return false;
  if (hasEngageOrderStockLinkIssue(detail)) return true;
  return detail.engage.about.some(
    (entry) =>
      entry.label === 'conversationMoved' ||
      entry.label === 'stockPromiseFlag' ||
      (entry.label === 'itemFiguresCheck' &&
        (entry.value.startsWith('mismatch:') || entry.value === 'missing_source')),
  );
}

function formatAboutValue(
  entry: { label: string; value: string },
  locale: Locale,
  t: Translate,
): string {
  if (ABOUT_MONEY_LABELS.has(entry.label)) {
    const match = ABOUT_AMOUNT_RE.exec(entry.value.trim());
    if (match?.[1]) {
      const formatted = formatMoney(match[1], match[2] ?? 'VND', locale);
      return match[3] ? `${formatted} ${match[3]}` : formatted;
    }
  }
  if (ABOUT_TIME_LABELS.has(entry.label)) {
    if (ISO_INSTANT_RE.test(entry.value)) {
      return formatDateTimeShort(entry.value, locale);
    }
    if (YMD_RE.test(entry.value)) {
      return formatDateShort(entry.value, locale);
    }
  }
  if (entry.label === 'citationState') {
    const key = CITATION_I18N_MAP[entry.value];
    if (key) return t(key);
  }
  if (entry.label === 'znsConsent' || entry.label === 'whatsappConsent') {
    if (entry.value.startsWith('proven:')) {
      return t('approvals.engage.value.consentProven', {
        phone: entry.value.slice('proven:'.length),
      });
    }
    if (entry.value === 'unproven') return t('approvals.engage.value.consentUnproven');
    if (entry.value === 'revoked') return t('approvals.engage.value.consentRevoked');
    if (entry.value === 'invalid_phone') return t('approvals.engage.value.consentInvalidPhone');
  }
  if (entry.label === 'lifecycleKind') {
    if (entry.value === 'birthday') return t('approvals.engage.value.lifecycleBirthday');
    if (entry.value === 'consumable_reorder') return t('approvals.engage.value.lifecycleReorder');
  }
  if (entry.label === 'retainerCadence') {
    if (entry.value === 'monthly') return t('approvals.engage.value.cadenceMonthly');
    if (entry.value === 'quarterly') return t('approvals.engage.value.cadenceQuarterly');
    if (entry.value === 'annual') return t('approvals.engage.value.cadenceAnnual');
  }
  if (entry.label === 'campaignAi' && entry.value === 'yes') {
    return t('approvals.engage.value.yes');
  }
  if (entry.label === 'itemFiguresCheck') {
    if (entry.value.startsWith('verified:')) {
      const rest = entry.value.slice('verified:'.length);
      const sep = rest.indexOf(':');
      const countText = sep === -1 ? rest : rest.slice(0, sep);
      const count = Number(countText);
      if (Number.isInteger(count) && count > 0) {
        return t('approvals.engage.value.itemFiguresVerified', { count: String(count) });
      }
      return t('approvals.engage.value.itemFiguresNoFigures');
    }
    if (entry.value.startsWith('no_figures:')) {
      return t('approvals.engage.value.itemFiguresNoFigures');
    }
  }
  if (
    entry.label === 'quoteStatus' ||
    entry.label === 'launchState' ||
    entry.label === 'changeState' ||
    entry.label === 'campaignState' ||
    entry.label === 'sequenceState' ||
    entry.label === 'restockWaitlistStatus'
  ) {
    const stateKey = STATE_I18N_MAP[entry.value];
    if (stateKey) return t(stateKey);
  }
  return entry.value;
}

function formatLinesField(
  raw: string,
  kind: string,
  orderCurrency: string,
  stockLinks: Map<number, OrderStockLinkEntry>,
  locale: Locale,
  t: Translate,
): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((entry, idx) => {
        if (typeof entry !== 'object' || entry === null) return String(entry);
        const row = entry as Record<string, unknown>;
        const desc = typeof row.description === 'string' ? row.description : '';
        if (row.kind === 'text') return `- ${desc}`;
        const qty = typeof row.quantity === 'string' ? row.quantity : '';
        const unit = typeof row.unit === 'string' && row.unit.trim() !== '' ? ` ${row.unit.trim()}` : '';
        const priceRaw = typeof row.unitPrice === 'string' ? row.unitPrice : '';
        const price = DECIMAL_RE.test(priceRaw) ? formatMoney(priceRaw, orderCurrency, locale) : priceRaw;
        const discount =
          typeof row.discountPercent === 'string' &&
          row.discountPercent.trim() !== '' &&
          !/^0+(?:\.0+)?$/.test(row.discountPercent.trim())
            ? ` (-${row.discountPercent.trim()}%)`
            : '';
        const vat = typeof row.vatRate === 'string' && row.vatRate.trim() !== '' ? ` | ${row.vatRate.trim()}` : '';
        let warrantyMonths: string | null = null;
        if (
          typeof row.warrantyMonths === 'number' &&
          Number.isInteger(row.warrantyMonths) &&
          row.warrantyMonths > 0
        ) {
          warrantyMonths = String(row.warrantyMonths);
        } else if (
          typeof row.warrantyMonths === 'string' &&
          /^[1-9]\d*$/.test(row.warrantyMonths.trim())
        ) {
          warrantyMonths = row.warrantyMonths.trim();
        }
        const warranty = warrantyMonths
          ? ` | ${t('approvals.engage.field.warrantyMonths', { months: warrantyMonths })}`
          : '';
        let stock = '';
        if (
          kind === 'crm.sales_order_create_direct' &&
          typeof row.stockItemId === 'string' &&
          row.stockItemId.trim() !== ''
        ) {
          const resolved = stockLinks.get(idx + 1);
          if (resolved?.status === 'ok') {
            stock = ` [${resolved.code}]`;
          } else if (resolved?.status === 'unit_mismatch') {
            stock = ` [${resolved.code}: ${resolved.unit} != ${resolved.lineUnit}]`;
          } else {
            stock = ' [?]';
          }
        }
        const head = qty ? `${qty}${unit} x ${desc}` : desc;
        return `- ${head}${price ? ` | ${price}` : ''}${discount}${vat}${warranty}${stock}`;
      })
      .join('\n');
  } catch {
    return null;
  }
}

/**
 * Builds the localized, human-readable Engage proposal view for all Wave A-I Dy & Uy proposal kinds.
 */
export function buildEngageProposalCardView(
  detail: InboxDetail | null,
  options: { locale: Locale; t: Translate },
): EngageProposalCardView | null {
  if (!detail?.engage) return null;
  const { locale, t } = options;
  const { engage, kind, status } = detail;

  const aboutLabels: ReadonlySet<string> = new Set(engage.about.map((a) => a.label));
  const budgetCurrency =
    ABOUT_AMOUNT_RE.exec(engage.about.find((a) => a.label === 'launchBudget')?.value ?? '')?.[2] ?? 'VND';
  const orderCurrency =
    ABOUT_AMOUNT_RE.exec(engage.about.find((a) => a.label === 'orderTotal')?.value ?? '')?.[2] ??
    engage.fields.find((f) => f.key === 'currency')?.value ??
    'VND';
  const orderStockLinks = parseOrderStockLinks(
    engage.about.find((a) => a.label === 'orderStockLinks')?.value,
  );

  const warnings: EngageCardWarning[] = [];

  if (engage.about.some((a) => a.label === 'contactEmailTrust' && a.value === 'unverified')) {
    warnings.push({
      id: 'unverified-email',
      severity: 'warn',
      text: `${t('approvals.engage.warnPrefix')}: ${t('approvals.engage.warn.unverifiedEmail')}`,
    });
  }
  if (engage.about.some((a) => a.label === 'contactPhoneTrust' && a.value === 'unverified')) {
    warnings.push({
      id: 'unverified-phone',
      severity: 'warn',
      text: `${t('approvals.engage.warnPrefix')}: ${t('approvals.engage.warn.unverifiedPhone')}`,
    });
  }
  if (aboutLabels.has('recipientMismatch')) {
    warnings.push({
      id: 'recipient-mismatch',
      severity: 'warn',
      text: `${t('approvals.engage.warnPrefix')}: ${t('approvals.engage.warn.recipientMismatch')}`,
    });
  }
  const discountAbove = engage.about.find((a) => a.label === 'requiresDiscountApproval')?.value;
  if (discountAbove !== undefined) {
    warnings.push({
      id: 'discount-above',
      severity: 'warn',
      text: `${t('approvals.engage.warnPrefix')}: ${t('approvals.engage.warn.discountAbove', { value: discountAbove })}`,
    });
  }

  const hasOrderStockLinkIssue = hasEngageOrderStockLinkIssue(detail);
  if (hasOrderStockLinkIssue) {
    warnings.push({
      id: 'stock-link-issue',
      severity: 'danger',
      text: `${t('approvals.engage.redFlagPrefix')}: ${t('approvals.engage.warn.stockLinkIssue')}`,
    });
  }

  const moved = status === 'pending' && aboutLabels.has('conversationMoved');
  if (moved) {
    warnings.push({
      id: 'conversation-moved',
      severity: 'danger',
      text: `${t('approvals.engage.redFlagPrefix')}: ${t('approvals.engage.warn.conversationMoved')}`,
    });
  }

  const itemCheckEntry = engage.about.find((a) => a.label === 'itemFiguresCheck');
  if (status === 'pending' && itemCheckEntry) {
    if (itemCheckEntry.value.startsWith('mismatch:')) {
      const tokens = itemCheckEntry.value.slice('mismatch:'.length).trim();
      warnings.push({
        id: 'item-figures-mismatch',
        severity: 'danger',
        text: `${t('approvals.engage.redFlagPrefix')}: ${t('approvals.engage.warn.itemFiguresMismatch', { tokens })}`,
      });
    } else if (itemCheckEntry.value === 'missing_source') {
      warnings.push({
        id: 'item-figures-missing',
        severity: 'danger',
        text: `${t('approvals.engage.redFlagPrefix')}: ${t('approvals.engage.warn.itemFiguresMissingSource')}`,
      });
    }
  }

  const stockPromisePhrase = engage.about.find((a) => a.label === 'stockPromiseFlag')?.value ?? null;
  if (status === 'pending' && stockPromisePhrase !== null) {
    warnings.push({
      id: 'stock-promise',
      severity: 'danger',
      text: `${t('approvals.engage.redFlagPrefix')}: ${t('approvals.engage.warn.stockPromise', { phrase: stockPromisePhrase })}`,
    });
  }

  if (kind === 'kernel.conversation_follow_up') {
    warnings.push({
      id: 'follow-up-visible',
      severity: 'warn',
      text: t('approvals.engage.warn.followUpVisible'),
    });
  }
  if (kind === 'crm.sales_order_deliver' && !engage.fields.some((f) => f.key === 'quantity')) {
    warnings.push({
      id: 'deliver-full-remaining',
      severity: 'warn',
      text: t('approvals.engage.warn.deliverFullRemaining'),
    });
  }

  const aboutRows: EngageCardRow[] = [];
  for (const entry of engage.about) {
    if (HIDDEN_ABOUT_LABELS.has(entry.label)) continue;
    if (
      entry.label === 'itemFiguresCheck' &&
      (entry.value.startsWith('mismatch:') || entry.value === 'missing_source')
    ) {
      continue;
    }
    const labelKey = ABOUT_I18N_MAP[entry.label];
    aboutRows.push({
      key: entry.label,
      label: labelKey ? t(labelKey) : humanizeKey(entry.label),
      value: formatAboutValue(entry, locale, t),
    });
  }

  const renewalCheckinValue = engage.about.find((a) => a.label === 'renewalCheckin')?.value;
  const fieldRows: EngageCardRow[] = [];
  for (const field of engage.fields) {
    if (field.key === 'detector' && aboutLabels.has('suppressionDetector')) continue;
    if (
      kind === 'crm.retainer_renewal' &&
      ((field.key === 'cadence' && aboutLabels.has('retainerCadence')) ||
        (field.key === 'renewalDate' && aboutLabels.has('renewalDate')) ||
        (field.key === 'checkinDraft' &&
          renewalCheckinValue !== undefined &&
          renewalCheckinValue === field.value))
    ) {
      continue;
    }
    if (field.key === 'values' && kind === 'crm.custom_field_fill' && aboutLabels.has('customFieldUpdates')) {
      continue;
    }
    if (field.key === 'citedItemIds' && isUuidList(field.value)) continue;
    if (OPAQUE_ID_FIELDS.has(field.key) && UUID_RE.test(field.value)) continue;
    const namedAbout = ID_FIELD_ABOUT[field.key];
    if (namedAbout && namedAbout.some((lbl) => aboutLabels.has(lbl)) && UUID_RE.test(field.value)) {
      continue;
    }

    let value = field.value;
    if (field.key === 'lines' && (kind === 'crm.sales_order_create_direct' || kind === 'crm.retainer_renewal')) {
      value = formatLinesField(field.value, kind, orderCurrency, orderStockLinks, locale, t) ?? field.value;
    } else if (DONG_FIELDS.has(field.key) && DECIMAL_RE.test(field.value)) {
      value = formatMoney(field.value, 'VND', locale);
    } else if (field.key === 'dailyBudget' && DECIMAL_RE.test(field.value)) {
      value = formatMoney(field.value, budgetCurrency, locale);
    } else if (TIME_FIELDS.has(field.key) && ISO_INSTANT_RE.test(field.value)) {
      value = formatDateTimeShort(field.value, locale);
    } else if (DATE_FIELDS.has(field.key) && YMD_RE.test(field.value)) {
      value = formatDateShort(field.value, locale);
    } else if (field.key === 'variantIds' && aboutLabels.has('channels') && isUuidList(field.value)) {
      const count = (JSON.parse(field.value) as unknown[]).length;
      value = t('approvals.engage.field.variantCount', { count: String(count) });
    } else if (field.key === 'shipmentId' && UUID_RE.test(field.value)) {
      value = t('approvals.engage.field.shipmentReused');
    } else if (field.key === 'times') {
      const list = parseScheduleTimes(field.value);
      if (list) {
        value = list.map((at) => (ISO_INSTANT_RE.test(at) ? formatDateTimeShort(at, locale) : at)).join('\n');
      }
    } else if (BOOLEAN_FIELDS.has(field.key) && (field.value === 'true' || field.value === 'false')) {
      if (field.key === 'hidden') {
        value = t(
          field.value === 'true'
            ? 'approvals.engage.value.hiddenTrue'
            : 'approvals.engage.value.hiddenFalse',
        );
      } else {
        value = t(field.value === 'true' ? 'approvals.engage.value.yes' : 'approvals.engage.value.no');
      }
    } else if (field.key === 'cadence') {
      if (field.value === 'monthly') value = t('approvals.engage.value.cadenceMonthly');
      else if (field.value === 'quarterly') value = t('approvals.engage.value.cadenceQuarterly');
      else if (field.value === 'annual') value = t('approvals.engage.value.cadenceAnnual');
    } else if (field.key === 'kind') {
      if (field.value === 'birthday') value = t('approvals.engage.value.lifecycleBirthday');
      else if (field.value === 'consumable_reorder') value = t('approvals.engage.value.lifecycleReorder');
    }

    const labelKey = FIELD_I18N_MAP[field.key];
    fieldRows.push({
      key: field.key,
      label: labelKey ? t(labelKey) : humanizeKey(field.key),
      value,
      long: field.long || field.key === 'lines' || field.key === 'checkinDraft',
    });
  }

  const isRuleGenerated =
    (kind === 'email.reply_suppress' &&
      !engage.about.some((a) => a.label === 'suppressionDetector' && a.value === 'ai')) ||
    (kind === 'crm.retainer_renewal' &&
      !engage.fields.some((f) => f.key === 'aiOrigin' && f.value === 'ai'));

  const statusNotice =
    status === 'pending'
      ? t('approvals.engage.statusPending')
      : status === 'executed'
        ? t('approvals.engage.statusExecuted')
        : status === 'rejected'
          ? t('approvals.engage.statusRejected')
          : status === 'expired'
            ? t('approvals.engage.statusSuperseded')
            : t('approvals.engage.statusClosed');

  return {
    kindLabel: formatEngageKindLabel(kind, t),
    noticeText: isRuleGenerated ? t('approvals.engage.ruleNotice') : t('approvals.engage.taintedNotice'),
    aboutRows,
    fieldRows,
    warnings,
    blocksApprove: isEngageBlockingWarning(detail),
    statusNotice,
  };
}
