-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: multi-role coworker provisioning due list (gm/vy, finance/ly, sales/dy, marketing/uy) and grant_id reconciliation (#7289). Idempotent.
--
-- ludy_kernel.coworker_provision_due_roles  worker-only definer returning (org_id, coworker_key, action, external_agent_id) across all four provisionable coworker roles:
--   - 'provision'       a new active org (within p_recent_days) without a gm row, or an active row of any provisionable role with no external_agent_id yet;
--   - 'reconcile_grant' an active row of any provisionable role with an external_agent_id and no external_grant_id yet (booting / preparing), updated between 1 minute and p_recent_days ago;
--   - 'remove'          a disabled row (or any row of an offboarding org) of any provisionable role that still holds an external_agent_id.
-- Orgs waiting out a retry backoff in ludy_kernel.coworker_provision_retry are excluded until next_attempt_at <= now().
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.coworker_provision_due_roles(p_recent_days integer, p_limit integer)
RETURNS TABLE (org_id uuid, coworker_key text, action text, external_agent_id text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'COWORKER_PROVISION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT d.org_id, d.coworker_key, d.action, d.external_agent_id
    FROM (
      SELECT t.org_id, 'gm'::text AS coworker_key, 'provision'::text AS action, NULL::text AS external_agent_id
      FROM ludy_kernel.tenant t
      WHERE t.status = 'active'
        AND t.created_at > pg_catalog.now() - pg_catalog.make_interval(days => LEAST(GREATEST(p_recent_days, 1), 365))
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.org_coworker_entitlement e WHERE e.org_id = t.org_id AND e.coworker_key = 'gm')
      UNION ALL
      SELECT e.org_id, e.coworker_key, 'provision'::text, NULL::text
      FROM ludy_kernel.org_coworker_entitlement e
      JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.status = 'active'
      WHERE e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
        AND e.status = 'active'
        AND e.external_agent_id IS NULL
      UNION ALL
      SELECT e.org_id, e.coworker_key, 'reconcile_grant'::text, e.external_agent_id
      FROM ludy_kernel.org_coworker_entitlement e
      JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.status = 'active'
      WHERE e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
        AND e.status = 'active'
        AND e.external_agent_id IS NOT NULL
        AND e.external_grant_id IS NULL
        AND e.updated_at <= pg_catalog.now() - pg_catalog.make_interval(mins => 1)
        AND e.updated_at > pg_catalog.now() - pg_catalog.make_interval(days => LEAST(GREATEST(p_recent_days, 1), 365))
      UNION ALL
      SELECT e.org_id, e.coworker_key, 'remove'::text, e.external_agent_id
      FROM ludy_kernel.org_coworker_entitlement e
      JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.status IN ('active', 'offboarding')
      WHERE e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
        AND e.external_agent_id IS NOT NULL
        AND (e.status = 'disabled' OR t.status = 'offboarding')
    ) d
    LEFT JOIN ludy_kernel.coworker_provision_retry r ON r.org_id = d.org_id
    WHERE r.next_attempt_at IS NULL OR r.next_attempt_at <= pg_catalog.now()
    ORDER BY COALESCE(r.next_attempt_at, '-infinity'::timestamptz), d.org_id, d.coworker_key, d.action
    LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_due_roles(integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_due_roles(integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.coworker_provision_due_roles(integer, integer) TO ludy_worker;
