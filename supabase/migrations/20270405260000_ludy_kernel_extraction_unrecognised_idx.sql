-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #4216: partial index on ludy_kernel.extraction for unrecognised spreadsheets polled by finance.marketplace.columns_files.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS extraction_org_unrecognised_idx
  ON ludy_kernel.extraction (org_id, file_id, version DESC)
  WHERE method = 'unsupported'
    AND coalesce(result ->> 'kind', '') NOT IN ('bank_statement', 'marketplace_orders', 'marketplace_income');
