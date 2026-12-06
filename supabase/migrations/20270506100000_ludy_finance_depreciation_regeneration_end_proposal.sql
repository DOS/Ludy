-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6715, slice 2): a month of depreciation whose entry was reversed can be depreciated again, and a disposal voucher can be proposed again for an ended asset.
--
-- 1. ludy_finance.depreciation_line.generation. depreciation_line is append-only and kept one line per asset and month, so when the entry of a month was reversed its line stayed and held the
--    month for ever (the reads ignore such a line since #6860, but nothing could post the month again). The key now includes a generation: every existing line is generation 1
--    (DEFAULT 1, no backfill), and a re-post is generation 2, then 3, and so on. A BEFORE INSERT trigger lets generation n above 1 in only when the line of generation n - 1 of the same asset
--    and month exists and its entry has a reversing entry. A reversal cannot be reversed (a database rule since 20261016210000) and a line is never updated or deleted, so the earlier generations
--    stay reversed: at most one LIVE line per asset and month, for every writer. Two concurrent re-posts: the unique key lets one of the two inserts commit. No new table; the reversal entry is the void.
--    The trigger is SECURITY INVOKER: it reads journal_entry as the writer, under row security, so a line of another org or of an entity the writer may not read can never satisfy it (it then refuses).
--
-- 2. ludy_finance.fixed_asset.end_proposal_id and end_tracked. The disposal voucher proposal made when an asset is ended (finance.fixed_asset.end) was only in the audit row, and an ended asset
--    could not be ended again, so a rejected proposal, or an asset ended as "other", could never get its voucher. end_proposal_id is that proposal (a soft link, no foreign key: proposals
--    live in ludy_kernel and are purged on their own), end_tracked says the link is kept (true from now on at every end; rows that exist stay false, because nothing tells whether a disposal
--    was asked for them, so they keep refusing a second end). The end itself stays set once. The before-update trigger now lets an UPDATE of an ended row change only these two columns, and the
--    tenant role gets a column grant on them and nothing else; a tracked row never becomes untracked, and a link or a tracked flag needs the row to be ended.
SET LOCAL lock_timeout = '2s';

-- 1. depreciation_line: generation.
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

-- 2. fixed_asset: the disposal proposal of the end.
ALTER TABLE ludy_finance.fixed_asset ADD COLUMN IF NOT EXISTS end_proposal_id uuid;
ALTER TABLE ludy_finance.fixed_asset ADD COLUMN IF NOT EXISTS end_tracked boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'fixed_asset_end_proposal' AND conrelid = 'ludy_finance.fixed_asset'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.fixed_asset ADD CONSTRAINT fixed_asset_end_proposal CHECK (
      (end_proposal_id IS NULL OR end_tracked)
      AND (NOT end_tracked OR ended_month IS NOT NULL)
    );
  END IF;
END $$;

GRANT UPDATE (end_proposal_id, end_tracked) ON ludy_finance.fixed_asset TO ludy_tenant;

-- The end of a schedule is set once; after it only the proposal link of the end may change, and a tracked end stays tracked. Nothing else of an entry ever changes.
CREATE OR REPLACE FUNCTION ludy_finance.fixed_asset_before_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.ended_month IS NOT NULL
     AND (NEW.ended_month, NEW.end_reason, NEW.ended_by) IS DISTINCT FROM (OLD.ended_month, OLD.end_reason, OLD.ended_by) THEN
    RAISE EXCEPTION 'fixed asset % already ended', OLD.id USING ERRCODE = '55000';
  END IF;
  IF OLD.end_tracked AND NOT NEW.end_tracked THEN
    RAISE EXCEPTION 'the end of fixed asset % is tracked and stays tracked', OLD.id USING ERRCODE = '55000';
  END IF;
  IF (NEW.org_id, NEW.id, NEW.kind, NEW.name, NEW.cost, NEW.asset_account, NEW.accumulated_account, NEW.expense_account,
      NEW.start_month, NEW.months, NEW.source_document_id, NEW.source_line_no, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.org_id, OLD.id, OLD.kind, OLD.name, OLD.cost, OLD.asset_account, OLD.accumulated_account, OLD.expense_account,
      OLD.start_month, OLD.months, OLD.source_document_id, OLD.source_line_no, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'only the end of a fixed asset''s schedule may change' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.fixed_asset_before_update() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
