-- SPDX-License-Identifier: AGPL-3.0-only
-- Google Business Profile location place_id for Google Maps review links (#8180; extends #6827):
--   Stores the public Google Maps Place ID returned by Google Business Profile location metadata
--   so Ludy builds `https://search.google.com/local/writereview?placeid=<id>` without storing any
--   extra token or calling Google at ask time. Nullable (NULL for non-GBP channels and older GBP
--   connections before reconnect); strictly validated against safe Place ID characters.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS place_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'channel_connection_place_id_check'
      AND c.conrelid = 'ludy_kernel.channel_connection'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_kernel.channel_connection
      ADD CONSTRAINT channel_connection_place_id_check
      CHECK (
        place_id IS NULL
        OR (provider = 'google_business' AND place_id ~ '^[A-Za-z0-9_-]{10,255}$')
      );
  END IF;
END $$;

GRANT UPDATE (place_id) ON ludy_kernel.channel_connection TO ludy_tenant;

CREATE INDEX IF NOT EXISTS channel_connection_gbp_place_idx
  ON ludy_kernel.channel_connection (org_id, id)
  WHERE provider = 'google_business' AND status = 'active' AND place_id IS NOT NULL;
