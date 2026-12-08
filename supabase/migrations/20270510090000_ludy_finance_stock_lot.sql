-- SPDX-License-Identifier: AGPL-3.0-only
-- Optional lot and expiry tracking (issue #7042, Refs #2525, #2499; Build 14d):
-- stock_item.track_lots, stock_lot, nullable lot_id on stock_move/stock_transfer_line/stock_count_line,
-- stock_move_lot_guard(), updated stock_count_matches_books(), and collection_setting.stock_expiry_warn_days.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Opt-in lot tracking flag on stock_item (default OFF; zero friction)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_item ADD COLUMN IF NOT EXISTS track_lots boolean NOT NULL DEFAULT false;
GRANT UPDATE (track_lots) ON ludy_finance.stock_item TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Stock lots (per legal entity and item; no DELETE, column-level UPDATE)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_lot (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  item_id uuid NOT NULL,
  lot_code text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(lot_code)) BETWEEN 1 AND 80 AND lot_code = pg_catalog.btrim(lot_code)),
  manufacture_date date,
  expiry_date date,
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 500),
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_lot_entity_item_id_uq UNIQUE (org_id, legal_entity_id, item_id, id),
  CONSTRAINT stock_lot_dates_ck CHECK (manufacture_date IS NULL OR expiry_date IS NULL OR expiry_date >= manufacture_date),
  CONSTRAINT stock_lot_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT stock_lot_item_fk FOREIGN KEY (org_id, legal_entity_id, item_id) REFERENCES ludy_finance.stock_item (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS stock_lot_entity_idx ON ludy_finance.stock_lot (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS stock_lot_item_idx ON ludy_finance.stock_lot (org_id, legal_entity_id, item_id);
CREATE UNIQUE INDEX IF NOT EXISTS stock_lot_code_uq ON ludy_finance.stock_lot (org_id, legal_entity_id, item_id, pg_catalog.lower(lot_code));
CREATE INDEX IF NOT EXISTS stock_lot_expiry_idx ON ludy_finance.stock_lot (org_id, legal_entity_id, expiry_date) WHERE active AND expiry_date IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_lot', true);
GRANT UPDATE (manufacture_date, expiry_date, note, active, updated_at) ON ludy_finance.stock_lot TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_lot;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id, item_id ON ludy_finance.stock_lot
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill('ludy_finance.stock_item', 'item_id');
ALTER TABLE ludy_finance.stock_lot ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_lot;
CREATE POLICY le_scope ON ludy_finance.stock_lot AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_lot_insert ON ludy_finance.stock_lot;
CREATE POLICY stock_lot_insert ON ludy_finance.stock_lot AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_lot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

DROP POLICY IF EXISTS stock_lot_update ON ludy_finance.stock_lot;
CREATE POLICY stock_lot_update ON ludy_finance.stock_lot AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_lot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_lot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

-- ---------------------------------------------------------------------------
-- 3. Nullable lot_id on stock_move, stock_transfer_line, and stock_count_line
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_move ADD COLUMN IF NOT EXISTS lot_id uuid;
ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_lot_fk;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_lot_fk FOREIGN KEY (org_id, legal_entity_id, item_id, lot_id)
  REFERENCES ludy_finance.stock_lot (org_id, legal_entity_id, item_id, id);
CREATE INDEX IF NOT EXISTS stock_move_lot_idx
  ON ludy_finance.stock_move (org_id, legal_entity_id, item_id, lot_id);

ALTER TABLE ludy_finance.stock_transfer_line ADD COLUMN IF NOT EXISTS lot_id uuid;
ALTER TABLE ludy_finance.stock_transfer_line DROP CONSTRAINT IF EXISTS stock_transfer_line_lot_fk;
ALTER TABLE ludy_finance.stock_transfer_line
  ADD CONSTRAINT stock_transfer_line_lot_fk FOREIGN KEY (org_id, legal_entity_id, item_id, lot_id)
  REFERENCES ludy_finance.stock_lot (org_id, legal_entity_id, item_id, id);
CREATE INDEX IF NOT EXISTS stock_transfer_line_lot_idx
  ON ludy_finance.stock_transfer_line (org_id, legal_entity_id, item_id, lot_id);
ALTER TABLE ludy_finance.stock_transfer_line DROP CONSTRAINT IF EXISTS stock_transfer_line_item_uq;
ALTER TABLE ludy_finance.stock_transfer_line
  ADD CONSTRAINT stock_transfer_line_item_uq UNIQUE NULLS NOT DISTINCT (org_id, transfer_id, item_id, lot_id);

ALTER TABLE ludy_finance.stock_count_line ADD COLUMN IF NOT EXISTS lot_id uuid;
ALTER TABLE ludy_finance.stock_count_line DROP CONSTRAINT IF EXISTS stock_count_line_lot_fk;
ALTER TABLE ludy_finance.stock_count_line
  ADD CONSTRAINT stock_count_line_lot_fk FOREIGN KEY (org_id, legal_entity_id, item_id, lot_id)
  REFERENCES ludy_finance.stock_lot (org_id, legal_entity_id, item_id, id);
CREATE INDEX IF NOT EXISTS stock_count_line_lot_idx
  ON ludy_finance.stock_count_line (org_id, legal_entity_id, item_id, lot_id);
ALTER TABLE ludy_finance.stock_count_line DROP CONSTRAINT IF EXISTS stock_count_line_uq;
ALTER TABLE ludy_finance.stock_count_line
  ADD CONSTRAINT stock_count_line_uq UNIQUE NULLS NOT DISTINCT (org_id, count_id, item_id, lot_id);

-- ---------------------------------------------------------------------------
-- 4. Guards for track_lots lock and stock_move lot consistency
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.stock_item_track_lots_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.track_lots = true AND NEW.track_lots = false
     AND EXISTS (
       SELECT 1
       FROM ludy_finance.stock_move m
       WHERE m.org_id = OLD.org_id
         AND m.item_id = OLD.id
         AND m.lot_id IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'STOCK_ITEM_TRACK_LOTS_LOCKED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_item_track_lots_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_item_track_lots_guard ON ludy_finance.stock_item;
CREATE TRIGGER stock_item_track_lots_guard BEFORE UPDATE ON ludy_finance.stock_item
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_item_track_lots_guard();

CREATE OR REPLACE FUNCTION ludy_finance.stock_move_lot_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_track_lots boolean;
BEGIN
  SELECT i.track_lots INTO v_track_lots
  FROM ludy_finance.stock_item i
  WHERE i.org_id = NEW.org_id
    AND i.id = NEW.item_id;
  IF FOUND THEN
    IF NOT v_track_lots AND NEW.lot_id IS NOT NULL THEN
      RAISE EXCEPTION 'STOCK_LOT_NOT_TRACKED' USING ERRCODE = '23514';
    END IF;
    IF v_track_lots AND NEW.lot_id IS NULL AND NEW.source_type <> 'reversal' THEN
      RAISE EXCEPTION 'STOCK_LOT_REQUIRED' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_move_lot_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_move_lot_guard ON ludy_finance.stock_move;
CREATE TRIGGER stock_move_lot_guard BEFORE INSERT ON ludy_finance.stock_move
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_move_lot_guard();

-- ---------------------------------------------------------------------------
-- 5. Update stock_count_matches_books to respect lot_id when set on a count line
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.stock_count_matches_books(p_org uuid, p_count uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count ludy_finance.stock_count%ROWTYPE;
  v_period_id uuid;
  v_from_date date;
  v_default_wh uuid;
BEGIN
  SELECT * INTO v_count FROM ludy_finance.stock_count c WHERE c.org_id = p_org AND c.id = p_count;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_finance.stock_count_line l
    WHERE l.org_id = p_org AND l.legal_entity_id = v_count.legal_entity_id AND l.count_id = p_count
  ) THEN
    RETURN false;
  END IF;
  IF v_count.warehouse_id IS NOT NULL THEN
    SELECT w.id INTO v_default_wh
    FROM ludy_finance.stock_warehouse w
    WHERE w.org_id = p_org
      AND w.legal_entity_id = v_count.legal_entity_id
      AND w.is_default
    LIMIT 1;
    RETURN NOT EXISTS (
      SELECT 1
      FROM ludy_finance.stock_count_line l
      WHERE l.org_id = p_org
        AND l.legal_entity_id = v_count.legal_entity_id
        AND l.count_id = p_count
        AND l.counted_quantity IS DISTINCT FROM coalesce((
          SELECT pg_catalog.sum(m.quantity)
          FROM ludy_finance.stock_move m
          WHERE m.org_id = p_org
            AND m.legal_entity_id = v_count.legal_entity_id
            AND m.item_id = l.item_id
            AND (l.lot_id IS NULL OR m.lot_id = l.lot_id)
            AND m.move_date <= v_count.count_date
            AND COALESCE(m.warehouse_id, v_default_wh) = v_count.warehouse_id
        ), 0)
    );
  END IF;
  SELECT p.id, (p.period_month + interval '1 month')::date
  INTO v_period_id, v_from_date
  FROM ludy_finance.stock_period p
  WHERE p.org_id = p_org
    AND p.legal_entity_id = v_count.legal_entity_id
    AND p.period_month < pg_catalog.date_trunc('month', v_count.count_date)::date
  ORDER BY p.period_month DESC
  LIMIT 1;
  RETURN NOT EXISTS (
    SELECT 1
    FROM ludy_finance.stock_count_line l
    WHERE l.org_id = p_org
      AND l.legal_entity_id = v_count.legal_entity_id
      AND l.count_id = p_count
      AND l.counted_quantity IS DISTINCT FROM (
        CASE WHEN l.lot_id IS NOT NULL THEN
          coalesce((
            SELECT pg_catalog.sum(m.quantity)
            FROM ludy_finance.stock_move m
            WHERE m.org_id = p_org
              AND m.legal_entity_id = v_count.legal_entity_id
              AND m.item_id = l.item_id
              AND m.lot_id = l.lot_id
              AND m.move_date <= v_count.count_date
          ), 0)
        ELSE
          coalesce((
            SELECT spi.closing_quantity
            FROM ludy_finance.stock_period_item spi
            WHERE v_period_id IS NOT NULL
              AND spi.org_id = p_org
              AND spi.period_id = v_period_id
              AND spi.item_id = l.item_id
          ), 0) +
          coalesce((
            SELECT pg_catalog.sum(m.quantity)
            FROM ludy_finance.stock_move m
            WHERE m.org_id = p_org
              AND m.legal_entity_id = v_count.legal_entity_id
              AND m.item_id = l.item_id
              AND m.move_date <= v_count.count_date
              AND (v_from_date IS NULL OR m.move_date >= v_from_date)
          ), 0)
        END
      )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_count_matches_books(uuid, uuid) FROM PUBLIC, ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.stock_count_matches_books(uuid, uuid) TO ludy_tenant, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 6. Expiry warning window setting on collection_setting (default 30 days)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.collection_setting
  ADD COLUMN IF NOT EXISTS stock_expiry_warn_days integer NOT NULL DEFAULT 30;
ALTER TABLE ludy_finance.collection_setting
  DROP CONSTRAINT IF EXISTS collection_setting_stock_expiry_warn_days_check;
ALTER TABLE ludy_finance.collection_setting
  ADD CONSTRAINT collection_setting_stock_expiry_warn_days_check CHECK (stock_expiry_warn_days BETWEEN 1 AND 365);
GRANT UPDATE (stock_expiry_warn_days) ON ludy_finance.collection_setting TO ludy_tenant;
