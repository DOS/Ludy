-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Client Portal OTP sweep index polish (#6284, parent #2603, #5894):
-- 1) Add index-only scan support for expired rows (expires_at, org_id) and a dedicated partial index
--    for invalidated rows (invalidated_at, org_id) WHERE invalidated_at IS NOT NULL on ludy_projects.portal_otp.
-- 2) Split cleanup_portal_otp_due_orgs and cleanup_portal_otp_org predicates across UNION / sequential
--    statements so PostgreSQL uses index-only/index scans cleanly instead of an OR scan as portal_otp grows.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS portal_otp_expires_cleanup_idx
  ON ludy_projects.portal_otp (expires_at, org_id);

CREATE INDEX IF NOT EXISTS portal_otp_invalidated_cleanup_idx
  ON ludy_projects.portal_otp (invalidated_at, org_id)
  WHERE invalidated_at IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(
  p_cutoff timestamptz,
  p_limit integer DEFAULT 500
) RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'PORTAL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT due.org_id
  FROM (
    SELECT o.org_id
    FROM ludy_projects.portal_otp o
    WHERE o.expires_at < p_cutoff
    UNION
    SELECT o.org_id
    FROM ludy_projects.portal_otp o
    WHERE o.invalidated_at IS NOT NULL
      AND o.invalidated_at < p_cutoff
  ) AS due
  ORDER BY due.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 5000);
END $$;

REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_projects.cleanup_portal_otp_org(
  p_cutoff timestamptz
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_deleted_expired integer := 0;
  v_deleted_invalidated integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'PORTAL_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;

  DELETE FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_org
    AND o.expires_at < p_cutoff;
  GET DIAGNOSTICS v_deleted_expired = ROW_COUNT;

  DELETE FROM ludy_projects.portal_otp o
  WHERE o.org_id = v_org
    AND o.invalidated_at IS NOT NULL
    AND o.invalidated_at < p_cutoff;
  GET DIAGNOSTICS v_deleted_invalidated = ROW_COUNT;

  RETURN v_deleted_expired + v_deleted_invalidated;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_org(timestamptz)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_org(timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.cleanup_portal_otp_org(timestamptz) TO ludy_worker;
