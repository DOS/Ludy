// SPDX-License-Identifier: AGPL-3.0-only
// What an AI coworker (Dy, Uy) proposes in the Engage lines and a person approves in Ludy (epic #3857, E4 #3863; ADR-0051 decision 10, owner decision 2026-11-19: "Cho làm, việc lớn chờ duyệt").
//
// A command above R1 never runs for an MCP grant: the call becomes a pending proposal (kernel.mcp.propose). The commands a person runs from a screen run by role, so each action has a thin
// PROPOSAL-ONLY twin named `<command>_approved`: it takes the original command's own strict input as its payload, runs only from an approved proposal, and then runs the original command as the
// approver, so every check the original has (the reply window, caps, the kill switch, the app gate) runs at the approval, on what stands then. The twin and the original never write differently.
//
import { z } from 'zod';

// What every twin takes: the payload the proposal stored (the original command's own strict input), and what the approver chose at the approval, never a client (the runtime refuses an MCP call that sets it).
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// An id a client wrote in capitals is the same id (z.uuid() accepts it): the payload is stored with every id in lower case, the form the database compares (the erasure of a thread finds the proposals that name it by it).
function lowerUuids(value: unknown): unknown {
  if (typeof value === 'string') return UUID_TEXT.test(value) ? value.toLowerCase() : value;
  if (Array.isArray(value)) return value.map(lowerUuids);
  if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, lowerUuids(v)]));
  return value;
}
export const zApprovedCall = <T extends z.ZodType>(payload: T) => z.strictObject({ payload: payload.transform((v) => lowerUuids(v) as z.output<T>), acceptFailedChecks: z.boolean().optional() });

// The rest of this file is names and kinds. The table is read by the kernel (the approval policy, the catalog test), the modules (each declares its twin) and the app (which Inbox card a kind gets).

// The write scopes a grant needs to ask for these (MCP_WRITE_SCOPES in the runtime): the Inbox and the CRM, Social and the Engage ads commands.
export const ENGAGE_PROPOSAL_SCOPES = ['ludy.engage.write', 'ludy.ads.draft'] as const;
export type EngageProposalScope = (typeof ENGAGE_PROPOSAL_SCOPES)[number];

export interface EngageProposalSpec {
  // The proposal-only command (its name, and the `command` column of the proposal).
  command: string;
  // The command it runs as the approver once approved.
  wraps: string;
  // The kind of its proposals: the Inbox card. <module>.<name>, in the command's own module.
  kind: string;
  scope: EngageProposalScope;
}

export const ENGAGE_PROPOSALS: readonly EngageProposalSpec[] = Object.freeze([
  { command: 'kernel.conversation.reply_approved', wraps: 'kernel.conversation.reply', kind: 'kernel.conversation_reply', scope: 'ludy.engage.write' },
  { command: 'kernel.conversation.reply_privately_approved', wraps: 'kernel.conversation.reply_privately', kind: 'kernel.conversation_reply_privately', scope: 'ludy.engage.write' },
  { command: 'kernel.conversation.hide_approved', wraps: 'kernel.conversation.hide', kind: 'kernel.conversation_hide', scope: 'ludy.engage.write' },
  { command: 'kernel.conversation.follow_up_approved', wraps: 'kernel.conversation.follow_up', kind: 'kernel.conversation_follow_up', scope: 'ludy.engage.write' },
  { command: 'kernel.conversation.request_info_approved', wraps: 'kernel.conversation.request_info', kind: 'kernel.conversation_request_info', scope: 'ludy.engage.write' },
  { command: 'kernel.party.fill_contact_approved', wraps: 'kernel.party.fill_contact', kind: 'kernel.party_fill_contact', scope: 'ludy.engage.write' },
  { command: 'kernel.zalo.broadcast_send_approved', wraps: 'kernel.zalo.broadcast_send', kind: 'kernel.zalo_broadcast_send', scope: 'ludy.engage.write' },
  { command: 'crm.quote.send_approved', wraps: 'crm.quote.send', kind: 'crm.quote_send', scope: 'ludy.engage.write' },
  { command: 'crm.quote.accept_approved', wraps: 'crm.quote.accept', kind: 'crm.quote_accept', scope: 'ludy.engage.write' },
  { command: 'crm.sales_order.create_direct_approved', wraps: 'crm.sales_order.create_direct', kind: 'crm.sales_order_create_direct', scope: 'ludy.engage.write' },
  { command: 'crm.event_type.create_approved', wraps: 'crm.event_type.create', kind: 'crm.event_type_create', scope: 'ludy.engage.write' },
  { command: 'crm.booking.create_approved', wraps: 'crm.booking.create', kind: 'crm.booking_create', scope: 'ludy.engage.write' },
  { command: 'crm.booking.move_approved', wraps: 'crm.booking.move', kind: 'crm.booking_move', scope: 'ludy.engage.write' },
  { command: 'crm.booking.cancel_approved', wraps: 'crm.booking.cancel', kind: 'crm.booking_cancel', scope: 'ludy.engage.write' },
  { command: 'crm.booking.rebook_invite_approved', wraps: 'crm.booking.rebook_invite', kind: 'crm.booking_rebook_invite', scope: 'ludy.engage.write' },
  { command: 'crm.booking.send_deposit_reminder_approved', wraps: 'crm.booking.send_deposit_reminder', kind: 'crm.booking_deposit_reminder_send', scope: 'ludy.engage.write' },
  { command: 'crm.booking.zns_remind_approved', wraps: 'crm.booking.zns_remind', kind: 'crm.booking_zns_remind', scope: 'ludy.engage.write' },
  { command: 'crm.order.zns_notify_approved', wraps: 'crm.order.zns_notify', kind: 'crm.order_zns_notify', scope: 'ludy.engage.write' },
  { command: 'crm.whatsapp.template_send_approved', wraps: 'crm.whatsapp.template_send', kind: 'crm.whatsapp_template_send', scope: 'ludy.engage.write' },
  { command: 'crm.order.shipment_create_approved', wraps: 'crm.order.shipment_create', kind: 'crm.order_shipment_create', scope: 'ludy.engage.write' },
  { command: 'crm.sales_order.deliver_approved', wraps: 'crm.sales_order.deliver', kind: 'crm.sales_order_deliver', scope: 'ludy.engage.write' },
  { command: 'crm.sales_order.confirm_approved', wraps: 'crm.sales_order.confirm', kind: 'crm.sales_order_confirm', scope: 'ludy.engage.write' },
  { command: 'crm.sales_order.cancel_approved', wraps: 'crm.sales_order.cancel', kind: 'crm.sales_order_cancel', scope: 'ludy.engage.write' },
  { command: 'crm.sales_order.send_payment_link_approved', wraps: 'kernel.conversation.reply', kind: 'crm.order_payment_link_send', scope: 'ludy.engage.write' },
  { command: 'crm.service_pack.send_renewal_approved', wraps: 'crm.service_pack.send_renewal', kind: 'crm.service_pack_renewal_send', scope: 'ludy.engage.write' },
  { command: 'crm.group_session.send_waitlist_offer_approved', wraps: 'crm.group_session.send_waitlist_offer', kind: 'crm.group_session_waitlist_offer_send', scope: 'ludy.engage.write' },
  { command: 'crm.gift_card.send_expiry_reminder_approved', wraps: 'crm.gift_card.send_expiry_reminder', kind: 'crm.gift_card_expiry_reminder_send', scope: 'ludy.engage.write' },
  { command: 'crm.affiliate.send_settlement_notice_approved', wraps: 'crm.affiliate.send_settlement_notice', kind: 'crm.affiliate_settlement_notice_send', scope: 'ludy.engage.write' },
  { command: 'crm.lifecycle.send_reminder_approved', wraps: 'crm.lifecycle.send_reminder', kind: 'crm.lifecycle_reminder_send', scope: 'ludy.engage.write' },
  { command: 'crm.restock_waitlist.send_notice_approved', wraps: 'crm.restock_waitlist.send_notice', kind: 'crm.restock_waitlist_notice_send', scope: 'ludy.engage.write' },
  { command: 'crm.custom_field.fill_approved', wraps: 'crm.custom_field.set_values', kind: 'crm.custom_field_fill', scope: 'ludy.engage.write' },
  { command: 'social.post.submit_approved', wraps: 'social.post.submit', kind: 'social.post_submit', scope: 'ludy.engage.write' },
  { command: 'social.variant.schedule_approved', wraps: 'social.variant.schedule', kind: 'social.variant_schedule', scope: 'ludy.engage.write' },
  { command: 'social.occasion.pack_apply_approved', wraps: 'social.occasion.pack_apply', kind: 'social.occasion_pack_apply', scope: 'ludy.engage.write' },
  { command: 'email.campaign.schedule_approved', wraps: 'email.campaign.schedule', kind: 'email.campaign_schedule', scope: 'ludy.engage.write' },
  { command: 'email.contact.invite_approved', wraps: 'email.contact.invite', kind: 'email.contact_invite', scope: 'ludy.engage.write' },
  { command: 'email.sequence.create_approved', wraps: 'email.sequence.create', kind: 'email.sequence_create', scope: 'ludy.engage.write' },
  { command: 'email.sequence.pause_approved', wraps: 'email.sequence.pause', kind: 'email.sequence_pause', scope: 'ludy.engage.write' },
  { command: 'email.campaign.pause_approved', wraps: 'email.campaign.pause', kind: 'email.campaign_pause', scope: 'ludy.engage.write' },
  { command: 'ads.launch.stop_approved', wraps: 'ads.launch.stop', kind: 'ads.launch_stop', scope: 'ludy.ads.draft' },
  { command: 'ads.pause_all_approved', wraps: 'ads.pause_all', kind: 'ads.pause_all', scope: 'ludy.ads.draft' },
  { command: 'ads.object.pause_approved', wraps: 'ads.object.pause', kind: 'ads.object_pause', scope: 'ludy.ads.draft' },
  { command: 'ads.object.archive_approved', wraps: 'ads.object.archive', kind: 'ads.object_archive', scope: 'ludy.ads.draft' },
  { command: 'ads.budget.lower_approved', wraps: 'ads.budget.lower', kind: 'ads.budget_lower', scope: 'ludy.ads.draft' },
  { command: 'ads.schedule.shorten_approved', wraps: 'ads.schedule.shorten', kind: 'ads.schedule_shorten', scope: 'ludy.ads.draft' },
  { command: 'ads.manage.cancel_approved', wraps: 'ads.manage.cancel', kind: 'ads.manage_cancel', scope: 'ludy.ads.draft' },
  { command: 'ads.conversion.destination_action_approved', wraps: 'ads.conversion.destination_apply_action', kind: 'ads.conversion_action', scope: 'ludy.ads.draft' },
]);

const BY_COMMAND = new Map(ENGAGE_PROPOSALS.map((p) => [p.command, p]));
const BY_KIND = new Map(ENGAGE_PROPOSALS.map((p) => [p.kind, p]));

// Worker-raised (non-MCP) proposal kinds rendered by EngageProposalCard (#9834, #12304, #13534, #13686).
export const EMAIL_REPLY_SUPPRESS_KIND = 'email.reply_suppress';
export const CRM_RETAINER_RENEWAL_KIND = 'crm.retainer_renewal';
export const FINANCE_EINVOICE_DRAFT_CREATE_KIND = 'finance.einvoice_draft_create';
export const FINANCE_PAYMENT_REMINDER_SEND_KIND = 'finance.payment_reminder_send';
export const SIGN_ENVELOPE_DRAFT_CREATE_KIND = 'sign.envelope_draft_create';

export const engageProposalOf = (command: string): EngageProposalSpec | undefined => BY_COMMAND.get(command);
export const engageProposalOfKind = (kind: string): EngageProposalSpec | undefined => BY_KIND.get(kind);
export const isEngageProposalKind = (kind: string): boolean => BY_KIND.has(kind);
export const isEngageCardKind = (kind: string): boolean =>
  BY_KIND.has(kind) ||
  kind === EMAIL_REPLY_SUPPRESS_KIND ||
  kind === CRM_RETAINER_RENEWAL_KIND ||
  kind === FINANCE_EINVOICE_DRAFT_CREATE_KIND ||
  kind === FINANCE_PAYMENT_REMINDER_SEND_KIND ||
  kind === SIGN_ENVELOPE_DRAFT_CREATE_KIND;
