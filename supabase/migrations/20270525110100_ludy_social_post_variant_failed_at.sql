-- SPDX-License-Identifier: AGPL-3.0-only
-- Social post_variant failure instant and wake index for social.post_failed (#6871, follow-up of #6868):
--   - Adds `failed_at timestamptz` on `ludy_social.post_variant`, backfilled for currently failed rows from
--     `COALESCE(updated_at, created_at, now())` and NULL for every other status.
--   - Maintains `failed_at` via a BEFORE INSERT OR UPDATE trigger whenever `status` transitions to or from
--     `'failed'`, so unrelated updates to a failed row do not advance `failed_at` or re-trigger `social.post_failed`.
--   - Enforces `(status = 'failed') = (failed_at IS NOT NULL)` via a validated CHECK constraint.
--   - Adds a partial index on `(org_id, failed_at DESC, id ASC) WHERE status = 'failed'` so `social.wake.facts`
--     reads failed variants directly without scanning the org's other variants every 5 minutes.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.post_variant
  ADD COLUMN IF NOT EXISTS failed_at timestamptz;

UPDATE ludy_social.post_variant
  SET failed_at = COALESCE(updated_at, created_at, pg_catalog.now())
  WHERE status = 'failed' AND failed_at IS NULL;

CREATE OR REPLACE FUNCTION ludy_social.post_variant_failed_clock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'failed' THEN
      IF NEW.failed_at IS NULL THEN
        NEW.failed_at := COALESCE(NEW.updated_at, NEW.created_at, pg_catalog.now());
      END IF;
    ELSE
      NEW.failed_at := NULL;
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'failed' THEN
      IF NEW.failed_at IS NULL OR NEW.failed_at IS NOT DISTINCT FROM OLD.failed_at THEN
        IF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
          NEW.failed_at := NEW.updated_at;
        ELSE
          NEW.failed_at := pg_catalog.now();
        END IF;
      END IF;
    ELSE
      NEW.failed_at := NULL;
    END IF;
  ELSIF NEW.status <> 'failed' THEN
    NEW.failed_at := NULL;
  ELSIF NEW.failed_at IS NULL THEN
    NEW.failed_at := COALESCE(OLD.failed_at, pg_catalog.now());
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_social.post_variant_failed_clock() FROM PUBLIC;
DROP TRIGGER IF EXISTS failed_clock ON ludy_social.post_variant;
CREATE TRIGGER failed_clock BEFORE INSERT OR UPDATE ON ludy_social.post_variant
  FOR EACH ROW EXECUTE FUNCTION ludy_social.post_variant_failed_clock();

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.post_variant'::regclass
      AND conname = 'post_variant_failed'
  ) THEN
    ALTER TABLE ludy_social.post_variant
      ADD CONSTRAINT post_variant_failed CHECK ((status = 'failed') = (failed_at IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_social.post_variant VALIDATE CONSTRAINT post_variant_failed;

CREATE INDEX IF NOT EXISTS post_variant_failed_wake_idx
  ON ludy_social.post_variant (org_id, failed_at DESC, id ASC)
  WHERE status = 'failed';
