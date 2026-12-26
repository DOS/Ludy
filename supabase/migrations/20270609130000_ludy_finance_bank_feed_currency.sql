-- SPDX-License-Identifier: AGPL-3.0-only
-- Bank feed listed account currency (#12927, Wave 27-1): persist each listed account's ISO 4217 currency code
-- so finance.bank_feed.map refuses mapping a foreign-currency balance (e.g. USD) onto a different book currency
-- (e.g. VND) instead of storing 100 USD as 100 VND.
-- NULL = legacy row or provider did not report a currency.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_feed_listed_account
  ADD COLUMN IF NOT EXISTS currency text
  CONSTRAINT bank_feed_listed_account_currency_ck CHECK (currency ~ '^[A-Z]{3}$');

-- finance.bank_feed.record_accounts updates display_name, listed_at, account_number, and now currency.
GRANT UPDATE (currency) ON ludy_finance.bank_feed_listed_account TO ludy_tenant;

COMMENT ON COLUMN ludy_finance.bank_feed_listed_account.currency IS
  'ISO 4217 3-letter uppercase currency code reported by the bank feed provider in the last listing (e.g. VND, USD, EUR); NULL when not reported or legacy row.';
