-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel owner-only enforcement for Ads write connections (issue #2365, W0b-1 #2364 review):
--   1. Only an active org owner (`m.role = 'owner'`) may keep an Ads write connection (`metawrite_ads`,
--      `sandboxwrite_ads`) usable in `credential_get` and `channel_connector_gone` (other providers keep
--      `owner` or `admin`).
--   2. `ludy_kernel.channel_connector_is_owner` checks under sealed org context whether a connection's
--      `connected_by` is an active non-disabled org owner, so module TypeScript never reads `user_account`.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- The sealed credential of an active connection, for the worker in the system context of its org.
-- Read connections allow owner or admin; Ads write connections (`metawrite_ads`, `sandboxwrite_ads`) require owner.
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
          WHEN v_connection.provider IN ('metawrite_ads', 'sandboxwrite_ads') THEN m.role = 'owner'
          ELSE m.role IN ('owner', 'admin')
        END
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

-- True when the org in context has an active connection with this id whose connector can no longer hold it
-- (removed, demoted, or disabled). Matches `credential_get`: Ads write connections require `owner`.
CREATE OR REPLACE FUNCTION ludy_kernel.channel_connector_gone(p_connection_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_by uuid;
  v_status text;
  v_provider text;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT c.connected_by, c.status, c.provider INTO v_by, v_status, v_provider
  FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id = p_connection_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_provider IN ('metawrite_ads', 'sandboxwrite_ads') THEN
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
          WHEN v_provider IN ('metawrite_ads', 'sandboxwrite_ads') THEN m.role = 'owner'
          ELSE m.role IN ('owner', 'admin')
        END
      )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_connector_gone(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_connector_gone(uuid) TO ludy_worker;

-- True when the org in context holds this connection and its `connected_by` is an active non-disabled org `owner`.
-- Used by module commands (`ads.account.link_write`, `launchAccountOf`) without reading control-plane `user_account`.
CREATE OR REPLACE FUNCTION ludy_kernel.channel_connector_is_owner(p_connection_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.channel_connection c
    JOIN ludy_kernel.tenant_member m ON m.org_id = c.org_id AND m.user_id = c.connected_by
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE c.org_id = v_org AND c.id = p_connection_id AND m.role = 'owner' AND u.disabled_at IS NULL
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.channel_connector_is_owner(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.channel_connector_is_owner(uuid) TO ludy_app, ludy_worker;
