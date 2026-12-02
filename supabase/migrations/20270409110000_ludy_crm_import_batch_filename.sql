-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy CRM (issue #2256, #2254 review follow-up): allow clearing ludy_crm.import_batch.filename on commit, cancel,
-- expiry and personal-data erasure so a staged batch filename (which may name a person, e.g. khach-Nguyen-Van-A.csv)
-- never outlives staging. Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.import_batch
  ALTER COLUMN filename DROP NOT NULL;

GRANT UPDATE (filename) ON ludy_crm.import_batch TO ludy_tenant;

-- Clear any decided batch rows that still hold a filename from before this migration.
UPDATE ludy_crm.import_batch
   SET filename = NULL
 WHERE status <> 'staged'
   AND filename IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conname = 'import_batch_decided_filename_null_ck'
       AND c.conrelid = 'ludy_crm.import_batch'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_crm.import_batch
      ADD CONSTRAINT import_batch_decided_filename_null_ck
      CHECK (status = 'staged' OR filename IS NULL);
  END IF;
END $$;
