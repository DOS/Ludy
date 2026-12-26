-- SPDX-License-Identifier: AGPL-3.0-only
-- CRM sales order partial-quantity delivery and post-reversal re-delivery (#11937, Wave C3).
-- Replaces the single-delivery-per-line unique index with a positive `quantity numeric(20,6)` column
-- and a serialized guard trigger locking the parent `ludy_crm.sales_order` row `FOR UPDATE` so
-- concurrent deliveries can never push active delivered quantity above `sales_order_line.quantity`.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Add quantity column, backfill legacy rows, enforce NOT NULL and > 0
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.sales_order_delivery
  ADD COLUMN IF NOT EXISTS quantity numeric(20, 6);

-- Legacy deliveries recorded whole lines; backfill from the parent goods line.
UPDATE ludy_crm.sales_order_delivery d
SET quantity = l.quantity
FROM ludy_crm.sales_order_line l
WHERE d.quantity IS NULL
  AND d.kind = 'delivery'
  AND l.org_id = d.org_id
  AND l.order_id = d.order_id
  AND l.line_no = d.line_no;

-- Legacy reversals reversed one whole-line delivery; backfill from the target delivery.
UPDATE ludy_crm.sales_order_delivery r
SET quantity = d.quantity
FROM ludy_crm.sales_order_delivery d
WHERE r.quantity IS NULL
  AND r.kind = 'reversal'
  AND d.org_id = r.org_id
  AND d.id = r.reverses_id;

ALTER TABLE ludy_crm.sales_order_delivery
  ALTER COLUMN quantity SET NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order_delivery'::regclass
      AND conname = 'sales_order_delivery_quantity_check'
  ) THEN
    ALTER TABLE ludy_crm.sales_order_delivery
      ADD CONSTRAINT sales_order_delivery_quantity_check CHECK (quantity > 0);
  END IF;
END $$;

-- Allow multiple partial deliveries and post-reversal re-deliveries per line while keeping
-- `sales_order_delivery_reversal_uq` (at most one reversal per delivery) intact.
DROP INDEX IF EXISTS ludy_crm.sales_order_delivery_line_uq;

-- ---------------------------------------------------------------------------
-- 2. Default omitted quantity on legacy/raw inserts before NOT NULL & RLS
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_delivery_default_quantity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_qty numeric(20, 6);
BEGIN
  IF NEW.quantity IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.kind = 'delivery' THEN
    SELECT l.quantity INTO v_qty
    FROM ludy_crm.sales_order_line l
    WHERE l.org_id = NEW.org_id
      AND l.order_id = NEW.order_id
      AND l.line_no = NEW.line_no
      AND l.kind = 'item';
    NEW.quantity := COALESCE(v_qty, 1);
  ELSIF NEW.kind = 'reversal' THEN
    SELECT d.quantity INTO v_qty
    FROM ludy_crm.sales_order_delivery d
    WHERE d.org_id = NEW.org_id
      AND d.id = NEW.reverses_id
      AND d.order_id = NEW.order_id
      AND d.line_no = NEW.line_no
      AND d.kind = 'delivery';
    NEW.quantity := COALESCE(v_qty, 1);
  ELSE
    NEW.quantity := 1;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_delivery_default_quantity() FROM PUBLIC;

DROP TRIGGER IF EXISTS a_sales_order_delivery_default_quantity ON ludy_crm.sales_order_delivery;
CREATE TRIGGER a_sales_order_delivery_default_quantity
  BEFORE INSERT ON ludy_crm.sales_order_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.sales_order_delivery_default_quantity();
ALTER TABLE ludy_crm.sales_order_delivery ENABLE ALWAYS TRIGGER a_sales_order_delivery_default_quantity;

-- ---------------------------------------------------------------------------
-- 3. Serialized over-delivery & reversal-quantity integrity guard
-- ---------------------------------------------------------------------------
-- Runs AFTER INSERT (after NOT NULL, CHECK, RLS WITH CHECK, UNIQUE, and FK checks) and
-- touches the parent `ludy_crm.sales_order` row with a no-op `UPDATE ... RETURNING status`
-- (matching `sales_order.deliver`, `undeliver`, and `cancel` lock order, permitted by the
-- `sales_order` UPDATE column grant and `sales_order_guard` `v_keep` allowlist) so concurrent
-- transactions serialize under both `READ COMMITTED` and `REPEATABLE READ`/`SERIALIZABLE`
-- and can never over-deliver a line or deliver onto a concurrently cancelled order.
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_delivery_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_order_status text;
  v_line_kind text;
  v_line_qty numeric(20, 6);
  v_target_qty numeric(20, 6);
  v_active_qty numeric;
BEGIN
  UPDATE ludy_crm.sales_order
  SET updated_at = updated_at
  WHERE org_id = NEW.org_id
    AND id = NEW.order_id
  RETURNING status INTO v_order_status;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'ORDER_NOT_FOUND'
      USING ERRCODE = '42501',
            DETAIL = 'parent sales order could not be locked for delivery';
  END IF;

  IF v_actor IS NOT NULL AND v_actor <> 'system' AND v_order_status <> 'confirmed' THEN
    RAISE EXCEPTION 'ORDER_CANCELLED'
      USING ERRCODE = '42501',
            DETAIL = 'a cancelled order takes no delivery';
  END IF;

  IF NEW.kind = 'reversal' THEN
    SELECT d.quantity INTO v_target_qty
    FROM ludy_crm.sales_order_delivery d
    WHERE d.org_id = NEW.org_id
      AND d.id = NEW.reverses_id
      AND d.order_id = NEW.order_id
      AND d.line_no = NEW.line_no
      AND d.kind = 'delivery';
    IF NOT FOUND OR v_target_qty IS NULL OR NEW.quantity <> v_target_qty THEN
      RAISE EXCEPTION 'ORDER_LINE_REVERSAL_QUANTITY_MISMATCH'
        USING ERRCODE = '23514',
              DETAIL = 'a reversal quantity must match the delivery it reverses';
    END IF;
    RETURN NULL;
  END IF;

  SELECT l.kind, l.quantity INTO v_line_kind, v_line_qty
  FROM ludy_crm.sales_order_line l
  WHERE l.org_id = NEW.org_id
    AND l.order_id = NEW.order_id
    AND l.line_no = NEW.line_no;

  IF NOT FOUND OR v_line_kind <> 'item' OR v_line_qty IS NULL THEN
    RAISE EXCEPTION 'ORDER_LINE_NOT_DELIVERABLE'
      USING ERRCODE = '23514',
            DETAIL = 'only an item line with a positive quantity can be delivered';
  END IF;

  SELECT COALESCE(pg_catalog.sum(d.quantity), 0) INTO v_active_qty
  FROM ludy_crm.sales_order_delivery d
  WHERE d.org_id = NEW.org_id
    AND d.order_id = NEW.order_id
    AND d.line_no = NEW.line_no
    AND d.kind = 'delivery'
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_crm.sales_order_delivery r
      WHERE r.org_id = d.org_id
        AND r.reverses_id = d.id
        AND r.kind = 'reversal'
    );

  IF v_active_qty > v_line_qty THEN
    RAISE EXCEPTION 'ORDER_LINE_OVER_DELIVERY'
      USING ERRCODE = '23514',
            DETAIL = 'active delivered quantity cannot exceed the sales order line quantity';
  END IF;

  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_delivery_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS sales_order_delivery_guard ON ludy_crm.sales_order_delivery;
CREATE TRIGGER sales_order_delivery_guard
  AFTER INSERT ON ludy_crm.sales_order_delivery
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.sales_order_delivery_guard();
ALTER TABLE ludy_crm.sales_order_delivery ENABLE ALWAYS TRIGGER sales_order_delivery_guard;
