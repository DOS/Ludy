-- SPDX-License-Identifier: AGPL-3.0-only
-- CalDAV reconnect cleanup (#5521 item 3):
--   1. Adds nullable url_hash (SHA-256 hex of the normalized CalDAV calendar URL) on ludy_kernel.calendar_connection
--      so reconnecting under the same user@host to a different calendar URL can retire the old active connection to
--      `disconnecting` and let the worker delete earlier ludy-*.ics events from the old calendar.
--   2. Scopes calendar_connection_account_uq to status <> 'disconnecting' so a newly connected CalDAV calendar can
--      become active while the retired or disconnecting connection finishes deleting its ludy-*.ics events.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.calendar_connection
  ADD COLUMN IF NOT EXISTS url_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'calendar_connection_url_hash_check'
      AND conrelid = 'ludy_kernel.calendar_connection'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.calendar_connection
      ADD CONSTRAINT calendar_connection_url_hash_check
      CHECK (url_hash IS NULL OR url_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;

GRANT UPDATE (url_hash) ON ludy_kernel.calendar_connection TO ludy_tenant;

DROP INDEX IF EXISTS ludy_kernel.calendar_connection_account_uq;
CREATE UNIQUE INDEX IF NOT EXISTS calendar_connection_account_uq
  ON ludy_kernel.calendar_connection (org_id, user_id, provider, external_account)
  WHERE status <> 'disconnecting';
