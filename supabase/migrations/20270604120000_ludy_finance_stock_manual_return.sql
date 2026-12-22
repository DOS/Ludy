-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #11659): linked partial/full return of a manual stock-out move (such as project
-- material returns). Idempotent; applied files stay untouched.
-- Adds `source_type = 'manual_return'` on `ludy_finance.stock_move` carrying `return_of_move_id` while
-- keeping `manual` (`return_of_move_id IS NULL`) and `sale_return` (`document_line`/`crm_order_line`)
-- rules intact. Extends `ludy_finance.stock_move_return_guard()` so:
--   1. `manual_return` targets a non-opening outbound `manual` move of the same `(org_id, legal_entity_id,
--      item_id, warehouse_id)` that is not reversed, with live cumulative returns <= |original quantity|,
--      serialized under the per-move transaction advisory lock.
--   2. Reversing a stock-out move with any live `sale_return` OR `manual_return` is rejected with
--      `STOCK_MOVE_HAS_RETURN` regardless of caller role, private-project RLS, or app switch state.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_source_type_check;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_source_type_check CHECK (
    source_type IN ('document_line', 'manual', 'manual_return', 'reversal', 'order_line', 'count', 'crm_order_line', 'sale_return', 'transfer')
  ) NOT VALID;
ALTER TABLE ludy_finance.stock_move VALIDATE CONSTRAINT stock_move_source_type_check;

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_source_ck;
ALTER TABLE ludy_finance.stock_move ADD CONSTRAINT stock_move_source_ck CHECK (
  CASE source_type
    WHEN 'document_line' THEN NOT is_opening AND document_id IS NOT NULL AND line_no IS NOT NULL AND line_attempt IS NOT NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                              AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                              AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'order_line' THEN NOT is_opening AND order_line_id IS NOT NULL AND order_move IS NOT NULL AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL
                           AND ((order_move = 'ship' AND quantity < 0) OR (order_move = 'return' AND quantity > 0))
                           AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                           AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'count' THEN NOT is_opening AND count_line_id IS NOT NULL AND amount IS NOT NULL AND ((quantity > 0 AND amount > 0) OR (quantity < 0 AND amount < 0))
                      AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                      AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                      AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'crm_order_line' THEN NOT is_opening AND crm_order_id IS NOT NULL AND crm_order_line_no IS NOT NULL AND quantity < 0
                               AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                               AND count_line_id IS NULL AND amount IS NULL AND return_of_move_id IS NULL
                               AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'sale_return' THEN NOT is_opening AND return_of_move_id IS NOT NULL AND quantity > 0
                            AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                            AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL
                            AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'manual_return' THEN NOT is_opening AND return_of_move_id IS NOT NULL AND quantity > 0
                              AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                              AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL
                              AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'transfer' THEN NOT is_opening AND transfer_line_id IS NOT NULL AND transfer_side IS NOT NULL AND warehouse_id IS NOT NULL AND amount IS NULL
                         AND ((transfer_side = 'out' AND quantity < 0) OR (transfer_side = 'in' AND quantity > 0))
                         AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                         AND count_line_id IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
    WHEN 'manual' THEN document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                       AND count_line_id IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                       AND transfer_line_id IS NULL AND transfer_side IS NULL
                       AND ((is_opening AND quantity > 0 AND amount IS NOT NULL AND amount > 0) OR (NOT is_opening AND amount IS NULL))
    ELSE NOT is_opening AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
         AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
         AND transfer_line_id IS NULL AND transfer_side IS NULL
  END
) NOT VALID;
ALTER TABLE ludy_finance.stock_move VALIDATE CONSTRAINT stock_move_source_ck;

CREATE OR REPLACE FUNCTION ludy_finance.stock_move_return_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sold ludy_finance.quantity;
  orig_warehouse uuid;
  orig_lot uuid;
  orig_move_date date;
  returned numeric;
BEGIN
  IF NEW.source_type = 'sale_return' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.stock_move_return:' || NEW.org_id::text || ':' || NEW.return_of_move_id::text, 0));
    SELECT o.quantity INTO sold FROM ludy_finance.stock_move o
     WHERE o.org_id = NEW.org_id AND o.id = NEW.return_of_move_id AND o.item_id = NEW.item_id AND o.legal_entity_id = NEW.legal_entity_id
       AND o.quantity < 0 AND o.source_type IN ('document_line', 'crm_order_line');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'STOCK_RETURN_NOT_SALE' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = NEW.org_id AND r.reverses_move_id = NEW.return_of_move_id) THEN
      RAISE EXCEPTION 'STOCK_RETURN_REVERSED' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(pg_catalog.sum(m.quantity), 0) INTO returned FROM ludy_finance.stock_move m
     WHERE m.org_id = NEW.org_id AND m.return_of_move_id = NEW.return_of_move_id AND m.source_type = 'sale_return'
       AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id);
    IF returned + NEW.quantity > -sold THEN
      RAISE EXCEPTION 'STOCK_RETURN_EXCEEDS' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.source_type = 'manual_return' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.stock_move_return:' || NEW.org_id::text || ':' || NEW.return_of_move_id::text, 0));
    SELECT o.quantity, o.warehouse_id, o.lot_id, o.move_date
      INTO sold, orig_warehouse, orig_lot, orig_move_date
      FROM ludy_finance.stock_move o
     WHERE o.org_id = NEW.org_id AND o.id = NEW.return_of_move_id AND o.item_id = NEW.item_id AND o.legal_entity_id = NEW.legal_entity_id
       AND o.quantity < 0 AND o.source_type = 'manual' AND NOT o.is_opening;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'STOCK_RETURN_INVALID_ORIGINAL' USING ERRCODE = '23514';
    END IF;
    IF orig_warehouse IS DISTINCT FROM NEW.warehouse_id THEN
      RAISE EXCEPTION 'STOCK_RETURN_WAREHOUSE_MISMATCH' USING ERRCODE = '23514';
    END IF;
    IF orig_lot IS NOT NULL AND NEW.lot_id IS DISTINCT FROM orig_lot THEN
      RAISE EXCEPTION 'STOCK_RETURN_LOT_MISMATCH' USING ERRCODE = '23514';
    END IF;
    IF NEW.move_date < orig_move_date THEN
      RAISE EXCEPTION 'STOCK_RETURN_BEFORE_ORIGINAL' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = NEW.org_id AND r.reverses_move_id = NEW.return_of_move_id) THEN
      RAISE EXCEPTION 'STOCK_RETURN_REVERSED' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(pg_catalog.sum(m.quantity), 0) INTO returned FROM ludy_finance.stock_move m
     WHERE m.org_id = NEW.org_id AND m.return_of_move_id = NEW.return_of_move_id AND m.source_type = 'manual_return'
       AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id);
    IF returned + NEW.quantity > -sold THEN
      RAISE EXCEPTION 'STOCK_RETURN_EXCEEDS' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.source_type = 'reversal' THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.stock_move_return:' || NEW.org_id::text || ':' || NEW.reverses_move_id::text, 0));
    IF EXISTS (
         SELECT 1 FROM ludy_finance.stock_move m
          WHERE m.org_id = NEW.org_id AND m.return_of_move_id = NEW.reverses_move_id AND m.source_type IN ('sale_return', 'manual_return')
            AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move r WHERE r.org_id = m.org_id AND r.reverses_move_id = m.id)) THEN
      RAISE EXCEPTION 'STOCK_MOVE_HAS_RETURN' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_move_return_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_move_return_guard ON ludy_finance.stock_move;
CREATE TRIGGER stock_move_return_guard BEFORE INSERT ON ludy_finance.stock_move FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_move_return_guard();
