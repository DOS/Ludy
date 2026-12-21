-- SPDX-License-Identifier: AGPL-3.0-only
-- Global Mode (#11193): widen ludy_crm.deal.currency and ludy_crm.sales_target.currency
-- from hardcoded 'VND' to any ISO 4217 currency code registered in ludy_kernel.currency.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal DROP CONSTRAINT IF EXISTS deal_currency_check;
ALTER TABLE ludy_crm.deal
  ADD CONSTRAINT deal_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_currency_check;

ALTER TABLE ludy_crm.deal DROP CONSTRAINT IF EXISTS deal_currency_fk;
ALTER TABLE ludy_crm.deal
  ADD CONSTRAINT deal_currency_fk FOREIGN KEY (currency)
    REFERENCES ludy_kernel.currency (code) ON DELETE RESTRICT NOT VALID;
ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_currency_fk;

ALTER TABLE ludy_crm.sales_target DROP CONSTRAINT IF EXISTS sales_target_currency_check;
ALTER TABLE ludy_crm.sales_target
  ADD CONSTRAINT sales_target_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE ludy_crm.sales_target VALIDATE CONSTRAINT sales_target_currency_check;

ALTER TABLE ludy_crm.sales_target DROP CONSTRAINT IF EXISTS sales_target_currency_fk;
ALTER TABLE ludy_crm.sales_target
  ADD CONSTRAINT sales_target_currency_fk FOREIGN KEY (currency)
    REFERENCES ludy_kernel.currency (code) ON DELETE RESTRICT NOT VALID;
ALTER TABLE ludy_crm.sales_target VALIDATE CONSTRAINT sales_target_currency_fk;
