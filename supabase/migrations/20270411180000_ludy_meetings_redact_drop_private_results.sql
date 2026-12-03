-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6038): the recorder's redaction drops EVERY member's private Vy results of the meeting it rewrote. Idempotent; applied files stay untouched.
--
-- meetings.transcript.redact already drops the caller's own private Vy results of the meeting (kernel.member_vy.subject_results.drop is member-scoped: the results are sealed to their member). The results of the OTHER
-- members who asked Vy for a summary, a translation, chapters, a note-minutes proposal or a procedure of the same meeting stayed, holding the value the recorder redacted, for up to 30 days. They are sealed to their
-- member too, so the drop is a definer, called by the redaction command after the rows were rewritten: it removes the results held under the meeting (the subject types the features use for one: 'meeting', and
-- 'meetings.meeting') of every member and ends the runs still running for them (a run whose result is ready is closed as succeeded, any other is cancelled with the code SUBJECT_REDACTED, as the member's own drop
-- does), so a model answer that comes back after the redaction is stored by nobody. The runs are locked before their results, the order of the member's own drop and of the meeting delete trigger. It answers a
-- count of the results it removed and no text. The recorder of the meeting alone may call it, and that is checked here, under the meeting row lock, not trusted from the caller: the owner of the org is no
-- exception (an owner's erasure has its own definer, ludy_meetings.erase_drop_private_results, #5950). Callable by the tenant role and the app login (the pre-registered org-app-public-definers entry names it, #6045), and the invariant suite names it (member-vy-private, member-vy-background, org-app-public-definers: pre-registered in #6045).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.redact_drop_private_results(p_meeting uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_results uuid[];
  v_runs uuid[];
  v_removed integer;
BEGIN
  -- A person's context in an org, and a meeting named: nothing else is let in.
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL OR p_meeting IS NULL THEN
    RAISE EXCEPTION 'REDACT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The recorder of THIS meeting, read again under the meeting row lock (a share lock: the redaction command already holds the row in its own transaction, so it is not waited for; another transaction that
  -- changes the row is). A meeting that is not there, or is another's, is refused the same way, so the answer tells nothing about a meeting the caller does not record.
  PERFORM 1 FROM ludy_meetings.meeting m
   WHERE m.org_id = v_org AND m.id = p_meeting AND m.recorder_user_id = ludy_kernel.ctx_user_id()
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'REDACT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- The results to drop: every member's, held under the meeting.
  SELECT pg_catalog.array_agg(v.id ORDER BY v.id), pg_catalog.array_agg(DISTINCT v.run_id)
    INTO v_results, v_runs
    FROM ludy_kernel.member_vy_result v
   WHERE v.org_id = v_org AND v.subject_type IN ('meeting', 'meetings.meeting') AND v.subject_id = p_meeting;
  IF v_results IS NULL THEN
    RETURN 0;
  END IF;
  -- The locks in the order of the member's own drop (kernel.member_vy.subject_results.drop): every run of those results by id, then the results by id.
  PERFORM 1 FROM ludy_kernel.ai_run x WHERE x.org_id = v_org AND x.id = ANY (v_runs) ORDER BY x.id FOR UPDATE;
  PERFORM 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.id = ANY (v_results) ORDER BY v.id FOR UPDATE;
  -- A run still running: a ready result closes it as succeeded (and the run takes the result's private_read, as the finish command does), any other cancels it.
  UPDATE ludy_kernel.ai_run a
     SET status = CASE WHEN EXISTS (SELECT 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.run_id = a.id AND v.status = 'ready') THEN 'succeeded' ELSE 'cancelled' END,
         finished_at = pg_catalog.now(),
         error = CASE WHEN EXISTS (SELECT 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.run_id = a.id AND v.status = 'ready') THEN NULL ELSE 'SUBJECT_REDACTED' END,
         private_read = a.private_read OR EXISTS (SELECT 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.run_id = a.id AND v.status = 'ready' AND v.private_read)
   WHERE a.org_id = v_org AND a.id = ANY (v_runs) AND a.status = 'running';
  DELETE FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.id = ANY (v_results);
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.redact_drop_private_results(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.redact_drop_private_results(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.redact_drop_private_results(uuid) TO ludy_tenant, ludy_app;
