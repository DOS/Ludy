-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: the worker's list for org provisioning (issue #7278, plan docs/plan/ludy-cloud-dos-claw.md "Provisioning & Entitlements"). Idempotent.
--
-- ludy_kernel.coworker_provision_due(p_recent_days, p_limit): a worker-only definer that answers (org_id, action, external_agent_id) and never a name or text:
--   * 'provision': an active org created in the last p_recent_days days that has no `gm` entitlement row, or whose `gm` row is active and holds no agent id yet
--     (the sweep asks the agent gateway for the org's default Vy, which is idempotent there, and records the agent id);
--   * 'remove': an active or offboarding org whose `gm` row is disabled and still holds an agent id (the sweep ends the agent and clears the id).
-- Older orgs without a row are not listed: an agent made at the gateway is billed to the app's account there, so it is made for new orgs, and for an older
-- org when its owner sets the entitlement. The kernel.coworker.provision.record command (system only) writes the answer; nothing else is written here.
-- Also the queue the sweep runs on, with the standard policy and the kernel dead-letter queue.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.coworker_provision_due(p_recent_days integer, p_limit integer)
RETURNS TABLE (org_id uuid, action text, external_agent_id text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'COWORKER_PROVISION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT d.org_id, d.action, d.external_agent_id
    FROM (
      SELECT t.org_id, 'provision'::text AS action, NULL::text AS external_agent_id
      FROM ludy_kernel.tenant t
      WHERE t.status = 'active'
        AND t.created_at > pg_catalog.now() - pg_catalog.make_interval(days => LEAST(GREATEST(p_recent_days, 1), 365))
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.org_coworker_entitlement e WHERE e.org_id = t.org_id AND e.coworker_key = 'gm')
      UNION ALL
      SELECT e.org_id, 'provision'::text, NULL::text
      FROM ludy_kernel.org_coworker_entitlement e
      JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.status = 'active'
      WHERE e.coworker_key = 'gm' AND e.status = 'active' AND e.external_agent_id IS NULL
      UNION ALL
      SELECT e.org_id, 'remove'::text, e.external_agent_id
      FROM ludy_kernel.org_coworker_entitlement e
      JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.status IN ('active', 'offboarding')
      WHERE e.coworker_key = 'gm' AND e.status = 'disabled' AND e.external_agent_id IS NOT NULL
    ) d
    ORDER BY d.org_id, d.action
    LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_due(integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_due(integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.coworker_provision_due(integer, integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('kernel-coworker-provision-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
