-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6763): a fixed asset carried in with the opening balances. A company that starts its books mid-life opens 211 at cost and 214 with what was
-- depreciated before the books began; the register had no field for that, so the months before the opening date counted as "not posted" for ever.
--
-- ludy_finance.fixed_asset.brought_forward_amount: the accumulated depreciation the opening entry carries for the asset (whole dong in practice, 0 when none).
-- ludy_finance.fixed_asset.brought_forward_months: the months of use already behind the books' start, counted from start_month (0 when none). The schedule continues from the month
-- after them: the cost less the brought-forward amount is spread over the months left (modules/finance/src/domain/depreciation.ts), and the disposal voucher debits 214x with the
-- brought-forward amount plus what was posted. Only a fixed asset can carry one (a prepaid cost is registered at what is left).
-- Rows that exist carry none: 0 and 0. Like regime and chart_version before them, the columns are written on insert only (no UPDATE grant covers them).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.fixed_asset ADD COLUMN IF NOT EXISTS brought_forward_amount numeric(20,4) NOT NULL DEFAULT 0;
ALTER TABLE ludy_finance.fixed_asset ADD COLUMN IF NOT EXISTS brought_forward_months integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'fixed_asset_brought_forward' AND conrelid = 'ludy_finance.fixed_asset'::pg_catalog.regclass) THEN
    ALTER TABLE ludy_finance.fixed_asset ADD CONSTRAINT fixed_asset_brought_forward CHECK (
      brought_forward_amount >= 0
      AND brought_forward_amount <= cost
      AND brought_forward_months BETWEEN 0 AND months
      -- Both or neither; fully depreciated (every month used) exactly when the whole cost is.
      AND (brought_forward_months = 0) = (brought_forward_amount = 0)
      AND (brought_forward_months = months) = (brought_forward_amount = cost)
      AND (kind = 'fixed_asset' OR brought_forward_months = 0)
    );
  END IF;
END $$;
