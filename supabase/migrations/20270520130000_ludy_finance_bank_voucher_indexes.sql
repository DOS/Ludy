-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8360): composite indexes on cash_voucher and bank_line to eliminate
-- full-history table scans during Bank Match, Month-Close, and Tax Risk Audit.
-- Idempotent; applied files stay untouched.
--
-- 1. cash_voucher_unlinked_bank_match_idx: partial composite index matching the equality columns
--    and sargable voucher_date range predicate of findLinkableVouchersForLine,
--    linesWithLinkableVouchers, and duplicateBankVoucherCheck (modules/finance/src/bank-voucher-link.ts):
--      WHERE org_id = $1 AND legal_entity_id = $2 AND voucher_type = $3
--        AND cash_account = $4 AND amount = $5
--        AND bank_line_id IS NULL AND counter_bank_line_id IS NULL
--        AND voucher_date BETWEEN ($6::date - 7) AND ($6::date + 7)
-- 2. bank_line_entity_date_idx: composite index supporting unbookedBankLines
--    (modules/finance/src/month-close.ts) and readUnbookedBankLines
--    (modules/finance/src/tax-risk-audit.ts), which filter by (org_id, legal_entity_id) and a
--    monthly value_date range across all bank accounts of the legal entity.
--
-- Neither cash_voucher nor bank_line is in the hot-table concurrent-index list
-- (audit_event, outbox, ludy_jobs), so ordinary idempotent builds in the migration transaction apply.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS cash_voucher_unlinked_bank_match_idx
  ON ludy_finance.cash_voucher (org_id, legal_entity_id, voucher_type, cash_account, amount, voucher_date)
  WHERE bank_line_id IS NULL AND counter_bank_line_id IS NULL;

CREATE INDEX IF NOT EXISTS bank_line_entity_date_idx
  ON ludy_finance.bank_line (org_id, legal_entity_id, value_date);
