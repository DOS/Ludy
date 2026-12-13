-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Client Portal OTP sweep cursor pagination (#6328, followup to #5894 and #6284):
-- Add a 3-arg cursor-paginated overload ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer, uuid)
-- so the nightly worker sweeps all due orgs beyond the 500-org batch size in one run, while keeping the
-- existing 2-arg signature as a thin wrapper for rolling-deploy compatibility (plan §3.5).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(
  p_cutoff timestamptz,
  p_limit integer,
  p_after_org uuid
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
      AND (p_after_org IS NULL OR o.org_id > p_after_org)
    UNION
    SELECT o.org_id
    FROM ludy_projects.portal_otp o
    WHERE o.invalidated_at IS NOT NULL
      AND o.invalidated_at < p_cutoff
      AND (p_after_org IS NULL OR o.org_id > p_after_org)
  ) AS due
  ORDER BY due.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 5000);
END $$;

REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer, uuid)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.cleanup_portal_otp_due_orgs(timestamptz, integer, uuid) TO ludy_worker;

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
  SELECT d.org_id
  FROM ludy_projects.cleanup_portal_otp_due_orgs(p_cutoff, p_limit, NULL::uuid) AS d;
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
