-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6709, slice 1b of the VietQR payment reminder): the bank an account number is at. The payment reminder asks a customer to pay into a recorded account; a VietQR code for that
-- transfer needs the bank, because the QR names the bank by its NAPAS BIN (packages/l10n-vn banks.ts, switched on bank by bank once the accountant's checked BINs are in, #2535). Idempotent; applied
-- files stay untouched.
--
-- bank_account_number.bank_code   the code of a bank of the list in packages/l10n-vn (2 to 12 capital letters or digits, VN_BANK_CODE_PATTERN), or null when the owner has not said which bank (every row
--                                 before this change). A public code, not personal data. The row stays made and removed whole (no UPDATE grant is added): finance.bank_account_number.set replaces a row
--                                 of the same number, account and entity with another bank by deleting it and inserting the new one in the same transaction, each in the audit trail. No grant, policy or
--                                 trigger changes.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.bank_account_number ADD COLUMN IF NOT EXISTS bank_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'bank_account_number_bank_code_check'
      AND conrelid = 'ludy_finance.bank_account_number'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.bank_account_number
      ADD CONSTRAINT bank_account_number_bank_code_check CHECK (bank_code IS NULL OR bank_code ~ '^[A-Z0-9]{2,12}$');
  END IF;
END $$;
