-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6898, Refs #689): the open invoices behind the opening balance of one customer (131) or supplier (331), so they age like any other open invoice.
-- Idempotent; applied files stay untouched.
--
-- ludy_finance.opening_invoice
--   One row per invoice still open on the date of the opening entry: the invoice number, its issue date, an optional due date (NULL takes the terms rule the readers use for an invoice with no due date),
--   and the amount still owed. A row hangs on ONE line of the opening entry (entry_id + line_no, a foreign key to journal_line), which carries the party and the account.
--   Nothing here posts anything: the opening entry stays the single source of the balance. These rows only say how much of it is which invoice, so the aging readers can lay the party's balance over them
--   (the same newest-first rule they use for real invoices; no settlement model of their own).
-- Rules in the database (a writer guard's SQLSTATE 23514; the commands check the same things first and answer in words):
--   1. The line must be a line of an opening entry (source_type 'finance.opening_balance') of the row's org, on a customer or supplier account with the party named: a debit line on 131* (a receivable) or a
--      credit line on 331* (a payable). A line on the other side (a customer's advance, a supplier's debit balance) takes no invoice.
--   2. The invoices of one line add up to at most the amount of that line. Writers of one line are serialized by a transaction-level advisory lock taken before the sum is read, so two inserts that together exceed
--      the line cannot both pass (READ COMMITTED, the runtime's isolation for commands).
--   3. The issue date is on or before the date of the opening entry (the invoices are open AS AT that date); the due date, when given, is on or after the issue date (a CHECK).
--   4. The row's entity is the entry's: filled from it when the writer leaves it out, refused when it names another. It never changes.
--   5. The opening entry must not be reversed (OPENING_INVOICE_ENTRY_REVERSED): rows are never added to, or changed on, an entry that no longer counts.
-- Rows of an opening entry that was reversed stay but count for nothing: the readers join only the opening entry in force. Journal lines are append-only, so the line a row hangs on never changes.
-- Policies: tenant isolation (apply_tenant_rls) and le_scope as on the other entity-scoped finance tables; owners and admins (and the system context) insert, update and delete, every member of the org reads.
-- The tenant role may change only the four editable columns. A breakdown is a working record, not a ledger: a correction replaces the rows (finance.opening_invoice.replace, audited), so owners and admins may
-- delete. The table is kept with the books, like the opening entry it breaks down (org_purge does not delete it; see KEPT in apps/kernel/test/org-purge-coverage.ts and docs/runbooks/org-offboarding.md).
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_finance.opening_invoice (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  -- The line of the opening entry this invoice is part of.
  entry_id uuid NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  invoice_number text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(invoice_number)) BETWEEN 1 AND 50),
  issue_date date NOT NULL,
  due_date date,
  amount ludy_finance.amount NOT NULL CHECK (amount > 0),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT opening_invoice_number_uq UNIQUE (org_id, entry_id, line_no, invoice_number),
  CONSTRAINT opening_invoice_due_ck CHECK (due_date IS NULL OR due_date >= issue_date),
  CONSTRAINT opening_invoice_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT opening_invoice_line_fk FOREIGN KEY (org_id, entry_id, line_no) REFERENCES ludy_finance.journal_line (org_id, entry_id, line_no) ON DELETE CASCADE,
  CONSTRAINT opening_invoice_member_fk FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS opening_invoice_entity_idx ON ludy_finance.opening_invoice (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS opening_invoice_created_by_idx ON ludy_finance.opening_invoice (org_id, created_by) WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.opening_invoice');
REVOKE ALL ON TABLE ludy_finance.opening_invoice FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_finance.opening_invoice TO ludy_tenant;
GRANT UPDATE (invoice_number, issue_date, due_date, amount) ON TABLE ludy_finance.opening_invoice TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_finance.opening_invoice;
CREATE POLICY le_scope ON ludy_finance.opening_invoice AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- Owners and admins write (and the org's own system context); every member of the org reads.
DROP POLICY IF EXISTS opening_invoice_insert ON ludy_finance.opening_invoice;
CREATE POLICY opening_invoice_insert ON ludy_finance.opening_invoice AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = opening_invoice.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));
DROP POLICY IF EXISTS opening_invoice_update ON ludy_finance.opening_invoice;
CREATE POLICY opening_invoice_update ON ludy_finance.opening_invoice AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = opening_invoice.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = opening_invoice.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));
DROP POLICY IF EXISTS opening_invoice_delete ON ludy_finance.opening_invoice;
CREATE POLICY opening_invoice_delete ON ludy_finance.opening_invoice AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = opening_invoice.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));

-- Rules 1 to 5, at insert and when an editable column changes. Runs as the writer (SECURITY INVOKER): the line and its entry are read through the writer's own row security, so a writer who cannot see the
-- opening entry (another org's, or an entity outside its scope) gets the same refusal as for a line that does not exist.
CREATE OR REPLACE FUNCTION ludy_finance.opening_invoice_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_source text;
  v_opening date;
  v_entity uuid;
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
  -- An entry the writer cannot see (another org's, or an entity outside its scope) or that does not exist is refused as row security refuses it (42501, the code and message the RLS matrix expects of
  -- a row for another org); an entry that is there but is not an opening entry is a plain rule failure.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE: new row violates row-level security policy for table "opening_invoice" (no visible opening entry)' USING ERRCODE = '42501';
  END IF;
  IF v_source <> 'finance.opening_balance' THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE' USING ERRCODE = '23514';
  END IF;
  -- An opening entry that has been reversed no longer counts: the readers ignore its rows, so none is added to it or changed on it.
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
  IF v_account LIKE '131%' AND v_debit > 0 THEN
    v_cap := v_debit;
  ELSIF v_account LIKE '331%' AND v_credit > 0 THEN
    v_cap := v_credit;
  ELSE
    RAISE EXCEPTION 'OPENING_INVOICE_WRONG_SIDE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('accountCode', v_account)::text;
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
REVOKE ALL ON FUNCTION ludy_finance.opening_invoice_check() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_opening_invoice_check ON ludy_finance.opening_invoice;
CREATE TRIGGER b_opening_invoice_check BEFORE INSERT OR UPDATE OF invoice_number, issue_date, due_date, amount ON ludy_finance.opening_invoice
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.opening_invoice_check();
ALTER TABLE ludy_finance.opening_invoice ENABLE ALWAYS TRIGGER b_opening_invoice_check;
