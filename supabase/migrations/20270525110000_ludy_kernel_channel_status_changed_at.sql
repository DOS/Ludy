-- SPDX-License-Identifier: AGPL-3.0-only
-- Channel connection status-change instant for engage.channel_broken wake stability (#6871, follow-up of #6868):
--   - Adds `status_changed_at timestamptz` on `ludy_kernel.channel_connection`, backfilled from
--     `COALESCE(updated_at, connected_at, now())` so existing degraded rows keep their current wake day.
--   - Maintains `status_changed_at` via a BEFORE INSERT OR UPDATE trigger whenever `status` transitions,
--     so unrelated row updates (token refresh metadata, chat_error, display_name, place_id, updated_at)
--     do not advance `status_changed_at` or re-trigger `engage.channel_broken`.
--   - Adds a partial index on `(org_id, status_changed_at DESC, id ASC) WHERE status IN ('expired', 'error')`
--     matching `kernel.wake.channels`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

UPDATE ludy_kernel.channel_connection
  SET status_changed_at = COALESCE(updated_at, connected_at, pg_catalog.now())
  WHERE status_changed_at IS NULL;

ALTER TABLE ludy_kernel.channel_connection
  ALTER COLUMN status_changed_at SET DEFAULT pg_catalog.now(),
  ALTER COLUMN status_changed_at SET NOT NULL;

GRANT UPDATE (status_changed_at) ON ludy_kernel.channel_connection TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.channel_connection_status_clock() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status_changed_at IS NULL THEN
      NEW.status_changed_at := COALESCE(NEW.updated_at, NEW.connected_at, pg_catalog.now());
    END IF;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status_changed_at IS NULL OR NEW.status_changed_at IS NOT DISTINCT FROM OLD.status_changed_at THEN
      IF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
        NEW.status_changed_at := NEW.updated_at;
      ELSE
        NEW.status_changed_at := pg_catalog.now();
      END IF;
    END IF;
  ELSIF NEW.status_changed_at IS NULL THEN
    NEW.status_changed_at := COALESCE(OLD.status_changed_at, pg_catalog.now());
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.channel_connection_status_clock() FROM PUBLIC;
DROP TRIGGER IF EXISTS channel_connection_status_clock ON ludy_kernel.channel_connection;
CREATE TRIGGER channel_connection_status_clock BEFORE INSERT OR UPDATE ON ludy_kernel.channel_connection
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.channel_connection_status_clock();

CREATE INDEX IF NOT EXISTS channel_connection_broken_wake_idx
  ON ludy_kernel.channel_connection (org_id, status_changed_at DESC, id ASC)
  WHERE status IN ('expired', 'error');
