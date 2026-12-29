-- SPDX-License-Identifier: AGPL-3.0-only
-- Active non-disabled owner/admin membership check and immutable grantor column for OAuth Hub Facebook grant reuse (#13678).
-- Matches ludy_kernel.credential_get's connected_by rule without granting tenant code direct SELECT
-- on the control-plane user_account table. Idempotent.
SET LOCAL lock_timeout = '2s';

-- Pre-existing Hub connections intentionally stay NULL (never backfilled from connected_by, which may not be
-- the original grantor); 1-click add fails closed until a fresh Facebook OAuth records the real grantor.
ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS oauth_hub_grantor_id uuid;

CREATE OR REPLACE FUNCTION ludy_kernel.channel_hub_grant_active_user_ids(p_user_ids uuid[])
RETURNS SETOF uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT m.user_id
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.user_account u ON u.id = m.user_id
  WHERE (SELECT ludy_kernel.ctx_org_id()) IS NOT NULL
    AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND m.org_id = (SELECT ludy_kernel.ctx_org_id())
    AND m.user_id = ANY (p_user_ids)
    AND m.role IN ('owner', 'admin')
    AND u.disabled_at IS NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member caller
      JOIN ludy_kernel.user_account cu ON cu.id = caller.user_id
      WHERE caller.org_id = (SELECT ludy_kernel.ctx_org_id())
        AND caller.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND caller.role IN ('owner', 'admin')
        AND cu.disabled_at IS NULL
    )
$$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_hub_grant_active_user_ids(uuid[]) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_hub_grant_active_user_ids(uuid[]) TO ludy_app;
