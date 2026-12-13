-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8644, RISK-1): extend ludy_finance.cit_year_input with optional zero-setup columns
-- for Deep Tax Risk Audit Pair 7 (Decree 132/2020/ND-CP Art. 16.3 30% EBITDA net interest cap + 5-year FIFO
-- carry-forward, and Circular 96/2015/TT-BTC Art. 4 unpaid charter capital interest check).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.cit_year_input
  ADD COLUMN IF NOT EXISTS has_related_party_transactions boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS prior_disallowed_interest_carryforward jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS registered_charter_capital numeric(20, 4);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'cit_year_input_carryforward_array_ck'
      AND conrelid = 'ludy_finance.cit_year_input'::regclass
  ) THEN
    ALTER TABLE ludy_finance.cit_year_input
      ADD CONSTRAINT cit_year_input_carryforward_array_ck
      CHECK (pg_catalog.jsonb_typeof(prior_disallowed_interest_carryforward) = 'array');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'cit_year_input_charter_capital_ck'
      AND conrelid = 'ludy_finance.cit_year_input'::regclass
  ) THEN
    ALTER TABLE ludy_finance.cit_year_input
      ADD CONSTRAINT cit_year_input_charter_capital_ck
      CHECK (registered_charter_capital IS NULL OR (registered_charter_capital >= 0 AND registered_charter_capital <= 1000000000000000));
  END IF;
END $$;

-- Extend column-level UPDATE grant for ludy_tenant to include the three new editable columns.
GRANT UPDATE (
  has_related_party_transactions,
  prior_disallowed_interest_carryforward,
  registered_charter_capital
) ON TABLE ludy_finance.cit_year_input TO ludy_tenant;
