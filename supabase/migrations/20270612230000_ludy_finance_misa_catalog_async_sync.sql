-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 33-1 (#13538): additive async sync columns on ludy_finance.misa_master_catalog so split API/worker
-- deployments (where EXTRACT_URL is unset on the API container) relay .xlsx catalog parsing through the worker
-- queue 'finance-misa-catalog-sync' with dead-letter handling. No new table and no ludy_kernel edits (zero shared-core).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.misa_master_catalog
  ADD COLUMN IF NOT EXISTS sync_status        text        NOT NULL DEFAULT 'idle' CHECK (sync_status IN ('idle', 'pending', 'failed')),
  ADD COLUMN IF NOT EXISTS pending_file_id    uuid,
  ADD COLUMN IF NOT EXISTS pending_file_name  text        CHECK (pending_file_name IS NULL OR pg_catalog.length(pending_file_name) <= 255),
  ADD COLUMN IF NOT EXISTS pending_mode       text        CHECK (pending_mode IS NULL OR pending_mode IN ('merge', 'replace')),
  ADD COLUMN IF NOT EXISTS sync_error_code    text        CHECK (sync_error_code IS NULL OR pg_catalog.length(sync_error_code) <= 80),
  ADD COLUMN IF NOT EXISTS sync_error_message text        CHECK (sync_error_message IS NULL OR pg_catalog.length(sync_error_message) <= 500),
  ADD COLUMN IF NOT EXISTS sync_requested_at  timestamptz,
  ADD COLUMN IF NOT EXISTS sync_requested_by  uuid        REFERENCES ludy_kernel.user_account (id);

GRANT UPDATE (
  sync_status,
  pending_file_id,
  pending_file_name,
  pending_mode,
  sync_error_code,
  sync_error_message,
  sync_requested_at,
  sync_requested_by
) ON ludy_finance.misa_master_catalog TO ludy_tenant;

SELECT ludy_jobs.create_queue('finance-misa-catalog-sync', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
