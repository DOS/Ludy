-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #2687): indexes for the running-low sales pace and per-item balance reads on ludy_finance.stock_move.
-- Partial indexes align with the out_moves disjunctions in modules/finance/src/stock-low.ts so lowStockItems scans only in-window sales/shipments, returns, reversals, and sold-item balances rather than all historical moves of an org.
-- ludy_finance.stock_move is not a hot table, so idempotent CREATE INDEX IF NOT EXISTS with a bounded lock_timeout applies cleanly inside the migration transaction.
SET LOCAL lock_timeout = '2s';

-- Document-line sales inside the pace window: (m.source_type = 'document_line' AND m.quantity < 0 AND m.move_date > ...).
CREATE INDEX IF NOT EXISTS stock_move_low_doc_sale_idx
  ON ludy_finance.stock_move (org_id, move_date)
  WHERE source_type = 'document_line' AND quantity < 0;

-- Marketplace shipments inside the pace window: (m.source_type = 'order_line' AND m.order_move = 'ship' AND m.move_date > ...).
CREATE INDEX IF NOT EXISTS stock_move_low_order_ship_idx
  ON ludy_finance.stock_move (org_id, move_date)
  WHERE source_type = 'order_line' AND order_move = 'ship';

-- Marketplace returns (dated by their shipment, so all org returns are read regardless of return move_date).
CREATE INDEX IF NOT EXISTS stock_move_low_order_return_idx
  ON ludy_finance.stock_move (org_id)
  WHERE source_type = 'order_line' AND order_move = 'return';

-- Reversals (dated by the reversed move, so all org reversals are read and joined to the original move).
CREATE INDEX IF NOT EXISTS stock_move_low_reversal_idx
  ON ludy_finance.stock_move (org_id)
  WHERE source_type = 'reversal';

-- Balance and first-move lookup across all entities of an org for items that sold in the window (stock CTE in lowStockItems, plus suppliersOf and item move lists).
CREATE INDEX IF NOT EXISTS stock_move_org_item_date_idx
  ON ludy_finance.stock_move (org_id, item_id, move_date)
  INCLUDE (quantity, legal_entity_id);
