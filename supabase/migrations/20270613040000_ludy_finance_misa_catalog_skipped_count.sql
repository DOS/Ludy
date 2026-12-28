-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 34-2 (#13597): persist skipped_count on ludy_finance.misa_master_catalog so imported catalog slots
-- record how many blank/invalid rows were skipped during sync. Own-module additive change only;
-- zero ludy_kernel edits and zero org_purge restatement.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.misa_master_catalog
  ADD COLUMN IF NOT EXISTS skipped_count integer NOT NULL DEFAULT 0 CHECK (skipped_count >= 0);

GRANT UPDATE (skipped_count) ON ludy_finance.misa_master_catalog TO ludy_tenant;
