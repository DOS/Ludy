-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issues #5160, #4048, #2682):
--   1. Enforce READ COMMITTED isolation in ludy_finance.stock_period_guard() before taking the entity stock_move advisory lock
--      (matches stock_count_guard and c_stock_move_lock: under REPEATABLE READ / SERIALIZABLE the advisory lock alone cannot prevent stale snapshots).
--   2. Add misa_amis_callback_pending_received_at_idx on ludy_finance.misa_amis_callback_pending (received_at) to bound sweep/claim retention scans.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.stock_period_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_from date;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'STOCK_COUNT_ISOLATION' USING ERRCODE = '25001';
  END IF;
  -- Serialized with the moves of the entity (the lock writeStockMove and the close take, stock-close.ts), whoever writes the period: moves being written commit first, the ones after see it.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.stock_move:' || NEW.org_id::text || ':' || NEW.legal_entity_id::text, 0));
  -- The day by the clock the app uses (Vietnam), so a month that just ended can be closed in the first hours of its successor.
  IF NEW.period_month + interval '1 month' > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'STOCK_PERIOD_NOT_ENDED' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (
       SELECT 1 FROM ludy_finance.stock_period p
       WHERE p.org_id = NEW.org_id AND p.legal_entity_id = NEW.legal_entity_id AND p.period_month > NEW.period_month) THEN
    RAISE EXCEPTION 'STOCK_PERIOD_ORDER' USING ERRCODE = '23514';
  END IF;
  SELECT (pg_catalog.max(p.period_month) + interval '1 month')::date INTO v_from
  FROM ludy_finance.stock_period p
  WHERE p.org_id = NEW.org_id AND p.legal_entity_id = NEW.legal_entity_id AND p.period_month < NEW.period_month;
  IF EXISTS (
       SELECT 1 FROM ludy_finance.stock_move m
       WHERE m.org_id = NEW.org_id AND m.legal_entity_id = NEW.legal_entity_id AND m.move_date < NEW.period_month AND (v_from IS NULL OR m.move_date >= v_from)) THEN
    RAISE EXCEPTION 'STOCK_PERIOD_ORDER' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_period_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE INDEX IF NOT EXISTS misa_amis_callback_pending_received_at_idx
  ON ludy_finance.misa_amis_callback_pending (received_at);
