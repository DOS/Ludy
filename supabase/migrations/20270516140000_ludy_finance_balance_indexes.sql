-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS journal_entry_entity_date_idx ON ludy_finance.journal_entry (org_id, legal_entity_id, entry_date, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS journal_line_entity_acct_pat_idx ON ludy_finance.journal_line (org_id, legal_entity_id, account_code COLLATE pg_catalog.ucs_basic, entry_id) INCLUDE (party_id, debit, credit);
CREATE INDEX CONCURRENTLY IF NOT EXISTS journal_line_entity_party_idx ON ludy_finance.journal_line (org_id, legal_entity_id, party_id, account_code) WHERE party_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS period_balance_delta_month_idx ON ludy_finance.period_balance_delta (org_id, legal_entity_id, period_month, account_code) INCLUDE (debit, credit);
CREATE INDEX CONCURRENTLY IF NOT EXISTS period_balance_delta_acct_pat_idx ON ludy_finance.period_balance_delta (org_id, legal_entity_id, account_code COLLATE pg_catalog.ucs_basic, period_month) INCLUDE (debit, credit);
