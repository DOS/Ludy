-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Partial newest-first index on live files per org (#4216) for finance.marketplace.columns_files, so reading the top unrecognised spreadsheets ordered by (created_at DESC, id DESC) avoids scanning and sorting every historical file of the org.
CREATE INDEX CONCURRENTLY IF NOT EXISTS file_org_live_created_idx ON ludy_kernel.file (org_id, created_at DESC, id DESC) WHERE original_deleted_at IS NULL;
