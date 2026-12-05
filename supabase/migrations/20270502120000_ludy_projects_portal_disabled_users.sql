-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Client Portals disabled-account exclusion (#6126, Refs #6117, ADR-0053, ADR-0062):
-- Require an active (u.disabled_at IS NULL) ludy_kernel.user_account alongside ludy_kernel.tenant_member
-- in ludy_projects.public_page_org, portal_link_open, portal_link_view, portal_otp_request, portal_otp_issue,
-- portal_otp_verify, and portal_feedback_submit so disabling a portal link creator's account immediately
-- fails closed across all public and OTP portal paths. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_token_hash text;
BEGIN
  IF p_kind = 'portal_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.portal_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = l.org_id
     AND p.id = l.project_id
     AND p.is_template = false
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = l.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = l.created_by
        )
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown projects public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.public_page_org(text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_projects.portal_link_open(
  p_token_hash text,
  p_verified_email_hash text DEFAULT NULL
) RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_org_name text;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_creator_whole_org boolean;
  v_tasks jsonb;
  v_updates jsonb;
  v_feedback jsonb;
  v_verified boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_creator_whole_org := (
    v_creator_role IN ('owner', 'admin')
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
    )
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
        AND ra.legal_entity_id IS NULL
    )
  );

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
    RETURN;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'requiresEmailOtp', true,
        'org', pg_catalog.left(v_org_name, 200),
        'brand', NULL::jsonb,
        'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
      RETURN;
    END IF;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', r.id,
        'title', r.title,
        'summary', r.summary,
        'status', r.status,
        'due', r.due
      )
      ORDER BY r.sort_order ASC, r.created_at ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM (
    SELECT
      pt.id,
      CASE
        WHEN m.from_meeting THEN pt.client_title
        ELSE COALESCE(pt.client_title, t.title)
      END AS title,
      pt.client_summary AS summary,
      t.status,
      CASE
        WHEN v_link.show_due_date AND t.due IS NOT NULL
          THEN pg_catalog.to_char(t.due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL
      END AS due,
      pt.sort_order,
      pt.created_at
    FROM ludy_projects.portal_task pt
    JOIN ludy_projects.project_task pjt
      ON pjt.org_id = pt.org_id
     AND pjt.project_id = pt.project_id
     AND pjt.task_id = pt.task_id
    JOIN ludy_kernel.task t
      ON t.org_id = pt.org_id
     AND t.id = pt.task_id
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        pg_catalog.jsonb_typeof(t.source_ref) = 'object'
        AND (
          pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
          OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
          OR (
            t.source_ref ->> 'type' = 'projects.roadmap_item'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.roadmap_signal rs
              WHERE rs.org_id = t.org_id
                AND rs.roadmap_item_id = CASE
                  WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                END
                AND rs.source_type = 'meetings.meeting'
            )
          )
        )
      ), false) AS from_meeting
    ) m
    WHERE pt.org_id = v_link.org_id
      AND pt.portal_link_id = v_link.id
      AND pt.project_id = v_link.project_id
      AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
      AND (
        t.legal_entity_id IS NULL
        OR v_creator_whole_org
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = v_link.org_id
            AND ra.user_id = v_link.created_by
            AND ra.legal_entity_id = t.legal_entity_id
        )
      )
    ORDER BY pt.sort_order ASC, pt.created_at ASC, pt.id ASC
    LIMIT 200
  ) r;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', u.id,
        'title', u.title,
        'bodyMd', u.body_md,
        'aiAssisted', u.ai_assisted,
        'publishedAt', pg_catalog.to_char(u.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY u.published_at DESC, u.created_at DESC, u.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_updates
  FROM (
    SELECT
      pu.id,
      pu.title,
      pu.body_md,
      pu.ai_assisted,
      pu.published_at,
      pu.created_at
    FROM ludy_projects.portal_update pu
    WHERE pu.org_id = v_link.org_id
      AND pu.portal_link_id = v_link.id
      AND pu.project_id = v_link.project_id
      AND pu.status = 'published'
      AND pu.published_at IS NOT NULL
    ORDER BY pu.published_at DESC, pu.created_at DESC, pu.id DESC
    LIMIT 200
  ) u;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'portalTaskId', f.portal_task_id,
        'verdict', f.verdict,
        'authorName', f.author_name,
        'body', f.body,
        'tainted', f.tainted,
        'replyBody', f.reply_body,
        'repliedAt', CASE
          WHEN f.replied_at IS NOT NULL
            THEN pg_catalog.to_char(f.replied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'createdAt', pg_catalog.to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY f.created_at DESC, f.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_feedback
  FROM (
    SELECT
      pf.id,
      pf.portal_task_id,
      pf.verdict,
      pf.author_name,
      pf.body,
      pf.tainted,
      pf.reply_body,
      pf.replied_at,
      pf.created_at
    FROM ludy_projects.portal_feedback pf
    WHERE pf.org_id = v_link.org_id
      AND pf.portal_link_id = v_link.id
      AND pf.project_id = v_link.project_id
    ORDER BY pf.created_at DESC, pf.id DESC
    LIMIT 200
  ) f;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', NULL::jsonb,
    'portalLabel', v_link.label,
    'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'showDueDate', v_link.show_due_date,
    'allowClientFeedback', v_link.allow_client_feedback,
    'tasks', v_tasks,
    'updates', v_updates,
    'feedback', v_feedback
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_open(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_open(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_open(text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_projects.portal_link_view(p_token_hash text)
RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT o.page
  FROM ludy_projects.portal_link_open(p_token_hash, NULL::text) AS o(page);
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_view(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_view(text) TO ludy_app;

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
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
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

-- Worker-only OTP issuer (ADR-0034): derives deterministic 6-digit code via ludy_kernel.mail_hash_key at send time
-- and stores only its salted SHA-256 hash inside ludy_projects.portal_otp.
-- migration-lint: cross-module #5894 reads ludy_kernel.mail_hash_key in worker-only OTP issuer
CREATE OR REPLACE FUNCTION ludy_projects.portal_otp_issue(
  p_otp_id uuid,
  p_expires_at timestamptz,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ipad bytea;
  v_opad bytea;
  v_otp ludy_projects.portal_otp;
  v_link ludy_projects.portal_link;
  v_allowed boolean := false;
  v_ctr integer := 0;
  v_msg text;
  v_mac bytea;
  v_u32 bigint;
  v_code text;
  v_hash text;
  v_final_exp timestamptz;
BEGIN
  IF v_org IS NULL
     OR v_actor IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR p_otp_id IS NULL
     OR p_now IS NULL
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'PORTAL_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_expires_at <= p_now THEN
    RAISE EXCEPTION 'PORTAL_INVALID_OTP_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_otp o
  JOIN ludy_projects.portal_link l
    ON l.org_id = o.org_id
   AND l.id = o.portal_link_id
  WHERE o.org_id = v_org
    AND o.id = p_otp_id
  FOR SHARE OF l;

  IF NOT FOUND
     OR v_link.revoked_at IS NOT NULL
     OR v_link.expires_at <= p_now
     OR NOT ludy_kernel.org_app_on(v_org, 'projects') THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_org
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT o.* INTO v_otp
  FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_org
    AND o.id = p_otp_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_otp.verified_at IS NOT NULL
     OR v_otp.invalidated_at IS NOT NULL
     OR v_otp.attempts >= 5 THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    SELECT EXISTS (
      SELECT 1
      FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
      WHERE ludy_projects.portal_email_sha256(ae) = v_otp.email_hash
    )
    INTO v_allowed;
  END IF;
  IF NOT v_allowed THEN
    RETURN NULL;
  END IF;

  SELECT k.k_ipad, k.k_opad
  INTO v_ipad, v_opad
  FROM ludy_kernel.mail_hash_key k
  WHERE k.id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;

  LOOP
    v_msg := 'ludy:projects:portal-otp:hmac:v1:' || v_org::text || ':' || v_otp.portal_link_id::text || ':' || v_otp.id::text || ':' || v_ctr::text;
    v_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_msg, 'UTF8')));
    v_u32 := pg_catalog.get_byte(v_mac, 0)::bigint * 16777216
           + pg_catalog.get_byte(v_mac, 1)::bigint * 65536
           + pg_catalog.get_byte(v_mac, 2)::bigint * 256
           + pg_catalog.get_byte(v_mac, 3)::bigint;
    IF v_u32 < 4294000000 OR v_ctr >= 64 THEN
      v_code := pg_catalog.lpad((v_u32 % 1000000)::text, 6, '0');
      EXIT;
    END IF;
    v_ctr := v_ctr + 1;
  END LOOP;

  v_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to('ludy:projects:portal-otp:v1:' || v_otp.portal_link_id::text || ':' || v_otp.id::text || ':' || v_code, 'UTF8')
    ),
    'hex'
  );

  IF v_otp.otp_sha256 IS NOT NULL AND v_otp.otp_sha256 IS DISTINCT FROM v_hash THEN
    RETURN NULL;
  END IF;

  v_final_exp := GREATEST(v_otp.expires_at, p_expires_at);

  UPDATE ludy_projects.portal_otp
  SET otp_sha256 = v_hash,
      expires_at = v_final_exp
  WHERE org_id = v_org
    AND id = v_otp.id;

  RETURN pg_catalog.jsonb_build_object(
    'otpId', v_otp.id,
    'portalLinkId', v_link.id,
    'portalLabel', v_link.label,
    'email', v_otp.email,
    'code', v_code,
    'expiresAt', pg_catalog.to_char(v_final_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_otp_issue(uuid, timestamptz, timestamptz)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_otp_issue(uuid, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_otp_issue(uuid, timestamptz, timestamptz) TO ludy_worker;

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
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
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

CREATE OR REPLACE FUNCTION ludy_projects.portal_feedback_submit(
  p_token_hash text,
  p_portal_task_id uuid,
  p_verdict text,
  p_author_name text,
  p_body text,
  p_email_hash text,
  p_submitter_email_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_link ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_creator_whole_org boolean;
  v_verdict text := pg_catalog.btrim(COALESCE(p_verdict, ''));
  v_author text := pg_catalog.btrim(COALESCE(p_author_name, ''));
  v_body text := NULLIF(pg_catalog.btrim(COALESCE(p_body, '')), '');
  v_email_hash text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email_hash, ''))), '');
  v_sub_hash text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_submitter_email_hash, ''))), '');
  v_verified boolean := false;
  v_count integer := 0;
  v_task_ok boolean := false;
  v_fb ludy_projects.portal_feedback;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash
  FOR UPDATE;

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
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_creator_whole_org := (
    v_creator_role IN ('owner', 'admin')
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
    )
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
        AND ra.legal_entity_id IS NULL
    )
  );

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

  IF NOT v_link.allow_client_feedback THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PORTAL_FEEDBACK_DISABLED',
      'httpStatus', 403,
      'message', 'Client feedback is disabled on this portal link'
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF v_email_hash IS NOT NULL AND v_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = v_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 401,
        'message', 'Email verification required'
      );
    END IF;
  END IF;

  IF v_verdict NOT IN ('approved', 'changes_requested', 'comment')
     OR pg_catalog.length(v_author) < 1
     OR pg_catalog.length(v_author) > 100
     OR (v_body IS NOT NULL AND pg_catalog.length(v_body) > 2000)
     OR (v_verdict = 'comment' AND v_body IS NULL)
     OR (v_sub_hash IS NOT NULL AND v_sub_hash !~ '^[0-9a-f]{64}$') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid feedback payload'
    );
  END IF;

  IF p_portal_task_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_projects.portal_task pt
      JOIN ludy_projects.project_task pjt
        ON pjt.org_id = pt.org_id
       AND pjt.project_id = pt.project_id
       AND pjt.task_id = pt.task_id
      JOIN ludy_kernel.task t
        ON t.org_id = pt.org_id
       AND t.id = pt.task_id
      CROSS JOIN LATERAL (
        SELECT COALESCE((
          pg_catalog.jsonb_typeof(t.source_ref) = 'object'
          AND (
            pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
            OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
            OR (
              t.source_ref ->> 'type' = 'projects.roadmap_item'
              AND EXISTS (
                SELECT 1
                FROM ludy_projects.roadmap_signal rs
                WHERE rs.org_id = t.org_id
                  AND rs.roadmap_item_id = CASE
                    WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                  END
                  AND rs.source_type = 'meetings.meeting'
              )
            )
          )
        ), false) AS from_meeting
      ) m
      WHERE pt.org_id = v_link.org_id
        AND pt.portal_link_id = v_link.id
        AND pt.project_id = v_link.project_id
        AND pt.id = p_portal_task_id
        AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
        AND (
          t.legal_entity_id IS NULL
          OR v_creator_whole_org
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = v_link.org_id
              AND ra.user_id = v_link.created_by
              AND ra.legal_entity_id = t.legal_entity_id
          )
        )
    )
    INTO v_task_ok;

    IF NOT v_task_ok THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_TASK_NOT_FOUND',
        'httpStatus', 404,
        'message', 'Portal deliverable not found'
      );
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_count
  FROM ludy_projects.portal_feedback pf
  WHERE pf.org_id = v_link.org_id
    AND pf.portal_link_id = v_link.id;

  IF v_count >= 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'PORTAL_FEEDBACK_LIMIT',
      'httpStatus', 429,
      'message', 'Portal feedback limit reached for this link'
    );
  END IF;

  IF v_sub_hash IS NULL AND v_verified THEN
    v_sub_hash := v_email_hash;
  END IF;

  INSERT INTO ludy_projects.portal_feedback (
    org_id,
    portal_link_id,
    project_id,
    portal_task_id,
    verdict,
    author_name,
    submitter_email_hash,
    body,
    tainted
  )
  VALUES (
    v_link.org_id,
    v_link.id,
    v_link.project_id,
    p_portal_task_id,
    v_verdict,
    v_author,
    v_sub_hash,
    v_body,
    true
  )
  RETURNING * INTO v_fb;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'status', 'ok',
    'feedback', pg_catalog.jsonb_build_object(
      'id', v_fb.id,
      'portalTaskId', v_fb.portal_task_id,
      'verdict', v_fb.verdict,
      'authorName', v_fb.author_name,
      'body', v_fb.body,
      'tainted', v_fb.tainted,
      'replyBody', v_fb.reply_body,
      'repliedAt', NULL,
      'createdAt', pg_catalog.to_char(v_fb.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_feedback_submit(text, uuid, text, text, text, text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_feedback_submit(text, uuid, text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_feedback_submit(text, uuid, text, text, text, text, text) TO ludy_app;
