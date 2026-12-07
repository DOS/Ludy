-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6715, slice 2a): a month of depreciation whose entry was reversed can be depreciated again.
--
-- ludy_finance.depreciation_line.generation. depreciation_line is append-only and kept one line per asset and month, so when the entry of a month was reversed its line stayed and held the
-- month for ever (the reads ignore such a line since #6860, but nothing could post the month again). The key now includes a generation: every existing line is generation 1
-- (DEFAULT 1, no backfill), and a re-post is generation 2, then 3, and so on. A BEFORE INSERT trigger lets generation n above 1 in only when the line of generation n - 1 of the same asset
-- and month exists and its entry has a reversing entry. A reversal cannot be reversed (a database rule since 20261016210000) and a line is never updated or deleted, so the earlier generations
-- stay reversed: at most one LIVE line per asset and month, for every writer. Two concurrent re-posts: the unique key lets one of the two inserts commit. No new table; the reversal entry is the void.
-- The trigger is SECURITY INVOKER: it reads journal_entry as the writer, under row security, so a line of another org or of an entity the writer may not read can never satisfy it (it then refuses).
-- No grant, no policy and no other table changes.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.depreciation_line ADD COLUMN IF NOT EXISTS generation integer NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'depreciation_line_generation_pos' AND conrelid = 'ludy_finance.depreciation_line'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.depreciation_line ADD CONSTRAINT depreciation_line_generation_pos CHECK (generation >= 1);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'depreciation_line_month_generation_uq' AND conrelid = 'ludy_finance.depreciation_line'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.depreciation_line ADD CONSTRAINT depreciation_line_month_generation_uq UNIQUE (org_id, asset_id, month, generation);
  END IF;
END $$;
ALTER TABLE ludy_finance.depreciation_line DROP CONSTRAINT IF EXISTS depreciation_line_month_uq;

CREATE OR REPLACE FUNCTION ludy_finance.depreciation_line_generation_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.generation > 1 AND NOT EXISTS (
       SELECT 1
       FROM ludy_finance.depreciation_line p
       JOIN ludy_finance.journal_entry r ON r.org_id = p.org_id AND r.reverses_entry_id = p.entry_id
       WHERE p.org_id = NEW.org_id AND p.asset_id = NEW.asset_id AND p.month = NEW.month AND p.generation = NEW.generation - 1) THEN
    RAISE EXCEPTION 'depreciation of asset % for % generation % needs the line of generation % to exist with its entry reversed', NEW.asset_id, NEW.month, NEW.generation, NEW.generation - 1
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.depreciation_line_generation_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS depreciation_line_generation_guard ON ludy_finance.depreciation_line;
CREATE TRIGGER depreciation_line_generation_guard BEFORE INSERT ON ludy_finance.depreciation_line FOR EACH ROW EXECUTE FUNCTION ludy_finance.depreciation_line_generation_guard();
