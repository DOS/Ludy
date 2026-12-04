-- SPDX-License-Identifier: AGPL-3.0-only
-- Phase 1b (#6495, Refs #6362): add optional job_title and website profile fields on ludy_kernel.party.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.party ADD COLUMN IF NOT EXISTS job_title text;
ALTER TABLE ludy_kernel.party ADD COLUMN IF NOT EXISTS website text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'party_job_title_len_chk'
      AND conrelid = 'ludy_kernel.party'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_kernel.party ADD CONSTRAINT party_job_title_len_chk
      CHECK (job_title IS NULL OR pg_catalog.char_length(job_title) <= 120);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'party_website_chk'
      AND conrelid = 'ludy_kernel.party'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_kernel.party ADD CONSTRAINT party_website_chk
      CHECK (website IS NULL OR (pg_catalog.char_length(website) <= 254 AND website ~* '^https?://'));
  END IF;
END $$;
