-- SPDX-License-Identifier: AGPL-3.0-only
-- Approval policy and MCP catalog row for the proposal-only twin that sends an approved Email campaign (#6441, epic #3857, E4 #3863; ADR-0051 decision 10; owner decision 2026-11-19, "Cho làm, việc lớn chờ
-- duyệt"). An AI coworker that holds ludy.engage.write calls `email.campaign.schedule_approved`; the call becomes a pending, tainted proposal, and an owner or an admin approves it in Ludy, which runs
-- email.campaign.schedule as the approver. The campaign's own checks (a person's approval of the current revision, the paused guard, the four-eyes rule, the verified sender domain, the content lint, the
-- 90 days) therefore run at the approval, and the consent, the 3-mails-in-24-hours rule and the daily cap run as each mail leaves (email.campaign.dispatch), untouched by this file. This file touches
-- neither agent_write_guard nor mcp_write_row_ok: the sealed write context of a grant gets no new table or statement, and the twin writes nothing as the grant. Kept equal to approval.ts (POLICIES,
-- APPROVAL_POLICY_VERSION 22) by apps/kernel/test/invariant/proposal-approve-gate.db.test.ts.
--
-- ludy_kernel.approval_command_policy   the body of 20270430110000 (the newest, which holds the booking twin) with the twin added to the Engage group of owners and admins (signature and OUT columns unchanged).
-- ludy_kernel.approval_command_live     the body of 20270430110000 (the newest, which holds the booking twin) with the twin added: who may approve is judged on the members of the org now, as for the other twins.
-- ludy_kernel.mcp_proposal_command      one more row: the one write scope it needs and the kind of its proposals (the guard takes the kind from here, never from the caller).
-- No erasure sweep: its payload names a campaign, which is never deleted (a campaign is cancelled), so a proposal's campaign cannot be gone while the org lives; a closing org's proposals go with it.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved',
                         'crm.quote.send_approved', 'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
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
  SELECT p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.launches.unblock', 'ads.campaign.launch', 'ads.object.resume', 'ads.budget.raise',
                       'ads.schedule.extend', 'finance.einvoice.issue', 'finance.supplier_payment.record',
                       'kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                       'kernel.conversation.follow_up_approved',
                       'crm.quote.send_approved', 'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                       'social.post.submit_approved', 'social.variant.schedule_approved',
                       'email.campaign.schedule_approved',
                       'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                       'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved')
$$;
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_live(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- The catalog of the commands an MCP proposal may name (20270119150000): one row for the twin, with the scope a grant needs and the kind of its proposals.
INSERT INTO ludy_kernel.mcp_proposal_command (command, scope, kind, adr) VALUES
  ('email.campaign.schedule_approved', 'ludy.engage.write', 'email.campaign_schedule', 'ADR-0051')
ON CONFLICT (command) DO UPDATE SET scope = EXCLUDED.scope, kind = EXCLUDED.kind, adr = EXCLUDED.adr;
