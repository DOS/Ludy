-- SPDX-License-Identifier: AGPL-3.0-only
-- Move the member-Vy stale-run sweep out of the Meetings module and give it a kernel name (#5822, follow-up of #5817).
-- Expand step (docs/runbooks/deploy.md):
--   1. ludy_kernel.member_vy_runs_expired_due: worker-only definer returning (org_id, run_id)
--      only (never prompt, result body, summary, decisions, or PII) for expired running ai_run rows
--      of a member's Vy (a.kind = 'member_vy') of any feature in active or offboarding orgs.
--   2. Queue kernel-member-vy-runs-sweep with standard policy and kernel-job.dlq dead-letter queue.
-- ludy_meetings.summary_runs_expired_due and queue meetings-summary-sweep stay intact in this migration so a
-- rollback to the previous release keeps working; the worker unschedules meetings-summary-sweep on rollout,
-- and a follow-up contract issue drops both after this release ships live.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.member_vy_runs_expired_due(p_limit integer DEFAULT 100)
RETURNS TABLE (org_id uuid, run_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' OR ludy_kernel.ctx_actor_type() = 'agent' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'MEMBER_VY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.org_id, r.id AS run_id
    FROM ludy_kernel.ai_run r
    JOIN ludy_kernel.agent a
      ON a.org_id = r.org_id AND a.id = r.agent_id
    JOIN ludy_kernel.tenant t
      ON t.org_id = r.org_id
    WHERE r.status = 'running'
      AND r.expires_at <= pg_catalog.now()
      AND a.kind = 'member_vy'
      AND t.status IN ('active', 'offboarding')
    ORDER BY r.expires_at ASC, r.id ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.member_vy_runs_expired_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.member_vy_runs_expired_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.member_vy_runs_expired_due(integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('kernel-member-vy-runs-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
