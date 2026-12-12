-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8445): composite indexes identified in Accounting Deep Audit Round 3
-- to eliminate full-org proposal scans and keyset-pagination sort spills on
-- ludy_kernel.proposal, ludy_finance.einvoice_draft, ludy_finance.purchase_document,
-- and ludy_finance.journal_entry.
-- Idempotent; applied files stay untouched.
--
-- 1. proposal_kind_status_idx: composite index on (org_id, kind, status) eliminating
--    full-org approved proposal scans on /journal, reversal.ts, and stock-surplus.ts.
-- 2. proposal_command_pending_idx: partial composite index on (org_id, command, status)
--    WHERE status = 'pending' for pending proposal lookups by command.
-- 3. einvoice_draft_entity_date_id_idx: composite index on
--    (org_id, legal_entity_id, invoice_date DESC, id DESC) for keyset pagination.
-- 4. purchase_document_entity_date_created_id_idx: composite index on
--    (org_id, legal_entity_id, invoice_date DESC, created_at DESC, id DESC) for keyset pagination.
-- 5. journal_entry_entity_date_created_id_idx: composite index on
--    (org_id, legal_entity_id, entry_date DESC, created_at DESC, id DESC) for keyset pagination.
--
-- None of these four tables is in the hot-table concurrent-index list
-- (outbox_*, audit_event, record, idempotency_key, processed_message, ludy_jobs.*),
-- so ordinary idempotent builds in the migration transaction apply.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #8445 adds finance query composite index on ludy_kernel.proposal
CREATE INDEX IF NOT EXISTS proposal_kind_status_idx
  ON ludy_kernel.proposal (org_id, kind, status);

-- migration-lint: cross-module #8445 adds finance pending command partial index on ludy_kernel.proposal
CREATE INDEX IF NOT EXISTS proposal_command_pending_idx
  ON ludy_kernel.proposal (org_id, command, status)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS einvoice_draft_entity_date_id_idx
  ON ludy_finance.einvoice_draft (org_id, legal_entity_id, invoice_date DESC, id DESC);

CREATE INDEX IF NOT EXISTS purchase_document_entity_date_created_id_idx
  ON ludy_finance.purchase_document (org_id, legal_entity_id, invoice_date DESC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS journal_entry_entity_date_created_id_idx
  ON ludy_finance.journal_entry (org_id, legal_entity_id, entry_date DESC, created_at DESC, id DESC);
