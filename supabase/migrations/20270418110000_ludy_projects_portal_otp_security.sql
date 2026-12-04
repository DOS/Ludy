-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Client Portals OTP security hardening (#6305):
-- 1) Remove allowed_emails enumeration oracle in ludy_projects.portal_otp_verify by returning one uniform
--    opaque failure payload { orgId, verified: false, reason: 'invalid' } across all non-verified outcomes
--    (unlisted email, missing OTP, suppressed row, locked/exhausted, expired, not_ready, wrong code) while
--    preserving DB attempt counting, 5-attempt lockout, and expiry invalidation.
-- 2) Serialize concurrent portal_otp_request bursts on ludy_projects.portal_link FOR UPDATE only after
--    verifying link validity and allowlist membership so unlisted emails cannot contend on the lock and
--    first-OTP bursts strictly obey the 5/email/hr and 20/ip/hr caps.

-- migration-lint: cross-module #6305 queues projects.portal_otp transactional mail in ludy_kernel.mail_message
CREATE OR REPLACE FUNCTION ludy_projects.portal_otp_request(
  p_token_hash text,
  p_email text,
  p_email_hash text,
  p_ip_hash text,
  p_mail_domain text DEFAULT 'ludy.invalid'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_exp timestamptz := v_now + interval '10 minutes';
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_email_hash text := ludy_projects.portal_email_sha256(v_email);
  v_ip_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_ip_hash, '')));
  v_domain text := COALESCE(NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_mail_domain, ''))), ''), 'ludy.invalid');
  v_link ludy_projects.portal_link;
  v_org_name text;
  v_org_label text;
  v_portal_label text;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_mail_hash text;
  v_allowed boolean := false;
  v_suppressed boolean := false;
  v_recent_email integer := 0;
  v_recent_ip integer := 0;
  v_otp_id uuid;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  IF v_domain !~ '^[a-z0-9.-]+$' THEN
    v_domain := 'ludy.invalid';
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF NOT ludy_projects.portal_is_single_email(v_email)
     OR v_email_hash IS NULL
     OR (p_email_hash IS NOT NULL AND pg_catalog.btrim(p_email_hash) <> '' AND pg_catalog.lower(pg_catalog.btrim(p_email_hash)) IS DISTINCT FROM v_email_hash)
     OR v_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid portal OTP input'
    );
  END IF;

  IF v_link.allowed_emails IS NULL OR pg_catalog.cardinality(v_link.allowed_emails) = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
    WHERE pg_catalog.lower(pg_catalog.btrim(ae)) = v_email
  )
  INTO v_allowed;

  IF NOT v_allowed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  -- Serialize concurrent OTP issuance per link only after allowlist membership passes so unlisted
  -- probes cannot take the row lock, and re-check token_hash, link state, and allowlist under the lock.
  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.org_id = v_link.org_id
    AND l.id = v_link.id
    AND l.token_hash = p_token_hash
  FOR UPDATE;

  -- Re-sample wall-clock time after acquiring FOR UPDATE so concurrent bursts record monotonic
  -- created_at timestamps matching lock acquisition order.
  v_now := pg_catalog.clock_timestamp();
  v_exp := v_now + interval '10 minutes';

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NULL OR pg_catalog.cardinality(v_link.allowed_emails) = 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
    WHERE pg_catalog.lower(pg_catalog.btrim(ae)) = v_email
  )
  INTO v_allowed;

  IF NOT v_allowed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false
    );
  END IF;

  v_mail_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_mail_hash IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_suppression ms
      WHERE ms.org_id = v_link.org_id
        AND ms.to_hash = v_mail_hash
        AND ms.scope = 'all'
        AND ms.lifted_at IS NULL
    )
    INTO v_suppressed;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE o.email_hash = v_email_hash)::integer,
    pg_catalog.count(*) FILTER (WHERE o.ip_hash = v_ip_hash)::integer
  INTO v_recent_email, v_recent_ip
  FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_link.org_id
    AND o.portal_link_id = v_link.id
    AND o.created_at > v_now - interval '1 hour';

  IF v_recent_email >= 5 OR v_recent_ip >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'issued', false,
      'status', 'rate_limited'
    );
  END IF;

  PERFORM 1
  FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_link.org_id
    AND o.portal_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_projects.portal_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_link.org_id
    AND o.portal_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  INSERT INTO ludy_projects.portal_otp (
    org_id,
    portal_link_id,
    email,
    email_hash,
    ip_hash,
    otp_sha256,
    expires_at,
    attempts,
    invalidated_at,
    created_at
  )
  VALUES (
    v_link.org_id,
    v_link.id,
    v_email,
    v_email_hash,
    v_ip_hash,
    NULL,
    v_exp,
    0,
    CASE WHEN v_suppressed THEN v_now ELSE NULL END,
    v_now
  )
  RETURNING id INTO v_otp_id;

  v_org_label := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_org_name, ''), '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
  v_portal_label := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_link.label, ''), '[[:cntrl:]]+', ' ', 'g')), 120), ''), 'Portal');

  IF NOT v_suppressed THEN
    -- migration-lint: cross-module #6305 queues projects.portal_otp transactional mail in ludy_kernel.mail_message
    INSERT INTO ludy_kernel.mail_message (
      org_id,
      stream,
      source,
      source_id,
      template_key,
      to_address,
      to_hash,
      subject,
      payload,
      message_id_header,
      status,
      created_by
    )
    VALUES (
      v_link.org_id,
      'transactional',
      'projects.portal.otp_request',
      v_otp_id,
      'projects.portal_otp',
      v_email,
      v_mail_hash,
      pg_catalog.left('Mã xác thực cổng khách hàng: ' || v_portal_label, 300),
      pg_catalog.jsonb_build_object(
        'lang', 'vi',
        'orgName', v_org_label,
        'portalLinkId', v_link.id::text,
        'portalLabel', v_portal_label,
        'otpId', v_otp_id::text,
        'expiresAt', pg_catalog.to_char(v_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ),
      '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
      'queued',
      NULL
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'issued', NOT v_suppressed,
    'otpId', v_otp_id,
    'portalLabel', v_portal_label,
    'org', v_org_label,
    'expiresAt', pg_catalog.to_char(v_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_otp_request(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_otp_request(text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_otp_request(text, text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_projects.portal_otp_verify(
  p_token_hash text,
  p_email_hash text,
  p_ip_hash text,
  p_code text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_email_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email_hash, '')));
  v_ip_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_ip_hash, '')));
  v_code text := pg_catalog.btrim(COALESCE(p_code, ''));
  v_cand_hash text;
  v_link ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_allowed boolean := false;
  v_otp ludy_projects.portal_otp;
  v_next integer;
  v_locked boolean;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_email_hash !~ '^[0-9a-f]{64}$'
     OR v_ip_hash !~ '^[0-9a-f]{64}$'
     OR v_code !~ '^\d{6}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE ludy_projects.portal_email_sha256(ae) = v_email_hash
    )
    INTO v_allowed;
  END IF;

  IF NOT v_allowed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  SELECT o.* INTO v_otp
  FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_link.org_id
    AND o.portal_link_id = v_link.id
    AND o.email_hash = v_email_hash
    AND o.verified_at IS NULL
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.invalidated_at IS NOT NULL AND v_otp.otp_sha256 IS NULL AND v_otp.attempts < 5 AND v_otp.expires_at > v_now THEN
    v_next := v_otp.attempts + 1;
    UPDATE ludy_projects.portal_otp
    SET attempts = v_next
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.invalidated_at IS NOT NULL OR v_otp.attempts >= 5 THEN
    UPDATE ludy_projects.portal_otp
    SET invalidated_at = COALESCE(invalidated_at, v_now)
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.expires_at <= v_now THEN
    UPDATE ludy_projects.portal_otp
    SET invalidated_at = v_now
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  IF v_otp.otp_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'verified', false,
      'reason', 'invalid'
    );
  END IF;

  v_cand_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to('ludy:projects:portal-otp:v1:' || v_link.id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF ludy_projects.portal_hash_matches(v_cand_hash, v_otp.otp_sha256) THEN
    UPDATE ludy_projects.portal_otp
    SET verified_at = v_now
    WHERE org_id = v_link.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'portalLinkId', v_link.id,
      'verified', true,
      'emailHash', v_email_hash,
      'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  END IF;

  v_next := v_otp.attempts + 1;
  v_locked := v_next >= 5;
  UPDATE ludy_projects.portal_otp
  SET attempts = v_next,
      invalidated_at = CASE WHEN v_locked THEN v_now ELSE NULL END
  WHERE org_id = v_link.org_id
    AND id = v_otp.id;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'verified', false,
    'reason', 'invalid'
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_otp_verify(text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_otp_verify(text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_otp_verify(text, text, text, text) TO ludy_app;
