-- SPDX-License-Identifier: AGPL-3.0-only
-- Return-only TK 141 employee advance cash refund (#11438):
-- 1. Restates `ludy_kernel.approval_command_policy` whole from
--    `20270604220000_ludy_kernel_partner_reconciliation_approval_policy.sql`, adding
--    `'finance.advance_request.refund_approve'` to `is_ledger` (APPROVAL_POLICY_VERSION = 40).
-- 2. Restates `a_effect_proposal` trigger on `ludy_finance.cash_voucher` to admit
--    `'finance.advance_request.refund_approve'`.
-- 3. Restates `ludy_finance.ledger_effect_recorded` whole from
--    `20270602090000_ludy_finance_recurring_sales_invoices.sql` with a branch verifying that
--    `'finance.advance_request.refund_approve'` posted a cash/bank receipt voucher + journal entry
--    and updated the target `ludy_finance.employee_advance` in the same transaction.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #11438 restates ludy_kernel.approval_command_policy from 20270604220000_ludy_kernel_partner_reconciliation_approval_policy.sql to add finance.advance_request.refund_approve as a LEDGER R3 command (APPROVAL_POLICY_VERSION = 40)
CREATE OR REPLACE FUNCTION ludy_kernel.approval_command_policy(p_command text, OUT roles text[], OUT permission text, OUT four_eyes boolean, OUT ledger boolean)
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  WITH kind AS (
    SELECT p_command IN ('finance.purchase.record', 'finance.journal.reverse', 'finance.voucher.record',
                         'finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record', 'finance.stock.close_period',
                         'finance.stock.count_confirm', 'finance.payroll_posting.record', 'finance.payroll_payment.record',
                         'finance.marketplace_settlement.record', 'finance.marketplace_payout.record', 'finance.marketplace_fee_clearing.record',
                         'finance.supplier_payment.settle.record',
                         'finance.advance_request.approve', 'finance.advance_request.refund_approve', 'finance.expense_claim.approve') AS is_ledger,
           p_command IN ('ads.write.enable', 'ads.account.enable_write', 'ads.cap.set', 'ads.autoboost.enable', 'ads.launches.unblock', 'ads.campaign.launch',
                         'ads.object.resume', 'ads.budget.raise', 'ads.schedule.extend') AS is_ads,
           p_command IN ('finance.einvoice.issue', 'finance.supplier_payment.record', 'finance.partner_reconciliation.apply') AS is_einvoice,
           p_command IN ('kernel.conversation.reply_approved', 'kernel.conversation.reply_privately_approved', 'kernel.conversation.hide_approved',
                         'kernel.conversation.follow_up_approved', 'kernel.conversation.request_info_approved', 'kernel.party.fill_contact_approved', 'kernel.zalo.broadcast_send_approved',
                         'crm.quote.send_approved', 'crm.quote.accept_approved', 'crm.event_type.create_approved',
                         'crm.booking.create_approved', 'crm.booking.move_approved', 'crm.booking.cancel_approved',
                         'crm.booking.rebook_invite_approved', 'crm.booking.zns_remind_approved', 'crm.order.zns_notify_approved', 'crm.whatsapp.template_send_approved', 'crm.order.shipment_create_approved',
                         'crm.sales_order.deliver_approved', 'crm.sales_order.cancel_approved',
                         'social.post.submit_approved', 'social.variant.schedule_approved', 'social.occasion.pack_apply_approved',
                         'email.campaign.schedule_approved', 'email.contact.invite_approved', 'email.reply.suppress_approved',
                         'email.sequence.create_approved', 'email.sequence.pause_approved', 'email.campaign.pause_approved',
                         'ads.launch.stop_approved', 'ads.pause_all_approved', 'ads.object.pause_approved', 'ads.object.archive_approved',
                         'ads.budget.lower_approved', 'ads.schedule.shorten_approved', 'ads.manage.cancel_approved') AS is_engage
  )
  SELECT CASE WHEN k.is_ledger OR k.is_ads OR k.is_einvoice OR k.is_engage THEN ARRAY['owner', 'admin']::text[] ELSE ARRAY[]::text[] END,
         CASE WHEN k.is_ledger THEN 'finance.proposal.approve' END,
         true,
         k.is_ledger
  FROM kind k
$$;
-- migration-lint: cross-module #11438 restates REVOKE ALL on ludy_kernel.approval_command_policy(text)
REVOKE ALL ON FUNCTION ludy_kernel.approval_command_policy(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS a_effect_proposal ON ludy_finance.cash_voucher;
CREATE TRIGGER a_effect_proposal BEFORE INSERT ON ludy_finance.cash_voucher
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.effect_proposal_check(
    'finance.voucher.record',
    'finance.payroll_payment.record',
    'finance.supplier_payment.settle.record',
    'finance.advance_request.approve',
    'finance.advance_request.refund_approve',
    'finance.expense_claim.approve'
  );

CREATE OR REPLACE FUNCTION ludy_finance.ledger_effect_recorded(p_org uuid, p_proposal uuid, p_command text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_xact xid8;
BEGIN
  IF p_org IS NULL OR p_org IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN false;
  END IF;
  IF NOT coalesce((ludy_kernel.approval_command_policy(p_command)).ledger, false) THEN
    RETURN true;
  END IF;
  v_xact := pg_catalog.pg_current_xact_id_if_assigned();
  IF v_xact IS NULL THEN
    RETURN false;
  END IF;
  RETURN CASE
    WHEN p_command = 'finance.journal.reverse' THEN (
      EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = p_org AND e.source_type = 'kernel.proposal' AND e.source_id = p_proposal AND e.reverses_entry_id IS NOT NULL
          AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.proposal p
        JOIN ludy_finance.journal_entry e
          ON e.org_id = p.org_id
         AND e.source_type = 'reversal'
         AND e.reverses_entry_id IS NOT NULL
         AND e.source_id = e.reverses_entry_id
         AND e.source_id::text = pg_catalog.lower(p.payload ->> 'entryId')
         AND pg_catalog.to_char(e.entry_date, 'YYYY-MM-DD') = (p.payload ->> 'entryDate')
         AND (p.legal_entity_id IS NULL OR e.legal_entity_id = p.legal_entity_id)
        WHERE p.org_id = p_org AND p.id = p_proposal AND p.command = 'finance.journal.reverse')
    )
    WHEN p_command = 'finance.purchase.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.purchase_document d
      JOIN ludy_finance.journal_entry e ON e.org_id = d.org_id AND e.source_type = 'finance.purchase_document' AND e.source_id = d.id
      WHERE d.org_id = p_org AND d.proposal_id = p_proposal AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.voucher.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NULL AND v.supplier_payment_id IS NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.stock.close_period' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      JOIN ludy_finance.stock_period p ON p.org_id = v.org_id AND p.voucher_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.stock_closing_month IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.stock.count_confirm' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      JOIN ludy_finance.stock_count c ON c.org_id = v.org_id AND c.voucher_id = v.id AND c.status = 'confirmed'
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.stock_count_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.payroll_posting.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.payroll_payment.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.marketplace_settlement.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.settlement_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.marketplace_payout.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payout_settlement_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.marketplace_fee_clearing.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.fee_document_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    WHEN p_command = 'finance.supplier_payment.settle.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.supplier_payment_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now()
        AND EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v.org_id AND sp.id = v.supplier_payment_id AND sp.status = 'paid' AND sp.paid_at = pg_catalog.now()))
    -- Standalone TK 141 employee advance disbursement (#10102): cash voucher + journal entry + advance moved to disbursed in this transaction.
    WHEN p_command = 'finance.advance_request.approve' THEN EXISTS (
      SELECT 1 FROM ludy_finance.employee_advance a
      JOIN ludy_finance.cash_voucher v ON v.org_id = a.org_id AND v.id = a.payout_voucher_id
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE a.org_id = p_org AND a.proposal_id = p_proposal AND a.status = 'disbursed'
        AND v.proposal_id = p_proposal AND v.payroll_run_id IS NULL AND v.supplier_payment_id IS NULL
        AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- Return-only TK 141 employee advance cash refund (#11438): cash/bank receipt voucher + journal entry + advance updated in this transaction.
    WHEN p_command = 'finance.advance_request.refund_approve' THEN EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      JOIN ludy_finance.employee_advance a
        ON a.org_id = p.org_id
       AND a.id::text = pg_catalog.lower(p.payload ->> 'advanceId')
       AND a.status IN ('partially_settled', 'settled')
       AND a.updated_at = pg_catalog.now()
      JOIN ludy_finance.cash_voucher v
        ON v.org_id = p.org_id
       AND v.proposal_id = p.id
       AND v.payroll_run_id IS NULL
       AND v.supplier_payment_id IS NULL
      JOIN ludy_finance.journal_entry e
        ON e.org_id = v.org_id
       AND e.source_type = 'finance.cash_voucher'
       AND e.source_id = v.id
       AND e.created_xact_id = v_xact
       AND e.created_xact_start = pg_catalog.now()
      WHERE p.org_id = p_org
        AND p.id = p_proposal
        AND p.command = 'finance.advance_request.refund_approve')
    -- Standalone TK 141 expense claim / settlement / direct reimbursement (#10102): claim moved to approved with its settlement entry and/or delta voucher in this transaction.
    WHEN p_command = 'finance.expense_claim.approve' THEN EXISTS (
      SELECT 1 FROM ludy_finance.expense_claim c
      WHERE c.org_id = p_org AND c.proposal_id = p_proposal AND c.status = 'approved'
        AND (
          (c.settlement_journal_entry_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry e
            WHERE e.org_id = c.org_id AND e.id = c.settlement_journal_entry_id
              AND e.source_type = 'finance.expense_claim' AND e.source_id = c.id
              AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now()))
          OR
          (c.delta_voucher_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ludy_finance.cash_voucher v
            JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
            WHERE v.org_id = c.org_id AND v.id = c.delta_voucher_id AND v.proposal_id = p_proposal
              AND v.payroll_run_id IS NULL AND v.supplier_payment_id IS NULL
              AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now()))
        ))
    WHEN p_command IN ('finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record') THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    ELSE false
  END;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.ledger_effect_recorded(uuid, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.ledger_effect_recorded(uuid, uuid, text) TO ludy_tenant;
