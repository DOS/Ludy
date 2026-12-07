-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 14B (#6972, S14-2): granular recruiting source channel on ludy_hr.candidate for channel ROI analytics.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.candidate
  ADD COLUMN IF NOT EXISTS source_channel text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_hr.candidate'::regclass
      AND conname = 'candidate_source_channel_valid'
  ) THEN
    ALTER TABLE ludy_hr.candidate
      ADD CONSTRAINT candidate_source_channel_valid
      CHECK (
        source_channel IS NULL
        OR (pg_catalog.char_length(source_channel) >= 1 AND pg_catalog.char_length(source_channel) <= 64)
      );
  END IF;
END
$$;

GRANT UPDATE (source_channel) ON ludy_hr.candidate TO ludy_tenant;

CREATE INDEX IF NOT EXISTS ludy_hr_candidate_source_channel_idx
  ON ludy_hr.candidate (org_id, legal_entity_id, source_channel)
  WHERE erased_at IS NULL AND source_channel IS NOT NULL;
