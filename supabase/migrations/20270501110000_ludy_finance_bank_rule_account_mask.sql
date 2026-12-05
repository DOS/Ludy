-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6432, item 8 of #2484): masked counterparty account tail on learned bank-line party rules,
-- so Settings can tell which counterparty account an `account` rule matches without ever storing the full number.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_party_rule
  ADD COLUMN IF NOT EXISTS account_mask text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'bank_party_rule_account_mask_check'
      AND conrelid = 'ludy_finance.bank_party_rule'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.bank_party_rule
      ADD CONSTRAINT bank_party_rule_account_mask_check
      CHECK ((kind = 'text' AND account_mask IS NULL) OR (kind = 'account' AND (account_mask IS NULL OR account_mask ~ '^[*]{4,8}[0-9]{2,4}$')));
  END IF;
END $$;
