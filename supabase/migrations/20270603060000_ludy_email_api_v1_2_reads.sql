-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #10764 (External Email API v1.2 discovery endpoints):
-- Function-only migration (zero table or column DDL).
-- Adds three read-only orgless SECURITY DEFINER procedures executable by ludy_app only,
-- reusing the existing email:read scope on ludy_kernel.api_key:
--   1. ludy_email.api_v1_templates_list(text, text, text, integer, integer)
--   2. ludy_email.api_v1_template_get(text, uuid)
--   3. ludy_email.api_v1_domains_list(text)
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.api_v1_templates_list
--    Lists paginated active published custom transactional templates
--    (kind = 'transactional', api_slug IS NOT NULL, published_version IS NOT NULL,
--    archived_at IS NULL) for the API key's org, joining strictly on the published
--    template_version snapshot so unpublished draft edits are never exposed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_templates_list(
  p_key_sha256 text,
  p_slug text,
  p_locale text,
  p_limit integer,
  p_offset integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_slug, ''))), '');
  v_locale text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_locale, ''))), '');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 50);
  v_offset integer := LEAST(GREATEST(COALESCE(p_offset, 0), 0), 500);
  v_total integer := 0;
  v_items jsonb := '[]'::jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT count(*)::integer
  INTO v_total
  FROM ludy_email.template tpl
  JOIN ludy_email.template_version tv
    ON tv.org_id = tpl.org_id
   AND tv.template_id = tpl.id
   AND tv.version = tpl.published_version
  WHERE tpl.org_id = v_ak.org_id
    AND tpl.kind = 'transactional'
    AND tpl.api_slug IS NOT NULL
    AND tpl.published_version IS NOT NULL
    AND tpl.archived_at IS NULL
    AND (v_slug IS NULL OR tpl.api_slug = v_slug)
    AND (v_locale IS NULL OR tpl.locale = v_locale);

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', sub.id,
        'apiSlug', sub.api_slug,
        'name', sub.name,
        'locale', sub.locale,
        'publishedVersion', sub.version,
        'subject', sub.subject,
        'preheader', sub.preheader,
        'blocks', sub.blocks,
        'publishedAt', pg_catalog.to_char(sub.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'updatedAt', pg_catalog.to_char(sub.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY sub.api_slug ASC, sub.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM (
    SELECT
      tpl.id,
      tpl.api_slug,
      tpl.name,
      tpl.locale,
      tv.version,
      tv.subject,
      tv.preheader,
      tv.blocks,
      tv.published_at,
      tpl.updated_at
    FROM ludy_email.template tpl
    JOIN ludy_email.template_version tv
      ON tv.org_id = tpl.org_id
     AND tv.template_id = tpl.id
     AND tv.version = tpl.published_version
    WHERE tpl.org_id = v_ak.org_id
      AND tpl.kind = 'transactional'
      AND tpl.api_slug IS NOT NULL
      AND tpl.published_version IS NOT NULL
      AND tpl.archived_at IS NULL
      AND (v_slug IS NULL OR tpl.api_slug = v_slug)
      AND (v_locale IS NULL OR tpl.locale = v_locale)
    ORDER BY tpl.api_slug ASC, tpl.id ASC
    LIMIT v_limit OFFSET v_offset
  ) sub;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'templates', v_items,
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_templates_list(text, text, text, integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_templates_list(text, text, text, integer, integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_templates_list(text, text, text, integer, integer) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.api_v1_template_get
--    Returns one active published custom transactional template detail
--    (including published blocks, textBody, contentSha256, publishedAt) or
--    status = 'template_not_found'.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_template_get(
  p_key_sha256 text,
  p_template_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_row record;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_template_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  SELECT
    tpl.id,
    tpl.api_slug,
    tpl.name,
    tpl.locale,
    tv.version,
    tv.subject,
    tv.preheader,
    tv.blocks,
    tv.text_body,
    tv.content_sha256,
    tv.published_at,
    tpl.updated_at
  INTO v_row
  FROM ludy_email.template tpl
  JOIN ludy_email.template_version tv
    ON tv.org_id = tpl.org_id
   AND tv.template_id = tpl.id
   AND tv.version = tpl.published_version
  WHERE tpl.org_id = v_ak.org_id
    AND tpl.id = p_template_id
    AND tpl.kind = 'transactional'
    AND tpl.api_slug IS NOT NULL
    AND tpl.published_version IS NOT NULL
    AND tpl.archived_at IS NULL;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'template', pg_catalog.jsonb_build_object(
      'id', v_row.id,
      'apiSlug', v_row.api_slug,
      'name', v_row.name,
      'locale', v_row.locale,
      'publishedVersion', v_row.version,
      'subject', v_row.subject,
      'preheader', v_row.preheader,
      'blocks', v_row.blocks,
      'textBody', v_row.text_body,
      'contentSha256', v_row.content_sha256,
      'publishedAt', pg_catalog.to_char(v_row.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'updatedAt', pg_catalog.to_char(v_row.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_template_get(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_template_get(text, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_template_get(text, uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. ludy_email.api_v1_domains_list
--    Returns org sender domains ordered with the default verified sending
--    domain first (matching api_v1_resolve_send_context) plus verifiedCount.
--    Strictly omits verify_token and dkim_public_key.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_domains_list(
  p_key_sha256 text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_default_id uuid;
  v_verified_count integer := 0;
  v_domains jsonb := '[]'::jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT sd.id
  INTO v_default_id
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id
    AND sd.status = 'verified'
  ORDER BY sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
  LIMIT 1;

  SELECT count(*) FILTER (WHERE sd.status = 'verified')::integer
  INTO v_verified_count
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', sd.id,
        'domain', sd.domain,
        'status', sd.status,
        'isDefault', (v_default_id IS NOT NULL AND sd.id = v_default_id),
        'dkimSelector', sd.dkim_selector,
        'spfOk', sd.spf_ok,
        'dkimOk', sd.dkim_ok,
        'dmarcPresent', sd.dmarc_present,
        'verifiedAt', CASE WHEN sd.verified_at IS NOT NULL
          THEN pg_catalog.to_char(sd.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'checkedAt', CASE WHEN sd.checked_at IS NOT NULL
          THEN pg_catalog.to_char(sd.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END
      )
      ORDER BY
        (v_default_id IS NOT NULL AND sd.id = v_default_id) DESC,
        (sd.status = 'verified') DESC,
        sd.verified_at DESC NULLS LAST,
        sd.created_at ASC,
        sd.domain ASC
    ),
    '[]'::jsonb
  )
  INTO v_domains
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'domains', v_domains,
    'verifiedCount', v_verified_count
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_domains_list(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_domains_list(text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_domains_list(text) TO ludy_app;
