-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker sweep that closes stale meetings.summary runs (#2906):
--   1. ludy_meetings.summary_runs_expired_due: worker-only definer returning (org_id, run_id)
--      only (never result body, prompt, summary, decisions, or PII) for meetings.summary
--      runs still running past ai_run.expires_at without a ready result.
--   2. Queue meetings-summary-sweep with standard policy and kernel-job.dlq dead-letter queue.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.summary_runs_expired_due(p_limit integer DEFAULT 100)
RETURNS TABLE (org_id uuid, run_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' OR ludy_kernel.ctx_actor_type() = 'agent' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT r.org_id, r.id AS run_id
    FROM ludy_kernel.ai_run r
    JOIN ludy_kernel.agent a
      ON a.org_id = r.org_id AND a.id = r.agent_id
    JOIN ludy_kernel.tenant t
      ON t.org_id = r.org_id
    WHERE r.feature = 'meetings.summary'
      AND r.status = 'running'
      AND r.expires_at <= pg_catalog.now()
      AND a.kind = 'member_vy'
      AND t.status IN ('active', 'offboarding')
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.member_vy_result v
        WHERE v.org_id = r.org_id
          AND v.run_id = r.id
          AND v.status = 'ready'
      )
    ORDER BY r.expires_at ASC, r.id ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.summary_runs_expired_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_runs_expired_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_runs_expired_due(integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('meetings-summary-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
