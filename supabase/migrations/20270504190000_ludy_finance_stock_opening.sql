-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6762): opening stock on hand when the books begin. Idempotent; applied files stay untouched.
-- Adds an `is_opening` marker to `ludy_finance.stock_move` so opening stock moves can be written as `manual` moves carrying their
-- opening value (`amount > 0`, `quantity > 0`) with zero journal entries (the opening balance entry already holds account 15x).
-- Existing non-opening `manual` moves keep `amount IS NULL` and `is_opening = false`.
-- Guards:
--   1. `stock_move_source_ck` enforces `is_opening = true` only for `manual` moves with positive `quantity` and positive `amount`.
--   2. `stock_move_opening_item_uq` enforces at most one opening move per item per legal entity.
--   3. `stock_move_opening_guard` refuses an opening move if the item already has any prior stock move, and refuses reversing an
--      opening stock move.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.stock_move ADD COLUMN IF NOT EXISTS is_opening boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_source_ck;
ALTER TABLE ludy_finance.stock_move ADD CONSTRAINT stock_move_source_ck CHECK (
  CASE source_type
    WHEN 'document_line' THEN NOT is_opening AND document_id IS NOT NULL AND line_no IS NOT NULL AND line_attempt IS NOT NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                              AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
    WHEN 'order_line' THEN NOT is_opening AND order_line_id IS NOT NULL AND order_move IS NOT NULL AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL
                           AND ((order_move = 'ship' AND quantity < 0) OR (order_move = 'return' AND quantity > 0))
                           AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
    WHEN 'count' THEN NOT is_opening AND count_line_id IS NOT NULL AND amount IS NOT NULL AND ((quantity > 0 AND amount > 0) OR (quantity < 0 AND amount < 0))
                      AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                      AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
    WHEN 'crm_order_line' THEN NOT is_opening AND crm_order_id IS NOT NULL AND crm_order_line_no IS NOT NULL AND quantity < 0
                               AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                               AND count_line_id IS NULL AND amount IS NULL AND return_of_move_id IS NULL
    WHEN 'sale_return' THEN NOT is_opening AND return_of_move_id IS NOT NULL AND quantity > 0
                            AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                            AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL
    WHEN 'manual' THEN document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                       AND count_line_id IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                       AND ((is_opening AND quantity > 0 AND amount IS NOT NULL AND amount > 0) OR (NOT is_opening AND amount IS NULL))
    ELSE NOT is_opening AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
         AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
  END
);

CREATE UNIQUE INDEX IF NOT EXISTS stock_move_opening_item_uq ON ludy_finance.stock_move (org_id, legal_entity_id, item_id) WHERE is_opening;
CREATE INDEX IF NOT EXISTS stock_move_opening_entity_idx ON ludy_finance.stock_move (org_id, legal_entity_id) WHERE is_opening;

-- An opening stock move is allowed only before any other move exists for that item, and is never reversed.
CREATE OR REPLACE FUNCTION ludy_finance.stock_move_opening_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.is_opening THEN
    IF EXISTS (
         SELECT 1
         FROM ludy_finance.stock_move m
         WHERE m.org_id = NEW.org_id AND m.item_id = NEW.item_id) THEN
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
