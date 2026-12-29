-- SPDX-License-Identifier: AGPL-3.0-only
-- Adds ludy_sign.is_confidential_flow_file(uuid, uuid, text) SECURITY DEFINER helper (#13747)
-- so Ludy Flows eSign draft approval checks detect hr_contract, meeting_minutes, and private
-- retained (retained_org_visible = false) envelope links (including sealed/certificate/document
-- files) even when caller RLS (meeting_minutes_select) hides the envelope from a non-reader admin.
-- Returns boolean only; leaks no envelope metadata. Zero table DDL, zero hot-table indexes.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_sign.is_confidential_flow_file(
  p_org_id uuid,
  p_file_id uuid,
  p_storage_key text
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  -- Fail closed on missing or mismatched org context.
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RETURN true;
  END IF;
  IF p_file_id IS NULL AND p_storage_key IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (e.source_kind IN ('hr_contract', 'meeting_minutes') OR e.retained_org_visible = false)
      AND (
        (p_file_id IS NOT NULL AND (
          e.source_file_id = p_file_id
          OR e.sealed_file_id = p_file_id
          OR e.certificate_file_id = p_file_id
        ))
        OR (p_storage_key IS NOT NULL AND (
          e.source_storage_key = p_storage_key
          OR e.sealed_storage_key = p_storage_key
          OR e.certificate_storage_key = p_storage_key
        ))
      )
  )
  OR EXISTS (
    SELECT 1
    FROM ludy_sign.envelope_document ed
    JOIN ludy_sign.envelope e
      ON e.org_id = ed.org_id
     AND e.id = ed.envelope_id
    WHERE ed.org_id = v_org
      AND (
        (p_file_id IS NOT NULL AND ed.file_id = p_file_id)
        OR (p_storage_key IS NOT NULL AND ed.storage_key = p_storage_key)
      )
      AND (e.source_kind IN ('hr_contract', 'meeting_minutes') OR e.retained_org_visible = false)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.is_confidential_flow_file(uuid, uuid, text)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_sign.is_confidential_flow_file(uuid, uuid, text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_sign.is_confidential_flow_file(uuid, uuid, text)
TO ludy_tenant;
