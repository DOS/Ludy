-- SPDX-License-Identifier: AGPL-3.0-only
-- Audit database-side refusals of an MCP grant's context entry in the org's audit log (#3249, follow-up of #3227).
--
-- When an MCP grant fails database-side standing or context entry (revoked or expired grant, demoted/removed/disabled
-- grantor, wrong grant kind, member grants switch off, missing write scope, or entry guard errors), the request rolls
-- back before any tenant context is sealed. Previously only the global sampled `ludy_kernel.security_event` recorded it,
-- leaving no row the org's owner can read in `kernel.audit.list`.
--
-- This migration adds:
--   1. `ludy_kernel.mcp_grant_check(uuid, uuid, uuid)` restated to surface the specific refusal reason
--      (`MCP_GRANT_NOT_COMPANY`, `MCP_GRANT_REVOKED`, `MCP_GRANT_EXPIRED`) after `mcp_grant_standing` says no for a
--      matching `(org_id, id, user_id)` row, while keeping unknown/wrong-org/wrong-user/other standing failures as
--      `MCP_GRANT_INVALID` (28000). The runtime maps all of them to the same generic 401 `MCP_GRANT_INVALID` for the
--      caller and keeps the specific code server-side only.
--   2. `ludy_kernel.mcp_entry_refusal_audit(...)` a bounded `SECURITY DEFINER` that runs with no tenant context, verifies
--      the grant row itself (`org_id`, `id`, `user_id` against `ludy_kernel.agent_grant`), rejects fabricated or
--      cross-org/cross-user grants without writing any row (returning `false`), verifies monotonic grant-state invariants
--      on the refusal code, counts the refusal in `ludy_kernel.refusal_tally` under `agent:<grant_id>` so flooding cannot
--      bloat `ludy_kernel.audit_event`, and writes one `denied` `audit_event` row naming the grant and client from the
--      verified database row (zero caller-supplied text, zero PII, zero secrets).
--
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_grant_check(p_grant_id uuid, p_user_id uuid, p_org_id uuid)
RETURNS void LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_revoked timestamptz;
  v_expires timestamptz;
  v_kind text;
BEGIN
  IF p_grant_id IS NULL OR p_user_id IS NULL OR p_org_id IS NULL THEN
    RAISE EXCEPTION 'MCP_GRANT_INVALID' USING ERRCODE = '28000';
  END IF;
  IF NOT ludy_kernel.mcp_grant_standing(p_grant_id, p_org_id, p_user_id) THEN
    SELECT g.revoked_at, g.expires_at, g.kind INTO v_revoked, v_expires, v_kind
    FROM ludy_kernel.agent_grant g
    WHERE g.org_id = p_org_id AND g.id = p_grant_id AND g.user_id = p_user_id;
    IF FOUND THEN
      IF v_kind <> 'company' THEN
        RAISE EXCEPTION 'MCP_GRANT_NOT_COMPANY' USING ERRCODE = '42501';
      END IF;
      IF v_revoked IS NOT NULL THEN
        RAISE EXCEPTION 'MCP_GRANT_REVOKED' USING ERRCODE = '42501';
      END IF;
      IF v_expires <= pg_catalog.clock_timestamp() THEN
        RAISE EXCEPTION 'MCP_GRANT_EXPIRED' USING ERRCODE = '42501';
      END IF;
    END IF;
    RAISE EXCEPTION 'MCP_GRANT_INVALID' USING ERRCODE = '28000';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_grant_check(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_grant_check(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_grant_check(uuid, uuid, uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_entry_refusal_audit(
  p_org_id uuid,
  p_grant_id uuid,
  p_user_id uuid,
  p_command text,
  p_code text,
  p_actor_limit integer,
  p_org_limit integer,
  p_reserve integer,
  p_window_seconds integer
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_grant record;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_window timestamptz;
  v_actor text;
  v_actor_n bigint;
  v_org_n bigint;
  v_seen boolean;
  v_audit boolean;
  v_command_id uuid;
  v_ipad bytea;
  v_opad bytea;
  v_input_hash text;
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'MCP_AUDIT_IN_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') THEN
    RAISE EXCEPTION 'MCP_CONTEXT_API_ONLY' USING ERRCODE = '42501';
  END IF;

  IF p_org_id IS NULL OR p_grant_id IS NULL OR p_user_id IS NULL
     OR p_command IS NULL OR pg_catalog.length(p_command) NOT BETWEEN 1 AND 200
     OR p_command !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
     OR p_code IS NULL OR p_code NOT IN (
       'MCP_GRANT_INVALID',
       'MCP_GRANT_REVOKED',
       'MCP_GRANT_EXPIRED',
       'MCP_GRANT_NOT_COMPANY',
       'MCP_GRANT_NOT_MEMBER',
       'MCP_MEMBER_GRANTS_OFF',
       'MCP_GRANT_SCOPE',
       'MCP_WRITE_READ_ONLY',
       'MCP_CONTEXT_READ_ONLY',
       'MCP_CONTEXT_API_ONLY',
       'MCP_CONTEXT_WORKER_ONLY'
     ) THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_actor_limit IS NULL OR p_actor_limit NOT BETWEEN 1 AND 999999
     OR p_org_limit IS NULL OR p_org_limit NOT BETWEEN 1 AND 999999
     OR p_reserve IS NULL OR p_reserve NOT BETWEEN 0 AND p_actor_limit
     OR p_window_seconds IS NULL OR p_window_seconds NOT BETWEEN 60 AND 86400 THEN
    RAISE EXCEPTION 'REFUSAL_TALLY_INVALID' USING ERRCODE = '22023';
  END IF;

  -- Verify the grant row itself against the database; unknown, cross-org, or cross-user claims write zero rows.
  SELECT g.org_id, g.id, g.user_id, g.kind, g.client_id, g.client_name, g.revoked_at, g.expires_at
  INTO v_grant
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = p_org_id AND g.id = p_grant_id AND g.user_id = p_user_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Reject refusal codes that contradict monotonic or immutable columns of the verified grant row.
  IF (p_code = 'MCP_GRANT_REVOKED' AND v_grant.revoked_at IS NULL)
     OR (p_code = 'MCP_GRANT_EXPIRED' AND v_grant.expires_at > v_now)
     OR (p_code = 'MCP_GRANT_NOT_COMPANY' AND v_grant.kind = 'company')
     OR (p_code = 'MCP_GRANT_NOT_MEMBER' AND v_grant.kind = 'member')
     OR (p_code = 'MCP_MEMBER_GRANTS_OFF' AND v_grant.kind <> 'member') THEN
    RETURN false;
  END IF;

  v_actor := 'agent:' || v_grant.id::text;
  v_window := pg_catalog.to_timestamp(
    pg_catalog.floor(pg_catalog.date_part('epoch', v_now) / p_window_seconds) * p_window_seconds);

  SELECT COALESCE(pg_catalog.sum(t.refusals) FILTER (WHERE t.actor_key = v_actor), 0),
         COALESCE(pg_catalog.sum(t.refusals), 0),
         COALESCE(pg_catalog.bool_or(t.actor_key = v_actor AND t.command = p_command AND t.code = p_code), false)
    INTO v_actor_n, v_org_n, v_seen
  FROM ludy_kernel.refusal_tally t
  WHERE t.org_id = v_grant.org_id AND t.window_start = v_window;

  v_audit := NOT v_seen
    OR v_actor_n < p_reserve
    OR (v_actor_n < p_actor_limit AND v_org_n < p_org_limit);

  INSERT INTO ludy_kernel.refusal_tally AS t (org_id, window_start, actor_key, command, code, refusals, audited, first_at, last_at)
  VALUES (v_grant.org_id, v_window, v_actor, p_command, p_code, 1, CASE WHEN v_audit THEN 1 ELSE 0 END, v_now, v_now)
  ON CONFLICT (org_id, window_start, actor_key, command, code) DO UPDATE
    SET refusals = t.refusals + 1,
        audited = t.audited + EXCLUDED.audited,
        last_at = GREATEST(t.last_at, EXCLUDED.last_at);

  IF NOT v_audit THEN
    RETURN false;
  END IF;

  v_command_id := ludy_kernel.uuid_v7();
  SELECT k.k_ipad, k.k_opad INTO v_ipad, v_opad FROM ludy_kernel.mail_hash_key k WHERE k.id = 1;
  IF FOUND THEN
    v_input_hash := 'k1:' || pg_catalog.encode(
      pg_catalog.sha256(v_opad || pg_catalog.sha256(v_ipad || pg_catalog.convert_to(
        'ludy.mcp_entry.v1' || pg_catalog.chr(31) || v_grant.org_id::text || pg_catalog.chr(31) || v_grant.id::text
        || pg_catalog.chr(31) || p_command || pg_catalog.chr(31) || p_code || pg_catalog.chr(31) || v_command_id::text,
        'UTF8'))),
      'hex');
  ELSE
    v_input_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_command_id::text, 'UTF8')), 'hex');
  END IF;

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_grant.org_id,
    pg_catalog.now(),
    'user',
    v_grant.user_id,
    p_command,
    v_command_id,
    'denied',
    'agent_grant',
    v_grant.id,
    v_input_hash,
    pg_catalog.jsonb_build_object(
      'code', p_code,
      'rule', CASE WHEN p_code = 'MCP_GRANT_SCOPE' THEN 'mcp_scope' ELSE 'mcp_context' END,
      'mcpCall', true,
      'mcpGrant', v_grant.id,
      'mcpClient', v_grant.client_id,
      'mcpClientName', v_grant.client_name,
      'mcpGrantKind', v_grant.kind
    )
  );

  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_entry_refusal_audit(uuid, uuid, uuid, text, text, integer, integer, integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.mcp_entry_refusal_audit(uuid, uuid, uuid, text, text, integer, integer, integer, integer) FROM %I',
      v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_entry_refusal_audit(uuid, uuid, uuid, text, text, integer, integer, integer, integer) TO ludy_app;
