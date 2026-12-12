-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8168): link an open bank statement line to an already-posted bank voucher
-- (báo Có / báo Nợ) that has no bank_line_id, with one-way soft-unlink (unlinked_at / unlinked_by,
-- column-level UPDATE grant only, no DELETE). Both bank_line and cash_voucher stay append-only.
-- The table is kept with the books by ludy_kernel.org_purge (Vietnamese Accounting Law 88/2015, Art. 41).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Table and indexes
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.bank_line_voucher_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  bank_line_id uuid NOT NULL,
  voucher_id uuid NOT NULL,
  linked_by uuid,
  linked_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  unlinked_by uuid,
  unlinked_at timestamptz,
  PRIMARY KEY (org_id, id),
  CONSTRAINT bank_line_voucher_link_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT bank_line_voucher_link_bank_line_fk FOREIGN KEY (org_id, bank_line_id)
    REFERENCES ludy_finance.bank_line (org_id, id),
  CONSTRAINT bank_line_voucher_link_voucher_fk FOREIGN KEY (org_id, voucher_id)
    REFERENCES ludy_finance.cash_voucher (org_id, id),
  CONSTRAINT bank_line_voucher_link_unlinked_chk CHECK (unlinked_by IS NULL OR unlinked_at IS NOT NULL)
);

-- Non-partial FK indexes (G3 fk-index).
CREATE INDEX IF NOT EXISTS bank_line_voucher_link_entity_idx
  ON ludy_finance.bank_line_voucher_link (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS bank_line_voucher_link_bank_line_idx
  ON ludy_finance.bank_line_voucher_link (org_id, bank_line_id);
CREATE INDEX IF NOT EXISTS bank_line_voucher_link_voucher_idx
  ON ludy_finance.bank_line_voucher_link (org_id, voucher_id);

-- At most one active link per bank line and per voucher.
CREATE UNIQUE INDEX IF NOT EXISTS bank_line_voucher_link_active_line_uq
  ON ludy_finance.bank_line_voucher_link (org_id, bank_line_id)
  WHERE unlinked_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS bank_line_voucher_link_active_voucher_uq
  ON ludy_finance.bank_line_voucher_link (org_id, voucher_id)
  WHERE unlinked_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. RLS, grants, legal entity fill, and le_scope policy
-- ---------------------------------------------------------------------------
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.bank_line_voucher_link', true);
REVOKE ALL ON TABLE ludy_finance.bank_line_voucher_link FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.bank_line_voucher_link TO ludy_tenant;
GRANT UPDATE (unlinked_at, unlinked_by) ON TABLE ludy_finance.bank_line_voucher_link TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.bank_line_voucher_link;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id, bank_line_id ON ludy_finance.bank_line_voucher_link
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill('ludy_finance.bank_line', 'bank_line_id');
ALTER TABLE ludy_finance.bank_line_voucher_link ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.bank_line_voucher_link;
CREATE POLICY le_scope ON ludy_finance.bank_line_voucher_link AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. One-way soft-unlink guard (BEFORE UPDATE)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.bank_line_voucher_link_unlink_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.unlinked_at IS NOT NULL THEN
    RAISE EXCEPTION 'bank line voucher link % is already unlinked', OLD.id USING ERRCODE = '23514';
  END IF;
  IF NEW.unlinked_at IS NULL THEN
    RAISE EXCEPTION 'bank line voucher link % update must set unlinked_at', OLD.id USING ERRCODE = '23514';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.bank_line_id IS DISTINCT FROM OLD.bank_line_id
     OR NEW.voucher_id IS DISTINCT FROM OLD.voucher_id
     OR NEW.linked_by IS DISTINCT FROM OLD.linked_by
     OR NEW.linked_at IS DISTINCT FROM OLD.linked_at THEN
    RAISE EXCEPTION 'bank line voucher link % immutable columns cannot be changed', OLD.id USING ERRCODE = '23514';
  END IF;
  NEW.unlinked_by := pg_catalog.coalesce(NEW.unlinked_by, ludy_kernel.ctx_user_id());
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.bank_line_voucher_link_unlink_guard()
  FROM PUBLIC, ludy_tenant, ludy_definer_tenant, ludy_app, ludy_worker;

DROP TRIGGER IF EXISTS bank_line_voucher_link_unlink_guard ON ludy_finance.bank_line_voucher_link;
CREATE TRIGGER bank_line_voucher_link_unlink_guard
  BEFORE UPDATE ON ludy_finance.bank_line_voucher_link
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.bank_line_voucher_link_unlink_guard();

-- ---------------------------------------------------------------------------
-- 4. Link integrity trigger (AFTER INSERT)
-- ---------------------------------------------------------------------------
-- Owned by the migration runner, like check_cash_voucher_bank_line, so it sees every voucher,
-- link and entry of the org whatever the writer can see. Reads only rows of NEW.org_id.
CREATE OR REPLACE FUNCTION ludy_finance.check_bank_line_voucher_link() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_line record;
  v_voucher record;
BEGIN
  IF NEW.unlinked_at IS NOT NULL THEN
    RAISE EXCEPTION 'bank line voucher link % cannot be inserted already unlinked', NEW.id USING ERRCODE = '23514';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || NEW.bank_line_id::text, 0));

  SELECT l.bank_account, l.amount, l.value_date, l.legal_entity_id INTO v_line
  FROM ludy_finance.bank_line l
  WHERE l.org_id = NEW.org_id AND l.id = NEW.bank_line_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank line % of link % is not a line of the org', NEW.bank_line_id, NEW.id USING ERRCODE = '23503';
  END IF;

  SELECT v.voucher_type, v.cash_account, v.voucher_date, v.amount, v.bank_line_id, v.counter_bank_line_id, v.legal_entity_id INTO v_voucher
  FROM ludy_finance.cash_voucher v
  WHERE v.org_id = NEW.org_id AND v.id = NEW.voucher_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cash voucher % of link % is not a voucher of the org', NEW.voucher_id, NEW.id USING ERRCODE = '23503';
  END IF;

  IF v_line.legal_entity_id <> NEW.legal_entity_id
     OR v_voucher.legal_entity_id <> v_line.legal_entity_id
     OR v_voucher.voucher_type NOT IN ('bank_credit', 'bank_debit')
     OR v_voucher.bank_line_id IS NOT NULL
     OR v_voucher.counter_bank_line_id IS NOT NULL
     OR v_line.bank_account <> v_voucher.cash_account
     OR (v_line.amount > 0) <> (v_voucher.voucher_type = 'bank_credit')
     OR pg_catalog.abs(v_line.amount) <> v_voucher.amount
     OR pg_catalog.abs(v_line.value_date - v_voucher.voucher_date) > 7 THEN
    RAISE EXCEPTION 'cash voucher % cannot be linked to bank line % (entity, account, direction, amount, date window or already attached)',
      NEW.voucher_id, NEW.bank_line_id USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_finance.journal_entry e
    WHERE e.org_id = NEW.org_id
      AND e.source_type = 'finance.cash_voucher'
      AND e.source_id = NEW.voucher_id
      AND e.reverses_entry_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
  ) THEN
    RAISE EXCEPTION 'cash voucher % is not posted or has been reversed', NEW.voucher_id USING ERRCODE = '23514';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry e
      ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
    WHERE v.org_id = NEW.org_id AND v.bank_line_id = NEW.bank_line_id
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
  ) OR EXISTS (
    SELECT 1
    FROM ludy_finance.cash_voucher v
    JOIN ludy_finance.journal_entry e
      ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
    WHERE v.org_id = NEW.org_id AND v.counter_bank_line_id = NEW.bank_line_id
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
  ) OR EXISTS (
    SELECT 1
    FROM ludy_finance.journal_voucher j
    WHERE j.org_id = NEW.org_id AND j.payout_bank_line_id = NEW.bank_line_id
      AND NOT (
        EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = j.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = j.id AND e.reverses_entry_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = j.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = j.id AND e.reverses_entry_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)))
  ) THEN
    RAISE EXCEPTION 'bank line % is already settled by another voucher', NEW.bank_line_id USING ERRCODE = '23505';
  END IF;

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.check_bank_line_voucher_link()
  FROM PUBLIC, ludy_tenant, ludy_definer_tenant, ludy_app, ludy_worker;

DROP TRIGGER IF EXISTS bank_line_voucher_link_check ON ludy_finance.bank_line_voucher_link;
CREATE TRIGGER bank_line_voucher_link_check
  AFTER INSERT ON ludy_finance.bank_line_voucher_link
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_bank_line_voucher_link();

-- ---------------------------------------------------------------------------
-- 5. Update check_payout_bank_line() and check_cash_voucher_bank_line()
--    to also refuse lines settled by an active bank_line_voucher_link
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_payout_bank_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.payout_bank_line_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || NEW.payout_bank_line_id::text, 0));
  -- A cash voucher of the line (as primary, counter, or active link) unless every original entry of it is reversed (and one exists).
  IF EXISTS (
    SELECT 1
    FROM ludy_finance.cash_voucher v
    WHERE v.org_id = NEW.org_id AND v.bank_line_id = NEW.payout_bank_line_id
      AND NOT (
        EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)))
  ) OR EXISTS (
    SELECT 1
    FROM ludy_finance.cash_voucher v
    WHERE v.org_id = NEW.org_id AND v.counter_bank_line_id = NEW.payout_bank_line_id
      AND NOT (
        EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL)
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                WHERE e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
                  AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)))
  ) OR EXISTS (
    SELECT 1
    FROM ludy_finance.bank_line_voucher_link bl
    JOIN ludy_finance.journal_entry e
      ON e.org_id = bl.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = bl.voucher_id AND e.reverses_entry_id IS NULL
    WHERE bl.org_id = NEW.org_id AND bl.bank_line_id = NEW.payout_bank_line_id AND bl.unlinked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
  ) THEN
    RAISE EXCEPTION 'bank line % is already settled by a cash voucher', NEW.payout_bank_line_id USING ERRCODE = '23505';
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_bank_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_line record;
  v_counter record;
  v_first_lock text;
  v_second_lock text;
  v_check_id uuid;
BEGIN
  IF NEW.bank_line_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock one or both bank lines in deterministic order so concurrent pair writes never deadlock.
  IF NEW.counter_bank_line_id IS NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || NEW.bank_line_id::text, 0));
  ELSE
    IF NEW.bank_line_id::text <= NEW.counter_bank_line_id::text THEN
      v_first_lock := NEW.bank_line_id::text;
      v_second_lock := NEW.counter_bank_line_id::text;
    ELSE
      v_first_lock := NEW.counter_bank_line_id::text;
      v_second_lock := NEW.bank_line_id::text;
    END IF;
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || v_first_lock, 0));
    IF v_second_lock <> v_first_lock THEN
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || v_second_lock, 0));
    END IF;
  END IF;

  SELECT l.bank_account, l.amount, l.value_date, l.legal_entity_id INTO v_line
  FROM ludy_finance.bank_line l
  WHERE l.org_id = NEW.org_id AND l.id = NEW.bank_line_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bank line % of cash voucher % is not a line of the org', NEW.bank_line_id, NEW.id USING ERRCODE = '23503';
  END IF;
  IF v_line.legal_entity_id <> NEW.legal_entity_id
     OR v_line.bank_account <> NEW.cash_account
     OR v_line.value_date <> NEW.voucher_date
     OR pg_catalog.abs(v_line.amount) <> NEW.amount
     OR (v_line.amount > 0) <> (NEW.voucher_type = 'bank_credit') THEN
    RAISE EXCEPTION 'cash voucher % does not match bank line % (account, date, amount or direction)', NEW.id, NEW.bank_line_id
      USING ERRCODE = '23514';
  END IF;

  IF NEW.counter_bank_line_id IS NOT NULL THEN
    SELECT l.bank_account, l.amount, l.value_date, l.legal_entity_id INTO v_counter
    FROM ludy_finance.bank_line l
    WHERE l.org_id = NEW.org_id AND l.id = NEW.counter_bank_line_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'counter bank line % of cash voucher % is not a line of the org', NEW.counter_bank_line_id, NEW.id USING ERRCODE = '23503';
    END IF;
    IF v_counter.legal_entity_id <> v_line.legal_entity_id
       OR v_counter.legal_entity_id <> NEW.legal_entity_id
       OR v_counter.bank_account = v_line.bank_account
       OR pg_catalog.abs(v_counter.amount) <> NEW.amount
       OR (v_counter.amount > 0) = (v_line.amount > 0)
       OR pg_catalog.abs(v_counter.value_date - v_line.value_date) > 2 THEN
      RAISE EXCEPTION 'cash voucher % does not match counter bank line % (entity, account, date, amount or direction)', NEW.id, NEW.counter_bank_line_id
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Check both bank_line_id and counter_bank_line_id (when set) are not settled by another unreversed cash voucher
  -- (in either slot or via an active bank_line_voucher_link) or by an unreversed marketplace payout voucher.
  FOREACH v_check_id IN ARRAY
    CASE
      WHEN NEW.counter_bank_line_id IS NULL THEN ARRAY[NEW.bank_line_id]
      ELSE ARRAY[NEW.bank_line_id, NEW.counter_bank_line_id]
    END
  LOOP
    IF EXISTS (
      SELECT 1
      FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e
        ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
      WHERE v.org_id = NEW.org_id AND v.bank_line_id = v_check_id AND v.id <> NEW.id
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
    ) OR EXISTS (
      SELECT 1
      FROM ludy_finance.cash_voucher v
      JOIN ludy_finance.journal_entry e
        ON e.org_id = v.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = v.id AND e.reverses_entry_id IS NULL
      WHERE v.org_id = NEW.org_id AND v.counter_bank_line_id = v_check_id AND v.id <> NEW.id
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
    ) OR EXISTS (
      SELECT 1
      FROM ludy_finance.bank_line_voucher_link bl
      JOIN ludy_finance.journal_entry e
        ON e.org_id = bl.org_id AND e.source_type = 'finance.cash_voucher' AND e.source_id = bl.voucher_id AND e.reverses_entry_id IS NULL
      WHERE bl.org_id = NEW.org_id AND bl.bank_line_id = v_check_id AND bl.unlinked_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)
    ) THEN
      RAISE EXCEPTION 'bank line % is already settled by another cash voucher', v_check_id USING ERRCODE = '23505';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM ludy_finance.journal_voucher j
      WHERE j.org_id = NEW.org_id AND j.payout_bank_line_id = v_check_id
        AND NOT (
          EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                  WHERE e.org_id = j.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = j.id AND e.reverses_entry_id IS NULL)
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                  WHERE e.org_id = j.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = j.id AND e.reverses_entry_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)))
    ) THEN
      RAISE EXCEPTION 'bank line % is already settled by a marketplace payout', v_check_id USING ERRCODE = '23505';
    END IF;
  END LOOP;

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.check_payout_bank_line(), ludy_finance.check_cash_voucher_bank_line()
  FROM PUBLIC, ludy_tenant, ludy_definer_tenant, ludy_app, ludy_worker;

-- Drift guard: the checks that read other rows must run as a role that row security does not filter on the tables they read.
DO $$
DECLARE
  v_table text;
BEGIN
  SELECT pg_catalog.string_agg(DISTINCT c.oid::pg_catalog.regclass::text, ', ') INTO v_table
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  CROSS JOIN pg_catalog.pg_class c
  WHERE p.oid IN (
      'ludy_finance.check_payout_bank_line()'::pg_catalog.regprocedure,
      'ludy_finance.check_cash_voucher_bank_line()'::pg_catalog.regprocedure,
      'ludy_finance.check_bank_line_voucher_link()'::pg_catalog.regprocedure
    )
    AND c.oid IN (
      'ludy_finance.journal_entry'::pg_catalog.regclass,
      'ludy_finance.cash_voucher'::pg_catalog.regclass,
      'ludy_finance.journal_voucher'::pg_catalog.regclass,
      'ludy_finance.bank_line'::pg_catalog.regclass,
      'ludy_finance.bank_line_voucher_link'::pg_catalog.regclass
    )
    AND NOT (r.rolsuper OR r.rolbypassrls OR (c.relowner = p.proowner AND NOT c.relforcerowsecurity));
  IF v_table IS NOT NULL THEN
    RAISE EXCEPTION 'the bank line checks of ludy_finance vouchers must be owned by the owner of % (row security not forced), a superuser or a BYPASSRLS role', v_table;
  END IF;
END $$;
