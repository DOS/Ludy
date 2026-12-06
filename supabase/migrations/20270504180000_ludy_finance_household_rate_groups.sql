-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6781, Refs #6780): add the two missing household trade rate groups from the 2026 primary texts.
-- Idempotent; applied files stay untouched.
--
--   1. `asset_rental_agents`: asset rental, insurance, lottery and multi-level sales agents (VAT 5%, PIT 5%; PIT Law 109/2025 Art. 7.3, VAT Law 48/2024 Art. 12.2).
--   2. `property_rental`: property rental except lodging (VAT 5%, PIT 5% x (revenue - 1 billion VND); PIT Law 109/2025 Art. 7.4, Decree 68/2026 Art. 4.4, VAT Law 48/2024 Art. 12.2).
--   3. Extend the trade CHECK constraints on stock_item, household_profile and household_trade_rate together so the trade list stays one list.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.stock_item DROP CONSTRAINT IF EXISTS stock_item_trade_check;
ALTER TABLE ludy_finance.stock_item ADD CONSTRAINT stock_item_trade_check
  CHECK (trade IN ('goods', 'services', 'catering', 'digital_content', 'asset_rental_agents', 'property_rental', 'other')) NOT VALID;
ALTER TABLE ludy_finance.stock_item VALIDATE CONSTRAINT stock_item_trade_check;

ALTER TABLE ludy_finance.household_profile DROP CONSTRAINT IF EXISTS household_profile_trades_check;
ALTER TABLE ludy_finance.household_profile ADD CONSTRAINT household_profile_trades_check
  CHECK (cardinality(trades) BETWEEN 1 AND 7 AND trades <@ ARRAY['goods', 'services', 'catering', 'digital_content', 'asset_rental_agents', 'property_rental', 'other']::text[]) NOT VALID;
ALTER TABLE ludy_finance.household_profile VALIDATE CONSTRAINT household_profile_trades_check;

ALTER TABLE ludy_finance.household_trade_rate DROP CONSTRAINT IF EXISTS household_trade_rate_trade_check;
ALTER TABLE ludy_finance.household_trade_rate ADD CONSTRAINT household_trade_rate_trade_check
  CHECK (trade IN ('goods', 'services', 'catering', 'digital_content', 'asset_rental_agents', 'property_rental', 'other'));

INSERT INTO ludy_finance.household_trade_rate (trade, effective_from, vat_percent, pit_percent, source, status) VALUES
  ('asset_rental_agents', DATE '2026-01-01', 5, 5, 'PIT Law 109/2025 Art. 7.3 and VAT Law 48/2024 Art. 12.2: asset rental, insurance, lottery and multi-level sales agents (VAT 5%, PIT 5%). Research 2026-12-06, primary texts read; accountant delegated (#6781)', 'confirmed'),
  ('property_rental', DATE '2026-01-01', 5, 5, 'PIT Law 109/2025 Art. 7.4, Decree 68/2026 Art. 4.4 and VAT Law 48/2024 Art. 12.2: property rental except lodging (VAT 5%, PIT 5% on revenue above 1 billion VND). Research 2026-12-06, primary texts read; accountant delegated (#6781)', 'confirmed')
ON CONFLICT (trade, effective_from) DO NOTHING;
