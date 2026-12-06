-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6764): an internal transfer between two of the org's own bank accounts produces two statement
-- lines (money out of one account, money in to the other) that are booked by ONE cash voucher (Dr 1122 / Cr 1121).
-- cash_voucher.counter_bank_line_id stores the optional second statement line so one voucher settles both lines,
-- reversing the voucher reopens both lines, and "at most one unreversed voucher per bank line" holds across both
-- bank_line_id and counter_bank_line_id (and marketplace payout vouchers). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.cash_voucher ADD COLUMN IF NOT EXISTS counter_bank_line_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'cash_voucher_counter_bank_line_fk'
                   AND conrelid = 'ludy_finance.cash_voucher'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.cash_voucher
      ADD CONSTRAINT cash_voucher_counter_bank_line_fk FOREIGN KEY (org_id, counter_bank_line_id)
      REFERENCES ludy_finance.bank_line (org_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'cash_voucher_counter_bank_line_check'
                   AND conrelid = 'ludy_finance.cash_voucher'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.cash_voucher
      ADD CONSTRAINT cash_voucher_counter_bank_line_check
      CHECK (
        counter_bank_line_id IS NULL
        OR (
          bank_line_id IS NOT NULL
          AND counter_bank_line_id <> bank_line_id
          AND voucher_type IN ('bank_credit', 'bank_debit')
        )
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS cash_voucher_counter_bank_line_idx
  ON ludy_finance.cash_voucher (org_id, counter_bank_line_id)
  WHERE counter_bank_line_id IS NOT NULL;

-- Owned by the migration runner, so it sees every voucher and entry of the org whatever the writer can see.
-- Reads only rows of NEW.org_id, a row that passed row security.
CREATE OR REPLACE FUNCTION ludy_finance.check_payout_bank_line() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.payout_bank_line_id IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_finance.bank_line:' || NEW.org_id::text || ':' || NEW.payout_bank_line_id::text, 0));
  -- A cash voucher of the line (as primary or counter line) unless every original entry of it is reversed (and one exists).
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
  -- (in either slot) or by an unreversed marketplace payout voucher.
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
  WHERE p.oid IN ('ludy_finance.check_payout_bank_line()'::pg_catalog.regprocedure, 'ludy_finance.check_cash_voucher_bank_line()'::pg_catalog.regprocedure)
    AND c.oid IN ('ludy_finance.journal_entry'::pg_catalog.regclass, 'ludy_finance.cash_voucher'::pg_catalog.regclass,
                  'ludy_finance.journal_voucher'::pg_catalog.regclass, 'ludy_finance.bank_line'::pg_catalog.regclass)
    AND NOT (r.rolsuper OR r.rolbypassrls OR (c.relowner = p.proowner AND NOT c.relforcerowsecurity));
  IF v_table IS NOT NULL THEN
    RAISE EXCEPTION 'the bank line checks of ludy_finance vouchers must be owned by the owner of % (row security not forced), a superuser or a BYPASSRLS role', v_table;
  END IF;
END $$;
