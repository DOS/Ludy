-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (Refs #13189, Wave 29-4):
-- Widen ludy_finance.expense_budget.category to include 'revenue_target' and 'cogs_target', and add
-- configurable per-category warning_pct threshold (50..99, default 80) for Monthly/Quarterly/YTD Budget vs Actual.
-- Idempotent; NO new tables (zero org_purge / shared-core edits).
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, pg_temp;

ALTER TABLE ludy_finance.expense_budget
  DROP CONSTRAINT IF EXISTS expense_budget_category_check;

ALTER TABLE ludy_finance.expense_budget
  ADD CONSTRAINT expense_budget_category_check
  CHECK (category IN ('revenue_target', 'cogs_target', 'rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other'));

ALTER TABLE ludy_finance.expense_budget
  ADD COLUMN IF NOT EXISTS warning_pct smallint NOT NULL DEFAULT 80;

ALTER TABLE ludy_finance.expense_budget
  DROP CONSTRAINT IF EXISTS expense_budget_warning_pct_check;

ALTER TABLE ludy_finance.expense_budget
  ADD CONSTRAINT expense_budget_warning_pct_check
  CHECK (warning_pct BETWEEN 50 AND 99);

GRANT UPDATE (budget_amount, warning_pct, updated_at) ON TABLE ludy_finance.expense_budget TO ludy_tenant;
