-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Ads owner-only enforcement for write connections (issue #2365, W0b-1 #2364 review):
--   1. `ludy_ads.write_orphans` requires an active org `owner` (`m.role = 'owner'`) for Ads write providers
--      (`metawrite_ads`, `sandboxwrite_ads`). (`ludy_ads.token_grant_shared` keeps its conservative check until a
--      two-step invariant update lands.)
--   2. `ludy_ads.write_connection_guard` also requires the attached write connection's `connected_by` to be an
--      active non-disabled org `owner`, matching `credential_get` and `ads.account.link_write`.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- Active or expired Ads write connections whose connector is no longer an active owner of the org (removed, demoted, or disabled).
CREATE OR REPLACE FUNCTION ludy_ads.write_orphans(p_after_org uuid, p_after_id uuid, p_limit integer) RETURNS TABLE (org_id uuid, connection_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id
  FROM ludy_kernel.channel_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  WHERE c.provider IN ('metawrite_ads', 'sandboxwrite_ads') AND c.status IN ('active', 'expired')
    AND (p_after_org IS NULL OR (c.org_id, c.id) > (p_after_org, p_after_id))
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = c.org_id AND m.user_id = c.connected_by AND m.role = 'owner' AND u.disabled_at IS NULL
    )
  ORDER BY c.org_id, c.id
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_ads.write_orphans(uuid, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.write_orphans(uuid, uuid, integer) TO ludy_worker;

-- Guard on `ludy_ads.ad_account` (`write_connection_guard` / `write_connection_delete_guard`):
-- attaching/replacing requires an owner actor, the org switch on, and an active write connection whose
-- `connected_by` is an active non-disabled org owner.
CREATE OR REPLACE FUNCTION ludy_ads.write_connection_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_status text;
  v_on boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.write_connection_id IS NOT NULL AND v_actor IS DISTINCT FROM 'system' THEN
      SELECT c.status INTO v_status FROM ludy_kernel.channel_connection c WHERE c.org_id = OLD.org_id AND c.id = OLD.write_connection_id;
      IF v_status IS DISTINCT FROM 'revoked' THEN
        RAISE EXCEPTION 'ADS_WRITE_CONNECTION_OPEN' USING ERRCODE = '55000';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.write_connection_id IS NOT DISTINCT FROM OLD.write_connection_id AND NEW.write_granted_by_hash IS NOT DISTINCT FROM OLD.write_granted_by_hash THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.write_connection_id IS NOT NULL AND NEW.write_connection_id IS DISTINCT FROM OLD.write_connection_id THEN
    SELECT c.status INTO v_status FROM ludy_kernel.channel_connection c WHERE c.org_id = OLD.org_id AND c.id = OLD.write_connection_id;
    IF v_status IS DISTINCT FROM 'revoked' THEN
      RAISE EXCEPTION 'ADS_WRITE_CONNECTION_OPEN' USING ERRCODE = '55000';
    END IF;
  END IF;
  IF NEW.write_connection_id IS NULL AND NEW.write_granted_by_hash IS NULL AND (TG_OP = 'INSERT' OR v_actor = 'system') THEN
    RETURN NEW;
  END IF;
  IF v_actor = 'user' AND v_user IS NOT NULL THEN
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = NEW.org_id AND m.user_id = v_user;
  END IF;
  IF NEW.write_connection_id IS NULL AND NEW.write_granted_by_hash IS NULL THEN
    IF v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'ADS_WRITE_CONNECTION_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF v_role IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'ADS_WRITE_CONNECTION_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT s.write_enabled INTO v_on FROM ludy_ads.ad_org_setting s WHERE s.org_id = NEW.org_id ORDER BY s.id LIMIT 1 FOR SHARE;
  IF v_on IS NOT TRUE THEN
    RAISE EXCEPTION 'ADS_WRITE_OFF' USING ERRCODE = '55000';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.channel_connection c
    JOIN ludy_kernel.tenant_member m ON m.org_id = c.org_id AND m.user_id = c.connected_by
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE c.org_id = NEW.org_id AND c.id = NEW.write_connection_id AND c.status = 'active'
      AND c.external_account_id = NEW.external_account_id AND c.provider = pg_catalog.left(NEW.provider, -4) || 'write_ads'
      AND m.role = 'owner' AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'ADS_WRITE_CONNECTION_INVALID' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_ads.write_connection_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
