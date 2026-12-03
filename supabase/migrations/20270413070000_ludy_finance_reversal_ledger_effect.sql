-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #1339, step 2 of 2; ADR-0021 section 5): reversals now post with source_type = 'reversal',
-- source_id = original entry id, source_revision = 1 instead of ('kernel.proposal', proposal_id).
--
-- ludy_finance.ledger_effect_recorded(p_org, p_proposal, p_command):
--   Redefined from 20270116140000_crove_finance_supplier_payment_settle.sql (translated to ludy_* schemas), updating
--   the finance.journal.reverse branch so a reversal entry with source_type = 'reversal', reverses_entry_id = source_id,
--   entry_date, and legal_entity_id matching the proposal's payload satisfies the guard (including ADR-0021 s5
--   idempotent replay of an already-committed reversal by a second proposal for the same entry and date), while keeping
--   the same-transaction source_type = 'kernel.proposal' branch for legacy and invariant base-suite compatibility.
SET LOCAL lock_timeout = '2s';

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
  -- Assigned already: the update this answers for has written.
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
    -- A voucher that names a pay run is the effect of the payment command only: an untagged voucher proposal's effect is an untagged voucher.
    WHEN p_command = 'finance.voucher.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NULL AND v.supplier_payment_id IS NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The close's effect is its voucher and the month it closed, and the count's its voucher and the count it confirmed, stored in this transaction: an untagged voucher is not the effect.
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
    -- The posting of a pay run (#2532): the effect is a voucher that names the run it posts and the proposal, stored in this transaction. An untagged voucher is not the effect.
    WHEN p_command = 'finance.payroll_posting.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The payment of a pay run's net pay or a remittance (#2532): the effect is a voucher that names the run and the kind of payment and the proposal, with its entry, stored in this transaction. An untagged voucher is not the effect.
    WHEN p_command = 'finance.payroll_payment.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payroll_run_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The posting of a marketplace settlement (#2516): the effect is a voucher that names the settlement it posts and the proposal, stored in this transaction. An untagged voucher is not the effect.
    WHEN p_command = 'finance.marketplace_settlement.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.settlement_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The posting of a platform's payout (#2516): the effect is a voucher that names the settlement it pays and the bank line of the transfer and the proposal, with its entry, stored in this transaction.
    WHEN p_command = 'finance.marketplace_payout.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.payout_settlement_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The clearing of the fees on 1388 by the platform's fee invoice (#2516): the effect is a voucher that names the purchase document it clears and the proposal, with its entry, stored in this transaction.
    WHEN p_command = 'finance.marketplace_fee_clearing.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.fee_document_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    -- The settlement of an approved supplier payment (#3700 S3c): the effect is a bank voucher that names the payment and the proposal, with its entry, stored in this transaction. An untagged voucher is not the effect.
    WHEN p_command = 'finance.supplier_payment.settle.record' THEN EXISTS (
      SELECT 1 FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND v.supplier_payment_id IS NOT NULL AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now()
        -- ... and the payment it names became `paid` in this same transaction (the handler moves it right after the voucher), so a settlement can never execute and leave its payment unpaid.
        AND EXISTS (SELECT 1 FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v.org_id AND sp.id = v.supplier_payment_id AND sp.status = 'paid' AND sp.paid_at = pg_catalog.now()))
    WHEN p_command IN ('finance.journal_voucher.record', 'finance.closing.record', 'finance.depreciation.record') THEN EXISTS (
      SELECT 1 FROM ludy_finance.journal_voucher v
      JOIN ludy_finance.journal_entry e ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
      WHERE v.org_id = p_org AND v.proposal_id = p_proposal AND e.created_xact_id = v_xact AND e.created_xact_start = pg_catalog.now())
    ELSE false
  END;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.ledger_effect_recorded(uuid, uuid, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.ledger_effect_recorded(uuid, uuid, text) TO ludy_tenant;
