-- SPDX-License-Identifier: AGPL-3.0-only
-- Global pack parity for opening_invoice_check() (Refs #12512, #6898):
-- Extends international regimes (us_gaap, uk_gaap, ifrs_sme) to accept 1100% (debit > 0) and 2000% (credit > 0)
-- so international AR/AP sub-accounts match Vietnam's 131%/331% prefix behavior, while strictly refusing
-- cross-regime mismatches (131%/331% on Global, 1100%/2000% on Vietnam) with OPENING_INVOICE_WRONG_SIDE.
-- Preserves effective_books(org_id, entity, opening_date + 1) parity with check_account_ref() and opening-balance.ts,
-- plus all existing advisory-lock, RLS 42501, reversed-entry, party, issue_date, entity, and cap checks.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.opening_invoice_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_source text;
  v_opening date;
  v_entity uuid;
  v_regime text;
  v_account text;
  v_debit numeric;
  v_credit numeric;
  v_party uuid;
  v_cap numeric;
  v_others numeric;
BEGIN
  -- Writers of one line queue here before the sum is read.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('finance.opening_invoice:' || NEW.org_id::text || ':' || NEW.entry_id::text || ':' || NEW.line_no::text, 0));
  SELECT e.source_type, e.entry_date, e.legal_entity_id INTO v_source, v_opening, v_entity
  FROM ludy_finance.journal_entry e WHERE e.org_id = NEW.org_id AND e.id = NEW.entry_id;
  -- An entry the writer cannot see (another org's, or an entity outside its scope) or that does not exist is refused as row security refuses it (42501).
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE: new row violates row-level security policy for table "opening_invoice" (no visible opening entry)' USING ERRCODE = '42501';
  END IF;
  IF v_source <> 'finance.opening_balance' THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = NEW.org_id AND r.reverses_entry_id = NEW.entry_id) THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ENTRY_REVERSED' USING ERRCODE = '23514';
  END IF;
  SELECT l.account_code, l.debit, l.credit, l.party_id INTO v_account, v_debit, v_credit, v_party
  FROM ludy_finance.journal_line l WHERE l.org_id = NEW.org_id AND l.entry_id = NEW.entry_id AND l.line_no = NEW.line_no;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE: new row violates row-level security policy for table "opening_invoice" (no visible opening line)' USING ERRCODE = '42501';
  END IF;
  IF v_party IS NULL THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_PARTY' USING ERRCODE = '23514';
  END IF;
  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_opening + 1) eb;
  IF ludy_finance.is_international_regime(v_regime) THEN
    IF v_account LIKE '1100%' AND v_debit > 0 THEN
      v_cap := v_debit;
    ELSIF v_account LIKE '2000%' AND v_credit > 0 THEN
      v_cap := v_credit;
    ELSE
      RAISE EXCEPTION 'OPENING_INVOICE_WRONG_SIDE' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('accountCode', v_account)::text;
    END IF;
  ELSE
    IF v_account LIKE '131%' AND v_debit > 0 THEN
      v_cap := v_debit;
    ELSIF v_account LIKE '331%' AND v_credit > 0 THEN
      v_cap := v_credit;
    ELSE
      RAISE EXCEPTION 'OPENING_INVOICE_WRONG_SIDE' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('accountCode', v_account)::text;
    END IF;
  END IF;
  IF NEW.issue_date > v_opening THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ISSUE_AFTER_OPENING' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('issueDate', NEW.issue_date, 'openingDate', v_opening)::text;
  END IF;
  IF NEW.legal_entity_id IS NULL THEN
    NEW.legal_entity_id := v_entity;
  ELSIF NEW.legal_entity_id <> v_entity THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ENTITY' USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(pg_catalog.sum(o.amount), 0) INTO v_others
  FROM ludy_finance.opening_invoice o
  WHERE o.org_id = NEW.org_id AND o.entry_id = NEW.entry_id AND o.line_no = NEW.line_no AND o.id <> NEW.id;
  IF v_others + NEW.amount > v_cap THEN
    RAISE EXCEPTION 'OPENING_INVOICE_EXCEEDS_LINE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('lineAmount', v_cap, 'others', v_others, 'amount', NEW.amount)::text;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.opening_invoice_check()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
