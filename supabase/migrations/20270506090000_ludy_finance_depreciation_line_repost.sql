-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6861, Refs #6715): allow re-posting a depreciation month whose previous entry was reversed.
-- Replaces the table-wide UNIQUE (org_id, asset_id, month) constraint with a non-unique lookup index and an
-- advisory-locked BEFORE INSERT trigger that enforces:
--   1. At most one LIVE (unreversed) depreciation_line per (org_id, asset_id, month) (ERRCODE 23505).
--   2. No re-posting a reversed month for an asset that has already ended/disposed (ERRCODE 23514),
--      because its disposal voucher already expensed any reversed month to account 811 (#6860).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.depreciation_line DROP CONSTRAINT IF EXISTS depreciation_line_month_uq;

CREATE INDEX IF NOT EXISTS depreciation_line_org_asset_month_idx
  ON ludy_finance.depreciation_line (org_id, asset_id, month);

CREATE OR REPLACE FUNCTION ludy_finance.depreciation_line_one_live_per_month() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ended_month date;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_finance.depreciation_line:' || NEW.org_id::pg_catalog.text || ':' || NEW.asset_id::pg_catalog.text || ':' || pg_catalog.to_char(NEW.month, 'YYYY-MM-DD'),
      0
    )
  );

  -- Serialize with finance.fixed_asset.end (which locks fixed_asset FOR UPDATE) so a concurrent disposal
  -- and reversed-month re-post cannot both commit and expense the same month twice.
  SELECT fa.ended_month INTO v_ended_month
  FROM ludy_finance.fixed_asset fa
  WHERE fa.org_id = NEW.org_id
    AND fa.id = NEW.asset_id
  FOR SHARE;

  IF EXISTS (
    SELECT 1
    FROM ludy_finance.depreciation_line dl
    WHERE dl.org_id = NEW.org_id
      AND dl.asset_id = NEW.asset_id
      AND dl.month = NEW.month
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry r
        WHERE r.org_id = dl.org_id
          AND r.reverses_entry_id = dl.entry_id
      )
  ) THEN
    RAISE EXCEPTION 'depreciation_line already live for asset % month %', NEW.asset_id, NEW.month
      USING ERRCODE = '23505';
  END IF;

  IF v_ended_month IS NOT NULL AND EXISTS (
    SELECT 1
    FROM ludy_finance.depreciation_line dl
    WHERE dl.org_id = NEW.org_id
      AND dl.asset_id = NEW.asset_id
      AND dl.month = NEW.month
  ) THEN
    RAISE EXCEPTION 'depreciation_line cannot re-post reversed month for ended asset % month %', NEW.asset_id, NEW.month
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.depreciation_line_one_live_per_month() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS trg_depreciation_line_one_live_per_month ON ludy_finance.depreciation_line;
CREATE TRIGGER trg_depreciation_line_one_live_per_month
  BEFORE INSERT ON ludy_finance.depreciation_line
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.depreciation_line_one_live_per_month();
