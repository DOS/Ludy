-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #5309, follow-up of #1403 and #1404): keep the fiscal-year-end guard trigger attached and ALWAYS
-- enabled on ludy_kernel.tax_profile across INSERT, UPDATE OF fiscal_year_end_month, and DELETE while non-December
-- fiscal years can switch to Circular 99 books.
-- The trigger function ludy_finance.tax_profile_fiscal_year_guard() is updated in the paired finance migration.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DROP TRIGGER IF EXISTS tax_profile_fiscal_year_guard ON ludy_kernel.tax_profile;
CREATE TRIGGER tax_profile_fiscal_year_guard BEFORE INSERT OR UPDATE OF fiscal_year_end_month OR DELETE ON ludy_kernel.tax_profile
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_profile_fiscal_year_guard();
ALTER TABLE ludy_kernel.tax_profile ENABLE ALWAYS TRIGGER tax_profile_fiscal_year_guard;
