-- SPDX-License-Identifier: AGPL-3.0-only
-- Non-secret external OAuth hub pointer & durable revocation columns on ludy_kernel.channel_connection (#9255):
--   Stores `(oauth_hub_slug, oauth_hub_connection_id)` plus worker-drained revocation tracking on non-Ads connections
--   backed by an external OAuth hub so disconnect, erase_channel, and platform deletion record a retryable pending
--   revocation atomically under per-org advisory locks, and only ludy_worker revokes at the external hub after
--   confirming no active/expired sibling in any org shares that hub connection.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS oauth_hub_slug text,
  ADD COLUMN IF NOT EXISTS oauth_hub_connection_id uuid,
  ADD COLUMN IF NOT EXISTS oauth_hub_revoke_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS oauth_hub_revoke_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS oauth_hub_revoke_next_at timestamptz;

ALTER TABLE ludy_kernel.channel_connection
  DROP CONSTRAINT IF EXISTS channel_connection_oauth_hub_check;

ALTER TABLE ludy_kernel.channel_connection
  ADD CONSTRAINT channel_connection_oauth_hub_check
  CHECK (
    (
      oauth_hub_slug IS NULL
      AND oauth_hub_connection_id IS NULL
      AND NOT oauth_hub_revoke_pending
      AND oauth_hub_revoke_attempts = 0
      AND oauth_hub_revoke_next_at IS NULL
    )
    OR (
      oauth_hub_slug ~ '^[a-z][a-z0-9-]{0,31}$'
      AND oauth_hub_connection_id IS NOT NULL
      AND oauth_hub_revoke_attempts >= 0
      AND (NOT oauth_hub_revoke_pending OR status = 'revoked')
    )
  );

GRANT UPDATE (
  oauth_hub_slug,
  oauth_hub_connection_id,
  oauth_hub_revoke_pending,
  oauth_hub_revoke_attempts,
  oauth_hub_revoke_next_at
) ON ludy_kernel.channel_connection TO ludy_tenant;

DROP INDEX IF EXISTS ludy_kernel.channel_connection_oauth_hub_idx;
CREATE INDEX IF NOT EXISTS channel_connection_oauth_hub_idx
  ON ludy_kernel.channel_connection (oauth_hub_slug, oauth_hub_connection_id, org_id)
  WHERE status <> 'revoked' AND oauth_hub_connection_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS channel_connection_oauth_hub_revoke_idx
  ON ludy_kernel.channel_connection (oauth_hub_revoke_next_at NULLS FIRST, status_changed_at, id)
  WHERE oauth_hub_revoke_pending;

CREATE OR REPLACE FUNCTION ludy_kernel.channel_hub_revoke_shared(p_hub_slug text, p_hub_connection_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.channel_connection a
    JOIN ludy_kernel.tenant t
      ON t.org_id = a.org_id
     AND t.status IN ('active', 'offboarding')
    WHERE a.oauth_hub_slug = p_hub_slug
      AND a.oauth_hub_connection_id = p_hub_connection_id
      AND a.status <> 'revoked'
  )
$$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_hub_revoke_shared(text, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_hub_revoke_shared(text, uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_kernel.channel_hub_revoke_due(p_limit int)
RETURNS TABLE (
  org_id uuid,
  connection_id uuid,
  hub_slug text,
  hub_connection_id uuid,
  attempts integer,
  shared boolean
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    c.org_id,
    c.id AS connection_id,
    c.oauth_hub_slug AS hub_slug,
    c.oauth_hub_connection_id AS hub_connection_id,
    c.oauth_hub_revoke_attempts AS attempts,
    ludy_kernel.channel_hub_revoke_shared(c.oauth_hub_slug, c.oauth_hub_connection_id) AS shared
  FROM ludy_kernel.channel_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE c.status = 'revoked'
    AND c.oauth_hub_revoke_pending
    AND c.oauth_hub_slug IS NOT NULL
    AND c.oauth_hub_connection_id IS NOT NULL
    AND (c.oauth_hub_revoke_next_at IS NULL OR c.oauth_hub_revoke_next_at <= pg_catalog.now())
  ORDER BY c.oauth_hub_revoke_next_at NULLS FIRST, c.status_changed_at ASC, c.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_hub_revoke_due(int)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_hub_revoke_due(int) TO ludy_worker;
