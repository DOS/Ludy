// SPDX-License-Identifier: AGPL-3.0-only
// The tools an AI app uses to ASK for an Engage step that needs a person (epic #3857, E4 #3863; ADR-0051 decision 10, owner decision 2026-11-19, "Cho làm, việc lớn chờ duyệt"): a reply to a customer, a
// private reply, hiding a comment, sending a quote, moving or cancelling a booking, sending a post to review, scheduling it, sending an approved Email campaign, and the ads that only stop or reduce spend (the four that start or raise spend are not offered, by decision: a person launches from Ludy). Each tool runs the proposal-only
// twin of its command (`<command>_approved`) as the grant: the runtime never runs it, it runs kernel.mcp.propose in its place, which leaves ONE pending proposal marked tainted and naming the grant, the
// client and its host. A person approves it in Ludy (the Inbox); only then does the original command run, as that person, with every check it has (the reply window, the platform's limits, the caps, the kill
// switch). The tool answers `{ proposalId, status: 'pending' }`: asked, not done. The arguments are the original command's own strict input, checked here before anything runs.
import { z } from 'zod';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import { conversationProposalCommands } from '@ludy/kernel';
import { zId, type DirectOrderLineInput, type EmailSequenceStepInput, type EmailSequenceTriggerConfig, type EmailSequenceTriggerKind, type McpWhatsAppTemplateStatus, type McpWriteScopeId, type McpZnsStatus, type OrderZnsNoticeType, type WhatsAppTemplateNoticeType } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { adsEngageProposalCommands } from '@ludy/mod-ads';
import { assertDirectOrderProposalLinesValid, crmEngageProposalCommands } from '@ludy/mod-crm';
import { assertEmailSequenceProposalStepsValid, assertEmailSequenceProposalTriggerValid, emailEngageProposalCommands } from '@ludy/mod-email';
import { occasionPackApplyApproved, postSubmitApproved, variantScheduleApproved } from '@ludy/mod-social';
import type { ToolDescriptor } from './mcp-protocol.ts';

const PROPOSED = {
  type: 'object',
  properties: { proposalId: { type: 'string' }, status: { enum: ['pending'] } },
  required: ['proposalId', 'status'],
};

const HOW =
  ' It does NOT do this: it leaves ONE proposal that waits in Ludy for a person (an owner or an admin) to approve or reject, marked as an AI\'s and not trusted, and answers { proposalId, status: "pending" }. ' +
  'Only an approval makes it happen, once, and the usual checks run then, so it can still be refused; read the thread or the record again before you ask. A change is a new proposal, not an edit. A person sees what you send exactly as you wrote it. ' +
  'At most 20 proposals of this connection wait at once.';

interface ToolSpec {
  command: string;
  tool: string;
  title: string;
  description: string;
  module?: string;
  prepared?: true;
  argsSchema?: z.ZodType<Record<string, unknown>>;
}

// Every twin of ENGAGE_PROPOSALS has a tool (a test pins it). A tool is listed only when the client can read the ids it needs: a quote's `version` is in ludy_quote (E1, #4150) and a launch's ids are in
// ludy_ads_launches (E4b, #4147).

const SPECS: readonly ToolSpec[] = [
  {
    command: 'kernel.conversation.reply_approved',
    tool: 'ludy_conversation_reply',
    title: 'Propose a reply to a customer',
    description:
      'Proposes a reply to a customer in an inbox thread (conversationId from ludy_conversations_list; body: the exact text the customer will read; lastSeenSeq: the number of the last message you read, so a newer message refuses the reply; draftId, savedReplyId, and citedItemIds are optional; ludy_saved_replies lists the business\'s own saved answers, and its id goes in savedReplyId when your reply is that text; when answering an FAQ or policy question, call ludy_help_articles_search first and cite the verified Help Center article URL from that tool instead of guessing policies or links; when answering a price or stock question using ludy_items_list, pass the cited item IDs in citedItemIds and state stock as provisional on hand now without guaranteeing availability; the approval card deterministically checks every price/stock figure against those sources and flags mismatches or availability promises with a red flag that blocks one-click approval). Customer-facing: write it as the organization would, in the customer\'s language, with no placeholders left. On a comment thread (kind comment_thread in ludy_conversations_list) the reply is PUBLIC under the post: everyone who sees the post can read it, so keep it short and never put a customer\'s phone number, email or order details in it (offer ludy_conversation_reply_privately or a private channel for those). A reply that still holds the {tên} placeholder is refused at once. The platform\'s reply window and its length limit for that channel are checked only when a person approves: a reply that is too long is refused then and stays pending, so keep the text within the limit.' +
      HOW,
  },
  {
    command: 'kernel.conversation.reply_privately_approved',
    tool: 'ludy_conversation_reply_privately',
    title: 'Propose a private reply to a comment',
    description:
      'Proposes a private Messenger reply to a customer\'s comment on a Facebook Page post (messageId: the id of the comment message from ludy_conversation; body: the exact text; citedItemIds is optional: when answering a price or stock question using ludy_items_list, pass the cited item IDs in citedItemIds so the approval card and approval gate deterministically ground figures against those sources; when answering an FAQ or policy question, call ludy_help_articles_search first and cite the verified Help Center article URL instead of guessing policies or links). Allowed by the platform only within seven days of the comment.' + HOW,
  },
  {
    command: 'kernel.conversation.hide_approved',
    tool: 'ludy_conversation_hide',
    title: 'Propose hiding or showing a comment',
    description: 'Proposes hiding (hidden: true) or showing again (hidden: false) a customer\'s comment on the platform (messageId: the id of the comment message from ludy_conversation).' + HOW,
  },
  {
    command: 'kernel.conversation.follow_up_approved',
    tool: 'ludy_conversation_follow_up',
    title: 'Propose a task for the team about a conversation',
    description:
      'Proposes a task for the team that links back to an inbox thread (conversationId from ludy_conversations_list; title: the exact text of the task, written as a short instruction to a colleague, at most 300 characters; assigneePositionId: the id of the seat that gets it, an id from ludy_seats_list, when a person asked for that seat or its title plainly names the right one, otherwise null, which sends it to the owner at the root of the chart; due: an optional ISO time with an offset). The task is created, and the seat\'s holder (a person or an AI coworker) is told, only when a person approves; the task is then marked as written by an AI.' +
      HOW,
  },
  {
    command: 'kernel.party.fill_contact_approved',
    tool: 'ludy_party_fill_contact_propose',
    title: 'Propose filling a contact email or phone from a conversation',
    description:
      'Proposes filling a missing email and/or phone number on ONE existing contact (partyId from ludy_parties_list) using details that appear in an Inbox conversation (conversationId from ludy_conversations_list), including unlinked or AI-linked threads that ludy_party_fill_contact refuses. Every proposed email or phone must actually appear in the thread\'s verified sender or inbound customer messages, and an existing email or phone is never overwritten. When a person confirms the proposal in one click, the contact details are saved as confirmed.' +
      HOW,
  },
  {
    command: 'kernel.zalo.broadcast_send_approved',
    tool: 'ludy_zalo_broadcast_send',
    title: 'Propose sending a Zalo OA follower broadcast',
    description:
      'Proposes sending a saved Zalo OA follower broadcast draft (broadcastId and revision from ludy_zalo_broadcast_draft_save). Refused at proposal creation, at approval, and again before delivery if the draft revision changed, broadcasts are disabled, unit cost or monthly VND cap is 0 or exceeded, the 7-day per-OA cooldown is active, or zero eligible followers remain. The approval card in Ludy reads the exact text, image, full button link, live follower count, and VND cost directly from the database so an owner or admin approves the spend before Zalo is called.' +
      HOW,
  },
  {
    command: 'kernel.conversation.request_info_approved',
    tool: 'ludy_conversation_request_info',
    title: 'Propose sending the Zalo OA share-info card',
    description:
      'Proposes sending the organization\'s fixed Zalo OA share-info card (request_user_info) in a Zalo OA direct thread (conversationId from ludy_conversations_list) so the customer can share their name, phone, and address with Decree 13 consent. Takes no custom text: the card always uses the fixed owner-configured title and subtitle stored in Ludy settings, never AI text. Only available on active Zalo OA direct threads inside the 48-hour free reply window; refused at approval otherwise.' +
      HOW,
  },
  {
    command: 'crm.quote.send_approved',
    tool: 'ludy_quote_send',
    title: 'Propose sending a quote',
    description:
      'Proposes sending a DRAFT quote to the customer (quoteId and `version` from ludy_quote: the version you read, so a quote someone changed since is refused; via: "email" mails it to `to`, or to the customer\'s email on file when `to` is left out, and "link" makes a link a person shares). Customer-facing: the customer reads the quote exactly as it stands when a person approves. A quote with no item, a total of zero, a validity day in the past or no valid email for "email" refuses it then.' + HOW,
    module: 'crm',
  },
  {
    command: 'crm.quote.accept_approved',
    tool: 'ludy_quote_accept',
    title: 'Propose recording that a customer accepted a quote',
    description:
      'Proposes recording that the customer accepted a SENT quote, which creates the sales order when a person approves (quoteId and `version` from ludy_quote: the version you read; messageId: the id of the customer\'s own message (from ludy_conversation) in which they say yes, which a person reads beside the quote. It must be an incoming message in a thread a person linked to the quote\'s customer, written after the quote was last sent; otherwise it is refused then. acceptedOn: the day the customer said yes, optional, never after today; acceptedVia: chat, email, phone, in_person or other, optional). A quote that expired, was edited, replaced or already decided is refused then. Never propose it for a message that only asks a question or negotiates.' + HOW,
    module: 'crm',
  },
  {
    command: 'crm.sales_order.create_direct_approved',
    tool: 'ludy_sales_order_create_direct',
    title: 'Propose creating a direct sales order from a chat conversation',
    description:
      'Proposes creating a confirmed sales order directly from an Inbox conversation without a prior quote or deal (conversationId and messageId from ludy_conversation: messageId MUST cite the customer\'s own incoming, non-removed message asking to place the order; lines: 1 to 20 lines and <= 7500 serialized JSON chars with at least one priced item line having kind "item", description, quantity and unitPrice as decimal strings and vatRate (required on every item line: take it from the quote presets or the customer\'s earlier orders, otherwise ask the person), optional unit, discountPercent, and stockItemId; currency is required (ludy_about gives the base currency) so the approver sees exactly the total that will be stored; optional partyId, dealId, buyerName, buyerPhone, buyerAddress, buyerEmail, orderDate, acceptedVia). When a person approves, the server verifies the cited message, auto-creates and links a person contact if the thread is unlinked, allocates the DH-YYYY-NNNN order number, and computes all totals deterministically via decimal.js. Never propose it for a message that only asks a price or has not confirmed items.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.event_type.create_approved',
    tool: 'ludy_booking_type_create',
    title: 'Propose creating a booking event type',
    description:
      'Proposes creating a public booking event type for the organization (all arguments optional: leave empty `{}` to propose the default 30-minute type derived from the organization\'s name and slug, with default working hours, 2-hour minimum notice, 30-day booking horizon, and in-person format; or pass optional title, slug, durationMin, minNoticeMin, horizonDays, locationKind ("in_person", "phone", or "video"), locationValue, or description). The event type is created with the approving owner or admin as host only when a person approves, and remains editable later in Ludy settings; after approval you can read its slug via ludy_booking_slots and propose sharing its link via ludy_conversation_reply.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.create_approved',
    tool: 'ludy_booking_create',
    title: 'Propose creating a booking for a known contact',
    description:
      'Proposes booking a meeting for an existing contact on an active event type (eventTypeId and startsAt: an ISO time with an offset, a free time from ludy_booking_slots; partyId from ludy_parties_list or ludy_party_create, a contact with a valid email on file; note and timeZone are optional). The booking is confirmed and the guest is mailed when a person approves; a time already taken, an archived event type, or a contact without an email refuses it then.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.move_approved',
    tool: 'ludy_booking_move',
    title: 'Propose moving a booking',
    description: 'Proposes moving a confirmed booking to a new start time (bookingId from ludy_bookings_list; startsAt: an ISO time with an offset, a free time from ludy_booking_slots). The guest is mailed the new time when a person approves; a time already taken or outside working hours refuses it.' + HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.cancel_approved',
    tool: 'ludy_booking_cancel',
    title: 'Propose cancelling a booking',
    description: 'Proposes cancelling a confirmed booking that has not started (bookingId from ludy_bookings_list). The guest is mailed the cancellation when a person approves.' + HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.rebook_invite_approved',
    tool: 'ludy_booking_rebook_invite',
    title: 'Propose sending a rebook invite email for a missed or cancelled booking',
    description:
      'Proposes sending ONE rebook invite email to the guest of a no_show or cancelled booking (bookingId from ludy_bookings_list; optional short note up to 500 characters) using Ludy\'s fixed template and the active event type\'s public booking link. Use after `engage.booking_no_show` or a cancellation when `rebookInvitedAt` is null. When a person approves, Ludy refuses if the booking already received a rebook invite, the event type is inactive, the guest has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.send_deposit_reminder_approved',
    tool: 'ludy_booking_send_deposit_reminder',
    title: 'Propose sending a deposit reminder email for a pending booking hold',
    description:
      'Proposes sending ONE transactional deposit reminder email to the guest of an awaiting_deposit booking whose deposit is still pending and unexpired (bookingId from `engage.booking_deposit_pending` wake events or `ludy_bookings_list`; optional short note up to 500 characters) using Ludy\'s fixed template with exact VND deposit amount, LDYDL transfer memo, hold expiry time, and public manage/VietQR link (#m=<token>). Use after `engage.booking_deposit_pending` when `depositRemindedAt` is null. When a person approves, Ludy refuses if the booking is no longer awaiting a pending unexpired deposit, already received a deposit reminder, has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.service_pack.send_renewal_approved',
    tool: 'ludy_crm_service_pack_send_renewal',
    title: 'Propose sending a prepaid service package renewal reminder email',
    description:
      'Proposes sending a grounded renewal reminder email (and optionally creating a draft renewal quote when `createQuote: true`) for a customer service pack (packId from `engage.pack_low_or_expiring` wake events or `ludy_crm_service_packs`; optional subject and body grounded strictly on exact remainingSessions and expiresAt, or omit to use Ludy\'s deterministic grounded template). When a person approves, Ludy refuses if the pack is cancelled, the customer is erased or has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.group_session.send_waitlist_offer_approved',
    tool: 'ludy_crm_group_session_send_waitlist_offer',
    title: 'Propose sending a waitlist seat-opening offer email for a group session',
    description:
      'Proposes sending ONE grounded transactional waitlist seat-opening offer email to the waitlisted attendee named by registrationId (from `engage.session_waitlist_opening` wake events or `ludy_crm_group_sessions`; required subject and body grounded strictly on exact remainingSeats and maxAttendees). When a person approves, Ludy refuses if the session is no longer scheduled or has no remaining seats, the registration is not waitlisted, the customer is erased or has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.gift_card.send_expiry_reminder_approved',
    tool: 'ludy_crm_gift_card_send_expiry_reminder',
    title: 'Propose sending a digital gift card or store credit expiry reminder email',
    description:
      'Proposes sending a grounded expiry reminder email for an active digital gift card or prepaid store credit wallet (giftCardId from `engage.gift_card_expiring` wake events or `ludy_crm_gift_cards`; omit subject/body to use Ludy\'s deterministic grounded template, or pass custom subject/body together with exact `expectedBalanceAmount` and optional `expectedExpiresAt` from `ludy_crm_gift_cards` so stale balances are rejected at approval time). When a person approves, Ludy refuses if the card balance/expiry changed, is voided/expired/depleted, the customer is erased or has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.affiliate.send_settlement_notice_approved',
    tool: 'ludy_crm_affiliate_send_settlement_notice',
    title: 'Propose sending a monthly CTV / KOC affiliate commission statement email',
    description:
      'Proposes sending a grounded monthly commission statement email to an external CTV / KOC collaborator (affiliatePartnerId and statementMonth YYYY-MM from `engage.affiliate_settlement_due` wake events or `ludy_crm_affiliates`; omit subject/body to use Ludy\'s deterministic grounded template, or pass custom subject/body together with exact `expectedNetPayableVnd` and `expectedSettled` from `ludy_crm_affiliates` so stale statements or settled-state flips are rejected at approval time). When an owner/admin approves, Ludy refuses if the net payable or settled status changed, the statement is empty, the partner is erased or has no valid email, or the address is suppressed or unsubscribed (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.lifecycle.send_reminder_approved',
    tool: 'ludy_crm_lifecycle_send_reminder',
    title: 'Propose sending a 1-to-1 birthday perk or consumable reorder reminder email',
    description:
      'Proposes sending ONE grounded 1-to-1 customer birthday perk or consumable product reorder reminder email (partyId, pinned contactPointId, kind: birthday | reorder, cycleKey, dueOn, optional quotePresetId/sourceOrderId from `ludy_crm_lifecycle_due`, optional party-restricted promoCodeId, and optional published `/p/<slug>` checkoutSlug). Omit subject/body to use Ludy\'s deterministic template, or supply custom subject/body for human review. When a person approves, Ludy refuses if the customer is erased, the pinned contactPointId changed or is no longer subscribed, the address is suppressed or unsubscribed (fail-closed), the promo code belongs to another party, or a reminder for that cycle was already sent.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.restock_waitlist.send_notice_approved',
    tool: 'ludy_crm_restock_waitlist_send_notice',
    title: 'Propose sending a back-in-stock restock waitlist email notice',
    description:
      'Proposes sending a grounded back-in-stock email notice to one opted-in contact waiting on a restocked mini-catalog item (waitlistId from `ludy_crm_restock_waitlist`; omit subject/bodyText to use Ludy\'s deterministic grounded template, or pass custom subject/bodyText). When a person approves, Ludy verifies the item is back in stock, the waitlist entry is still waiting, the contact is not PDPL-erased and has a valid non-suppressed email, then queues the transactional notice email (fail-closed).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.booking.zns_remind_approved',
    tool: 'ludy_booking_zns_remind',
    title: 'Propose sending a one-off Zalo ZNS booking reminder',
    description:
      'Proposes sending one Zalo ZNS booking reminder for a confirmed upcoming booking (bookingId from ludy_bookings_list) using the organization\'s fixed Zalo-approved template (never AI text). Only propose when `consentProven` is true in ludy_bookings_list (confirmed by a member or matching a verified Zalo OA shared phone). When `consentProven` is false (an unproven typed phone), do NOT call this tool; propose `ludy_conversation_reply` asking the customer to confirm in Zalo instead. When a person approves, Ludy checks that ZNS reminders are enabled, the phone has proven PDPL consent with a valid Vietnamese mobile number, and both the per-phone monthly ceiling and the organization\'s monthly VND spend cap have room (otherwise it is refused).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.order.zns_notify_approved',
    tool: 'ludy_order_zns_notify',
    title: 'Propose sending a Zalo ZNS order notice',
    description:
      'Proposes sending ONE Zalo ZNS order notice (orderId from ludy_sales_orders_list; noticeType: order_confirmed, order_shipped, or order_delivered; optional shipmentId from ludy_order_shipments) using the organization\'s fixed Zalo-approved template (never AI text). Check ludy_zns_status and znsNoticeConsent on ludy_sales_order or ludy_order_shipments first. Only propose when znsNoticeConsent.proven is true (confirmed by a member or matching a verified Zalo OA shared phone) and the notice type is enabled within the shared monthly VND cap; otherwise propose ludy_conversation_reply instead. The shared monthly VND cap is checked at proposal creation, at human approval, and again right before sending.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.whatsapp.template_send_approved',
    tool: 'ludy_whatsapp_template_send',
    title: 'Propose sending a WhatsApp Business outbound template notice',
    description:
      'Proposes sending ONE pre-approved WhatsApp Business outbound template notice (noticeType: booking_confirmation or booking_reminder with bookingId; order_confirmation or payment_receipt with orderId; optional idempotencyKey) using the organization\'s fixed server-owned template (never AI text). Check ludy_whatsapp_template_status first. Only propose when WhatsApp templates and that noticeType are enabled within the monthly VND spend cap and the customer has explicit proven PDPL opt-in consent (not revoked, not erased). Monthly VND spend cap and notice enablement are checked at proposal creation, at human approval, and right before delivery; PDPL consent and erasure are verified at human approval and right before delivery.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.order.shipment_create_approved',
    tool: 'ludy_order_shipment_create',
    title: 'Propose creating a carrier shipment from a sales order',
    description:
      'Proposes creating a carrier shipment (GHN, GHTK, or Viettel Post) for a confirmed sales order from a fresh server-side carrier fee quote (orderId from ludy_sales_orders_list and shipmentId in status "quoted" from ludy_order_shipment_quote + ludy_order_shipments, under 30 minutes old). Takes no fee argument: the approval card reads the carrier, quoted fee, and quote time directly from the database, and any optional parcel/recipient field that differs from the quoted row is refused (SHIPMENT_QUOTE_MISMATCH). Only one live shipment per order is allowed (SHIPMENT_ALREADY_LIVE). A person approves before the carrier is called. COD accounting posting is not done here. After approval, read ludy_order_shipments to get the trackingCode and propose the customer message via ludy_conversation_reply.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.sales_order.deliver_approved',
    tool: 'ludy_sales_order_deliver',
    title: 'Propose marking a sales order goods line delivered',
    description:
      'Proposes marking ONE goods line of a confirmed sales order delivered (orderId and lineNo from ludy_sales_order; optional positive decimal `quantity` up to the line\'s `remainingQuantity` for partial deliveries or post-reversal re-deliveries, defaulting to full remaining quantity when omitted; optional deliveredOn as YYYY-MM-DD, never before the order date or after today). Use after GHN reports delivered via engage.shipment_update or ludy_order_shipments, or when a partial batch leaves. Records delivery ONLY when a person approves: it never moves stock and never posts COD accounting.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.sales_order.cancel_approved',
    tool: 'ludy_sales_order_cancel',
    title: 'Propose cancelling a confirmed sales order',
    description:
      'Proposes cancelling a confirmed sales order with a reason (orderId and version from ludy_sales_order; reason: short text why the order is cancelled, e.g. after GHN returned, cancelled, or lost the shipment). Refused when a person approves if the order changed since (stale version) or already has an unreversed delivery.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.sales_order.confirm_approved',
    tool: 'ludy_sales_order_confirm',
    title: 'Propose confirming a pending self-service sales order',
    description:
      'Proposes confirming a self-service landing-page sales order currently in status "pending_confirmation" (orderId from `engage.self_service_order_placed` wake events or `ludy_sales_orders_list`; optional short note up to 500 characters). When an owner or admin approves, Ludy transitions the order to "confirmed", recomputes customer loyalty tier, and emits the order-confirmed event (never auto-posts ledger, invoice, or stock). Refused at approval if the order is already confirmed or cancelled.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.sales_order.send_payment_link_approved',
    tool: 'ludy_order_send_payment_link',
    title: 'Propose sending a sales order payment and tracking link',
    description:
      'Proposes sending a polite payment reminder with the public order tracking and VietQR payment link (/-/order#<token>) to a customer in a person-linked Inbox conversation (orderId from ludy_sales_orders_list; optional milestoneId from ludy_order_milestones or engage.order_milestone_due when targeting one pending payment milestone; conversationId from ludy_conversations_list; message: concise customer-facing reminder text - you may reference the exact order number e.g. DH-2027-0001 and exact payment code e.g. LDYDH... or LDYM..., but NEVER include URLs, domains, bank account numbers, phone numbers, or invented amounts because Ludy appends the official server-built URL automatically; optional lastSeenSeq from ludy_conversation). When a person approves, Ludy creates a fresh active order link, appends the official server-built URL, and sends the reply via the conversation channel. Refused at approval if the order is cancelled or already paid/proposed, if the targeted milestone is already settled or proposed, or if the conversation is not linked by a person to the order\'s customer.' +
      HOW,
    module: 'crm',
  },
  {
    command: 'crm.custom_field.fill_approved',
    tool: 'ludy_crm_custom_field_fill_propose',
    title: 'Propose filling CRM custom field values with citations',
    description:
      'Proposes filling 1 to 10 typed custom field values on ONE existing CRM Contact, Company, or Deal (`entityType`: "contact" | "company" | "deal", `entityId`, and `values`: array of `{ fieldId, value, citation, sourceKind?, sourceId? }` using field definitions from `ludy_crm_custom_fields`). Every entry must cite the source fact (`citation`) and match the field type (text, integer/decimal string, YYYY-MM-DD date, boolean, or exact select option key). A person approves in Ludy before any value is saved; human-verified values are never overwritten by AI proposals (refused with VERIFIED_VALUE_PROTECTED).' +
      HOW,
    module: 'crm',
  },
  {
    command: 'social.post.submit_approved',
    tool: 'ludy_post_submit',
    title: 'Propose sending a post to review',
    description:
      'Proposes sending a Social post (postId from ludy_social_posts_list or your own draft) to review, for all its channels that can go or only the variantIds you name. A channel that does not fit its platform, or a blocked word, refuses it when a person approves.' + HOW,
    module: 'social',
  },
  {
    command: 'social.variant.schedule_approved',
    tool: 'ludy_variant_schedule',
    title: 'Propose scheduling a post',
    description:
      'Proposes scheduling the approved channels of a post (postId; optional variantIds) at a time (`at`, an ISO time with an offset), in the next free slot of the channel\'s queue (queue: true), at one slot (slotAt) or at a time per channel (times). Only approved channels can be scheduled; the queue\'s slots are judged when a person approves.' +
      HOW,
    module: 'social',
  },
  {
    command: 'social.occasion.pack_apply_approved',
    tool: 'ludy_occasion_pack_apply',
    title: 'Propose applying an occasion campaign pack',
    description:
      'Proposes the Social part of an occasion campaign pack (Tết, 8/3, 20/10 or Black Friday; occasion and `on`, the occasion\'s own date from ludy_social_occasions) as ONE card a person approves once: it creates the pack label and a calendar note for the day (if missing), puts the label on the posts you name (postIds: up to 20 draft or scheduled posts of the org, from ludy_social_posts_list), adds up to 10 more calendar notes (each `on` within 60 days of the occasion, a short title) and up to 10 ideas (title, optional note) to the ideas backlog. Draft the posts first (ludy_social_draft_create), then propose the pack with their ids. A post that is gone, archived or already published when the person approves is skipped and reported; the rest still applies. It sends and spends nothing; each post still needs its own approval to be scheduled (ludy_post_submit).' +
      HOW,
    module: 'social',
  },
  {
    command: 'email.campaign.schedule_approved',
    tool: 'ludy_email_campaign_schedule',
    title: 'Propose sending an Email campaign',
    description:
      'Proposes sending an Email campaign that a person has ALREADY approved (id from ludy_email_campaigns, a campaign whose status is "approved": you cannot approve a campaign, and a campaign changed after its approval needs a new approval first). `sendAt` is an optional ISO time with an offset, at most 90 days ahead; leave it out to ask for the send as soon as a person approves. Customer-facing and not undoable: the campaign goes to the people of its audience who agreed to its topic, exactly as it stands when a person approves. A person must approve this proposal in Ludy; a `sendAt` that has passed by then refuses it. The sender domain, the guard, the content checks and the four-eyes rule are judged then, and the consent of each recipient, the 3-mails-in-24-hours rule and the daily cap are judged as each mail leaves.' +
      HOW,
    module: 'email',
  },
  {
    command: 'email.contact.invite_approved',
    tool: 'ludy_email_contact_invite',
    title: 'Propose inviting a chat contact to double opt-in for Email',
    description:
      'Proposes sending ONE double opt-in confirmation email to a contact (partyId) for a marketing topic (topicId from ludy_email_topics), optionally citing their inbound chat message (messageId). Uses basis double_opt_in ONLY: it never subscribes a contact directly. Once a person approves in Ludy, Ludy queues the confirmation email and the subscription stays pending until the customer clicks the confirmation link (suppressed addresses are never emailed).' +
      HOW,
    module: 'email',
  },
  {
    command: 'email.sequence.create_approved',
    tool: 'ludy_email_sequence_draft_propose',
    title: 'Propose creating a draft Email drip sequence',
    description:
      'Proposes creating ONE NEW draft Email drip sequence (name, topicId from ludy_email_topics, optional triggerKind in topic_subscribed/tag_added/deal_won/deal_lost/manual_api, optional triggerConfig such as { tag } for tag_added or { stageId } for deal_won/deal_lost, stopOnReply/stopOnUnsubscribe/utm*, and 1 to 10 contiguous steps numbered 1..N with delayHours, locale, subject, optional preheader, and safe blocks; serialized steps JSON at most 7500 chars with zero blocking lint errors). Every proposed text is untrusted AI-drafted content: approving creates the sequence ONLY in status "draft" with aiDrafted=true and approvedContentHash=null. It NEVER submits, activates, or sends any email: a person must still review, submit, and approve the sequence in Ludy before any contact is enrolled or emailed.' +
      HOW,
    module: 'email',
  },
  {
    command: 'email.sequence.pause_approved',
    tool: 'ludy_email_sequence_pause',
    title: 'Propose pausing an active Email sequence',
    description:
      'Proposes pausing ONE active Email drip sequence (id from ludy_email_sequences where status is "active") as a safety stop to halt pending automated step sends. Only pauses an active sequence; it NEVER resumes, activates, edits, or sends emails. A person must approve this proposal in Ludy, and pausing a sequence that is no longer active is refused at approval.' +
      HOW,
    module: 'email',
  },
  {
    command: 'email.campaign.pause_approved',
    tool: 'ludy_email_campaign_pause',
    title: 'Propose pausing a scheduled or sending Email campaign',
    description:
      'Proposes pausing ONE scheduled or sending Email campaign (id from ludy_email_campaigns where status is "scheduled" or "sending") as a safety stop to halt remaining outbound sends. Only pauses a scheduled or sending campaign; it NEVER resumes, schedules, edits, or sends emails. A person must approve this proposal in Ludy, and pausing a campaign that is not scheduled or sending is refused at approval.' +
      HOW,
    module: 'email',
  },
  {
    command: 'ads.pause_all_approved',
    tool: 'ludy_ads_pause_all',
    title: 'Propose stopping all ads',
    description: 'Proposes the kill switch: blocks new ad launches for the organization, cancels the ones not started and stops the ones running. It only ever reduces spend; a person must open launches again to run ads.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.launch.stop_approved',
    tool: 'ludy_ads_launch_stop',
    title: 'Propose stopping an ad launch',
    description: 'Proposes stopping ONE ad launch that has started (launchId from ludy_ads_launches): its objects at the platform are paused and its commitment against the spend caps is released at the end of its commitment period. It only ever reduces spend; running it again takes a new launch.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.object.pause_approved',
    tool: 'ludy_ads_object_pause',
    title: 'Propose pausing an ad',
    description: 'Proposes pausing one object of a live ad launch (launchId and the object\'s `slot` from ludy_ads_launches: the campaign, the ad set or the ad). It only reduces spend; starting it again is a spend-raising step that a person does in Ludy.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.object.archive_approved',
    tool: 'ludy_ads_object_archive',
    title: 'Propose archiving an ad',
    description: 'Proposes archiving one object of a live ad launch (launchId and the object\'s `slot` from ludy_ads_launches). It only reduces spend and cannot be started again.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.budget.lower_approved',
    tool: 'ludy_ads_budget_lower',
    title: 'Propose lowering an ad\'s daily budget',
    description: 'Proposes a LOWER daily budget for a live ad launch (launchId from ludy_ads_launches; dailyBudget: the new amount as a decimal string in the launch\'s own currency, above zero, within the currency\'s decimals and below the launch\'s `heldDailyBudget`, which is higher than `dailyBudget` while a raise waits). A budget that is not lower is refused when a person approves.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.schedule.shorten_approved',
    tool: 'ludy_ads_schedule_shorten',
    title: 'Propose ending an ad earlier',
    description: 'Proposes an EARLIER last day for a live ad launch (launchId from ludy_ads_launches; endOn: YYYY-MM-DD, before the launch\'s `heldEndOn` (later than `endOn` while an extension waits), and not before its `startOn` or today in the account\'s time zone). A day that is not earlier is refused when a person approves.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.manage.cancel_approved',
    tool: 'ludy_ads_change_cancel',
    title: 'Propose cancelling a waiting ad change that would raise spend',
    description:
      'Proposes cancelling ONE change of a running ad that a person asked for and that is still waiting, and that would start or raise spend: starting a paused part again, a higher daily budget or a later last day (changeId from `queuedRaises` of the launch in ludy_ads_launches). Cancelling only reduces what is pending; a change that was already sent to the ad platform cannot be cancelled. It cannot cancel a waiting pause, archive, lower budget or earlier end (that would keep an ad running that a person wanted stopped).' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.conversion.destination_action_approved',
    tool: 'ludy_ads_conversion_destination_action',
    title: 'Propose pausing, resuming, or updating triggers on a Conversions API destination',
    description:
      'Proposes pausing, resuming, or adjusting milestone triggers (triggerSalesOrderPaid, triggerDealWon, triggerBookingScheduled) on ONE configured outbound Ad Conversions API destination (destinationId from ludy_ads_conversions_health; action: "pause", "resume", or "update_triggers"; optional reason). Never touches API tokens or customer data; a person must approve this proposal in Ludy before the destination changes.' + HOW,
    module: 'ads',
  },
  {
    command: 'ads.campaign.launch',
    tool: 'ludy_ads_campaign_launch_propose',
    title: 'Propose launching a saved ads campaign draft',
    description:
      'Proposes launching ONE saved ads campaign draft (draftId from ludy_ads_campaign_draft_save or ludy_ads_drafts_list). Runs server-side ads.campaign.prepare_launch so maxSpend, planHash, write switches (write_enabled, account write_enabled, launches_blocked), and org/account spend caps are computed and locked exclusively on the server; client- or AI-supplied spend or plan fields are refused. Opens ONE tainted R3 human-approval proposal in Ludy requiring owner/admin approval with fresh MFA; it NEVER approves or launches automatically.' + HOW,
    module: 'ads',
    prepared: true,
    argsSchema: z.strictObject({ draftId: zId }),
  },
];

const TWINS = new Map<string, { input: unknown }>([...conversationProposalCommands, ...crmEngageProposalCommands, postSubmitApproved, variantScheduleApproved, occasionPackApplyApproved, ...emailEngageProposalCommands, ...adsEngageProposalCommands].map((c) => [c.name, c]));

// The JSON Schema a tool's arguments are advertised with, from the same zod schema that checks them.
const schemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
};

// The scope of a twin is the one its definition declares (the catalog and the invariants keep the three equal): the tool is listed, and callable, only for a company grant that holds it.
const scopeOf = (command: string): McpWriteScopeId => (command.startsWith('ads.') ? 'ludy.ads.draft' : 'ludy.engage.write');

// The argument schema and its JSON Schema, once per tool: the list is built on every call, the schemas never change.
const SCHEMAS = new Map<string, { payload: z.ZodType<Record<string, unknown>>; inputSchema: Record<string, unknown> }>();
function schemasOf(spec: ToolSpec) {
  const known = SCHEMAS.get(spec.command);
  if (known) return known;
  if (spec.argsSchema) {
    const made = { payload: spec.argsSchema, inputSchema: schemaOf(spec.argsSchema) };
    SCHEMAS.set(spec.command, made);
    return made;
  }
  const twin = TWINS.get(spec.command);
  if (!twin) throw new Error(`engage proposal tool ${spec.tool}: ${spec.command} is not registered`);
  const payload = (twin.input as z.ZodObject<{ payload: z.ZodType<Record<string, unknown>> }>).shape.payload;
  const made = { payload, inputSchema: schemaOf(payload) };
  SCHEMAS.set(spec.command, made);
  return made;
}

export function engageProposalTools(runtime: Runtime, actor: UserActor, orgId: string): ToolDescriptor[] {
  return SPECS.map((spec): ToolDescriptor => {
    const { payload, inputSchema } = schemasOf(spec);
    return {
      name: spec.tool,
      ...(spec.module ? { module: spec.module } : {}),
      writeScope: scopeOf(spec.command),
      title: spec.title,
      description: spec.description,
      inputSchema,
      argsSchema: payload,
      outputSchema: PROPOSED,
      // Not read only; it changes nothing by itself (a proposal waits), so it is not destructive; a second call is a second proposal, so not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      read: async (args) => {
        if (
          (spec.command === 'crm.booking.zns_remind_approved' || spec.command === 'crm.order.zns_notify_approved') &&
          typeof runtime.query === 'function'
        ) {
          const canRead = Boolean(actor.mcp?.scopes?.includes('ludy.read'));
          const localizationPack = canRead
            ? (await runtime.query<{ localizationPack?: string }>('kernel.mcp.about', {}, { actor, orgId })).localizationPack
            : undefined;
          if (spec.command === 'crm.order.zns_notify_approved' || (canRead && localizationPack === 'global')) {
            const znsStatus = await runtime.query<McpZnsStatus>('crm.mcp.zns_status', {}, { actor, orgId });
            // Refuse ZNS proposals for global orgs without an active Zalo OA channel before surfacing VN-only setup prompts (#11197).
            if (localizationPack === 'global' && !znsStatus.channelActive) {
              throw new DomainError(
                'ZNS_NOT_AVAILABLE_FOR_GLOBAL_ORG',
                409,
                'Zalo ZNS không khả dụng cho tổ chức toàn cầu khi chưa có kết nối Zalo OA đang hoạt động',
              );
            }
            if (spec.command === 'crm.order.zns_notify_approved') {
              const noticeType = args.noticeType as OrderZnsNoticeType;
              if (!znsStatus.configured) {
                throw new DomainError('ORDER_ZNS_CAP_NOT_CONFIGURED', 409, 'Hạn mức Zalo ZNS tháng chưa được thiết lập cho tổ chức');
              }
              if (!znsStatus.channelActive) {
                throw new DomainError('BOOKING_ZNS_CHANNEL_INACTIVE', 409, 'Kết nối Zalo OA của thông báo ZNS không còn hoạt động');
              }
              const unitCost = znsStatus.orderNoticeCostsVnd[noticeType];
              if (!znsStatus.enabledOrderNoticeTypes.includes(noticeType) || !unitCost) {
                throw new DomainError('ORDER_ZNS_DISABLED', 409, 'Loại thông báo đơn hàng Zalo ZNS này chưa được bật cho tổ chức');
              }
              if (!znsStatus.monthlyCapVnd || money(znsStatus.spentVnd).plus(money(unitCost)).greaterThan(money(znsStatus.monthlyCapVnd))) {
                throw new DomainError('BOOKING_ZNS_CAP_REACHED', 409, 'Đã đạt hạn mức chi tiêu Zalo ZNS trong tháng; việc gửi tạm dừng cho đến kỳ sau hoặc khi chủ sở hữu tăng hạn mức', {
                  monthKey: znsStatus.monthKey,
                  spentVnd: znsStatus.spentVnd,
                  monthlyCapVnd: znsStatus.monthlyCapVnd,
                  unitCostVnd: unitCost,
                });
              }
            }
          }
        }
        if (spec.command === 'crm.whatsapp.template_send_approved' && typeof runtime.query === 'function') {
          const noticeType = args.noticeType as WhatsAppTemplateNoticeType;
          const waStatus = await runtime.query<McpWhatsAppTemplateStatus>('crm.mcp.whatsapp_template_status', {}, { actor, orgId });
          if (!waStatus.configured || !waStatus.enabled) {
            throw new DomainError('WHATSAPP_TEMPLATES_DISABLED', 409, 'Gửi mẫu WhatsApp Business đang tắt cho tổ chức');
          }
          if (waStatus.transportMode === 'live' && !waStatus.channelActive) {
            throw new DomainError('WHATSAPP_CHANNEL_INACTIVE', 409, 'Kết nối WhatsApp Business của tổ chức hiện không hoạt động');
          }
          const unitCost = waStatus.noticeCostsVnd[noticeType];
          if (!waStatus.enabledNoticeTypes.includes(noticeType) || !unitCost) {
            throw new DomainError('WHATSAPP_TEMPLATE_DISABLED', 409, 'Loại mẫu thông báo WhatsApp này chưa được bật cho tổ chức');
          }
          if (money(waStatus.spentVnd).plus(money(unitCost)).greaterThan(money(waStatus.monthlyCapVnd))) {
            throw new DomainError('WHATSAPP_MONTHLY_CAP_REACHED', 409, 'Đã đạt hạn mức chi tiêu mẫu WhatsApp trong tháng; việc gửi tạm dừng cho đến tháng sau hoặc khi quản trị viên tăng hạn mức', {
              monthKey: waStatus.monthKey,
              spentVnd: waStatus.spentVnd,
              monthlyCapVnd: waStatus.monthlyCapVnd,
              unitCostVnd: unitCost,
            });
          }
        }
        if (
          spec.command === 'kernel.zalo.broadcast_send_approved' &&
          typeof runtime.query === 'function' &&
          actor.mcp?.scopes?.includes('ludy.read') &&
          typeof args.broadcastId === 'string'
        ) {
          const pre = await runtime.query<{
            draftEstimate?: {
              status: string;
              revision: number;
              guardErrorCode: string | null;
            };
          }>('kernel.mcp.zalo_audience', { broadcastId: args.broadcastId }, { actor, orgId });
          const est = pre.draftEstimate;
          if (est) {
            if (est.status !== 'draft') {
              throw new DomainError('ZALO_BROADCAST_NOT_DRAFT', 409, 'Chỉ gửi được bản nháp tin quảng bá chưa phát');
            }
            if (typeof args.revision === 'number' && est.revision !== args.revision) {
              throw new DomainError('ZALO_BROADCAST_REVISION_MISMATCH', 409, 'Bản nháp tin quảng bá đã được chỉnh sửa; hãy kiểm tra lại phiên bản mới nhất');
            }
            if (est.guardErrorCode) {
              switch (est.guardErrorCode) {
                case 'ZALO_OA_INACTIVE':
                  throw new DomainError('ZALO_OA_INACTIVE', 409, 'Kết nối Zalo OA hiện không hoạt động');
                case 'ZALO_BROADCAST_DISABLED':
                  throw new DomainError('ZALO_BROADCAST_DISABLED', 409, 'Tin quảng bá Zalo OA đang tắt cho tài khoản này');
                case 'ZALO_BROADCAST_UNIT_COST_ZERO':
                  throw new DomainError('ZALO_BROADCAST_UNIT_COST_ZERO', 409, 'Cần nhập đơn giá tin quảng bá lớn hơn 0 VND trước khi gửi');
                case 'ZALO_BROADCAST_CAP_ZERO':
                  throw new DomainError('ZALO_BROADCAST_CAP_ZERO', 409, 'Hạn mức chi phí tin quảng bá Zalo OA tháng này đang là 0 VND');
                case 'ZALO_BROADCAST_COOLDOWN':
                  throw new DomainError('ZALO_BROADCAST_COOLDOWN', 409, 'Mỗi Zalo OA chỉ gửi tối đa 1 tin quảng bá trong thời gian giãn cách');
                case 'ZALO_BROADCAST_NO_AUDIENCE':
                  throw new DomainError('ZALO_BROADCAST_NO_AUDIENCE', 409, 'Không có người theo dõi Zalo OA nào đủ điều kiện nhận tin');
                case 'ZALO_BROADCAST_CAP_EXCEEDED':
                  throw new DomainError('ZALO_BROADCAST_CAP_EXCEEDED', 409, 'Chi phí dự kiến vượt quá hạn mức tin quảng bá Zalo OA của tháng này');
                default:
                  throw new DomainError('ZALO_BROADCAST_CAP_EXCEEDED', 409, 'Không đủ điều kiện gửi tin quảng bá Zalo OA');
              }
            }
          }
        }
        if (spec.command === 'email.sequence.create_approved') {
          assertEmailSequenceProposalTriggerValid(
            args.triggerKind as EmailSequenceTriggerKind | undefined,
            args.triggerConfig as EmailSequenceTriggerConfig | null | undefined,
          );
          assertEmailSequenceProposalStepsValid(args.steps as readonly EmailSequenceStepInput[]);
        }
        if (spec.command === 'crm.sales_order.create_direct_approved') {
          assertDirectOrderProposalLinesValid(args.lines as readonly DirectOrderLineInput[]);
        }
        if (spec.prepared) {
          return await runtime.execute<Record<string, unknown>>(spec.command, args, { actor, orgId });
        }
        return await runtime.execute<Record<string, unknown>>(spec.command, { payload: args }, { actor, orgId });
      },
      // A proposal reads no business data, so the daily row budget is not charged.
      rows: () => 0,
    };
  });
}
