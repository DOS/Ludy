-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issues #5427, #5539): drop the redundant lookup index on ludy_finance.bank_account_rule.
-- bank_account_rule_lookup_idx (org_id, legal_entity_id, key_version, key_hash) is an exact leading-column
-- prefix of bank_account_rule_key_uq (org_id, legal_entity_id, key_version, key_hash, account_code), so
-- PostgreSQL uses bank_account_rule_key_uq for (org_id, legal_entity_id, key_version, key_hash) lookups
-- without maintaining a duplicate index. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DROP INDEX IF EXISTS ludy_finance.bank_account_rule_lookup_idx;
