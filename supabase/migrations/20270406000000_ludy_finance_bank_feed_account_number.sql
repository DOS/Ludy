-- SPDX-License-Identifier: AGPL-3.0-only
-- Bank feed accounts that name themselves by an opaque id (SePay, #5492) carry the number the books compare (#2183, #2099).
-- Until now a feed account's number was always the digits of its external id (the test feed, Tingee). For a provider whose id
-- is not a number (SePay's is a UUID) those digits mean nothing, so the account was neither held to the one-number-one-bank-account
-- rule when it was mapped, nor reachable by the number on its statement files, and its UUID digits could even match one.
--   ludy_finance.bank_feed_listed_account.account_number: what the worker's last listing said of the account.
--   ludy_finance.bank_feed_account.account_number: the number the mapping was made with (copied from the listing by
--   finance.bank_feed.map, so a mapping keeps working when the listing is replaced).
-- Both: NULL = the external id IS the number (what every existing row is; no backfill, behaviour unchanged); '' = the provider
-- names the account by an opaque id and reported no usable number; digits = the number, 6 to 20 digits as account-number.ts keeps it.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_feed_listed_account
  ADD COLUMN IF NOT EXISTS account_number text
  CONSTRAINT bank_feed_listed_account_number_ck CHECK (account_number IS NULL OR account_number = '' OR account_number ~ '^[0-9]{6,20}$');
ALTER TABLE ludy_finance.bank_feed_account
  ADD COLUMN IF NOT EXISTS account_number text
  CONSTRAINT bank_feed_account_number_ck CHECK (account_number IS NULL OR account_number = '' OR account_number ~ '^[0-9]{6,20}$');

-- The listing replaces a row's name and time (finance.bank_feed.record_accounts), now its number; a remap refreshes the mapping's.
GRANT UPDATE (account_number) ON ludy_finance.bank_feed_listed_account TO ludy_tenant;
GRANT UPDATE (account_number) ON ludy_finance.bank_feed_account TO ludy_tenant;
