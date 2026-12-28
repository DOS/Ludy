-- SPDX-License-Identifier: AGPL-3.0-only
-- Approval policy registration for Wave 31-3 Vy -> Ly action-proposal draft acknowledgments
-- (Issue #13376):
--   Restates `ludy_kernel.approval_command_policy` and `ludy_kernel.approval_command_live` whole
--   from `20270611210000_ludy_kernel_approval_policy_messenger_coworker.sql`, adding
--   `'finance.vy_ly.draft_acknowledge'` to the Engage live four-eyes owner/admin approval group
--   (owner or admin, four-eyes with one-person path P10, fresh second factor P11, live).
--   Kept equal to `packages/kernel/src/approval.ts` by `proposal-approve-gate.db.test.ts`.
--   Note: approving `finance.vy_ly.draft_acknowledge` records human review/acknowledgment only;
--   zero ledger posting, zero outbound Email/Zalo/SMS send, zero bank transfer.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record',
                         'finance.advance_request.approve', 'finance.advance_request.refund_approve', 'finance.expense_claim.approve') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.autopilot.policy_activate', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                         'kernel.coworker.messenger_action_approved',
                         'finance.vy_ly.draft_acknowledge',
                         'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved',
                         'crm.sales_order.confirm_approved',
                         'crm.event_type.create_approved',
                         'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                         'crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved', 'crm.booking.zns_remind_approved',
                         'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                         'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved', 'crm.custom_field.fill_approved',
                         'crm.retainer.renewal_approve', 'crm.service_pack.send_renewal_approved', 'crm.group_session.send_waitlist_offer_approved', 'crm.gift_card.send_expiry_reminder_approved', 'crm.affiliate.send_settlement_notice_approved', 'crm.lifecycle.send_reminder_approved',
                         'crm.restock_waitlist.send_notice_approved',
                         'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                         'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                         'email.sequence.create_approved', 'email.sequence.pause_approved', 'email.campaign.pause_approved',
                         'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved',
                         'ads.conversion.destination_action_approved') AS is_engage
  )
  SELECT CASE WHEN k.is_ledger OR k.is_ads OR k.is_einvoice OR k.is_engage THEN ARRAY['owner', 'admin']::text[] ELSE ARRAY[]::text[] END,
         CASE WHEN k.is_ledger THEN 'finance.proposal.approve' END,
         true,
         k.is_ledger
  FROM kind k
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_policy(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_live(p_command text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.autopilot.policy_activate', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.supplier_payment.record', 'finance.disbursement_batch.approve_dispatch', 'finance.partner_reconciliation.apply',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                       'kernel.coworker.messenger_action_approved',
                       'finance.vy_ly.draft_acknowledge',
                       'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.sales_order.create_direct_approved', 'crm.sales_order.send_payment_link_approved',
                       'crm.sales_order.confirm_approved',
                       'crm.event_type.create_approved',
                       'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                       'crm.booking.rebook_invite_approved', 'crm.booking.send_deposit_reminder_approved', 'crm.booking.zns_remind_approved',
                       'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                       'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved', 'crm.custom_field.fill_approved',
                       'crm.retainer.renewal_approve', 'crm.service_pack.send_renewal_approved', 'crm.group_session.send_waitlist_offer_approved', 'crm.gift_card.send_expiry_reminder_approved', 'crm.affiliate.send_settlement_notice_approved', 'crm.lifecycle.send_reminder_approved',
                       'crm.restock_waitlist.send_notice_approved',
                       'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                       'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                       'email.sequence.create_approved', 'email.sequence.pause_approved', 'email.campaign.pause_approved',
                       'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved',
                       'ads.conversion.destination_action_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
