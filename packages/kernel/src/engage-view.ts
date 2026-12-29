// SPDX-License-Identifier: AGPL-3.0-only
// What the Inbox card of an AI coworker's Engage proposal shows (E4 #3863): the fields of the stored payload as plain text, never as markup. The payload is what an outside AI app sent (tainted), and the approval
// sends exactly what was stored, so the card shows exactly that: a control character, a bidirectional embedding, override or isolate or a zero-width mark is NOT dropped (the customer would then read something
// other than what the approver read) but written out as a visible marker, <U+202E>. Each value is cut to a bounded length.
import { sql, type Transaction } from 'kysely';
import {
  CURRENCY_MINOR_UNITS,
  DIRECT_ORDER_PROPOSAL_LINES_MAX,
  ORDER_ZNS_NOTICE_TYPES,
  QUOTE_DEFAULT_VAT,
  WHATSAPP_TEMPLATE_NOTICE_TYPES,
  ZALO_BROADCAST_MAX_RECIPIENTS,
  isEngageCardKind,
  markHiddenText,
  resolveBookingTypeCreateInput,
  shippingCarrierLabel,
  viettelPostProvinceNameById,
  type BookingTypeCreateProposal,
  type EngageProposalView,
  type OrderZnsNoticeType,
  type QuoteDiscountApproval,
  type WhatsAppTemplateNoticeType,
} from '@ludy/kernel-contract';
import type { Database } from '@ludy/db';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { computeLineTotals, money, normalizeVatRate, sumLineTotals } from '@ludy/l10n-vn';
import { canonicalPhoneKey, conversationShowsContact } from './parties.ts';
import { resolvePartyWhatsAppConsents } from './whatsapp-consent.ts';
import { resolvePartyZnsConsents } from './zns-consent.ts';
import { evaluateReplyItemGrounding } from './reply-item-check.ts';
import { zaloShareInfoSettingOf } from './zalo-share-info.ts';

const MAX_FIELDS = 40;
const VALUE_MAX = 8000;
const LONG_FROM = 80;
// What the card writes out as a visible marker is the one class of the contract (markHiddenText in packages/kernel-contract/src/invisible-chars.ts): controls other than a newline and a tab, the soft hyphen, the Arabic letter
// mark, the Hangul fillers, the direction marks, embeddings, overrides and isolates, the zero-width and invisible marks, the braille blank, line and paragraph separators, annotation marks and tag characters; the same
// set the database's title filter (20270119150000) refuses and the screens use for an AI-written task title (#4423).
const textOf = (value: unknown): string => {
  const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return markHiddenText(raw.slice(0, VALUE_MAX)).slice(0, VALUE_MAX);
};

export function engageViewOf(
  kind: string,
  command: string,
  payload: unknown,
  about: EngageProposalView['about'] = [],
  extraFields: EngageProposalView['fields'] = [],
): EngageProposalView | null {
  if (!isEngageCardKind(kind) || typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const fields = Object.entries(payload as Record<string, unknown>)
    .filter(([key]) => /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(key))
    .slice(0, MAX_FIELDS)
    .map(([key, value]) => {
      const text = textOf(value);
      return { key, value: text, long: text.length > LONG_FROM || text.includes('\n') };
    });
  if (extraFields.length > 0) {
    const existingKeys = new Set(fields.map((f) => f.key));
    for (const extra of extraFields) {
      if (fields.length >= MAX_FIELDS) break;
      if (existingKeys.has(extra.key) || !/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(extra.key)) continue;
      const text = textOf(extra.value);
      fields.push({ key: extra.key, value: text, long: text.length > LONG_FROM || text.includes('\n') });
      existingKeys.add(extra.key);
    }
  }
  return { command, fields, about };
}

// Server-resolved display fields that are not stored in the proposal payload itself (for example,
// the org's book currency on finance.einvoice_draft.create_approved so Global orgs see their actual
// book currency instead of defaulting to VND).
export async function engageExtraFieldsOf(
  trx: Transaction<Database>,
  orgId: string,
  command: string,
  payload: unknown,
): Promise<EngageProposalView['fields']> {
  if (command !== 'finance.einvoice_draft.create_approved') return [];
  if (typeof payload === 'object' && payload !== null && !Array.isArray(payload) && 'currency' in payload) {
    return [];
  }
  const tenantRow = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack', 'base_currency'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  const bookCurrency =
    tenantRow?.localization_pack && tenantRow.localization_pack !== 'vn' && tenantRow.base_currency
      ? tenantRow.base_currency.toUpperCase()
      : 'VND';
  return [{ key: 'currency', value: textOf(bookCurrency), long: false }];
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

type About = EngageProposalView['about'];
const idOf = (value: unknown): string | null => (isId(value) ? value.toLowerCase() : null);
const MAX_VARIANT_IDS = 20;
const CHANNELS_MAX = 6;
// A value missing in the database is left out of the card, never shown as an empty line.
const push = (out: About, label: About[number]['label'], value: string | null | undefined, max = 200): void => {
  if (value !== null && value !== undefined && value !== '') out.push({ label, value: textOf(value).slice(0, max) });
};
// An instant as an ISO string in UTC: the card writes it in the reader's own clock beside it.
const ISO_UTC = `YYYY-MM-DD"T"HH24:MI:SS"Z"`;

// Who and what an ask is about, from the records themselves, so an approver reads names, times, numbers and states and not ids. Read as the approver (an owner or an admin, who reads every record the ask
// names); text is shown as the card shows any text (marked, bounded). An id the database does not know, or a command with nothing to show, leaves the list empty; it never throws.
export async function engageAboutOf(
  trx: Transaction<Database>,
  orgId: string,
  command: string,
  payload: unknown,
  query?: QueryContext['query'],
  proposalStatus: string = 'pending',
): Promise<About> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return [];
  const p = payload as Record<string, unknown>;
  switch (command) {
    case 'kernel.conversation.reply_approved':
    case 'kernel.conversation.reply_privately_approved':
    case 'kernel.conversation.hide_approved':
      return conversationAbout(trx, orgId, p, command, query, proposalStatus);
    case 'kernel.conversation.follow_up_approved':
      return followUpAbout(trx, orgId, p);
    case 'kernel.conversation.request_info_approved':
      return requestInfoAbout(trx, orgId, p);
    case 'kernel.party.fill_contact_approved':
      return partyFillContactAbout(trx, orgId, p);
    case 'kernel.zalo.broadcast_send_approved':
      return zaloBroadcastAbout(trx, orgId, p);
    case 'crm.event_type.create_approved':
      return bookingTypeCreateAbout(trx, orgId, p);
    case 'crm.booking.create_approved':
      return bookingCreateAbout(trx, orgId, p);
    case 'crm.booking.move_approved':
    case 'crm.booking.cancel_approved':
    case 'crm.booking.rebook_invite_approved':
    case 'crm.booking.send_deposit_reminder_approved':
    case 'crm.booking.zns_remind_approved':
      return bookingAbout(trx, orgId, p, command);
    case 'crm.quote.send_approved':
      return quoteAbout(trx, orgId, p, query);
    case 'crm.quote.accept_approved':
      return quoteAcceptAbout(trx, orgId, p);
    case 'crm.sales_order.create_direct_approved':
      return salesOrderCreateDirectAbout(trx, orgId, p, query);
    case 'crm.order.shipment_create_approved':
      return orderShipmentAbout(trx, orgId, p);
    case 'crm.order.zns_notify_approved':
      return orderZnsNotifyAbout(trx, orgId, p);
    case 'crm.whatsapp.template_send_approved':
      return whatsappTemplateSendAbout(trx, orgId, p, query);
    case 'crm.sales_order.deliver_approved':
    case 'crm.sales_order.cancel_approved':
    case 'crm.sales_order.confirm_approved':
      return salesOrderAbout(trx, orgId, p);
    case 'crm.sales_order.send_payment_link_approved':
      return salesOrderSendPaymentLinkAbout(trx, orgId, p);
    case 'crm.custom_field.fill_approved':
      return crmCustomFieldFillAbout(trx, orgId, p);
    case 'crm.retainer.renewal_approve':
      return crmRetainerRenewalAbout(trx, orgId, p);
    case 'crm.service_pack.send_renewal_approved':
      return crmServicePackRenewalAbout(trx, orgId, p);
    case 'crm.group_session.send_waitlist_offer_approved':
      return crmGroupSessionWaitlistOfferAbout(trx, orgId, p);
    case 'crm.gift_card.send_expiry_reminder_approved':
      return crmGiftCardExpiryReminderAbout(trx, orgId, p);
    case 'crm.affiliate.send_settlement_notice_approved':
      return crmAffiliateSettlementNoticeAbout(trx, orgId, p);
    case 'crm.lifecycle.send_reminder_approved':
      return crmLifecycleReminderAbout(trx, orgId, p);
    case 'crm.restock_waitlist.send_notice_approved':
      return crmRestockWaitlistNoticeAbout(trx, orgId, p);
    case 'social.post.submit_approved':
    case 'social.variant.schedule_approved':
      return postAbout(trx, orgId, p);
    case 'social.occasion.pack_apply_approved':
      return packApplyAbout(trx, orgId, p);
    case 'email.campaign.schedule_approved':
    case 'email.campaign.pause_approved':
      return campaignAbout(trx, orgId, p);
    case 'email.sequence.create_approved':
      return sequenceCreateAbout(trx, orgId, p);
    case 'email.sequence.pause_approved':
      return sequencePauseAbout(trx, orgId, p);
    case 'email.contact.invite_approved':
      return emailContactInviteAbout(trx, orgId, p);
    case 'email.reply.suppress_approved':
      return emailReplySuppressAbout(trx, orgId, p);
    case 'ads.launch.stop_approved':
    case 'ads.object.pause_approved':
    case 'ads.object.archive_approved':
    case 'ads.budget.lower_approved':
    case 'ads.schedule.shorten_approved':
      return launchAbout(trx, orgId, command, p);
    case 'ads.manage.cancel_approved':
      return changeAbout(trx, orgId, p);
    case 'ads.conversion.destination_action_approved':
      return conversionDestinationAbout(trx, orgId, p);
    case 'finance.einvoice_draft.create_approved':
      return financeEInvoiceDraftAbout(trx, orgId, p);
    case 'finance.payment_reminder.send_approved':
      return financePaymentReminderAbout(trx, orgId, p);
    case 'sign.envelope_draft.create_approved':
      return signEnvelopeDraftAbout(trx, orgId, p);
    default:
      return [];
  }
}

// The thread itself: the channel, the customer's name and what the customer last wrote (or, for hiding, the comment itself; for a private reply, the comment it answers). A reply carries the number of the last message the AI read
// (`lastSeenSeq`); the approval refuses it when the thread has moved on (CONVERSATION_MOVED), so the card says so beforehand (#8200).
async function conversationAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
  command = '',
  query?: QueryContext['query'],
  proposalStatus: string = 'pending',
): Promise<About> {
  const messageId = idOf(p.messageId);
  const conversationId = idOf(p.conversationId);
  if (!messageId && !conversationId) return [];
  const { rows } = await sql<{ channel: string | null; provider: string | null; contact: string | null; said: string | null; last_seq: string | null }>`
    SELECT cc.display_name AS channel, cc.provider AS provider, i.display_name AS contact, c.last_seq::text AS last_seq,
           CASE WHEN ${messageId}::uuid IS NOT NULL THEN m.body ELSE (
             SELECT lm.body FROM ludy_kernel.conversation_message lm
             WHERE lm.org_id = c.org_id AND lm.conversation_id = c.id AND lm.direction = 'in' AND lm.platform_removed_at IS NULL
             ORDER BY lm.seq DESC LIMIT 1) END AS said
    FROM ludy_kernel.conversation c
    LEFT JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.id = ${messageId}::uuid
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
    WHERE c.org_id = ${orgId}::uuid AND c.id = COALESCE(${conversationId}::uuid, m.conversation_id)
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  if (row.channel || row.provider) push(out, 'channel', [row.provider, row.channel].filter(Boolean).join(': '));
  push(out, 'contact', row.contact);
  // A private reply answers one comment: the comment itself, so the approver reads which one (a contact can have several threads).
  push(out, command === 'kernel.conversation.reply_privately_approved' ? 'targetComment' : 'customerMessage', row.said, 600);
  if (command === 'kernel.conversation.reply_approved' && typeof p.lastSeenSeq === 'number' && row.last_seq !== null && String(p.lastSeenSeq) !== row.last_seq) push(out, 'conversationMoved', 'yes');
  if (
    proposalStatus === 'pending' &&
    (command === 'kernel.conversation.reply_approved' || command === 'kernel.conversation.reply_privately_approved') &&
    typeof p.body === 'string'
  ) {
    const citedItemIds = Array.isArray(p.citedItemIds) ? p.citedItemIds.filter((v): v is string => isId(v)) : undefined;
    const savedReplyId = idOf(p.savedReplyId);
    const savedReplyBody = savedReplyId
      ? (await trx.selectFrom('ludy_kernel.saved_reply').select('body').where('org_id', '=', orgId).where('id', '=', savedReplyId).executeTakeFirst())?.body ?? null
      : null;
    const grounding = await evaluateReplyItemGrounding(p.body, citedItemIds, query, { savedReplyBody });
    if (grounding.checkStatus === 'verified') {
      const itemsSuffix = grounding.verifiedItems.length > 0 ? `:${grounding.verifiedItems.join(', ')}` : '';
      push(out, 'itemFiguresCheck', `verified:${grounding.matchedCount}${itemsSuffix}`);
    } else if (grounding.checkStatus === 'no_figures') {
      push(out, 'itemFiguresCheck', `no_figures:${grounding.verifiedItems.join(', ')}`);
    } else if (grounding.checkStatus === 'mismatch') {
      push(out, 'itemFiguresCheck', `mismatch:${grounding.unmatched.slice(0, 6).join(', ')}`);
    } else if (grounding.checkStatus === 'missing_source') {
      push(out, 'itemFiguresCheck', 'missing_source');
    }
    if (grounding.stockPromise !== null) {
      push(out, 'stockPromiseFlag', grounding.stockPromise, 120);
    }
  }
  return out;
}

// A follow-up task: the thread it links to (as above) and the title of the seat that would get the task (none named: the owner at the root of the chart gets it, which the card says by showing no seat).
async function followUpAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const out = await conversationAbout(trx, orgId, p);
  const positionId = idOf(p.assigneePositionId);
  if (!positionId) return out;
  const { rows } = await sql<{ title: string | null; status: string | null }>`
    SELECT po.title AS title, po.status AS status FROM ludy_kernel.position po WHERE po.org_id = ${orgId}::uuid AND po.id = ${positionId}::uuid LIMIT 1`.execute(trx);
  push(out, 'assignee', rows[0]?.title);
  // A seat that is not active is said on the card (approving would fail closed with POSITION_ARCHIVED for an archived one, #4370): the state is one of the seat's own enum words, never a person's text.
  if (rows[0]?.status === 'archived' || rows[0]?.status === 'paused') push(out, 'assigneeState', rows[0].status);
  return out;
}

// Filling a contact's missing email or phone from an Inbox conversation (#8311): shows the contact's name, the source thread,
// whether the thread is already linked by a person, linked by an AI app, unlinked, or linked to someone else, and whether the
// proposed email/phone actually appears in the thread's sender or inbound customer messages.
async function partyFillContactAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const partyId = idOf(p.partyId);
  const conversationId = idOf(p.conversationId);
  if (!partyId && !conversationId) return [];
  const out: About = [];
  if (partyId) {
    const party = await trx
      .selectFrom('ludy_kernel.party')
      .select(['name'])
      .where('org_id', '=', orgId)
      .where('id', '=', partyId)
      .limit(1)
      .executeTakeFirst();
    push(out, 'party', party?.name);
  }
  if (!conversationId) return out;
  const { rows } = await sql<{
    channel: string | null;
    provider: string | null;
    contact: string | null;
    said: string | null;
    party_id: string | null;
    party_linked_by: string | null;
  }>`
    SELECT cc.display_name AS channel, cc.provider AS provider, i.display_name AS contact,
           c.party_id AS party_id, c.party_linked_by AS party_linked_by,
           (SELECT lm.body FROM ludy_kernel.conversation_message lm
            WHERE lm.org_id = c.org_id AND lm.conversation_id = c.id AND lm.direction = 'in' AND lm.platform_removed_at IS NULL AND lm.hidden_at IS NULL
            ORDER BY lm.seq DESC LIMIT 1) AS said
    FROM ludy_kernel.conversation c
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
    WHERE c.org_id = ${orgId}::uuid AND c.id = ${conversationId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) {
    push(out, 'fillEvidence', 'thread_missing');
    return out;
  }
  if (row.channel || row.provider) push(out, 'channel', [row.provider, row.channel].filter(Boolean).join(': '));
  push(out, 'contact', row.contact);
  push(out, 'customerMessage', row.said, 600);
  const linkState =
    row.party_id === null
      ? 'unlinked'
      : partyId && row.party_id.toLowerCase() !== partyId
        ? 'other_party'
        : row.party_linked_by === 'person'
          ? 'person'
          : 'grant';
  push(out, 'threadLinkState', linkState);
  const wantedEmail = typeof p.email === 'string' && p.email.trim() !== '' ? p.email.trim() : undefined;
  const wantedPhone = typeof p.phone === 'string' && p.phone.trim() !== '' ? p.phone.trim() : undefined;
  if (wantedEmail !== undefined || wantedPhone !== undefined) {
    const evidence = await conversationShowsContact(trx, orgId, conversationId, { email: wantedEmail, phone: wantedPhone });
    push(out, 'fillEvidence', !evidence.found ? 'thread_missing' : evidence.emailMatched && evidence.phoneMatched ? 'matched' : 'missing');
  }
  return out;
}

// Sending the fixed Zalo OA share-info card (#8183): shows the thread context plus the org's owner-configured
// fixed card title and subtitle read directly from ludy_kernel.conversation_setting (never AI text).
async function requestInfoAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const out = await conversationAbout(trx, orgId, p, 'kernel.conversation.request_info_approved');
  const setting = await zaloShareInfoSettingOf({ trx, orgId });
  push(out, 'shareInfoTitle', setting.title, 120);
  push(out, 'shareInfoSubtitle', setting.subtitle, 320);
  return out;
}

// Creating a default or custom booking event type (#8207): resolves the title and public booking path from the org's
// tenant row and existing slugs so an approver always reads the exact name and link even when Dy passed `{}`.
async function bookingTypeCreateAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['name', 'slug'])
    .where('org_id', '=', orgId)
    .limit(1)
    .executeTakeFirst();
  if (!tenant) return [];
  const existing = await trx.selectFrom('ludy_crm.event_type').select(['slug']).where('org_id', '=', orgId).limit(500).execute();
  const resolved = resolveBookingTypeCreateInput({
    orgName: tenant.name,
    orgSlug: tenant.slug,
    hostUserId: '00000000-0000-4000-8000-000000000000',
    existingSlugs: existing.map((r) => r.slug),
    proposal: p as Partial<BookingTypeCreateProposal>,
  });
  const out: About = [];
  push(out, 'eventType', resolved.title, 120);
  push(out, 'bookingLink', `/-/b/${tenant.slug}/${resolved.slug}`, 200);
  return out;
}

// Creating a booking for a known contact (#6576): the contact's name and email on file (where the confirmation mail will go) and the event type's title (the proposed time is the payload's `startsAt`, shown beside it).
async function bookingCreateAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const partyId = idOf(p.partyId);
  const eventTypeId = idOf(p.eventTypeId);
  if (!partyId && !eventTypeId) return [];
  const party = partyId
    ? await trx
        .selectFrom('ludy_kernel.party')
        .select(['name', 'email', 'email_trust'])
        .where('org_id', '=', orgId)
        .where('id', '=', partyId)
        .where('duplicate_of', 'is', null)
        .limit(1)
        .executeTakeFirst()
    : undefined;
  const eventType = eventTypeId
    ? await trx.selectFrom('ludy_crm.event_type').select(['title']).where('org_id', '=', orgId).where('id', '=', eventTypeId).limit(1).executeTakeFirst()
    : undefined;
  const out: About = [];
  push(out, 'party', party?.name);
  push(out, 'partyEmail', party?.email);
  push(out, 'eventType', eventType?.title);
  if (party?.email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  return out;
}

// The guest, the kind of meeting and the time it holds now (the new time the AI proposes is the payload's `startsAt`, shown beside it).
async function bookingAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>, command = ''): Promise<About> {
  const bookingId = idOf(p.bookingId);
  if (!bookingId) return [];
  const { rows } = await sql<{
    guest: string | null;
    email: string | null;
    phone: string | null;
    title: string | null;
    starts: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_phone: string | null;
    party_phone_trust: string | null;
  }>`
    SELECT b.visitor_name AS guest, b.email AS email, b.phone AS phone, t.title AS title, to_char(b.starts_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS starts,
           pa.email AS party_email, pa.email_trust AS party_email_trust, pa.phone AS party_phone, pa.phone_trust AS party_phone_trust
    FROM ludy_crm.booking b
    LEFT JOIN ludy_crm.event_type t ON t.org_id = b.org_id AND t.id = b.event_type_id
    LEFT JOIN ludy_kernel.party pa0 ON pa0.org_id = b.org_id AND pa0.id = b.party_id
    LEFT JOIN ludy_kernel.party pa ON pa.org_id = pa0.org_id AND pa.id = coalesce(pa0.duplicate_of, pa0.id)
    WHERE b.org_id = ${orgId}::uuid AND b.id = ${bookingId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'guest', row.guest);
  push(out, 'guestEmail', row.email);
  push(out, 'eventType', row.title);
  push(out, 'bookingTime', row.starts);
  if (command === 'crm.booking.zns_remind_approved') {
    const bKey = row.phone ? canonicalPhoneKey(row.phone) : null;
    const pKey = row.party_phone ? canonicalPhoneKey(row.party_phone) : null;
    if (row.party_phone_trust === 'unverified' && (bKey === null || pKey === null || bKey === pKey)) {
      push(out, 'contactPhoneTrust', 'unverified');
    }
  } else if (
    row.party_email_trust === 'unverified' &&
    row.email !== null &&
    row.party_email !== null &&
    row.email.trim().toLowerCase() === row.party_email.trim().toLowerCase()
  ) {
    push(out, 'contactEmailTrust', 'unverified');
  }
  return out;
}

// The quote and its customer, with the customer's own email beside the address the AI proposes to send it to, so a different one is seen.
async function quoteAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>, query?: QueryContext['query']): Promise<About> {
  const quoteId = idOf(p.quoteId);
  if (!quoteId) return [];
  const { rows } = await sql<{ number: string | null; status: string | null; total: string | null; currency: string | null; party: string | null; email: string | null; email_trust: string | null }>`
    SELECT q.number AS number, q.status AS status, q.total::text AS total, q.currency AS currency, pa.name AS party, pa.email AS email, pa.email_trust AS email_trust
    FROM ludy_crm.quote q
    LEFT JOIN ludy_kernel.party pa ON pa.org_id = q.org_id AND pa.id = q.party_id
    WHERE q.org_id = ${orgId}::uuid AND q.id = ${quoteId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'quote', row.number);
  push(out, 'quoteStatus', row.status);
  push(out, 'quoteTotal', row.total ? [row.total, row.currency].filter(Boolean).join(' ') : null);
  push(out, 'party', row.party);
  push(out, 'partyEmail', row.email);
  // An address the AI proposes that is not the customer's own on file is flagged, so the approver does not have to compare the two (#8200). Compared as the mail system does: trimmed, case-insensitive.
  const to = typeof p.to === 'string' ? p.to.trim().toLowerCase() : '';
  const partyEmail = (row.email ?? '').trim().toLowerCase();
  // Only a send by email goes to an address: by link the address is not used.
  if (p.via === 'email' && to !== '' && to !== partyEmail) push(out, 'recipientMismatch', 'yes');
  if (p.via === 'email' && row.email_trust === 'unverified' && (to === '' || to === partyEmail)) push(out, 'contactEmailTrust', 'unverified');
  // A discount above the org's own threshold (#11936), by the CRM's rule: the approver reads it before a quote with it goes out.
  if (query && row.status === 'draft') {
    const discount = await query<QuoteDiscountApproval | null>('crm.quote.discount_check', { quoteId });
    if (discount.status === 'ok' && discount.value) push(out, 'requiresDiscountApproval', `${discount.value.percent}% > ${discount.value.thresholdPercent}%`);
  }
  return out;
}

// Recording a customer's acceptance (#6820): the quote and its customer, then the customer's message the AI cites (what it says, the channel and the contact), and a verdict of the same
// deterministic check the approval runs (ok, not in the customer's thread, before the quote was sent, not the customer's or removed, not found), so a person sees a bad citation before approving.
async function quoteAcceptAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const out = await quoteAbout(trx, orgId, p);
  const quoteId = idOf(p.quoteId);
  const messageId = idOf(p.messageId);
  if (!quoteId || !messageId) return out;
  const { rows } = await sql<{ channel: string | null; provider: string | null; contact: string | null; said: string | null; direction: string | null; removed: boolean | null; same_party: boolean | null; by_customer: boolean | null; linked_by: string | null; after_send: boolean | null; found: boolean | null; sent: boolean | null }>`
    SELECT cc.display_name AS channel, cc.provider AS provider, a.display_name AS contact, m.body AS said, m.direction AS direction,
           (m.platform_removed_at IS NOT NULL) AS removed, (q.party_id IS NOT NULL AND q.party_id = c.party_id) AS same_party,
           (m.author_identity_id IS NOT NULL AND m.author_identity_id = c.identity_id AND NOT c.sender_unverified AND (m.kind <> 'email' OR m.sender_verified IS TRUE)) AS by_customer, c.party_linked_by AS linked_by,
           (q.sent_at IS NOT NULL AND m.sent_at > q.sent_at AND m.received_at > q.sent_at) AS after_send, (m.id IS NOT NULL) AS found, (q.sent_at IS NOT NULL) AS sent
    FROM ludy_crm.quote q
    LEFT JOIN ludy_kernel.conversation_message m ON m.org_id = q.org_id AND m.id = ${messageId}::uuid
    LEFT JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    LEFT JOIN ludy_kernel.conversation_identity a ON a.org_id = m.org_id AND a.id = m.author_identity_id
    WHERE q.org_id = ${orgId}::uuid AND q.id = ${quoteId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return out;
  if (!row.found) {
    push(out, 'citationState', 'missing');
    return out;
  }
  if (row.channel || row.provider) push(out, 'channel', [row.provider, row.channel].filter(Boolean).join(': '));
  push(out, 'contact', row.contact);
  push(out, 'customerMessage', row.said, 600);
  push(out, 'citationState', row.direction !== 'in' || row.removed || !row.by_customer ? 'not_customer' : !row.same_party ? 'wrong_thread' : row.linked_by !== 'person' ? 'linked_by_app' : !row.after_send ? 'before_send' : 'ok');
  return out;
}

const normalizeStockUnit = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
const cleanPreviewText = (value: string, max: number): string => markHiddenText(value.slice(0, max)).slice(0, max);

// Creating a direct sales order from an Inbox conversation (#12121, ADR-0051): shows the channel, customer,
// cited message with deterministic citationState, line summary with server-resolved stock SKU/name/unit,
// and server-computed total (never trusts AI totals or blind stockItemId labels).
async function salesOrderCreateDirectAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
  query?: QueryContext['query'],
): Promise<About> {
  const out: About = [];
  const conversationId = idOf(p.conversationId);
  const messageId = idOf(p.messageId);
  const payloadPartyId = idOf(p.partyId);
  if (conversationId) {
    const { rows } = await sql<{
      channel: string | null;
      provider: string | null;
      contact: string | null;
      party_name: string | null;
      conv_party_id: string | null;
      linked_by: string | null;
      said: string | null;
      direction: string | null;
      msg_conv_id: string | null;
      removed: boolean | null;
      by_customer: boolean | null;
      found: boolean | null;
    }>`
      SELECT cc.display_name AS channel,
             cc.provider AS provider,
             COALESCE(a.display_name, ci.display_name) AS contact,
             pt.name AS party_name,
             c.party_id AS conv_party_id,
             c.party_linked_by AS linked_by,
             m.body AS said,
             m.direction AS direction,
             m.conversation_id AS msg_conv_id,
             (m.platform_removed_at IS NOT NULL) AS removed,
             (m.author_identity_id IS NOT NULL AND m.author_identity_id = c.identity_id AND NOT c.sender_unverified AND (m.kind <> 'email' OR m.sender_verified IS TRUE)) AS by_customer,
             (m.id IS NOT NULL) AS found
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = c.org_id AND pt.id = c.party_id
      LEFT JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.id = ${messageId ?? '00000000-0000-0000-0000-000000000000'}::uuid
      LEFT JOIN ludy_kernel.conversation_identity a ON a.org_id = m.org_id AND a.id = m.author_identity_id
      WHERE c.org_id = ${orgId}::uuid AND c.id = ${conversationId}::uuid
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      if (row.channel || row.provider) push(out, 'channel', [row.provider, row.channel].filter(Boolean).join(': '));
      // Always show server-owned linked party or verified thread contact (never AI-supplied buyerName, which stays in fields).
      push(out, 'party', row.party_name ?? row.contact);
      if (!messageId || !row.found || row.msg_conv_id !== conversationId) {
        push(out, 'citationState', 'missing');
      } else {
        push(out, 'customerMessage', row.said, 600);
        const partyMismatch = Boolean(payloadPartyId && (!row.conv_party_id || payloadPartyId !== row.conv_party_id));
        const state =
          row.direction !== 'in' || row.removed || !row.by_customer
            ? 'not_customer'
            : partyMismatch
              ? 'wrong_thread'
              : row.conv_party_id && row.linked_by !== 'person'
                ? 'linked_by_app'
                : 'ok';
        push(out, 'citationState', state);
      }
    }
  }
  const [tenant, quoteSetting] = await Promise.all([
    trx.selectFrom('ludy_kernel.tenant').select(['base_currency', 'localization_pack']).where('org_id', '=', orgId).executeTakeFirst(),
    trx.selectFrom('ludy_crm.quote_setting').select(['default_vat']).where('org_id', '=', orgId).executeTakeFirst(),
  ]);
  const currency = (typeof p.currency === 'string' && p.currency.trim() !== '' ? p.currency : (tenant?.base_currency ?? 'VND')).trim().toUpperCase();
  const defaultVat = quoteSetting?.default_vat ?? (tenant?.localization_pack === 'global' ? '0%' : QUOTE_DEFAULT_VAT);
  const minorUnits = CURRENCY_MINOR_UNITS[currency] ?? 0;
  if (Array.isArray(p.lines)) {
    const lineSummaries: string[] = [];
    const pricedTotals: Array<{ amount: string; vatAmount: string }> = [];
    let totalValid = p.lines.length <= DIRECT_ORDER_PROPOSAL_LINES_MAX;
    const boundedLines = p.lines.slice(0, DIRECT_ORDER_PROPOSAL_LINES_MAX);
    const requestedStockIds = [
      ...new Set(
        boundedLines
          .filter(
            (raw): raw is Record<string, unknown> =>
              typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).kind === 'item',
          )
          .map((raw) => idOf(raw.stockItemId))
          .filter((id): id is string => id !== null),
      ),
    ];
    type StockItemPreview = { id: string; legalEntityId: string; code: string; name: string; unit: string; active: boolean };
    const stockById = new Map<string, StockItemPreview>();
    if (query && requestedStockIds.length > 0) {
      const entity = await trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', orgId)
        .orderBy('is_default', 'desc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .limit(1)
        .executeTakeFirst();
      if (entity) {
        try {
          const res = await query<StockItemPreview[]>('finance.stock_item.list', {
            legalEntityId: entity.id,
            includeInactive: false,
            ids: requestedStockIds,
          });
          if (res.status === 'ok') {
            for (const s of res.value) {
              if (s.active && s.legalEntityId.toLowerCase() === entity.id.toLowerCase()) {
                stockById.set(s.id.toLowerCase(), s);
              }
            }
          }
        } catch (error) {
          if (
            !(
              error instanceof DomainError &&
              (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')
            )
          ) {
            throw error;
          }
        }
      }
    }
    type OrderStockLinkPreview =
      | { line: number; status: 'ok'; code: string; name: string; unit: string }
      | { line: number; status: 'unit_mismatch'; code: string; name: string; unit: string; lineUnit: string }
      | { line: number; status: 'invalid' };
    const stockLinks: OrderStockLinkPreview[] = [];
    for (let idx = 0; idx < boundedLines.length; idx += 1) {
      const raw = boundedLines[idx];
      if (typeof raw !== 'object' || raw === null) {
        totalValid = false;
        continue;
      }
      const item = raw as Record<string, unknown>;
      const desc = typeof item.description === 'string' ? item.description.trim() : '';
      if (!desc) {
        totalValid = false;
        continue;
      }
      let stockSuffix = '';
      if (item.kind === 'item' && typeof item.stockItemId === 'string' && item.stockItemId.trim() !== '') {
        const sid = idOf(item.stockItemId);
        const resolved = sid ? stockById.get(sid) : undefined;
        if (!resolved) {
          stockLinks.push({ line: idx + 1, status: 'invalid' });
          stockSuffix = ' [stock: invalid]';
        } else {
          const rawLineUnit = typeof item.unit === 'string' ? item.unit.trim() : '';
          const code = cleanPreviewText(resolved.code, 60);
          const name = cleanPreviewText(resolved.name, 100);
          const unit = cleanPreviewText(resolved.unit, 32);
          if (rawLineUnit !== '' && normalizeStockUnit(rawLineUnit) !== normalizeStockUnit(resolved.unit)) {
            const lineUnit = cleanPreviewText(rawLineUnit, 32);
            stockLinks.push({ line: idx + 1, status: 'unit_mismatch', code, name, unit, lineUnit });
            stockSuffix = ` [${code} - ${name} (${unit} != ${lineUnit})]`;
          } else {
            stockLinks.push({ line: idx + 1, status: 'ok', code, name, unit });
            stockSuffix = ` [${code} - ${name} (${unit})]`;
          }
        }
      }
      if (item.kind === 'item') {
        if (typeof item.quantity !== 'string' || typeof item.unitPrice !== 'string') {
          totalValid = false;
          if (lineSummaries.length < 20) lineSummaries.push(`${desc}${stockSuffix}`);
          continue;
        }
        const rate = normalizeVatRate(typeof item.vatRate === 'string' ? item.vatRate : defaultVat) ?? defaultVat;
        const discount = typeof item.discountPercent === 'string' ? item.discountPercent : '0';
        try {
          const calc = computeLineTotals({
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            discountPercent: discount,
            vatRate: rate,
            minorUnits,
          });
          pricedTotals.push({ amount: calc.amount, vatAmount: calc.vatAmount });
          if (lineSummaries.length < 20) {
            lineSummaries.push(`${money(item.quantity).toFixed()} x ${desc} (${money(item.unitPrice).toFixed()} ${currency})${stockSuffix}`);
          }
        } catch {
          totalValid = false;
          if (lineSummaries.length < 20) lineSummaries.push(`${item.quantity} x ${desc}${stockSuffix}`);
        }
      } else if (lineSummaries.length < 20) {
        lineSummaries.push(desc);
      }
    }
    if (lineSummaries.length > 0) {
      const overflow = p.lines.length > 20 ? `; (+${p.lines.length - 20})` : '';
      push(out, 'orderItems', `${lineSummaries.join('; ')}${overflow}`, 600);
    }
    if (stockLinks.length > 0) {
      push(out, 'orderStockLinks', JSON.stringify(stockLinks), VALUE_MAX);
    }
    if (totalValid && pricedTotals.length > 0) {
      const sums = sumLineTotals(pricedTotals);
      push(out, 'orderTotal', `${money(sums.total).toFixed()} ${currency}`);
    }
  }
  return out;
}

// Creating a GHN shipment from a confirmed sales order (#6823, #8195): shows the order number, buyer/customer name,
// carrier (GHN), and server-owned quoted fee with timestamp plus recipient, phone, delivery address, COD, and parcel weight
// read directly from ludy_crm.sales_order_shipment (never from the AI's proposal payload).
async function orderShipmentAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const orderId = idOf(p.orderId);
  const shipmentId = idOf(p.shipmentId);
  const out: About = [];
  let partyPhone: string | null = null;
  let partyPhoneTrust: string | null = null;
  if (orderId) {
    const { rows } = await sql<{ number: string | null; buyer: string | null; phone: string | null; phone_trust: string | null }>`
      SELECT o.number AS number, o.buyer_name AS buyer, p.phone AS phone, p.phone_trust AS phone_trust
      FROM ludy_crm.sales_order o
      LEFT JOIN ludy_kernel.party p0 ON p0.org_id = o.org_id AND p0.id = o.party_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = p0.org_id AND p.id = coalesce(p0.duplicate_of, p0.id)
      WHERE o.org_id = ${orgId}::uuid AND o.id = ${orderId}::uuid
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      push(out, 'order', row.number);
      push(out, 'party', row.buyer);
      partyPhone = row.phone;
      partyPhoneTrust = row.phone_trust;
    }
  }
  let carrierLabel = 'GHN';
  if (orderId && shipmentId) {
    const { rows } = await sql<{
      carrier: string;
      quoted_fee_vnd: string;
      quoted_at: Date | string | null;
      cod_amount_vnd: string;
      weight_grams: number;
      recipient_name: string | null;
      recipient_phone: string | null;
      recipient_address: string | null;
      to_district: string | null;
      to_province: string | null;
      to_province_id: number | null;
    }>`
      SELECT s.carrier, s.quoted_fee_vnd::text AS quoted_fee_vnd, s.quoted_at, s.cod_amount_vnd::text AS cod_amount_vnd,
             s.weight_grams, s.recipient_name, s.recipient_phone, s.recipient_address,
             s.to_district, s.to_province, s.to_province_id
      FROM ludy_crm.sales_order_shipment s
      WHERE s.org_id = ${orgId}::uuid AND s.id = ${shipmentId}::uuid AND s.order_id = ${orderId}::uuid
      LIMIT 1`.execute(trx);
    const s = rows[0];
    if (s) {
      carrierLabel = shippingCarrierLabel(s.carrier);
      push(out, 'carrier', carrierLabel);
      if (s.quoted_at !== null) {
        push(out, 'quotedFee', `${s.quoted_fee_vnd} VND (${new Date(s.quoted_at).toISOString()})`);
      }
      push(out, 'shipmentRecipient', s.recipient_name);
      push(out, 'shipmentPhone', s.recipient_phone);
      const normSeg = (val: string) =>
        val
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/đ/gi, 'd')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, ' ')
          .trim();
      const addrParts: string[] = [];
      const seenSegments: string[] = [];
      if (s.recipient_address) {
        addrParts.push(s.recipient_address);
        for (const seg of s.recipient_address.split(',')) {
          const n = normSeg(seg);
          if (n) seenSegments.push(n);
        }
      }
      if (s.to_district && !seenSegments.includes(normSeg(s.to_district))) {
        addrParts.push(s.to_district);
        seenSegments.push(normSeg(s.to_district));
      }
      if (s.to_province_id !== null) {
        const resolvedName = viettelPostProvinceNameById(s.to_province_id);
        const provinceLabel = resolvedName ? `${resolvedName} (#${s.to_province_id})` : `Province #${s.to_province_id}`;
        if (s.to_province && !seenSegments.includes(normSeg(s.to_province))) {
          addrParts.push(`${s.to_province} -> ${provinceLabel}`);
        } else {
          addrParts.push(provinceLabel);
        }
      } else if (s.to_province && !seenSegments.includes(normSeg(s.to_province))) {
        addrParts.push(s.to_province);
      }
      push(out, 'shipmentAddress', addrParts.length > 0 ? addrParts.join(', ') : null, 600);
      push(out, 'shipmentCod', `${s.cod_amount_vnd} VND`);
      push(out, 'shipmentWeight', `${s.weight_grams} g`);
      if (
        partyPhoneTrust === 'unverified' &&
        (s.recipient_phone === null ||
          partyPhone === null ||
          canonicalPhoneKey(s.recipient_phone) === canonicalPhoneKey(partyPhone))
      ) {
        push(out, 'contactPhoneTrust', 'unverified');
      }
    } else {
      push(out, 'carrier', carrierLabel);
    }
  } else {
    push(out, 'carrier', carrierLabel);
  }
  return out;
}

// Sending a one-off Zalo ZNS order notice (#8178): reads server-owned order number, buyer name,
// notice type, proven PDPL consent state (with at most last 3 phone digits), and template VND cost directly from DB.
async function orderZnsNotifyAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const orderId = idOf(p.orderId);
  const rawNoticeType = typeof p.noticeType === 'string' && (ORDER_ZNS_NOTICE_TYPES as readonly string[]).includes(p.noticeType) ? (p.noticeType as OrderZnsNoticeType) : null;
  const out: About = [];
  if (orderId) {
    const { rows } = await sql<{ number: string | null; buyer: string | null; party_id: string | null; phone: string | null; phone_trust: string | null; erased_at: Date | string | null }>`
      SELECT o.number AS number, o.buyer_name AS buyer, p.id AS party_id, p.phone AS phone, p.phone_trust AS phone_trust, p.erased_at AS erased_at
      FROM ludy_crm.sales_order o
      LEFT JOIN ludy_kernel.party p0 ON p0.org_id = o.org_id AND p0.id = o.party_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = p0.org_id AND p.id = coalesce(p0.duplicate_of, p0.id)
      WHERE o.org_id = ${orgId}::uuid AND o.id = ${orderId}::uuid
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      push(out, 'order', row.number);
      push(out, 'party', row.buyer);
      if (row.party_id) {
        const consents = await resolvePartyZnsConsents({ trx, orgId }, [{ id: row.party_id, phone: row.phone, erased_at: row.erased_at }]);
        const consent = consents.get(row.party_id);
        if (consent?.proven && consent.phoneLast3) {
          push(out, 'znsConsent', `proven:...${consent.phoneLast3}`);
        } else if (consent?.validPhone) {
          push(out, 'znsConsent', 'unproven');
        } else {
          push(out, 'znsConsent', 'invalid_phone');
        }
      }
      if (row.phone_trust === 'unverified') push(out, 'contactPhoneTrust', 'unverified');
    }
  }
  if (rawNoticeType) {
    push(out, 'noticeType', rawNoticeType);
    const tmpl = await trx
      .selectFrom('ludy_crm.order_zns_template')
      .select(['unit_cost_vnd'])
      .where('org_id', '=', orgId)
      .where('notice_type', '=', rawNoticeType)
      .executeTakeFirst();
    if (tmpl?.unit_cost_vnd) {
      push(out, 'znsCost', `${tmpl.unit_cost_vnd} VND`);
    }
  }
  return out;
}

// Sending one WhatsApp Business outbound template notice (#9795): reads booking/order, customer name,
// notice type, proven PDPL consent state (with at most last 3 phone digits), template preview, and VND cost directly from DB.
async function whatsappTemplateSendAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
  query?: QueryContext['query'],
): Promise<About> {
  const bookingId = idOf(p.bookingId);
  const orderId = idOf(p.orderId);
  const rawNoticeType =
    typeof p.noticeType === 'string' && (WHATSAPP_TEMPLATE_NOTICE_TYPES as readonly string[]).includes(p.noticeType)
      ? (p.noticeType as WhatsAppTemplateNoticeType)
      : null;
  const out: About = [];
  let party: { id: string; phone: string | null; phone_trust: string | null; erased_at: Date | string | null } | null = null;
  if (bookingId) {
    const { rows } = await sql<{
      title: string | null;
      visitor_name: string | null;
      starts_at: Date | string | null;
      party_id: string | null;
      phone: string | null;
      phone_trust: string | null;
      erased_at: Date | string | null;
    }>`
      SELECT et.title AS title, b.visitor_name AS visitor_name, b.starts_at AS starts_at,
             p.id AS party_id, p.phone AS phone, p.phone_trust AS phone_trust, p.erased_at AS erased_at
      FROM ludy_crm.booking b
      LEFT JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
      LEFT JOIN ludy_kernel.party p0 ON p0.org_id = b.org_id AND p0.id = b.party_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = p0.org_id AND p.id = coalesce(p0.duplicate_of, p0.id)
      WHERE b.org_id = ${orgId}::uuid AND b.id = ${bookingId}::uuid
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      push(out, 'eventType', row.title);
      push(out, 'party', row.visitor_name);
      if (row.starts_at) push(out, 'bookingTime', new Date(row.starts_at).toISOString());
      if (row.party_id) {
        party = { id: row.party_id, phone: row.phone, phone_trust: row.phone_trust, erased_at: row.erased_at };
      }
    }
  } else if (orderId) {
    const { rows } = await sql<{
      number: string | null;
      buyer: string | null;
      party_id: string | null;
      phone: string | null;
      phone_trust: string | null;
      erased_at: Date | string | null;
    }>`
      SELECT o.number AS number, o.buyer_name AS buyer,
             p.id AS party_id, p.phone AS phone, p.phone_trust AS phone_trust, p.erased_at AS erased_at
      FROM ludy_crm.sales_order o
      LEFT JOIN ludy_kernel.party p0 ON p0.org_id = o.org_id AND p0.id = o.party_id
      LEFT JOIN ludy_kernel.party p ON p.org_id = p0.org_id AND p.id = coalesce(p0.duplicate_of, p0.id)
      WHERE o.org_id = ${orgId}::uuid AND o.id = ${orderId}::uuid
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      push(out, 'order', row.number);
      push(out, 'party', row.buyer);
      if (row.party_id) {
        party = { id: row.party_id, phone: row.phone, phone_trust: row.phone_trust, erased_at: row.erased_at };
      }
    }
  }
  if (party) {
    const consents = await resolvePartyWhatsAppConsents({ trx, orgId }, [party]);
    const consent = consents.get(party.id);
    if (consent?.proven && consent.phoneLast3) {
      push(out, 'whatsappConsent', `proven:...${consent.phoneLast3}`);
    } else if (consent?.revoked) {
      push(out, 'whatsappConsent', 'revoked');
    } else if (consent?.validPhone) {
      push(out, 'whatsappConsent', 'unproven');
    } else {
      push(out, 'whatsappConsent', 'invalid_phone');
    }
    if (party.phone_trust === 'unverified') push(out, 'contactPhoneTrust', 'unverified');
  }
  if (rawNoticeType) {
    push(out, 'whatsappNoticeType', rawNoticeType);
    if (rawNoticeType === 'payment_receipt' && orderId) {
      let paymentDisplay = 'unrecorded';
      if (query) {
        try {
          const settlement = await query<{
            items: ReadonlyArray<{ orderId: string; state: string; issuedTotal: string; openAmount: string; estimated?: boolean }>;
          }>('finance.sales_order.settlement', { orderIds: [orderId] });
          const item = settlement.status === 'ok' ? settlement.value.items.find((i) => i.orderId.toLowerCase() === orderId) : undefined;
          if (item && (item.state === 'paid' || item.state === 'partly_paid') && !item.estimated) {
            const paid = money(item.issuedTotal).minus(money(item.openAmount));
            if (paid.greaterThan(0)) {
              paymentDisplay = `${paid.toFixed(2)} VND`;
            }
          }
        } catch {
          paymentDisplay = 'unrecorded';
        }
      }
      push(out, 'whatsappPayment', paymentDisplay);
    }
    const tmpl = await trx
      .selectFrom('ludy_crm.whatsapp_template')
      .select(['display_name', 'template_preview', 'unit_cost_vnd'])
      .where('org_id', '=', orgId)
      .where('notice_type', '=', rawNoticeType)
      .executeTakeFirst();
    if (tmpl) {
      push(out, 'whatsappTemplate', tmpl.display_name, 140);
      push(out, 'whatsappTemplatePreview', tmpl.template_preview, 500);
      push(out, 'whatsappCost', `${tmpl.unit_cost_vnd} VND`);
    }
  }
  return out;
}

// Marking a confirmed sales order line delivered or cancelling an order (#8176): shows the order number and buyer name.
async function salesOrderAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const orderId = idOf(p.orderId);
  if (!orderId) return [];
  const { rows } = await sql<{ number: string | null; buyer: string | null }>`
    SELECT o.number AS number, o.buyer_name AS buyer
    FROM ludy_crm.sales_order o
    WHERE o.org_id = ${orgId}::uuid AND o.id = ${orderId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'order', row.number);
  push(out, 'party', row.buyer);
  return out;
}

// Sending an order payment/tracking link reminder to a customer conversation (#12303, Wave E1):
// shows order number, total/currency, payment status, transfer code, conversation channel, and customer name.
async function salesOrderSendPaymentLinkAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const orderId = idOf(p.orderId);
  const conversationId = idOf(p.conversationId);
  if (!orderId) return [];
  const { rows } = await sql<{
    number: string | null;
    buyer: string | null;
    total: string | null;
    currency: string | null;
    payment_status: string | null;
    payment_code: string | null;
    channel: string | null;
  }>`
    SELECT o.number AS number,
           o.buyer_name AS buyer,
           pg_catalog.trim_scale(o.total)::text AS total,
           o.currency AS currency,
           o.payment_status AS payment_status,
           o.payment_code AS payment_code,
           COALESCE(cc.display_name, cc.provider) AS channel
    FROM ludy_crm.sales_order o
    LEFT JOIN ludy_kernel.conversation c ON c.org_id = o.org_id AND c.id = ${conversationId}::uuid
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    WHERE o.org_id = ${orgId}::uuid AND o.id = ${orderId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'order', row.number);
  push(out, 'orderTotal', row.total ? [row.total, row.currency].filter(Boolean).join(' ') : null);
  push(out, 'paymentStatus', row.payment_status);
  push(out, 'paymentCode', row.payment_code);
  push(out, 'party', row.buyer);
  push(out, 'channel', row.channel);
  return out;
}

// The post (its title, or the start of its text) and the channels of the variants the ask names (all of the post's when it names none).
async function postAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const postId = idOf(p.postId);
  if (!postId) return [];
  const named = Array.isArray(p.variantIds) ? p.variantIds.slice(0, MAX_VARIANT_IDS).map(idOf).filter((v): v is string => v !== null) : [];
  const variantIds = Array.isArray(p.variantIds) ? named : null;
  const { rows: posts } = await sql<{ shown: string | null }>`
    SELECT COALESCE(NULLIF(pg_catalog.btrim(p.title), ''), NULLIF(pg_catalog.left(p.body, 120), '')) AS shown
    FROM ludy_social.post p
    WHERE p.org_id = ${orgId}::uuid AND p.id = ${postId}::uuid
    LIMIT 1`.execute(trx);
  const post = posts[0];
  if (!post) return [];
  const { rows: channels } = await sql<{ name: string | null }>`
    SELECT COALESCE(cc.display_name, v.provider) AS name
    FROM ludy_social.post_variant v
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = v.org_id AND cc.id = v.channel_connection_id
    WHERE v.org_id = ${orgId}::uuid AND v.post_id = ${postId}::uuid AND (${variantIds}::uuid[] IS NULL OR v.id = ANY(${variantIds}::uuid[]))
    ORDER BY v.position, v.id
    LIMIT ${CHANNELS_MAX}`.execute(trx);
  const out: About = [];
  push(out, 'post', post.shown);
  push(out, 'channels', channels.map((c) => textOf(c.name ?? '').slice(0, 100)).filter(Boolean).join(', '), 700);
  return out;
}

// An occasion campaign pack (#8177): what the one approval would do, in words. The posts that would get the pack label are read from the records now (their title or the start of their text, and whether they are still
// open), so an approver reads what they are about to label and not ids; the calendar notes and ideas are shown as the AI wrote them (marked, bounded). Each list starts with its count. Counts and lines are bounded
// as the payload is (20 posts, 10 notes, 10 ideas); an id the database does not know is left out of the list but still counted, because the approval will report it as skipped.
const PACK_LINES_MAX = 20;
async function packApplyAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const out: About = [];
  const ids = Array.isArray(p.postIds) ? p.postIds.slice(0, PACK_LINES_MAX).map(idOf).filter((v): v is string => v !== null) : [];
  if (ids.length > 0) {
    const { rows } = await sql<{ shown: string | null; status: string; archived: boolean }>`
      SELECT COALESCE(NULLIF(pg_catalog.btrim(p.title), ''), NULLIF(pg_catalog.left(p.body, 80), ''), '-') AS shown, p.status AS status, p.archived_at IS NOT NULL AS archived
      FROM ludy_social.post p
      WHERE p.org_id = ${orgId}::uuid AND p.id = ANY(${ids}::uuid[])
      ORDER BY p.created_at, p.id
      LIMIT ${PACK_LINES_MAX}`.execute(trx);
    // Emit canonical post state keys (localized via i18n on the approval card, #8435); collapse line breaks so each post stays one bullet line.
    const lines = rows.map((r) => {
      const shown = textOf(r.shown ?? '-').replace(/[\r\n]+/g, ' ').trim().slice(0, 100) || '-';
      return `• ${shown} [${r.archived ? 'archived' : r.status}]`;
    });
    push(out, 'packPosts', [String(ids.length), ...lines].join('\n'), 2800);
  }
  const notes = Array.isArray(p.notes) ? p.notes.slice(0, PACK_LINES_MAX) : [];
  const noteLines = notes.flatMap((n) => {
    const note = n as { on?: unknown; title?: unknown } | null;
    return note && typeof note.on === 'string' && typeof note.title === 'string' ? [`• ${textOf(note.on).slice(0, 10)}: ${textOf(note.title).slice(0, 120)}`] : [];
  });
  if (noteLines.length > 0) push(out, 'packNotes', [String(noteLines.length), ...noteLines].join('\n'), 2400);
  const ideas = Array.isArray(p.ideas) ? p.ideas.slice(0, PACK_LINES_MAX) : [];
  const ideaLines = ideas.flatMap((i) => {
    const idea = i as { title?: unknown; note?: unknown } | null;
    return idea && typeof idea.title === 'string' ? [`• ${textOf(idea.title).slice(0, 200)}${typeof idea.note === 'string' ? ` (${textOf(idea.note).slice(0, 500)})` : ''}`] : [];
  });
  if (ideaLines.length > 0) push(out, 'packIdeas', [String(ideaLines.length), ...ideaLines].join('\n'), 4800);
  return out;
}

// The campaign the ask would send: its name and subject, where it stands, the audience and the topic it goes to and whether an AI drafted it. Names and the state are read now, as the approval will find them
// (the campaign's id is the payload's `id`); how many people will get it is known only when it is sent, so it is not guessed here.
async function campaignAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const campaignId = idOf(p.id);
  if (!campaignId) return [];
  const { rows } = await sql<{ name: string | null; subject: string | null; status: string | null; revision: string | null; audience: string | null; topic: string | null; ai: boolean | null }>`
    SELECT c.name AS name, c.subject AS subject, c.status AS status, c.revision::text AS revision, a.name AS audience, t.name AS topic, c.ai_drafted AS ai
    FROM ludy_email.campaign c
    LEFT JOIN ludy_email.audience a ON a.org_id = c.org_id AND a.id = c.audience_id
    LEFT JOIN ludy_email.topic t ON t.org_id = c.org_id AND t.id = c.topic_id
    WHERE c.org_id = ${orgId}::uuid AND c.id = ${campaignId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'campaign', row.name);
  push(out, 'campaignSubject', row.subject, 240);
  push(out, 'campaignState', row.status);
  // The revision as it stands now: an ask made on an earlier revision is sent on the one a person has approved when this is approved, so the approver sees which one that is.
  push(out, 'campaignRevision', row.revision);
  push(out, 'campaignAudience', row.audience);
  push(out, 'campaignTopic', row.topic);
  if (row.ai === true) push(out, 'campaignAi', 'yes');
  return out;
}

// Creating a new draft Email drip sequence (#10763): resolves the marketing topic live from the org's own DB and counts the proposed steps.
async function sequenceCreateAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const topicId = idOf(p.topicId);
  const out: About = [];
  if (topicId) {
    const { rows } = await sql<{ name: string | null }>`
      SELECT name FROM ludy_email.topic WHERE org_id = ${orgId}::uuid AND id = ${topicId}::uuid LIMIT 1`.execute(trx);
    push(out, 'campaignTopic', rows[0]?.name ?? null);
  }
  if (Array.isArray(p.steps) && p.steps.length > 0) {
    push(out, 'sequenceStepCount', String(p.steps.length));
  }
  return out;
}

// Pausing an active Email drip sequence (#10763): reads the sequence's live name, status, topic, step count, and AI-drafted flag strictly within the org.
async function sequencePauseAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const sequenceId = idOf(p.id);
  if (!sequenceId) return [];
  const { rows } = await sql<{ name: string | null; status: string | null; topic: string | null; step_count: string | null; ai: boolean | null }>`
    SELECT s.name AS name, s.status AS status, t.name AS topic,
           (SELECT count(*)::text FROM ludy_email.sequence_step st WHERE st.org_id = s.org_id AND st.sequence_id = s.id) AS step_count,
           s.ai_drafted AS ai
    FROM ludy_email.sequence s
    LEFT JOIN ludy_email.topic t ON t.org_id = s.org_id AND t.id = s.topic_id
    WHERE s.org_id = ${orgId}::uuid AND s.id = ${sequenceId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'sequenceName', row.name);
  push(out, 'sequenceState', row.status);
  push(out, 'campaignTopic', row.topic);
  push(out, 'sequenceStepCount', row.step_count);
  if (row.ai === true) push(out, 'campaignAi', 'yes');
  return out;
}

// Campaign reply opt-out suppression (#9834): resolves campaign name, sender email/name, and customer reply excerpt live from the DB (zero PII stored in proposal payload).
async function emailReplySuppressAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const conversationId = idOf(p.conversationId);
  const messageId = idOf(p.messageId);
  const campaignId = idOf(p.campaignId);
  const out: About = [];
  let resolvedCampaignId = campaignId;
  if (conversationId || messageId) {
    const { rows } = await sql<{
      channel: string | null;
      provider: string | null;
      contact: string | null;
      email: string | null;
      said: string | null;
      campaign_id: string | null;
    }>`
      SELECT cc.display_name AS channel, cc.provider AS provider, i.display_name AS contact,
             i.external_user_id AS email, c.campaign_id AS campaign_id,
             CASE WHEN ${messageId}::uuid IS NOT NULL THEN m.body ELSE (
               SELECT lm.body FROM ludy_kernel.conversation_message lm
               WHERE lm.org_id = c.org_id AND lm.conversation_id = c.id AND lm.direction = 'in' AND lm.platform_removed_at IS NULL
               ORDER BY lm.seq DESC LIMIT 1) END AS said
      FROM ludy_kernel.conversation c
      LEFT JOIN ludy_kernel.conversation_message m
        ON m.org_id = c.org_id AND m.conversation_id = c.id AND m.id = ${messageId}::uuid AND m.platform_removed_at IS NULL
      LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id AND i.erased_at IS NULL
      WHERE c.org_id = ${orgId}::uuid AND c.id = COALESCE(${conversationId}::uuid, m.conversation_id)
      LIMIT 1`.execute(trx);
    const row = rows[0];
    if (row) {
      if (!resolvedCampaignId && row.campaign_id) resolvedCampaignId = row.campaign_id;
      if (row.channel || row.provider) push(out, 'channel', [row.provider, row.channel].filter(Boolean).join(': '));
      push(out, 'contact', row.contact);
      push(out, 'partyEmail', row.email);
      push(out, 'customerMessage', row.said, 600);
    }
  }
  if (resolvedCampaignId) {
    const { rows } = await sql<{ name: string | null; subject: string | null }>`
      SELECT c.name AS name, c.subject AS subject
      FROM ludy_email.campaign c
      WHERE c.org_id = ${orgId}::uuid AND c.id = ${resolvedCampaignId}::uuid
      LIMIT 1`.execute(trx);
    push(out, 'campaign', rows[0]?.name ?? null);
    push(out, 'campaignSubject', rows[0]?.subject ?? null, 240);
  }
  if (p.detector === 'keyword' || p.detector === 'ai') {
    push(out, 'suppressionDetector', p.detector);
  }
  return out;
}

// The contact and marketing topic for a chat double opt-in invitation (#8187), plus the cited customer message if given.
async function emailContactInviteAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const partyId = idOf(p.partyId);
  const topicId = idOf(p.topicId);
  const messageId = idOf(p.messageId);
  const out: About = [];
  if (partyId) {
    const { rows } = await sql<{ name: string | null; email: string | null; email_trust: string | null }>`
      SELECT name, email, email_trust FROM ludy_kernel.party WHERE org_id = ${orgId}::uuid AND id = ${partyId}::uuid AND erased_at IS NULL LIMIT 1`.execute(trx);
    push(out, 'party', rows[0]?.name ?? null);
    push(out, 'partyEmail', rows[0]?.email ?? null);
    if (rows[0]?.email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  }
  if (topicId) {
    const { rows } = await sql<{ name: string | null }>`
      SELECT name FROM ludy_email.topic WHERE org_id = ${orgId}::uuid AND id = ${topicId}::uuid LIMIT 1`.execute(trx);
    push(out, 'campaignTopic', rows[0]?.name ?? null);
  }
  if (partyId && messageId) {
    const { rows } = await sql<{ body: string | null }>`
      SELECT m.body
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
       WHERE m.org_id = ${orgId}::uuid
         AND m.id = ${messageId}::uuid
         AND m.direction = 'in'
         AND m.author_kind = 'contact'
         AND m.platform_removed_at IS NULL
         AND c.party_id = ${partyId}::uuid
       LIMIT 1`.execute(trx);
    push(out, 'customerMessage', rows[0]?.body ?? null, 300);
  }
  return out;
}

// The queued change the ask would cancel: the launch it is on (as below) and the change's kind, its state and what it would set (a budget with its currency, a last day, or the object it would start again).
async function changeAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const changeId = idOf(p.changeId);
  if (!changeId) return [];
  const { rows } = await sql<{ launch_id: string; kind: string; state: string; slot: string; budget: string | null; ends: string | null; currency: string | null }>`
    SELECT c.launch_id AS launch_id, c.kind AS kind, c.state AS state, c.slot AS slot, c.to_budget::text AS budget, c.to_end_on::text AS ends, l.currency AS currency
    FROM ludy_ads.ad_manage_change c
    LEFT JOIN ludy_ads.ad_launch l ON l.org_id = c.org_id AND l.id = c.launch_id
    WHERE c.org_id = ${orgId}::uuid AND c.id = ${changeId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out = await launchAbout(trx, orgId, 'ads.manage.cancel_approved', { launchId: row.launch_id });
  push(out, 'changeKind', row.kind);
  push(out, 'changeState', row.state);
  push(out, 'changeTo', row.budget ? [row.budget, row.currency].filter(Boolean).join(' ') : (row.ends ?? row.slot));
  return out;
}

// The launch the ask changes: the campaign's (plan's) name, its ad account, its state, the daily budget it holds (a decimal string and its currency) and, for a shorter flight, the day it ends now.
async function launchAbout(trx: Transaction<Database>, orgId: string, command: string, p: Record<string, unknown>): Promise<About> {
  const launchId = idOf(p.launchId);
  if (!launchId) return [];
  const { rows } = await sql<{ name: string | null; account: string | null; state: string | null; budget: string | null; currency: string | null; ends: string | null }>`
    SELECT d.name AS name, a.name AS account, l.state AS state, l.daily_budget::text AS budget, l.currency AS currency, l.end_on::text AS ends
    FROM ludy_ads.ad_launch l
    LEFT JOIN ludy_ads.ad_campaign_draft d ON d.org_id = l.org_id AND d.id = l.draft_id
    LEFT JOIN ludy_ads.ad_account a ON a.org_id = l.org_id AND a.id = l.ad_account_id
    WHERE l.org_id = ${orgId}::uuid AND l.id = ${launchId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'launch', row.name);
  push(out, 'adAccount', row.account);
  push(out, 'launchState', row.state);
  if (row.budget) push(out, 'launchBudget', [row.budget, row.currency].filter(Boolean).join(' '));
  if (command === 'ads.schedule.shorten_approved') push(out, 'launchEnds', row.ends);
  return out;
}

// Zalo OA follower broadcast approval card (#8182): reads exact text, Social library image filename, button label & https
// link, live eligible follower count (excluding unfollows and opt-outs), VND cost estimate, monthly cap, and cooldown status
// directly from the database (never from AI-supplied proposal text).
async function zaloBroadcastAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const broadcastId = idOf(p.broadcastId);
  if (!broadcastId) return [];
  const { rows } = await sql<{
    channel: string | null;
    body: string;
    image_filename: string | null;
    button_label: string | null;
    button_url: string | null;
    recency_days: number;
    unit_cost_vnd: string | null;
    monthly_cap_vnd: string | null;
    cooldown_days: number | null;
    eligible_count: string;
    last_sent_at: Date | null;
  }>`
    SELECT cc.display_name AS channel,
           b.body AS body,
           f.filename AS image_filename,
           b.button_label AS button_label,
           b.button_url AS button_url,
           b.recency_days AS recency_days,
           COALESCE(cfg.unit_cost_vnd, b.unit_cost_vnd)::text AS unit_cost_vnd,
           COALESCE(cfg.monthly_cap_vnd, 0)::text AS monthly_cap_vnd,
           COALESCE(cfg.cooldown_days, 7) AS cooldown_days,
           (
             SELECT pg_catalog.count(DISTINCT ci.external_user_id)::text
             FROM ludy_kernel.conversation c
             INNER JOIN ludy_kernel.conversation_identity ci
               ON ci.org_id = c.org_id AND ci.id = c.identity_id
             WHERE c.org_id = b.org_id
               AND c.channel_connection_id = b.channel_connection_id
               AND c.kind = 'direct'
               AND ci.provider = 'zalo_oa'
               AND ci.erased_at IS NULL
               AND ci.external_user_id <> ''
               AND c.last_inbound_at IS NOT NULL
               AND c.last_inbound_at >= pg_catalog.now() - pg_catalog.make_interval(days => b.recency_days)
               AND NOT EXISTS (
                 SELECT 1 FROM ludy_kernel.zalo_broadcast_opt_out o
                 WHERE o.org_id = c.org_id
                   AND o.channel_connection_id = c.channel_connection_id
                   AND o.external_user_id_hash = ludy_kernel.mail_address_hash(
                     'zalo_broadcast:' || c.org_id::text || ':' || c.channel_connection_id::text || ':' || ci.external_user_id
                   )
               )
           ) AS eligible_count,
           (
             SELECT pg_catalog.max(COALESCE(b2.sent_at, b2.approved_at, b2.updated_at))
             FROM ludy_kernel.zalo_broadcast b2
             WHERE b2.org_id = b.org_id
               AND b2.channel_connection_id = b.channel_connection_id
               AND b2.id <> b.id
               AND b2.status IN ('queued', 'sending', 'sent', 'unknown')
           ) AS last_sent_at
    FROM ludy_kernel.zalo_broadcast b
    LEFT JOIN ludy_kernel.channel_connection cc ON cc.org_id = b.org_id AND cc.id = b.channel_connection_id
    LEFT JOIN ludy_kernel.zalo_broadcast_config cfg ON cfg.org_id = b.org_id AND cfg.channel_connection_id = b.channel_connection_id
    LEFT JOIN ludy_kernel.file f ON f.org_id = b.org_id AND f.id = b.media_file_id
    WHERE b.org_id = ${orgId}::uuid AND b.id = ${broadcastId}::uuid
    LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const count = Math.min(Number(row.eligible_count ?? 0), ZALO_BROADCAST_MAX_RECIPIENTS);
  const unit = money(row.unit_cost_vnd ?? '0');
  const cap = money(row.monthly_cap_vnd ?? '0');
  const cost = unit.times(count);
  const cooldownDays = row.cooldown_days ?? 7;
  const nextAllowed = row.last_sent_at ? new Date(row.last_sent_at.getTime() + cooldownDays * 86_400_000) : null;
  const cooldownActive = nextAllowed !== null && nextAllowed.getTime() > Date.now();
  const out: About = [];
  if (row.channel) push(out, 'channel', `zalo_oa: ${row.channel}`);
  push(out, 'zaloBroadcastText', row.body, 2000);
  if (row.image_filename) push(out, 'zaloBroadcastImage', row.image_filename, 200);
  if (row.button_label && row.button_url) push(out, 'zaloBroadcastButton', `${row.button_label} (${row.button_url})`, 2150);
  push(out, 'zaloBroadcastAudience', `${count} (${row.recency_days}d)`);
  push(out, 'zaloBroadcastCost', `${cost.toFixed(2)} VND`);
  push(out, 'zaloBroadcastCap', `${cap.toFixed(2)} VND`);
  if (cooldownActive && nextAllowed) push(out, 'zaloBroadcastCooldown', nextAllowed.toISOString());
  return out;
}

// Dy structured CRM custom field auto-fill proposal (#12122): resolves the target Contact, Company, or Deal name,
// each proposed field's label, field type, PDPL data class, current value, warning flags (archived, entity mismatch,
// human-verified lock, erased target), and citation so a human approves with full WYSIWYG context.
async function crmCustomFieldFillAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const entityType = typeof p.entityType === 'string' ? p.entityType : null;
  const entityId = idOf(p.entityId);
  if (!entityType || !entityId) return [];
  const out: About = [];
  let targetErased = false;
  if (entityType === 'deal') {
    const { rows } = await sql<{ title: string | null }>`
      SELECT title FROM ludy_crm.deal WHERE org_id = ${orgId}::uuid AND id = ${entityId}::uuid LIMIT 1`.execute(trx);
    const dealRow = rows[0];
    push(
      out,
      'customFieldTarget',
      dealRow
        ? dealRow.title
          ? `deal: ${dealRow.title}`
          : 'deal'
        : 'deal [WARNING: target record not found]',
    );
  } else {
    const { rows } = await sql<{ name: string | null; erased_at: Date | string | null }>`
      SELECT name, erased_at FROM ludy_kernel.party WHERE org_id = ${orgId}::uuid AND id = ${entityId}::uuid LIMIT 1`.execute(trx);
    const partyRow = rows[0];
    if (partyRow?.name) push(out, 'party', partyRow.name);
    targetErased = partyRow?.erased_at !== null && partyRow?.erased_at !== undefined;
    const targetSuffix = !partyRow
      ? ' [WARNING: target record not found]'
      : targetErased
        ? ' [WARNING: target party erased - approving will fail]'
        : '';
    push(out, 'customFieldTarget', `${entityType}${targetSuffix}`);
  }
  const entries = Array.isArray(p.values) ? p.values : [];
  const fieldIds = entries
    .map((e) => (e && typeof e === 'object' ? idOf((e as Record<string, unknown>).fieldId) : null))
    .filter((id): id is string => id !== null);
  if (fieldIds.length > 0) {
    const { rows: defs } = await sql<{
      id: string;
      name: string;
      field_type: string;
      data_class: string;
      entity_type: string;
      archived_at: Date | string | null;
      options: Array<{ key: string; label: string }> | null;
    }>`
      SELECT id, name, field_type, data_class, entity_type, archived_at, options
      FROM ludy_crm.custom_field_definition
      WHERE org_id = ${orgId}::uuid AND id = ANY(${fieldIds}::uuid[])`.execute(trx);
    const { rows: existing } = await sql<{
      field_id: string;
      text_value: string | null;
      numeric_value: string | null;
      date_value: string | Date | null;
      bool_value: boolean | null;
      option_key: string | null;
      human_verified_at: Date | string | null;
    }>`
      SELECT field_id, text_value, numeric_value, date_value, bool_value, option_key, human_verified_at
      FROM ludy_crm.custom_field_value
      WHERE org_id = ${orgId}::uuid
        AND entity_type = ${entityType}
        AND entity_id = ${entityId}::uuid
        AND field_id = ANY(${fieldIds}::uuid[])`.execute(trx);
    const defById = new Map(defs.map((d) => [d.id, d]));
    const currentByFieldId = new Map<string, string>();
    const humanVerifiedFieldIds = new Set<string>();
    for (const row of existing) {
      if (row.human_verified_at !== null && row.human_verified_at !== undefined) {
        humanVerifiedFieldIds.add(row.field_id);
      }
      const def = defById.get(row.field_id);
      let cur: string | null = null;
      if (row.text_value !== null) cur = row.text_value;
      else if (row.numeric_value !== null) {
        const rawNum = String(row.numeric_value);
        if (!rawNum.includes('.')) {
          cur = rawNum;
        } else {
          const trimmed =
            def?.field_type === 'number'
              ? rawNum.slice(0, rawNum.indexOf('.'))
              : rawNum.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
          cur = trimmed === '-0' ? '0' : trimmed;
        }
      } else if (row.date_value !== null) {
        cur = row.date_value instanceof Date ? row.date_value.toISOString().slice(0, 10) : String(row.date_value).slice(0, 10);
      } else if (row.bool_value !== null) cur = row.bool_value ? 'true' : 'false';
      else if (row.option_key !== null) {
        const opt = Array.isArray(def?.options) ? def.options.find((o) => o.key === row.option_key) : undefined;
        cur = opt ? opt.label : row.option_key;
      }
      if (cur !== null) currentByFieldId.set(row.field_id, cur);
    }
    const summaryParts: string[] = [];
    for (const raw of entries.slice(0, 10)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const fid = idOf(item.fieldId);
      const def = fid ? defById.get(fid) : undefined;
      const label = def?.name ?? fid ?? 'field';
      const metaTags: string[] = [];
      if (def) {
        metaTags.push(`[${def.field_type}]`);
        if (def.data_class === 'pii') metaTags.push('[PII]');
      }
      let val = typeof item.value === 'boolean' ? (item.value ? 'true' : 'false') : String(item.value ?? '');
      if (def?.field_type === 'select' && typeof item.value === 'string' && Array.isArray(def.options)) {
        const opt = def.options.find((o) => o.key === item.value);
        if (opt) val = opt.label;
      }
      const cur = fid ? currentByFieldId.get(fid) : undefined;
      const change = cur !== undefined ? `${cur} -> ${val}` : val;
      const warnings: string[] = [];
      if (!def) warnings.push('[WARNING: unknown field]');
      if (def?.archived_at !== null && def?.archived_at !== undefined) warnings.push('[WARNING: archived field]');
      if (def && def.entity_type !== entityType) warnings.push(`[WARNING: entity_type mismatch (${def.entity_type})]`);
      if (fid && humanVerifiedFieldIds.has(fid)) warnings.push('[WARNING: already human-verified - approving will fail]');
      if (targetErased) warnings.push('[WARNING: target party erased]');
      const cite = typeof item.citation === 'string' ? item.citation.trim() : '';
      const head = metaTags.length > 0 ? `${label} ${metaTags.join(' ')}` : label;
      const warnSuffix = warnings.length > 0 ? ` ${warnings.join(' ')}` : '';
      summaryParts.push(cite ? `${head}: ${change} ("${cite.slice(0, 80)}")${warnSuffix}` : `${head}: ${change}${warnSuffix}`);
    }
    if (summaryParts.length > 0) {
      // The joined list is never cut: the card hides the raw `values` when this is present, so a cut here would hide a write from the
      // approver (#12309). The size is bounded by the proposal itself (10 entries of bounded values and citations).
      out.push({ label: 'customFieldUpdates', value: markHiddenText(summaryParts.join('\n')) });
    }
  }
  if (typeof p.reason === 'string' && p.reason.trim()) push(out, 'fillEvidence', p.reason, 240);
  return out;
}

// Dy recurring retainer renewal quote + check-in proposal (#12304, Wave E2): resolves the retainer, customer party,
// renewal deal, computed quote total via decimal.js, line summary, and check-in draft so a human approver reviews every detail.
async function crmRetainerRenewalAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const retainerId = idOf(p.retainerId);
  const renewalDealId = idOf(p.renewalDealId);
  const partyId = idOf(p.partyId);
  const out: About = [];
  if (retainerId) {
    const { rows } = await sql<{ title: string | null; status: string | null; cadence: string | null }>`
      SELECT title, status, cadence FROM ludy_crm.retainer WHERE org_id = ${orgId}::uuid AND id = ${retainerId}::uuid LIMIT 1`.execute(trx);
    const r = rows[0];
    if (r?.title) {
      const suffix = r.status && r.status !== 'active' ? ` [${r.status}]` : '';
      push(out, 'retainerTitle', `${r.title}${suffix}`);
    }
  }
  if (partyId) {
    const { rows } = await sql<{ name: string | null; erased_at: Date | string | null }>`
      SELECT name, erased_at FROM ludy_kernel.party WHERE org_id = ${orgId}::uuid AND id = ${partyId}::uuid LIMIT 1`.execute(trx);
    const pt = rows[0];
    if (pt?.name) {
      push(out, 'party', pt.erased_at ? `${pt.name} [WARNING: erased]` : pt.name);
    }
  }
  if (typeof p.cadence === 'string' && p.cadence) push(out, 'retainerCadence', p.cadence, 40);
  if (typeof p.renewalDate === 'string' && p.renewalDate) push(out, 'renewalDate', p.renewalDate, 40);
  if (renewalDealId) {
    const { rows } = await sql<{ title: string | null }>`
      SELECT title FROM ludy_crm.deal WHERE org_id = ${orgId}::uuid AND id = ${renewalDealId}::uuid LIMIT 1`.execute(trx);
    push(out, 'renewalDeal', rows[0]?.title ?? renewalDealId);
  }
  const currency = typeof p.currency === 'string' && /^[A-Z]{3}$/.test(p.currency) ? p.currency : 'VND';
  const minor = CURRENCY_MINOR_UNITS[currency] ?? 2;
  const rawLines = Array.isArray(p.lines) ? p.lines : [];
  const summaryLines: string[] = [];
  const computed: Array<{ amount: string; vatAmount: string }> = [];
  let totalItemLines = 0;
  for (const raw of rawLines) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (item.kind !== 'item') continue;
    totalItemLines += 1;
    const desc = typeof item.description === 'string' ? item.description.trim() : '';
    const qty = typeof item.quantity === 'string' ? item.quantity : '0';
    const unitPrice = typeof item.unitPrice === 'string' ? item.unitPrice : '0';
    const discountPercent = typeof item.discountPercent === 'string' ? item.discountPercent : '0';
    const vatRateRaw = typeof item.vatRate === 'string' ? item.vatRate : QUOTE_DEFAULT_VAT;
    try {
      const normalizedVat = normalizeVatRate(vatRateRaw) ?? QUOTE_DEFAULT_VAT;
      const totals = computeLineTotals({
        quantity: qty,
        unitPrice,
        discountPercent,
        vatRate: normalizedVat,
        minorUnits: minor,
      });
      computed.push({ amount: totals.amount, vatAmount: totals.vatAmount });
      if (summaryLines.length < 20) {
        const unitLabel = typeof item.unit === 'string' && item.unit.trim() ? ` ${item.unit.trim()}` : '';
        summaryLines.push(`${desc} (${qty}${unitLabel} x ${money(unitPrice).toFixed(minor)} ${currency}, VAT ${normalizedVat})`);
      }
    } catch {
      if (summaryLines.length < 20 && desc) summaryLines.push(desc);
    }
  }
  if (summaryLines.length > 0) {
    const omitted = totalItemLines - summaryLines.length;
    if (omitted > 0) summaryLines.push(`... (+${omitted})`);
    push(out, 'renewalLines', summaryLines.join('\n'), 2000);
  }
  if (computed.length > 0) {
    const summed = sumLineTotals(computed);
    push(out, 'quoteTotal', `${money(summed.total).toFixed(minor)} ${currency}`, 80);
  }
  if (typeof p.checkinDraft === 'string' && p.checkinDraft.trim()) {
    push(out, 'renewalCheckin', p.checkinDraft, 1000);
  }
  return out;
}

// Prepaid service pack renewal outreach (#12506, Wave G2): reads the authoritative pack name, remaining/total sessions,
// expiry date, and customer contact directly from the database so the approver verifies grounded facts before sending.
async function crmServicePackRenewalAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const packId = idOf(p.packId);
  if (!packId) return [];
  const { rows } = await sql<{
    name: string;
    remaining_sessions: number;
    total_sessions: number;
    status: string;
    expires_at: string | null;
    party_name: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_erased_at: Date | string | null;
  }>`
    SELECT sp.name,
           sp.remaining_sessions,
           sp.total_sessions,
           sp.status,
           CASE WHEN sp.expires_at IS NOT NULL THEN to_char(sp.expires_at AT TIME ZONE 'UTC', ${ISO_UTC}) ELSE NULL END AS expires_at,
           pt.name AS party_name,
           pt.email AS party_email,
           pt.email_trust AS party_email_trust,
           pt.erased_at AS party_erased_at
      FROM ludy_crm.customer_service_pack sp
      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = sp.org_id AND pt0.id = sp.party_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
     WHERE sp.org_id = ${orgId}::uuid
       AND sp.id = ${packId}::uuid
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'servicePack', `${row.name}${row.status !== 'active' ? ` [${row.status}]` : ''}`, 160);
  push(out, 'servicePackRemaining', `${row.remaining_sessions}/${row.total_sessions}`, 40);
  if (row.expires_at) push(out, 'servicePackExpiresAt', row.expires_at.slice(0, 10), 40);
  if (row.party_name) push(out, 'party', row.party_erased_at ? `${row.party_name} [WARNING: erased]` : row.party_name);
  push(out, 'partyEmail', row.party_email);
  if (row.party_email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  return out;
}

// Group session waitlist seat-opening offer (#12628, Wave H2): reads the authoritative session title, start time,
// current confirmed/max capacity, and waitlisted attendee contact from the database for human approval.
async function crmGroupSessionWaitlistOfferAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const registrationId = idOf(p.registrationId);
  if (!registrationId) return [];
  const { rows } = await sql<{
    session_title: string;
    session_status: string;
    starts_at: string;
    max_attendees: number;
    confirmed_count: number;
    visitor_name: string | null;
    email: string | null;
    reg_status: string;
    party_erased_at: Date | string | null;
  }>`
    SELECT gs.title AS session_title,
           gs.status AS session_status,
           to_char(gs.starts_at AT TIME ZONE 'UTC', ${ISO_UTC}) AS starts_at,
           gs.max_attendees,
           (
             SELECT count(*)::int
               FROM ludy_crm.group_session_registration c
              WHERE c.org_id = gs.org_id
                AND c.session_id = gs.id
                AND c.status IN ('confirmed', 'checked_in', 'no_show')
                AND NOT (
                  c.status = 'confirmed'
                  AND c.deposit_status = 'pending'
                  AND c.deposit_expires_at IS NOT NULL
                  AND c.deposit_expires_at <= pg_catalog.now()
                )
           ) AS confirmed_count,
           r.visitor_name,
           r.email,
           r.status AS reg_status,
           pt.erased_at AS party_erased_at
      FROM ludy_crm.group_session_registration r
      JOIN ludy_crm.group_session gs ON gs.org_id = r.org_id AND gs.id = r.session_id
      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = r.org_id AND pt0.id = r.party_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
     WHERE r.org_id = ${orgId}::uuid
       AND r.id = ${registrationId}::uuid
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'groupSession', `${row.session_title}${row.session_status !== 'scheduled' ? ` [${row.session_status}]` : ''}`, 160);
  push(out, 'groupSessionStartsAt', row.starts_at, 40);
  push(out, 'groupSessionCapacity', `${row.confirmed_count}/${row.max_attendees}`, 40);
  if (row.visitor_name) {
    const suffix = row.party_erased_at ? ' [WARNING: erased]' : row.reg_status !== 'waitlisted' ? ` [${row.reg_status}]` : '';
    push(out, 'guest', `${row.visitor_name}${suffix}`);
  }
  push(out, 'guestEmail', row.email);
  return out;
}

async function crmGiftCardExpiryReminderAbout(trx: Transaction<Database>, orgId: string, payload: Record<string, unknown>): Promise<About> {
  const giftCardId = idOf(payload.giftCardId);
  if (!giftCardId) return [];
  const { rows } = await sql<{
    kind: string;
    code_norm: string;
    balance_amount: string;
    currency: string;
    status: string;
    expires_at: string | null;
    party_name: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_erased_at: Date | string | null;
  }>`
    SELECT gc.kind,
           gc.code_norm,
           pg_catalog.trim_scale(gc.balance_amount)::text AS balance_amount,
           gc.currency,
           gc.status,
           CASE WHEN gc.expires_at IS NOT NULL THEN to_char(gc.expires_at AT TIME ZONE 'UTC', ${ISO_UTC}) ELSE NULL END AS expires_at,
           pt.name AS party_name,
           pt.email AS party_email,
           pt.email_trust AS party_email_trust,
           pt.erased_at AS party_erased_at
      FROM ludy_crm.gift_card gc
      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = gc.org_id AND pt0.id = gc.party_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
     WHERE gc.org_id = ${orgId}::uuid
       AND gc.id = ${giftCardId}::uuid
       AND gc.erased_at IS NULL
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'giftCard', `${row.code_norm} (${row.kind === 'store_credit' ? 'store_credit' : 'gift_card'})${row.status !== 'active' ? ` [${row.status}]` : ''}`, 160);
  push(out, 'giftCardBalance', `${row.balance_amount} ${row.currency}`, 60);
  if (row.expires_at) push(out, 'giftCardExpiresAt', row.expires_at.slice(0, 10), 40);
  if (row.party_name) push(out, 'party', row.party_erased_at ? `${row.party_name} [WARNING: erased]` : row.party_name);
  push(out, 'partyEmail', row.party_email);
  if (row.party_email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  return out;
}

// Restock waitlist back-in-stock notice (#12849, Wave I5): reads authoritative catalog item, page slug,
// waitlist status, and canonical contact from the database for human approval.
async function crmRestockWaitlistNoticeAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const waitlistId = idOf(p.waitlistId);
  if (!waitlistId) return [];
  const { rows } = await sql<{
    status: string;
    item_title: string | null;
    page_slug: string | null;
    party_name: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_erased_at: string | null;
  }>`
    SELECT rw.status,
           ci.display_title AS item_title,
           lp.slug AS page_slug,
           pt.name AS party_name,
           pt.email AS party_email,
           pt.email_trust AS party_email_trust,
           pt.erased_at AS party_erased_at
      FROM ludy_crm.restock_waitlist rw
      LEFT JOIN ludy_social.landing_page_catalog_item ci ON ci.org_id = rw.org_id AND ci.id = rw.catalog_item_id
      LEFT JOIN ludy_social.landing_page lp ON lp.org_id = rw.org_id AND lp.id = rw.page_id
      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = rw.org_id AND pt0.id = rw.party_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
     WHERE rw.org_id = ${orgId}::uuid
       AND rw.id = ${waitlistId}::uuid
       AND rw.status <> 'erased'
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  if (row.item_title) push(out, 'restockItem', row.item_title, 160);
  if (row.page_slug) push(out, 'restockPage', `/p/${row.page_slug}`, 80);
  push(out, 'restockWaitlistStatus', row.status, 32);
  if (row.party_name) push(out, 'party', row.party_erased_at ? `${row.party_name} [WARNING: erased]` : row.party_name);
  push(out, 'partyEmail', row.party_email);
  if (row.party_email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  return out;
}

async function crmAffiliateSettlementNoticeAbout(trx: Transaction<Database>, orgId: string, p: Record<string, unknown>): Promise<About> {
  const affiliatePartnerId = idOf(p.affiliatePartnerId);
  const statementMonth = typeof p.statementMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(p.statementMonth)
    ? p.statementMonth
    : null;
  if (!affiliatePartnerId) return [];
  const { rows } = await sql<{
    code_norm: string;
    status: string;
    rate_kind: string;
    rate_value: string;
    party_name: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_erased_at: Date | string | null;
  }>`
    SELECT ap.code_norm,
           ap.status,
           ap.rate_kind,
           pg_catalog.trim_scale(ap.rate_value)::text AS rate_value,
           pt.name AS party_name,
           pt.email AS party_email,
           pt.email_trust AS party_email_trust,
           pt.erased_at AS party_erased_at
      FROM ludy_crm.affiliate_partner ap
      LEFT JOIN ludy_kernel.party pt0 ON pt0.org_id = ap.org_id AND pt0.id = ap.party_id
      LEFT JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
     WHERE ap.org_id = ${orgId}::uuid
       AND ap.id = ${affiliatePartnerId}::uuid
       AND ap.erased_at IS NULL
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  const rateLabel = row.rate_kind === 'percent' ? `${row.rate_value}%` : `${row.rate_value} VND`;
  push(out, 'affiliatePartner', `${row.code_norm} (${rateLabel})${row.status !== 'active' ? ` [${row.status}]` : ''}`, 160);
  if (statementMonth) push(out, 'statementMonth', statementMonth, 20);
  if (row.party_name) push(out, 'party', row.party_erased_at ? `${row.party_name} [WARNING: erased]` : row.party_name);
  push(out, 'partyEmail', row.party_email);
  if (row.party_email_trust === 'unverified') push(out, 'contactEmailTrust', 'unverified');
  return out;
}

async function crmLifecycleReminderAbout(trx: Transaction<Database>, orgId: string, payload: Record<string, unknown>): Promise<About> {
  const partyId = idOf(payload.partyId);
  if (!partyId) return [];
  const contactPointId = idOf(payload.contactPointId);
  const quotePresetId = idOf(payload.quotePresetId);
  const promoCodeId = idOf(payload.promoCodeId);
  const { rows } = await sql<{
    party_name: string | null;
    party_email: string | null;
    party_email_trust: string | null;
    party_erased_at: Date | string | null;
    target_email: string | null;
    target_source_trust: string | null;
    target_verified_at: Date | string | null;
    preset_name: string | null;
    promo_code: string | null;
  }>`
    SELECT pt.name AS party_name,
           pt.email AS party_email,
           pt.email_trust AS party_email_trust,
           pt.erased_at AS party_erased_at,
           target_cp.value_norm AS target_email,
           target_cp.source_trust AS target_source_trust,
           target_cp.verified_at AS target_verified_at,
           qp.name AS preset_name,
           pc.code AS promo_code
      FROM ludy_kernel.party pt0
      JOIN ludy_kernel.party pt ON pt.org_id = pt0.org_id AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
      LEFT JOIN LATERAL (
        SELECT cp.value_norm,
               cp.source_trust,
               cp.verified_at
          FROM ludy_kernel.party pm
          JOIN ludy_kernel.contact_point cp
            ON cp.org_id = pm.org_id
           AND cp.party_id = pm.id
           AND cp.kind = 'email'
           AND cp.erased_at IS NULL
           AND cp.value_norm IS NOT NULL
           AND pg_catalog.btrim(cp.value_norm) <> ''
          JOIN ludy_email.subscription s
            ON s.org_id = cp.org_id
           AND s.contact_point_id = cp.id
           AND s.status = 'subscribed'
          JOIN ludy_email.topic tp
            ON tp.org_id = s.org_id
           AND tp.id = s.topic_id
           AND tp.archived_at IS NULL
         WHERE pm.org_id = pt.org_id
           AND pm.erased_at IS NULL
           AND COALESCE(pm.duplicate_of, pm.id) = pt.id
           AND (${contactPointId}::uuid IS NULL OR cp.id = ${contactPointId}::uuid)
         ORDER BY
           (pt.email IS NOT NULL AND pg_catalog.btrim(pt.email) <> '' AND pg_catalog.lower(pg_catalog.btrim(cp.value_norm)) = pg_catalog.lower(pg_catalog.btrim(pt.email))) DESC,
           (pm.duplicate_of IS NULL) DESC,
           tp.is_default DESC,
           s.updated_at DESC,
           cp.id ASC
         LIMIT 1
      ) target_cp ON true
      LEFT JOIN ludy_crm.quote_preset qp ON qp.org_id = pt0.org_id AND qp.id = ${quotePresetId}::uuid
      LEFT JOIN ludy_crm.promo_code pc ON pc.org_id = pt0.org_id AND pc.id = ${promoCodeId}::uuid
     WHERE pt0.org_id = ${orgId}::uuid
       AND pt0.id = ${partyId}::uuid
     LIMIT 1`.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  if (typeof payload.kind === 'string') push(out, 'lifecycleKind', payload.kind, 40);
  if (typeof payload.dueOn === 'string') push(out, 'dueOn', payload.dueOn.slice(0, 10), 40);
  if (row.preset_name) push(out, 'product', row.preset_name, 160);
  if (row.promo_code) push(out, 'promoCode', row.promo_code, 64);
  if (typeof payload.checkoutSlug === 'string' && payload.checkoutSlug.trim()) {
    push(out, 'checkoutPath', `/p/${payload.checkoutSlug.trim()}`, 140);
  }
  if (row.party_name) push(out, 'party', row.party_erased_at ? `${row.party_name} [WARNING: erased]` : row.party_name);
  const targetEmail = row.target_email?.trim() || null;
  const partyEmail = row.party_email?.trim() || null;
  push(out, 'partyEmail', targetEmail);
  if ((contactPointId && targetEmail === null) || (targetEmail !== null && partyEmail !== null && targetEmail.toLowerCase() !== partyEmail.toLowerCase())) {
    push(out, 'recipientMismatch', 'yes');
  }
  if (
    targetEmail !== null &&
    ((row.target_source_trust === 'external' && row.target_verified_at === null) ||
      (row.party_email_trust === 'unverified' && partyEmail !== null && targetEmail.toLowerCase() === partyEmail.toLowerCase()))
  ) {
    push(out, 'contactEmailTrust', 'unverified');
  }
  return out;
}

async function conversionDestinationAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
): Promise<About> {
  const destinationId = idOf(p.destinationId);
  if (!destinationId) return [];
  const { rows } = await sql<{
    label: string | null;
    platform: string | null;
    enabled: boolean;
    test_mode: boolean;
    consecutive_failures: number;
  }>`
    SELECT label, platform, enabled, test_mode, consecutive_failures
    FROM ludy_ads.conversion_destination
    WHERE org_id = ${orgId}::uuid AND id = ${destinationId}::uuid
    LIMIT 1
  `.execute(trx);
  const row = rows[0];
  const out: About = [];
  if (row) {
    push(out, 'conversionDestination', row.label);
    push(out, 'conversionPlatform', row.platform);
    push(
      out,
      'conversionStatus',
      row.enabled ? (row.test_mode ? 'enabled_test' : 'enabled_live') : 'paused',
    );
    if (row.consecutive_failures > 0) {
      push(out, 'conversionFailures', String(row.consecutive_failures));
    }
  }
  return out;
}

async function financeEInvoiceDraftAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
): Promise<About> {
  const buyer =
    typeof p.buyer === 'object' && p.buyer !== null && !Array.isArray(p.buyer)
      ? (p.buyer as Record<string, unknown>)
      : null;
  const partyId = idOf(buyer?.partyId);
  const out: About = [];
  if (partyId) {
    const row = await trx
      .selectFrom('ludy_kernel.party')
      .select(['name', 'email'])
      .where('org_id', '=', orgId)
      .where('id', '=', partyId)
      .executeTakeFirst();
    if (row) {
      push(out, 'party', row.name);
      push(out, 'partyEmail', row.email);
      return out;
    }
  }
  if (typeof buyer?.name === 'string') push(out, 'party', buyer.name);
  if (typeof buyer?.email === 'string') push(out, 'partyEmail', buyer.email);
  return out;
}

async function financePaymentReminderAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
): Promise<About> {
  const partyId = idOf(p.partyId);
  if (!partyId) return [];
  const { rows } = await sql<{ name: string | null; email: string | null }>`
    SELECT pt.name, pt.email
    FROM ludy_kernel.party pt0
    JOIN ludy_kernel.party pt
      ON pt.org_id = pt0.org_id
     AND pt.id = COALESCE(pt0.duplicate_of, pt0.id)
    WHERE pt0.org_id = ${orgId}::uuid
      AND pt0.id = ${partyId}::uuid
    LIMIT 1
  `.execute(trx);
  const row = rows[0];
  if (!row) return [];
  const out: About = [];
  push(out, 'party', row.name);
  const pinnedEmail =
    typeof p.expectedRecipientEmail === 'string' && p.expectedRecipientEmail.trim() !== ''
      ? p.expectedRecipientEmail.trim().toLowerCase()
      : null;
  const liveEmail = row.email?.trim() || null;
  push(out, 'partyEmail', liveEmail ?? pinnedEmail);
  if (pinnedEmail !== null && (liveEmail === null || liveEmail.toLowerCase() !== pinnedEmail)) {
    push(out, 'recipientMismatch', 'yes');
  }
  return out;
}

async function signEnvelopeDraftAbout(
  trx: Transaction<Database>,
  orgId: string,
  p: Record<string, unknown>,
): Promise<About> {
  const out: About = [];
  if (typeof p.title === 'string') push(out, 'title', p.title, 200);
  const templateId = idOf(p.templateId);
  if (templateId) {
    const tpl = await trx
      .selectFrom('ludy_sign.template')
      .select('title')
      .where('org_id', '=', orgId)
      .where('id', '=', templateId)
      .executeTakeFirst();
    if (tpl) push(out, 'template', tpl.title, 200);
  }
  const sourceEnvelopeId = idOf(p.sourceEnvelopeId);
  if (sourceEnvelopeId) {
    const env = await trx
      .selectFrom('ludy_sign.envelope')
      .select(['source_kind', 'retained_org_visible'])
      .where('org_id', '=', orgId)
      .where('id', '=', sourceEnvelopeId)
      .executeTakeFirst();
    // Never surface titles from confidential hr_contract, meeting_minutes, or private retained envelopes.
    if (
      env &&
      env.source_kind !== 'hr_contract' &&
      env.source_kind !== 'meeting_minutes' &&
      env.retained_org_visible !== false
    ) {
      const envSafe = await trx
        .selectFrom('ludy_sign.envelope')
        .select('title')
        .where('org_id', '=', orgId)
        .where('id', '=', sourceEnvelopeId)
        .executeTakeFirst();
      if (envSafe) push(out, 'sourceEnvelope', envSafe.title, 200);
    }
  }
  const partyId = idOf(p.partyId);
  if (partyId) {
    const party = await trx
      .selectFrom('ludy_kernel.party')
      .select(['name', 'email'])
      .where('org_id', '=', orgId)
      .where('id', '=', partyId)
      .executeTakeFirst();
    if (party) {
      push(out, 'party', party.name);
      push(out, 'partyEmail', party.email);
    }
  }
  if (typeof p.contractValue === 'string' && p.contractValue.trim().length > 0) {
    const currency = typeof p.currency === 'string' && p.currency.trim().length > 0 ? p.currency.trim().toUpperCase() : 'VND';
    push(out, 'amount', `${p.contractValue.trim()} ${currency}`, 64);
  }
  if (typeof p.renewalBrief === 'string' && p.renewalBrief.trim().length > 0) {
    push(out, 'renewalBrief', p.renewalBrief, 600);
  }
  return out;
}
