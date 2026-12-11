-- SPDX-License-Identifier: AGPL-3.0-only
-- Multi-platform Ads write guards in ludy_ads (issue #8081 Step 0b):
--   1. `ludy_ads.token_hold_row` and `ludy_ads.token_reconnected`: cover all five Ads write providers
--      (`metawrite_ads`, `sandboxwrite_ads`, `googlewrite_ads`, `tiktokwrite_ads`, `xwrite_ads`).
--      Keep `read_spend` strictly scoped to `meta_ads` so read-only providers such as `google_ads` stay unheld.
--   2. `ludy_ads.write_orphans`: cover all five Ads write providers (active or expired) with owner-only check.
--   3. `ludy_ads.wind_down_requeue` and `ludy_ads.token_pause_shared`: replace the two-branch provider CASE
--      with the `<x>_ads` -> `<x>write_ads` rule matching `write_connection_guard`.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- Copies one closed write (or spend-scoped Meta read) credential into `ad_token_seal` and opens one obligation.
CREATE OR REPLACE FUNCTION ludy_ads.token_hold_row(
  p_org uuid, p_connection uuid, p_key_id text, p_envelope bytea, p_provider text, p_external text, p_scopes text[], p_status_reason text, p_connected_by uuid
) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_kind text;
  v_grantor text;
  v_revoke uuid;
BEGIN
  IF p_provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') THEN
    v_kind := 'write';
  ELSIF p_provider = 'meta_ads' AND p_scopes && ARRAY['ads_management', 'business_management']::text[] THEN
    v_kind := 'read_spend';
  ELSE
    RETURN;
  END IF;
  IF p_status_reason IS NOT DISTINCT FROM 'platform_deletion' THEN
    RETURN;
  END IF;
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org AND t.status IN ('active', 'offboarding') FOR SHARE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_grantor := CASE v_kind
    WHEN 'write' THEN (SELECT a.write_granted_by_hash FROM ludy_ads.ad_account a WHERE a.org_id = p_org AND a.write_connection_id = p_connection ORDER BY a.id LIMIT 1)
    ELSE (SELECT a.granted_by_hash FROM ludy_ads.ad_account a WHERE a.org_id = p_org AND a.channel_connection_id = p_connection ORDER BY a.id LIMIT 1)
  END;
  INSERT INTO ludy_ads.ad_token_revoke AS r (org_id, connection_id, ad_account_id, provider, external_account_id, kind, reason, grantor_hash, connected_by)
  VALUES (
    p_org, p_connection,
    (SELECT a.id FROM ludy_ads.ad_account a WHERE a.org_id = p_org AND (a.write_connection_id = p_connection OR a.channel_connection_id = p_connection) ORDER BY a.id LIMIT 1),
    p_provider, p_external, v_kind,
    CASE WHEN p_status_reason ~ '^[a-z][a-z_]{1,39}$' THEN p_status_reason ELSE 'other' END,
    v_grantor, p_connected_by)
  ON CONFLICT (org_id, connection_id) DO NOTHING
  RETURNING r.id INTO v_revoke;
  IF v_revoke IS NOT NULL THEN
    INSERT INTO ludy_ads.ad_token_seal (org_id, revoke_id, key_id, envelope) VALUES (p_org, v_revoke, p_key_id, p_envelope);
  END IF;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.token_hold_row(uuid, uuid, text, bytea, text, text, text[], text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- A new sealed credential for an Ads write connection (or Meta read connection) cancels the same member's pending revokes for that account and provider.
CREATE OR REPLACE FUNCTION ludy_ads.token_reconnected() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_provider text;
  v_external text;
  v_by uuid;
BEGIN
  SELECT c.provider, c.external_account_id, c.connected_by INTO v_provider, v_external, v_by FROM ludy_kernel.channel_connection c WHERE c.org_id = NEW.org_id AND c.id = NEW.connection_id;
  IF NOT FOUND OR v_provider NOT IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads', 'meta_ads') THEN
    RETURN NEW;
  END IF;
  UPDATE ludy_ads.ad_token_revoke r SET state = 'done', how_done = 'reconnected', next_attempt_at = NULL
  WHERE r.org_id = NEW.org_id AND r.state = 'pending' AND r.provider = v_provider AND r.external_account_id = v_external AND r.connection_id <> NEW.connection_id
    AND r.connected_by IS NOT NULL AND r.connected_by = v_by;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.token_reconnected() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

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
  WHERE c.provider IN ('metawrite_ads', 'sandboxwrite_ads', 'googlewrite_ads', 'tiktokwrite_ads', 'xwrite_ads') AND c.status IN ('active', 'expired')
    AND (p_after_org IS NULL OR (c.org_id, c.id) > (p_after_org, p_after_id))
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = c.org_id AND m.user_id = c.connected_by AND m.role = 'owner' AND u.disabled_at IS NULL
    )
  ORDER BY c.org_id, c.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_ads.write_orphans(uuid, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.write_orphans(uuid, uuid, integer) TO ludy_worker;

-- Safety net of the pause job: pick up stopped un-wound-down launches and started launches whose write connection
-- is closed or expired without a pending write revoke, matching any `<x>_ads` -> `<x>write_ads` write twin.
CREATE OR REPLACE FUNCTION ludy_ads.wind_down_requeue(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_row record;
  v_event uuid;
  v_n integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  FOR v_row IN
    SELECT l.org_id, l.id AS launch_id, l.ad_account_id
    FROM ludy_ads.ad_launch l
    JOIN ludy_kernel.tenant t ON t.org_id = l.org_id AND t.status = 'active'
    WHERE l.updated_at < pg_catalog.now() - pg_catalog.make_interval(secs => 60)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_ads.ad_token_revoke r
        WHERE r.org_id = l.org_id AND r.ad_account_id = l.ad_account_id AND r.kind = 'write' AND r.state = 'pending'
      )
      AND (
        (
          l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL AND l.wind_down_code IS NULL
          AND (l.wind_down_next_at IS NULL OR l.wind_down_next_at <= pg_catalog.clock_timestamp())
        )
        OR (
          l.state IN ('launching', 'needs_attention', 'live')
          AND NOT EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.write_connection_id AND c.status = 'active'
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id
          )
          AND EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c
              ON c.org_id = a.org_id
             AND (
               c.id = a.write_connection_id
               OR (c.external_account_id = a.external_account_id AND pg_catalog.right(a.provider, 4) = '_ads' AND c.provider = pg_catalog.left(a.provider, -4) || 'write_ads')
             )
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND c.status <> 'active'
          )
        )
      )
    ORDER BY l.updated_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
  LOOP
    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (v_row.org_id, 'ads.pause.queued', pg_catalog.jsonb_build_object('launchId', v_row.launch_id, 'adAccountId', v_row.ad_account_id), 'system')
    RETURNING id INTO v_event;
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_row.org_id, v_event);
    v_n := v_n + 1;
  END LOOP;
  IF v_n > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.wind_down_requeue(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.wind_down_requeue(integer) TO ludy_worker;

-- Boolean-only worker definer: whether another org holds an un-wound-down launch for the same grantor_hash,
-- matching any `<x>_ads` -> `<x>write_ads` write twin.
CREATE OR REPLACE FUNCTION ludy_ads.token_pause_shared(p_org uuid, p_revoke uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_hash text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT r.grantor_hash INTO v_hash FROM ludy_ads.ad_token_revoke r WHERE r.org_id = p_org AND r.id = p_revoke AND r.state = 'pending';
  IF NOT FOUND OR v_hash IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_ads.ad_launch l
    JOIN ludy_kernel.tenant t ON t.org_id = l.org_id AND t.status IN ('active', 'offboarding')
    WHERE l.org_id <> p_org
      AND (
        (
          l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL AND l.wind_down_code IS NULL
          AND (
            EXISTS (SELECT 1 FROM ludy_ads.ad_account a WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND a.write_granted_by_hash = v_hash)
            OR EXISTS (SELECT 1 FROM ludy_ads.ad_token_revoke o WHERE o.org_id = l.org_id AND o.ad_account_id = l.ad_account_id AND o.kind = 'write' AND o.state = 'pending' AND o.grantor_hash = v_hash)
          )
        )
        OR (
          l.state IN ('launching', 'needs_attention', 'live')
          AND EXISTS (SELECT 1 FROM ludy_ads.ad_token_revoke o WHERE o.org_id = l.org_id AND o.ad_account_id = l.ad_account_id AND o.kind = 'write' AND o.state = 'pending' AND o.grantor_hash = v_hash)
          AND NOT EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.write_connection_id AND c.status = 'active'
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id
          )
          AND EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c
              ON c.org_id = a.org_id
             AND (
               c.id = a.write_connection_id
               OR (c.external_account_id = a.external_account_id AND pg_catalog.right(a.provider, 4) = '_ads' AND c.provider = pg_catalog.left(a.provider, -4) || 'write_ads')
             )
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND c.status <> 'active'
          )
        )
      )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_ads.token_pause_shared(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.token_pause_shared(uuid, uuid) TO ludy_worker;
