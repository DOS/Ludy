-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker active-tenant defense-in-depth join for ludy_projects.github_app_installation_targets (#5177).
-- Joins ludy_kernel.tenant (active or offboarding) while preserving exact signature, SECURITY DEFINER,
-- pinned search_path, REVOKE ALL FROM PUBLIC, and ludy_worker EXECUTE privilege.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.github_app_installation_targets(p_installation_id text)
RETURNS TABLE (
  org_id uuid,
  channel_connection_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_clean text := btrim(COALESCE(p_installation_id, ''));
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'GITHUB_WEBHOOK_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_clean !~ '^[1-9][0-9]{0,19}$' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT c.org_id, c.id AS channel_connection_id
  FROM ludy_kernel.channel_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
  WHERE c.provider = 'github_app'
    AND c.external_account_id = v_clean
    AND c.status <> 'revoked'
  ORDER BY c.org_id, c.id;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.github_app_installation_targets(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.github_app_installation_targets(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.github_app_installation_targets(text) TO ludy_worker;
