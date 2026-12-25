-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 53C (#12995): Zero-Word Starter Template -> Public Web Form A4 PDF Auto-Reflow.
-- Adds nullable starter_config_json on ludy_sign.template and a read-only orgless SECURITY DEFINER
-- helper ludy_sign.public_direct_starter_config(text) so public /-/sign/d submissions can
-- synchronously render wrapped multi-page A4 Vietnamese PDFs without .docx upload or LibreOffice wait.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.template
  ADD COLUMN IF NOT EXISTS starter_config_json jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND t.relname = 'template'
      AND c.conname = 'ludy_sign_template_starter_config_json_object'
  ) THEN
    ALTER TABLE ludy_sign.template
      ADD CONSTRAINT ludy_sign_template_starter_config_json_object
      CHECK (
        starter_config_json IS NULL
        OR pg_catalog.jsonb_typeof(starter_config_json) = 'object'
      );
  END IF;
END $$;

-- migration-lint: cross-module reads ludy_kernel.tenant and ludy_kernel.org_app_on to enforce opaque 404 when the tenant is inactive or the sign module is off (#12995).
CREATE OR REPLACE FUNCTION ludy_sign.public_direct_starter_config(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    l.org_id,
    l.template_id,
    l.enabled,
    l.revoked_at,
    l.expires_at AS link_expires_at,
    tpl.status AS template_status,
    tpl.starter_config_json,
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

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR NOT v_row.enabled
     OR v_row.revoked_at IS NOT NULL
     OR (v_row.link_expires_at IS NOT NULL AND v_row.link_expires_at <= v_now)
     OR v_row.template_status <> 'active'
     OR v_row.starter_config_json IS NULL THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'templateId', v_row.template_id,
    'orgName', v_row.org_name,
    'starterConfig', v_row.starter_config_json
  );
END $$;

REVOKE ALL ON FUNCTION
  ludy_sign.public_direct_starter_config(text)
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
      'REVOKE ALL ON FUNCTION ludy_sign.public_direct_starter_config(text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_direct_starter_config(text)
TO ludy_app;
