-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17B Slice 2 (Refs #8347, Refs #8338): 1-click unbilled time -> Finance draft sales invoice handoff.
-- Additive billing state on ludy_projects.time_entry: billed_at, invoice_ref, paired CHECK constraints, and partial unbilled index.
-- Zero ludy_kernel edits (0 shared-core changes); existing tenant and private-project RLS on ludy_projects.time_entry applies automatically.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.time_entry
  ADD COLUMN IF NOT EXISTS billed_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS invoice_ref text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_invoice_ref_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_invoice_ref_ck
      CHECK (invoice_ref IS NULL OR pg_catalog.char_length(pg_catalog.btrim(invoice_ref)) BETWEEN 1 AND 120) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_invoice_ref_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_billed_pair_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_billed_pair_ck
      CHECK ((billed_at IS NULL) = (invoice_ref IS NULL)) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_billed_pair_ck;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS time_entry_unbilled_idx
  ON ludy_projects.time_entry (org_id, project_id, started_at DESC)
  WHERE billable IS TRUE AND ended_at IS NOT NULL AND billed_at IS NULL;
