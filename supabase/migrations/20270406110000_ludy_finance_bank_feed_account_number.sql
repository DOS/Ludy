-- SPDX-License-Identifier: AGPL-3.0-only
-- Bank feed accounts that name themselves by an opaque id (SePay, #5492) carry the number the books compare (#2183, #2099).
-- Until now a feed account's number was always the digits of its external id (the test feed, Tingee). For a provider whose id
-- is not a number (SePay's is a UUID) those digits mean nothing, so the account was neither held to the one-number-one-bank-account
-- rule when it was mapped, nor reachable by the number on its statement files, and its UUID digits could even match one.
--   ludy_finance.bank_feed_listed_account.account_number: what the worker's last listing said of the account.
--   ludy_finance.bank_feed_account.account_number: the number the mapping was made with (copied from the listing by
--   finance.bank_feed.map, so a mapping keeps working when the listing is replaced).
-- Both: NULL = the external id IS the number (what every existing row is; no backfill, behaviour unchanged); '' = the provider
-- names the account by an opaque id and reported no usable number; digits = the number, 1 to 32 digits (what finance.bank_feed.record_accounts lets in).
-- The CHECK is one pattern (0 to 32 digits: NULL passes a CHECK, the empty string matches zero digits) so the union test of the schema refinements reads it.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_feed_listed_account
  ADD COLUMN IF NOT EXISTS account_number text
  CONSTRAINT bank_feed_listed_account_number_ck CHECK (account_number ~ '^[0-9]{0,32}$');
ALTER TABLE ludy_finance.bank_feed_account
  ADD COLUMN IF NOT EXISTS account_number text
  CONSTRAINT bank_feed_account_number_ck CHECK (account_number ~ '^[0-9]{0,32}$');

-- The listing replaces a row's name and time (finance.bank_feed.record_accounts), now its number; a remap refreshes the mapping's.
GRANT UPDATE (account_number) ON ludy_finance.bank_feed_listed_account TO ludy_tenant;
GRANT UPDATE (account_number) ON ludy_finance.bank_feed_account TO ludy_tenant;

COMMENT ON COLUMN ludy_finance.bank_feed_listed_account.account_number IS
  'The account number the provider reported in the last listing: NULL = the provider reports none and the external id IS the number (test feed, Tingee); empty string = the provider names the account by an opaque id (SePay) and reported no usable number; digits (1 to 32) = the number. The empty string never falls back to the digits of the id.';
COMMENT ON COLUMN ludy_finance.bank_feed_account.account_number IS
  'The number this mapping was made with, copied from the listing by finance.bank_feed.map: NULL = the external id IS the number (existing rows, test feed, Tingee); empty string = opaque id and no usable number, so the account is left out of every number-based rule (the #2183 map check, statement routing, bank rules, the bank-account-number check) and never falls back to the digits of the id; digits (1 to 32) = the number.';
