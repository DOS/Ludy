-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 10a (#6410, Refs #3318): per-org custom branding settings for signing pages and emails.
--
-- ludy_sign.brand_settings: one row per org (UNIQUE (org_id)), optional (OPC uses Ludy defaults with zero setup).
--   Owners and admins write via Runtime.execute() commands; all active org members read via sign.branding.get;
--   agent contexts read zero rows. logo_data_url accepts canonical base64 PNG/JPEG/WEBP <= 65536 bytes decoded
--   (checked by pattern, length, decoded size, and magic bytes; never SVG).
-- ludy_sign.org_branding_json(p_org_id): ungranted SECURITY INVOKER helper returning public branding JSON or NULL,
--   invoked only by the public SECURITY DEFINER resolvers restated below.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_sign.brand_settings (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  display_name text CHECK (
    display_name IS NULL OR (pg_catalog.length(display_name) BETWEEN 1 AND 100 AND display_name !~ '[[:cntrl:]]')
  ),
  logo_data_url text CONSTRAINT brand_settings_logo_check CHECK (
    logo_data_url IS NULL OR CASE
      WHEN pg_catalog.length(logo_data_url) > 87407 THEN false
      WHEN logo_data_url !~ '^data:image/(png|webp|jpeg);base64,([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$' THEN false
      WHEN (pg_catalog.length(logo_data_url) - pg_catalog.strpos(logo_data_url, ',')) / 4 * 3 - (pg_catalog.length(logo_data_url) - pg_catalog.length(pg_catalog.rtrim(logo_data_url, '='))) > 65536 THEN false
      WHEN logo_data_url LIKE 'data:image/png;base64,%' THEN
        pg_catalog.substr(pg_catalog.decode(pg_catalog.substr(logo_data_url, 23, 16), 'base64'), 1, 8) = '\x89504e470d0a1a0a'::bytea
      WHEN logo_data_url LIKE 'data:image/jpeg;base64,%' THEN
        pg_catalog.substr(pg_catalog.decode(pg_catalog.substr(logo_data_url, 24, 16), 'base64'), 1, 3) = '\xffd8ff'::bytea
      ELSE
        pg_catalog.substr(pg_catalog.decode(pg_catalog.substr(logo_data_url, 24, 16), 'base64'), 1, 4) = '\x52494646'::bytea
        AND pg_catalog.substr(pg_catalog.decode(pg_catalog.substr(logo_data_url, 24, 16), 'base64'), 9, 4) = '\x57454250'::bytea
    END
  ),
  accent_color text CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-f]{6}$'),
  footer_text text CHECK (
    footer_text IS NULL OR (pg_catalog.length(footer_text) BETWEEN 1 AND 300 AND footer_text !~ '[[:cntrl:]]')
  ),
  default_email_greeting text CHECK (
    default_email_greeting IS NULL OR (pg_catalog.length(default_email_greeting) BETWEEN 1 AND 500 AND default_email_greeting !~ '[[:cntrl:]]')
  ),
  hide_ludy_badge boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id)
);

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6410).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.brand_settings');

DROP POLICY IF EXISTS brand_settings_select ON ludy_sign.brand_settings;
CREATE POLICY brand_settings_select ON ludy_sign.brand_settings
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = brand_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS brand_settings_insert ON ludy_sign.brand_settings;
CREATE POLICY brand_settings_insert ON ludy_sign.brand_settings
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = brand_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS brand_settings_update ON ludy_sign.brand_settings;
CREATE POLICY brand_settings_update ON ludy_sign.brand_settings
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = brand_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = brand_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS brand_settings_delete ON ludy_sign.brand_settings;
CREATE POLICY brand_settings_delete ON ludy_sign.brand_settings
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = brand_settings.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

CREATE OR REPLACE FUNCTION ludy_sign.org_branding_json(p_org_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'displayName', b.display_name,
    'logoDataUrl', b.logo_data_url,
    'accentColor', b.accent_color,
    'footerText', b.footer_text,
    'hideLudyBadge', b.hide_ludy_badge
  )
  FROM ludy_sign.brand_settings b
  WHERE b.org_id = p_org_id
  ORDER BY b.created_at, b.id
  LIMIT 1
$$;

-- Restate public_hub_list from 20270414200000_ludy_sign_two_way_public_intake.sql adding 'branding'.
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to preserve public hub eligibility and org branding (#6410).
CREATE OR REPLACE FUNCTION ludy_sign.public_hub_list(
  p_org_slug text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_now timestamptz := pg_catalog.now();
  v_tenant record;
  v_items jsonb := '[]'::jsonb;
BEGIN
  IF v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id, t.slug, t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'templateId', q.template_id,
        'title', q.title,
        'description', q.description,
        'roleLabel', q.role_label,
        'signerRole', CASE WHEN q.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
        'requireEmailOtp', q.effective_otp,
        'pageCount', q.page_count,
        'hasMergeVariables', q.has_merge_variables,
        'hasCountersigner', q.has_countersigner
      )
      ORDER BY q.title ASC, q.template_id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM (
    SELECT
      tpl.id AS template_id,
      tpl.title,
      tpl.description,
      tpl.page_count,
      r_ext.role_label,
      r_ext.signer_role,
      (COALESCE(l.require_email_otp, false) OR COALESCE(r_ext.require_email_otp, false)) AS effective_otp,
      (pg_catalog.jsonb_array_length(COALESCE(tpl.merge_variables_json, '[]'::jsonb)) > 0) AS has_merge_variables,
      (roles_shape.fixed_count = 1) AS has_countersigner
    FROM ludy_sign.template_direct_link l
    JOIN ludy_sign.template tpl
      ON tpl.org_id = l.org_id
     AND tpl.id = l.template_id
    JOIN LATERAL (
      SELECT
        pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NULL)::integer AS unfixed_count,
        pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NOT NULL)::integer AS fixed_count,
        pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NULL) AS unfixed_order,
        pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NOT NULL) AS fixed_order
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
    ) roles_shape ON roles_shape.unfixed_count = 1 AND roles_shape.fixed_count IN (0, 1)
    JOIN LATERAL (
      SELECT tr.id AS role_id, tr.role_label, tr.signer_role, tr.require_email_otp
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
        AND tr.fixed_user_id IS NULL
      LIMIT 1
    ) r_ext ON true
    LEFT JOIN LATERAL (
      SELECT tr.id AS role_id, tr.signer_role, tr.fixed_user_id
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
        AND tr.fixed_user_id IS NOT NULL
      LIMIT 1
    ) r_ctr ON true
    WHERE l.org_id = v_tenant.org_id
      AND l.enabled = true
      AND l.listed_on_public_hub = true
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > v_now)
      AND (l.max_uses IS NULL OR l.uses_count < l.max_uses)
      AND tpl.status = 'active'
      AND tpl.inspect_status = 'passed'
      AND tpl.page_count IS NOT NULL
      AND (
        pg_catalog.jsonb_array_length(COALESCE(tpl.merge_variables_json, '[]'::jsonb)) = 0
        OR (
          tpl.source_docx_file_id IS NOT NULL
          AND tpl.source_docx_storage_key IS NOT NULL
          AND tpl.source_docx_generation IS NOT NULL
          AND tpl.source_docx_sha256 IS NOT NULL
        )
      )
      AND (
        SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.template_document td
        WHERE td.org_id = tpl.org_id
          AND td.template_id = tpl.id
      ) <= 1
      AND (
        roles_shape.fixed_count = 0
        OR (
          tpl.routing_mode = 'sequential'
          AND roles_shape.unfixed_order < roles_shape.fixed_order
          AND r_ctr.role_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.user_account u
              ON u.id = m.user_id
             AND u.disabled_at IS NULL
            WHERE m.org_id = l.org_id
              AND m.user_id = r_ctr.fixed_user_id
              AND m.role IN ('owner', 'admin', 'member')
          )
          AND (
            r_ctr.signer_role = 'approver'
            OR EXISTS (
              SELECT 1
              FROM ludy_sign.template_field f_csig
              WHERE f_csig.org_id = l.org_id
                AND f_csig.template_id = tpl.id
                AND f_csig.template_role_id = r_ctr.role_id
                AND f_csig.field_type IN ('signature', 'stamp')
            )
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.template_field f_oob
        WHERE f_oob.org_id = l.org_id
          AND f_oob.template_id = tpl.id
          AND f_oob.template_role_id IN (r_ext.role_id, r_ctr.role_id)
          AND f_oob.page_number > tpl.page_count
      )
      AND (
        r_ext.signer_role = 'approver'
        OR EXISTS (
          SELECT 1
          FROM ludy_sign.template_field f_sig
          WHERE f_sig.org_id = l.org_id
            AND f_sig.template_id = tpl.id
            AND f_sig.template_role_id = r_ext.role_id
            AND f_sig.field_type IN ('signature', 'stamp')
        )
      )
    ORDER BY tpl.title ASC, tpl.id ASC
    LIMIT 100
  ) q;

  IF pg_catalog.jsonb_array_length(v_items) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tenant.org_id,
    'orgSlug', v_tenant.slug,
    'orgName', v_tenant.name,
    'branding', ludy_sign.org_branding_json(v_tenant.org_id),
    'items', v_items
  );
END $$;

-- Restate public_direct_resolve from 20270414200000_ludy_sign_two_way_public_intake.sql adding 'branding'.
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to preserve direct link resolution and org branding (#6410).
CREATE OR REPLACE FUNCTION ludy_sign.public_direct_resolve(
  p_token_sha256 text,
  p_claim_sha256 text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_doc_count integer := 0;
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_role record;
  v_counter_role_id uuid := NULL;
  v_counter_role_label text := NULL;
  v_counter_fixed_user_id uuid := NULL;
  v_fixed_member_ok boolean := false;
  v_field_count integer := 0;
  v_effective_otp boolean := false;
  v_verified_email text := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    l.id AS direct_link_id,
    l.org_id,
    l.template_id,
    l.enabled,
    l.require_email_otp AS link_require_otp,
    l.revoked_at,
    l.expires_at AS link_expires_at,
    l.max_uses,
    l.uses_count,
    tpl.title,
    tpl.description,
    tpl.message,
    tpl.routing_mode,
    tpl.status AS template_status,
    tpl.inspect_status,
    tpl.page_count,
    tpl.page_dimensions_json,
    tpl.share_summary_with_signers,
    tpl.shared_summary_json,
    tpl.merge_variables_json,
    tpl.source_docx_file_id,
    tpl.source_docx_storage_key,
    tpl.source_docx_generation,
    tpl.source_docx_sha256,
    t.name AS org_name,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.template_direct_link l
  JOIN ludy_sign.template tpl
    ON tpl.org_id = l.org_id
   AND tpl.id = l.template_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = l.org_id
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_row.org_id
    AND td.template_id = v_row.template_id;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR NOT v_row.enabled
     OR v_row.revoked_at IS NOT NULL
     OR (v_row.link_expires_at IS NOT NULL AND v_row.link_expires_at <= v_now)
     OR (v_row.max_uses IS NOT NULL AND v_row.uses_count >= v_row.max_uses)
     OR v_row.template_status <> 'active'
     OR v_row.inspect_status <> 'passed'
     OR v_row.page_count IS NULL
     OR v_doc_count > 1
     OR (
       pg_catalog.jsonb_array_length(COALESCE(v_row.merge_variables_json, '[]'::jsonb)) > 0
       AND (
         v_row.source_docx_file_id IS NULL
         OR v_row.source_docx_storage_key IS NULL
         OR v_row.source_docx_generation IS NULL
         OR v_row.source_docx_sha256 IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RETURN NULL;
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_row.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RETURN NULL;
    END IF;
    SELECT r.id, r.role_label, r.fixed_user_id
    INTO v_counter_role_id, v_counter_role_label, v_counter_fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_row.org_id
      AND r.template_id = v_row.template_id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL
    LIMIT 1;

    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_row.org_id
        AND m.user_id = v_counter_fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;

    IF NOT v_fixed_member_ok THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT r.id, r.signer_role, r.role_label, r.delivery_mode, r.require_email_otp
  INTO v_role
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc'
    AND r.fixed_user_id IS NULL
  LIMIT 1;

  v_effective_otp := COALESCE(v_row.link_require_otp, false) OR COALESCE(v_role.require_email_otp, false);

  IF p_claim_sha256 IS NOT NULL AND p_claim_sha256 ~ '^[0-9a-f]{64}$' THEN
    SELECT o.email
    INTO v_verified_email
    FROM ludy_sign.signing_otp o
    WHERE o.org_id = v_row.org_id
      AND o.direct_link_id = v_row.direct_link_id
      AND o.claim_sha256 = p_claim_sha256
      AND o.verified_at IS NOT NULL
      AND o.invalidated_at IS NULL
      AND o.claim_used_at IS NULL
      AND o.expires_at > v_now
    LIMIT 1;
  END IF;

  -- Pre-OTP oracle protection: withhold mergeVariables, countersignerRoleLabel, sharedSummary, and field counts.
  IF v_effective_otp AND v_verified_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'directLinkId', v_row.direct_link_id,
      'templateId', v_row.template_id,
      'state', 'otp_required',
      'orgName', v_row.org_name,
      'branding', ludy_sign.org_branding_json(v_row.org_id),
      'title', v_row.title,
      'description', v_row.description,
      'roleLabel', v_role.role_label,
      'signerRole', CASE WHEN v_role.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'requireEmailOtp', true
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_field_count
  FROM ludy_sign.template_field f
  WHERE f.org_id = v_row.org_id
    AND f.template_id = v_row.template_id
    AND f.template_role_id = v_role.id;

  -- Never expose countersigner PII (name, email, fixed_user_id) on public intake endpoints.
  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'directLinkId', v_row.direct_link_id,
    'templateId', v_row.template_id,
    'state', 'ready',
    'orgName', v_row.org_name,
    'branding', ludy_sign.org_branding_json(v_row.org_id),
    'title', v_row.title,
    'description', v_row.description,
    'message', v_row.message,
    'roleLabel', v_role.role_label,
    'signerRole', CASE WHEN v_role.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'emailRequired', v_effective_otp OR v_role.delivery_mode = 'email',
    'requireEmailOtp', v_effective_otp,
    'otpVerified', v_verified_email IS NOT NULL,
    'verifiedEmail', v_verified_email,
    'pageCount', v_row.page_count,
    'pageDimensions', COALESCE(v_row.page_dimensions_json, '[]'::jsonb),
    'fieldCount', v_field_count,
    'mergeVariables', COALESCE(v_row.merge_variables_json, '[]'::jsonb),
    'hasCountersigner', (v_fixed_count = 1),
    'countersignerRoleLabel', CASE WHEN v_fixed_count = 1 THEN v_counter_role_label ELSE NULL END,
    'sharedSummary', CASE
      WHEN v_row.share_summary_with_signers AND v_row.shared_summary_json IS NOT NULL THEN v_row.shared_summary_json
      ELSE NULL
    END
  );
END $$;

-- Restate public_token_resolve from 20270414200000_ludy_sign_two_way_public_intake.sql adding 'branding'.
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to preserve signing token resolution and org branding (#6410).
CREATE OR REPLACE FUNCTION ludy_sign.public_token_resolve(
  p_token_sha256 text,
  p_allow_used boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_otp_verified_at timestamptz;
  v_is_preparing boolean := false;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.id AS token_id,
    tok.org_id,
    tok.envelope_id,
    tok.signer_id,
    tok.expires_at AS token_expires_at,
    tok.used_at AS token_used_at,
    tok.revoked_at AS token_revoked_at,
    tok.in_person_host_user_id,
    e.title,
    e.message,
    e.status AS envelope_status,
    e.inspect_status,
    e.direct_link_id,
    e.routing_mode,
    e.allow_delegation,
    e.source_sha256,
    e.page_count,
    e.page_dimensions_json,
    e.expires_at AS envelope_expires_at,
    s.routing_order,
    s.signer_role,
    s.role_label,
    s.name AS signer_name,
    s.email AS signer_email,
    s.user_id AS signer_user_id,
    s.require_email_otp,
    s.status AS signer_status,
    s.delegation_count,
    s.delegated_from_name,
    t.name AS org_name,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id
   AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id
   AND s.id = tok.signer_id
   AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.token_revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.signer_role = 'cc'
     OR (
       v_row.signer_user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_row.org_id
           AND m.user_id = v_row.signer_user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_is_preparing := (
    v_row.direct_link_id IS NOT NULL
    AND v_row.envelope_status = 'draft'
    AND v_row.inspect_status IN ('pending', 'failed')
    AND v_row.signer_status = 'waiting'
    AND v_row.signer_user_id IS NULL
    AND v_row.token_used_at IS NULL
    AND v_row.in_person_host_user_id IS NULL
    AND (v_row.envelope_expires_at IS NULL OR v_row.envelope_expires_at > v_now)
  );

  IF NOT v_is_preparing THEN
    IF v_row.signer_status IN ('waiting', 'voided', 'expired') THEN
      RETURN NULL;
    END IF;

    IF NOT COALESCE(p_allow_used, false) THEN
      IF v_row.token_used_at IS NOT NULL
         OR v_row.signer_status NOT IN ('pending', 'viewed')
         OR v_row.envelope_status NOT IN ('sent', 'in_progress')
         OR (v_row.envelope_expires_at IS NOT NULL AND v_row.envelope_expires_at <= v_now) THEN
        RETURN NULL;
      END IF;
    ELSE
      IF v_row.signer_status NOT IN ('pending', 'viewed', 'signed', 'declined')
         OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed', 'declined') THEN
        RETURN NULL;
      END IF;
      IF v_row.token_used_at IS NULL
         AND v_row.signer_status IN ('pending', 'viewed')
         AND v_row.envelope_expires_at IS NOT NULL
         AND v_row.envelope_expires_at <= v_now THEN
        RETURN NULL;
      END IF;
    END IF;
  END IF;

  v_otp_verified_at := ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id);

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'orgName', v_row.org_name,
    'branding', ludy_sign.org_branding_json(v_row.org_id),
    'tokenId', v_row.token_id,
    'envelopeId', v_row.envelope_id,
    'signerId', v_row.signer_id,
    'tokenUsed', v_row.token_used_at IS NOT NULL OR v_row.signer_status IN ('signed', 'declined'),
    'tokenExpiresAt', v_row.token_expires_at,
    'inPerson', v_row.in_person_host_user_id IS NOT NULL,
    'envelopeStatus', v_row.envelope_status,
    'inspectStatus', v_row.inspect_status,
    'directLinkId', v_row.direct_link_id,
    'signerStatus', v_row.signer_status,
    'signerRole', v_row.signer_role,
    'routingMode', v_row.routing_mode,
    'routingOrder', v_row.routing_order,
    'requireEmailOtp', v_row.require_email_otp,
    'otpVerifiedAt', v_otp_verified_at,
    'allowDelegation', (v_row.allow_delegation AND v_row.in_person_host_user_id IS NULL AND v_row.signer_user_id IS NULL AND v_row.signer_role IN ('signer', 'approver') AND v_row.delegation_count < 2),
    'delegationCount', v_row.delegation_count,
    'delegatedFromName', v_row.delegated_from_name,
    'title', v_row.title,
    'message', v_row.message,
    'roleLabel', v_row.role_label,
    'signerName', v_row.signer_name,
    'hasEmail', v_row.signer_email IS NOT NULL,
    'pageCount', v_row.page_count,
    'pageDimensions', v_row.page_dimensions_json,
    'sourceSha256', v_row.source_sha256
  );
END $$;

REVOKE ALL ON FUNCTION
  ludy_sign.org_branding_json(uuid),
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_token_resolve(text, boolean)
FROM PUBLIC;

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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_sign.org_branding_json(uuid), ludy_sign.public_hub_list(text), ludy_sign.public_direct_resolve(text, text), ludy_sign.public_token_resolve(text, boolean) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_token_resolve(text, boolean)
TO ludy_app;
