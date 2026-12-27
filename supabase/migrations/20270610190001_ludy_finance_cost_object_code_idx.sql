-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Wave 29-2 (Refs #13187): build partial index on ludy_finance.journal_line outside a transaction
-- so ledger writes are never blocked by a SHARE lock.
CREATE INDEX CONCURRENTLY IF NOT EXISTS journal_line_cost_object_code_idx
  ON ludy_finance.journal_line (org_id, legal_entity_id, cost_object_code)
  WHERE cost_object_code IS NOT NULL;
