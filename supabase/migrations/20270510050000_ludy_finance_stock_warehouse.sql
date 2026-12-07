-- SPDX-License-Identifier: AGPL-3.0-only
-- Multiple warehouses per legal entity (issue #7040, Refs #2525, #2499; Build 14b):
-- per-entity stock_warehouse table, nullable warehouse_id on stock_move and stock_count
-- (preserving append-only history without backfill), and per-warehouse opening stock uniqueness/guard.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Per-entity stock warehouses
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_warehouse (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$'),
  name text NOT NULL CHECK (pg_catalog.char_length(name) BETWEEN 1 AND 200),
  address text,
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_warehouse_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT stock_warehouse_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT stock_warehouse_default_active_ck CHECK (NOT (is_default AND NOT active))
);

CREATE UNIQUE INDEX IF NOT EXISTS stock_warehouse_code_uq ON ludy_finance.stock_warehouse (org_id, legal_entity_id, pg_catalog.lower(code));
CREATE UNIQUE INDEX IF NOT EXISTS stock_warehouse_default_uq ON ludy_finance.stock_warehouse (org_id, legal_entity_id) WHERE is_default;
CREATE INDEX IF NOT EXISTS stock_warehouse_entity_idx ON ludy_finance.stock_warehouse (legal_entity_id, org_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_warehouse', true);
GRANT UPDATE (code, name, address, is_default, active, updated_at) ON ludy_finance.stock_warehouse TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_warehouse;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.stock_warehouse
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.stock_warehouse ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_warehouse;
CREATE POLICY le_scope ON ludy_finance.stock_warehouse AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_warehouse_insert ON ludy_finance.stock_warehouse;
CREATE POLICY stock_warehouse_insert ON ludy_finance.stock_warehouse AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_warehouse.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));

DROP POLICY IF EXISTS stock_warehouse_update ON ludy_finance.stock_warehouse;
CREATE POLICY stock_warehouse_update ON ludy_finance.stock_warehouse AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_warehouse.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_warehouse.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));

-- ---------------------------------------------------------------------------
-- 2. Extend stock_move with nullable warehouse_id and per-warehouse opening guard
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_move ADD COLUMN IF NOT EXISTS warehouse_id uuid;

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_warehouse_fk;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_warehouse_fk FOREIGN KEY (org_id, legal_entity_id, warehouse_id)
  REFERENCES ludy_finance.stock_warehouse (org_id, legal_entity_id, id);

CREATE INDEX IF NOT EXISTS stock_move_warehouse_idx
  ON ludy_finance.stock_move (org_id, legal_entity_id, warehouse_id, item_id, move_date)
  WHERE warehouse_id IS NOT NULL;

DROP INDEX IF EXISTS ludy_finance.stock_move_opening_item_uq;
CREATE UNIQUE INDEX IF NOT EXISTS stock_move_opening_item_uq
  ON ludy_finance.stock_move (org_id, legal_entity_id, item_id, COALESCE(warehouse_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE is_opening;

-- An opening stock move is allowed only before any other move exists for that (item, effective warehouse),
-- where legacy NULL warehouse_id resolves to the entity's default warehouse; opening moves are never reversed.
CREATE OR REPLACE FUNCTION ludy_finance.stock_move_opening_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_default_wh uuid;
BEGIN
  IF NEW.is_opening THEN
    SELECT w.id INTO v_default_wh
    FROM ludy_finance.stock_warehouse w
    WHERE w.org_id = NEW.org_id
      AND w.legal_entity_id = NEW.legal_entity_id
      AND w.is_default
    LIMIT 1;

    IF EXISTS (
         SELECT 1
         FROM ludy_finance.stock_move m
         WHERE m.org_id = NEW.org_id
           AND m.legal_entity_id = NEW.legal_entity_id
           AND m.item_id = NEW.item_id
           AND COALESCE(m.warehouse_id, v_default_wh) IS NOT DISTINCT FROM COALESCE(NEW.warehouse_id, v_default_wh)) THEN
      RAISE EXCEPTION 'STOCK_OPENING_ITEM_HAS_MOVES' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.source_type = 'reversal' AND EXISTS (
       SELECT 1
       FROM ludy_finance.stock_move s
       WHERE s.org_id = NEW.org_id AND s.id = NEW.reverses_move_id AND s.is_opening) THEN
    RAISE EXCEPTION 'STOCK_MOVE_OPENING' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_move_opening_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_move_opening_guard ON ludy_finance.stock_move;
CREATE TRIGGER stock_move_opening_guard BEFORE INSERT ON ludy_finance.stock_move FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_move_opening_guard();

-- ---------------------------------------------------------------------------
-- 3. Extend stock_count with nullable warehouse_id
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_count ADD COLUMN IF NOT EXISTS warehouse_id uuid;

ALTER TABLE ludy_finance.stock_count DROP CONSTRAINT IF EXISTS stock_count_warehouse_fk;
ALTER TABLE ludy_finance.stock_count
  ADD CONSTRAINT stock_count_warehouse_fk FOREIGN KEY (org_id, legal_entity_id, warehouse_id)
  REFERENCES ludy_finance.stock_warehouse (org_id, legal_entity_id, id);
CREATE INDEX IF NOT EXISTS stock_count_warehouse_idx
  ON ludy_finance.stock_count (org_id, legal_entity_id, warehouse_id)
  WHERE warehouse_id IS NOT NULL;

-- Scope stock_count_matches_books to v_count.warehouse_id when a per-warehouse count is confirmed with no voucher.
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
      )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_count_matches_books(uuid, uuid) FROM PUBLIC, ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.stock_count_matches_books(uuid, uuid) TO ludy_tenant, ludy_definer_tenant;
