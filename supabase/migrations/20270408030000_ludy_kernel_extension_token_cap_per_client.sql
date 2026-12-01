-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Desktop follow-up (issue #4567, from #4515 review): scope the per-member live token cap (20) in
-- exchange_extension_auth_code per client (`extension` vs `desktop`) so desktop sign-ins never revoke live browser
-- extension tokens and vice versa. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.exchange_extension_auth_code(p_code_hash bytea, p_code_verifier text, p_token_hash bytea, p_extension_id text)
RETURNS TABLE (token_id uuid, org_id uuid, user_id uuid, scopes text[], expires_at timestamptz, code_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_code ludy_kernel.extension_auth_code%ROWTYPE;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_challenge text;
  v_id uuid;
  v_client text;
BEGIN
  IF p_code_hash IS NULL OR pg_catalog.octet_length(p_code_hash) <> 32
     OR p_token_hash IS NULL OR pg_catalog.octet_length(p_token_hash) <> 32
     OR p_code_verifier IS NULL OR p_code_verifier !~ '^[A-Za-z0-9._~-]{43,128}$'
     OR p_extension_id IS NULL OR p_extension_id !~ '^[a-p]{32}$' THEN
    RETURN;
  END IF;
  SELECT c.* INTO v_code FROM ludy_kernel.extension_auth_code c WHERE c.code_hash = p_code_hash FOR UPDATE;
  IF NOT FOUND OR v_code.consumed_at IS NOT NULL OR v_code.expires_at <= v_now OR v_code.failed_attempts >= 5 THEN
    RETURN;
  END IF;
  IF v_code.extension_id IS DISTINCT FROM p_extension_id THEN
    RETURN;
  END IF;
  v_challenge := pg_catalog.translate(
    pg_catalog.rtrim(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_code_verifier, 'UTF8')), 'base64'), '='), '+/', '-_');
  IF v_challenge <> v_code.code_challenge THEN
    UPDATE ludy_kernel.extension_auth_code c
    SET failed_attempts = c.failed_attempts + 1,
        consumed_at = CASE WHEN c.failed_attempts + 1 >= 5 THEN v_now ELSE NULL END
    WHERE c.org_id = v_code.org_id AND c.id = v_code.id;
    RETURN;
  END IF;
  PERFORM 1
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
  JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
  WHERE m.org_id = v_code.org_id AND m.user_id = v_code.user_id AND m.role IN ('owner', 'admin', 'member')
    AND m.created_at <= v_code.created_at
  FOR SHARE OF m, u;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_client := CASE WHEN v_code.extension_id = 'abababababababababababababababab' THEN 'desktop' ELSE 'extension' END;
  UPDATE ludy_kernel.extension_auth_code c SET consumed_at = v_now WHERE c.org_id = v_code.org_id AND c.id = v_code.id;
  UPDATE ludy_kernel.extension_token t SET revoked_at = v_now
  WHERE t.org_id = v_code.org_id AND t.id IN (
    SELECT o.id FROM ludy_kernel.extension_token o
    WHERE o.org_id = v_code.org_id
      AND o.user_id = v_code.user_id
      AND o.client = v_client
      AND o.revoked_at IS NULL
      AND o.expires_at > v_now
    ORDER BY o.created_at DESC, o.id DESC OFFSET 19);
  INSERT INTO ludy_kernel.extension_token (org_id, user_id, token_hash, device_name, scopes, created_at, expires_at, created_by, client)
  VALUES (v_code.org_id, v_code.user_id, p_token_hash, v_code.device_name, v_code.scopes, v_now, v_now + interval '2160 hours', v_code.user_id, v_client)
  RETURNING id INTO v_id;
  IF v_client = 'desktop' THEN
    INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
    VALUES (v_code.org_id, 'user', v_code.user_id, 'kernel.extension.desktop.exchanged', ludy_kernel.uuid_v7(), 'ok', 'extension_token', v_id,
            pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_code.id::text, 'UTF8')), 'hex'),
            pg_catalog.jsonb_build_object('codeId', v_code.id, 'extensionToken', v_id, 'client', 'desktop'));
  END IF;
  RETURN QUERY SELECT v_id, v_code.org_id, v_code.user_id, v_code.scopes, v_now + interval '2160 hours', v_code.id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.exchange_extension_auth_code(bytea, text, bytea, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname <> 'ludy_app' LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.exchange_extension_auth_code(bytea, text, bytea, text) FROM %I',
      r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.exchange_extension_auth_code(bytea, text, bytea, text) TO ludy_app;
