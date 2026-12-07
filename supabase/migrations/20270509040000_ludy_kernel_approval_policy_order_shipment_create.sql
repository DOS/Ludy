-- SPDX-License-Identifier: AGPL-3.0-only
-- Approval policy of crm.order.shipment_create_approved (#6823, owner decision 2026-12-06): the proposal-only twin that creates a GHN shipment from a confirmed sales order after a person approves the quoted fee
-- is approved like the other Engage twins, by an owner or an admin, four-eyes with the one-person path (P10), a fresh second factor (P11), and it is live (it runs `crm.order.shipment_create` as the approver).
-- Kept equal to approval.ts (POLICIES, APPROVAL_POLICY_VERSION 26) by apps/kernel/test/invariant/proposal-approve-gate.db.test.ts. Idempotent; applied files stay untouched. It also adds the twin's row to the proposal catalog (ludy_kernel.mcp_proposal_command), without which no proposal can be made.
-- ludy_kernel.approval_command_policy and approval_command_live: the body of 20270508230000 (the newest restatement, with crm.booking.zns_remind_approved) plus crm.order.shipment_create_approved in the Engage group.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved',
                         'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                         'crm.booking.zns_remind_approved', 'crm.order.shipment_create_approved',
                         'social.post.submit_approved', 'social.variant.schedule_approved',
                         'email.campaign.schedule_approved',
                         'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved') AS is_engage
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
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.supplier_payment.record',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved',
                       'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                       'crm.booking.zns_remind_approved', 'crm.order.shipment_create_approved',
                       'social.post.submit_approved', 'social.variant.schedule_approved',
                       'email.campaign.schedule_approved',
                       'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- The catalog of the commands an MCP proposal may name (20270119150000): one row for the twin, with the scope a grant needs and the kind of its proposals.
INSERT INTO ludy_kernel.mcp_proposal_command (command, scope, kind, adr) VALUES
  ('crm.order.shipment_create_approved', 'ludy.engage.write', 'crm.order_shipment_create', 'ADR-0051')
ON CONFLICT (command) DO UPDATE SET scope = EXCLUDED.scope, kind = EXCLUDED.kind, adr = EXCLUDED.adr;
