-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #3106, review-followup #3098; follows #2931 pattern): reversing the posting voucher(s) of a marketplace settlement frees the settlement so it can be posted again.
-- 20261231071500 and 20270103020000 made "one whole-settlement voucher, or one voucher per settlement and delivery month" unique indexes (journal_voucher_settlement_whole_uq and
-- journal_voucher_settlement_month_uq). Because the ledger is append-only, reversed vouchers stay in ludy_finance.journal_voucher, so a settlement whose posting was reversed could never be posted again.
-- An index cannot inspect ludy_finance.journal_entry, so the uniqueness rule moves into a SECURITY DEFINER trigger on ludy_finance.journal_voucher enforcing the exact live-slot invariant:
--   - at most one unreversed whole-settlement posting voucher (settlement_month IS NULL) per (org_id, settlement_id);
--   - at most one unreversed monthly posting voucher per (org_id, settlement_id, settlement_month);
--   - never mixing a live whole-settlement voucher with a live monthly voucher for the same (org_id, settlement_id).
-- A voucher is reversed when it has an original entry (source_type = 'finance.journal_voucher', reverses_entry_id IS NULL) and every original entry of it has a reversal pointing at it
-- (ludy_finance.journal_entry.reverses_entry_id). A voucher whose entry is not yet visible, or with no entry, counts as live (fail-closed: the slot stays held).
-- Trigger ordering on ludy_finance.journal_voucher: c_journal_voucher_settlement_slot sorts after a_effect_proposal, agent_write_guard, b_legal_entity, and b_voucher_tag_command, and before
-- journal_voucher_number, so an invalid proposal/command fails on its own guard first and a conflicting settlement slot fails before taking a number_series lock or allocating a voucher number.
-- ENABLE ALWAYS TRIGGER keeps the guard active on both INSERT and UPDATE even in replica replication mode. The non-unique lookup index is created before dropping the unique indexes so lookups stay indexed. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS journal_voucher_settlement_ix ON ludy_finance.journal_voucher (org_id, settlement_id) WHERE settlement_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_finance.journal_voucher_settlement_slot() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_conflict_month date;
BEGIN
  IF NEW.settlement_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- On UPDATE (when append_only_row is absent or in replica mode), a voucher that is already reversed holds no live slot.
  IF TG_OP = 'UPDATE' AND (
    EXISTS (
      SELECT 1 FROM ludy_finance.journal_entry o
      WHERE o.org_id = NEW.org_id AND o.source_type = 'finance.journal_voucher' AND o.source_id = NEW.id AND o.reverses_entry_id IS NULL)
    AND NOT EXISTS (
      SELECT 1 FROM ludy_finance.journal_entry o
      WHERE o.org_id = NEW.org_id AND o.source_type = 'finance.journal_voucher' AND o.source_id = NEW.id AND o.reverses_entry_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = o.org_id AND r.reverses_entry_id = o.id))
  ) THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_finance.journal_voucher_settlement_slot:' || NEW.org_id::pg_catalog.text || ':' || NEW.settlement_id::pg_catalog.text, 0));
  SELECT v.settlement_month INTO v_conflict_month
  FROM ludy_finance.journal_voucher v
  WHERE v.org_id = NEW.org_id
    AND v.settlement_id = NEW.settlement_id
    AND ((TG_OP = 'INSERT' AND v.id IS DISTINCT FROM NEW.id)
         OR (TG_OP = 'UPDATE' AND (v.org_id, v.id) IS DISTINCT FROM (OLD.org_id, OLD.id)))
    AND (NEW.settlement_month IS NULL OR v.settlement_month IS NULL OR v.settlement_month = NEW.settlement_month)
    -- live: not reversed. Reversed = has an original entry and every original entry has a reversal.
    AND NOT (
      EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry o
        WHERE o.org_id = v.org_id AND o.source_type = 'finance.journal_voucher' AND o.source_id = v.id AND o.reverses_entry_id IS NULL)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry o
        WHERE o.org_id = v.org_id AND o.source_type = 'finance.journal_voucher' AND o.source_id = v.id AND o.reverses_entry_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = o.org_id AND r.reverses_entry_id = o.id)))
  LIMIT 1;
  IF FOUND THEN
    IF NEW.settlement_month IS NULL OR v_conflict_month IS NULL THEN
      RAISE EXCEPTION 'settlement % already has a posting voucher that is not reversed', NEW.settlement_id
        USING ERRCODE = '23505', CONSTRAINT = 'journal_voucher_settlement_whole_uq';
    END IF;
    RAISE EXCEPTION 'settlement % already has a posting voucher for month % that is not reversed', NEW.settlement_id, NEW.settlement_month
      USING ERRCODE = '23505', CONSTRAINT = 'journal_voucher_settlement_month_uq';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS c_journal_voucher_settlement_slot ON ludy_finance.journal_voucher;
CREATE TRIGGER c_journal_voucher_settlement_slot
  BEFORE INSERT OR UPDATE ON ludy_finance.journal_voucher
  FOR EACH ROW WHEN (NEW.settlement_id IS NOT NULL)
  EXECUTE FUNCTION ludy_finance.journal_voucher_settlement_slot();
ALTER TABLE ludy_finance.journal_voucher
  ENABLE ALWAYS TRIGGER c_journal_voucher_settlement_slot;

-- A trigger function only; nobody calls it directly.
REVOKE ALL ON FUNCTION ludy_finance.journal_voucher_settlement_slot() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.journal_voucher_settlement_slot() FROM %I', v_role);
  END LOOP;
END $$;

-- Drift guard (as in 20261227014500): the check must run as a role that row security does not filter on the tables it reads, or it would miss a voucher or an entry the writer cannot see.
DO $$
DECLARE
  v_table text;
BEGIN
  SELECT pg_catalog.string_agg(c.oid::pg_catalog.regclass::text, ', ') INTO v_table
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
  CROSS JOIN pg_catalog.pg_class c
  WHERE p.oid = 'ludy_finance.journal_voucher_settlement_slot()'::pg_catalog.regprocedure
    AND c.oid IN ('ludy_finance.journal_voucher'::pg_catalog.regclass, 'ludy_finance.journal_entry'::pg_catalog.regclass)
    AND NOT (r.rolsuper OR r.rolbypassrls OR (c.relowner = p.proowner AND NOT c.relforcerowsecurity));
  IF v_table IS NOT NULL THEN
    RAISE EXCEPTION 'ludy_finance.journal_voucher_settlement_slot() must be owned by the owner of % (row security not forced), a superuser or a BYPASSRLS role', v_table;
  END IF;
END $$;

-- The unique indexes are replaced by the trigger above: reversed settlement postings no longer hold their slot.
DROP INDEX IF EXISTS ludy_finance.journal_voucher_settlement_whole_uq;
DROP INDEX IF EXISTS ludy_finance.journal_voucher_settlement_month_uq;
