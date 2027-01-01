-- SPDX-License-Identifier: AGPL-3.0-only
-- Enforce active owner/admin liveness on oauth_hub_grantor_id (when non-NULL) in addition to connected_by
-- inside ludy_kernel.credential_get and ludy_kernel.channel_connector_gone (#13729, follow-up from #13678 / PR #13709).
-- Closes the edge case where adminB reconnects an OAuth Hub Page originally granted by owner (so connected_by = adminB
-- while oauth_hub_grantor_id stays owner) and owner is later disabled, demoted, or removed while the worker reads
-- stored credentials.
-- Legacy rows with oauth_hub_grantor_id IS NULL continue checking connected_by only.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- The sealed credential of an active connection, for the worker in the system context of its org.
-- Read connections allow owner or admin; Ads write connections require an active non-disabled owner.
-- When oauth_hub_grantor_id is non-NULL, the original Hub grantor must also satisfy the same liveness rule.
CREATE OR REPLACE FUNCTION ludy_kernel.credential_get(p_connection_id uuid)
RETURNS TABLE (key_id text, envelope bytea, provider text, external_account_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_connection ludy_kernel.channel_connection%ROWTYPE;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_connection FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id = p_connection_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CHANNEL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_connection.status <> 'active' THEN
    RAISE EXCEPTION 'CHANNEL_NOT_ACTIVE' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_connection.connected_by AND u.disabled_at IS NULL
      AND (
        CASE
          WHEN v_connection.provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN m.role = 'owner'
          ELSE m.role IN ('owner', 'admin')
        END
      )
  ) OR (
    v_connection.oauth_hub_grantor_id IS NOT NULL
    AND v_connection.oauth_hub_grantor_id IS DISTINCT FROM v_connection.connected_by
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_connection.oauth_hub_grantor_id AND u.disabled_at IS NULL
        AND (
          CASE
            WHEN v_connection.provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN m.role = 'owner'
            ELSE m.role IN ('owner', 'admin')
          END
        )
    )
  ) THEN
    RAISE EXCEPTION 'CHANNEL_OWNER_LEFT' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT k.key_id, k.envelope, v_connection.provider, v_connection.external_account_id
    FROM ludy_kernel.credential k WHERE k.org_id = v_org AND k.connection_id = p_connection_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CHANNEL_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.credential_get(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.credential_get(uuid) TO ludy_worker;

-- True when the org in context has an active (or expired, for Ads write) connection with this id whose connector
-- or (when non-NULL) original OAuth Hub grantor can no longer hold it (removed, demoted, or disabled).
-- Matches `credential_get`: Ads write connections require `owner`; other connections require `owner` or `admin`.
CREATE OR REPLACE FUNCTION ludy_kernel.channel_connector_gone(p_connection_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_by uuid;
  v_grantor uuid;
  v_status text;
  v_provider text;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT c.connected_by, c.oauth_hub_grantor_id, c.status, c.provider
  INTO v_by, v_grantor, v_status, v_provider
  FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id = p_connection_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN
    IF v_status NOT IN ('active', 'expired') THEN
      RETURN false;
    END IF;
  ELSIF v_status <> 'active' THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE m.org_id = v_org AND m.user_id = v_by AND u.disabled_at IS NULL
      AND (
        CASE
          WHEN v_provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN m.role = 'owner'
          ELSE m.role IN ('owner', 'admin')
        END
      )
  ) OR (
    v_grantor IS NOT NULL
    AND v_grantor IS DISTINCT FROM v_by
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = v_org AND m.user_id = v_grantor AND u.disabled_at IS NULL
        AND (
          CASE
            WHEN v_provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN m.role = 'owner'
            ELSE m.role IN ('owner', 'admin')
          END
        )
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_connector_gone(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_connector_gone(uuid) TO ludy_worker;
