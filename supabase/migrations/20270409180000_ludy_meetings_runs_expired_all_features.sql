-- SPDX-License-Identifier: AGPL-3.0-only
-- The stale-run sweep closes the expired running runs of EVERY member-Vy feature, not only meetings.summary (#5817, audit of #5384).
-- Restated from its newest body (20270404130000_ludy_meetings_summary_sweep.sql) with one change:
--   the `AND r.feature = 'meetings.summary'` line is gone, so an expired running ai_run of a member's Vy (a.kind = 'member_vy') of any feature
--   (catch_up, notes_minutes, ask, brief, transcribe, notes.*) is returned and closed through kernel.member_vy.run.finish like a summary run.
-- A run past its expires_at is not live by the platform's own rule (run.live and the result store refuse it), so closing it takes nothing from work
-- in progress; each feature's expiry is its own (member-vy.ts FEATURES.expiryMinutes). The result, the columns, the context checks, the grants and
-- the queue are the same as before: (org_id, run_id) only, never a prompt, a result body or text. The function keeps its name because the queue
-- and the worker job already use it. Idempotent; the applied file stays untouched.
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
    WHERE r.status = 'running'
      AND r.expires_at <= pg_catalog.now()
      AND a.kind = 'member_vy'
      AND t.status IN ('active', 'offboarding')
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
