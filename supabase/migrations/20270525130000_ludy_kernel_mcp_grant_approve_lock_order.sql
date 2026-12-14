-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (#8725, follow-up of #8293): align lock ordering in ludy_kernel.mcp_grant_approve with
-- kernel.member.change_role so concurrent admin re-consent of a coworker-linked company grant and owner
-- demotion of that admin serialize instead of deadlocking.
-- Idempotent; applied files stay untouched.
--   mcp_grant_approve  restated whole from 20270515230000_ludy_kernel_mcp_notes_draft_write.sql.
--                      Locks tenant_member FOR SHARE first (then tenant and user_account FOR SHARE)
--                      before revoking any prior live grant, matching the canonical tenant_member ->
--                      tenant -> agent_grant lock order used by kernel.member.change_role and
--                      ludy_kernel.mcp_grant_set_coworker.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_grant_approve(
  p_client_id text, p_client_name text, p_client_host text, p_scopes text[], p_oauth_grant_id text, p_expires_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_name text := pg_catalog.btrim(p_client_name);
  v_host text := pg_catalog.lower(pg_catalog.btrim(p_client_host));
  v_scopes text[];
  v_old text;
  v_id uuid;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- Lock tenant_member FOR SHARE before tenant/user_account and before revoking any prior grant so
  -- concurrent demotion (tenant_member FOR UPDATE -> mcp_grant_end_for_member on agent_grant) cannot
  -- AB-BA deadlock when mcp_grant_set_coworker runs in the same approval transaction (#8725).
  PERFORM 1
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  FOR SHARE;
  IF NOT FOUND OR NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.user_account u ON u.id = v_user AND u.disabled_at IS NULL
    WHERE t.org_id = v_org AND t.status = 'active'
    FOR SHARE OF t, u
  ) OR ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
    SELECT 1 FROM ludy_kernel.kill_switch k WHERE k.org_id = v_org AND k.scope = 'org' AND k.released_at IS NULL
  ) THEN
    RAISE EXCEPTION 'MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL OR pg_catalog.char_length(p_client_id) NOT BETWEEN 1 AND 512
     OR v_name IS NULL OR pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 120
     OR v_host IS NULL OR pg_catalog.char_length(v_host) NOT BETWEEN 1 AND 253 OR v_host !~ '^[a-z0-9.:\[\]-]+$'
     OR p_scopes IS NULL OR pg_catalog.cardinality(p_scopes) NOT BETWEEN 1 AND 5
     OR NOT (p_scopes <@ ARRAY['ludy.read', 'ludy.social.draft', 'ludy.engage.write', 'ludy.ads.draft', 'ludy.notes.draft_write']::text[])
     OR NOT ('ludy.read' = ANY (p_scopes))
     OR p_oauth_grant_id IS NULL OR pg_catalog.char_length(p_oauth_grant_id) NOT BETWEEN 1 AND 200
     OR p_expires_at IS NULL OR p_expires_at <= pg_catalog.clock_timestamp()
     OR p_expires_at > pg_catalog.clock_timestamp() + interval '2150 hours' THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT pg_catalog.array_agg(DISTINCT s ORDER BY s) INTO v_scopes FROM pg_catalog.unnest(p_scopes) AS s;
  SELECT g.oauth_grant_id INTO v_old FROM ludy_kernel.agent_grant g
  WHERE g.org_id = v_org AND g.user_id = v_user AND g.client_id = p_client_id AND g.revoked_at IS NULL;
  IF FOUND THEN
    UPDATE ludy_kernel.agent_grant g SET revoked_at = pg_catalog.clock_timestamp()
    WHERE g.org_id = v_org AND g.user_id = v_user AND g.client_id = p_client_id AND g.revoked_at IS NULL;
    PERFORM ludy_kernel.oauth_record_revoke_by_grant(v_old);
  END IF;
  INSERT INTO ludy_kernel.agent_grant (org_id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by)
  VALUES (v_org, v_user, p_client_id, v_name, v_host, v_scopes, p_oauth_grant_id, pg_catalog.clock_timestamp(), p_expires_at, v_user)
  RETURNING id INTO v_id;
  UPDATE ludy_kernel.oauth_record o SET expires_at = GREATEST(o.expires_at, pg_catalog.clock_timestamp() + interval '400 days')
  WHERE o.model = 'Client' AND o.key_hash = pg_catalog.sha256(pg_catalog.convert_to(p_client_id, 'UTF8'));
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_grant_approve(text, text, text, text[], text, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_grant_approve(text, text, text, text[], text, timestamptz) TO ludy_app;
