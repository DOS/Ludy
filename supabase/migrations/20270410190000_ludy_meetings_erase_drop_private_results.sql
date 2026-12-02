-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #5950): the owner's erasure drops the private Vy results of the meetings it rewrote. Idempotent; applied files stay untouched.
--
-- kernel.personal_data.erase rewrites the lines, summaries, action items, titles and rough notes that hold a value, but the private Vy results of those meetings stayed where they were: they are sealed to their
-- member, so the erasure could not read them, and they expire on their own, after 30 days. In those 30 days a result that held the erased words could be read back or copied into a draft again (summary, chapters,
-- transcription, the minutes of a note, a procedure: every feature that stores its result under the subject (meeting, id)). A redaction already drops them (kernel.member_vy.subject_results.drop), but that command
-- reaches only the caller's own results and the erasure runs as the owner, so the drop is a definer: it removes the results of EVERY member for the meetings it is given, and for the meetings recorded by the members
-- whose rough notes were rewritten (the notes feed the runs of their meetings), and ends the runs still running for them: a run whose result is ready is closed as succeeded, any other as cancelled with the code
-- SUBJECT_ERASED, as the member's own drop does, so a model answer that comes back after the erasure is stored by nobody (the store is refused for a run that is not live).
-- The runs are locked before their results, the order of the member's drop and of the meeting delete trigger. Owner or admin of the org only (the erasure's own callers); it answers a count and no text. The count is
-- all the erasure records (in the audit row), and the note that private results are kept (MEMBER_VY_RESULT_REASON) then counts only what is left.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.erase_drop_private_results(p_meetings uuid[], p_recorders uuid[])
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_removed integer;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_meetings IS NULL THEN
    p_meetings := ARRAY[]::uuid[];
  END IF;
  IF p_recorders IS NULL THEN
    p_recorders := ARRAY[]::uuid[];
  END IF;
  IF pg_catalog.cardinality(p_meetings) = 0 AND pg_catalog.cardinality(p_recorders) = 0 THEN
    RETURN 0;
  END IF;
  -- The runs first (locked in id order, as the member's drop locks them): a ready result closes its run as succeeded, any other cancels it.
  UPDATE ludy_kernel.ai_run a
     SET status = CASE WHEN EXISTS (SELECT 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.run_id = a.id AND v.status = 'ready') THEN 'succeeded' ELSE 'cancelled' END,
         finished_at = pg_catalog.now(),
         error = CASE WHEN EXISTS (SELECT 1 FROM ludy_kernel.member_vy_result v WHERE v.org_id = v_org AND v.run_id = a.id AND v.status = 'ready') THEN NULL ELSE 'SUBJECT_ERASED' END
   WHERE a.id IN (
           SELECT x.id FROM ludy_kernel.ai_run x
            WHERE x.org_id = v_org AND x.status = 'running'
              AND x.id IN (SELECT v.run_id FROM ludy_kernel.member_vy_result v
                            WHERE v.org_id = v_org AND v.subject_type = 'meeting'
                              AND (v.subject_id = ANY (p_meetings)
                                   OR v.subject_id IN (SELECT mt.id FROM ludy_meetings.meeting mt WHERE mt.org_id = v_org AND mt.recorder_user_id = ANY (p_recorders))))
            ORDER BY x.id
              FOR UPDATE)
     AND a.org_id = v_org;
  DELETE FROM ludy_kernel.member_vy_result v
   WHERE v.org_id = v_org AND v.subject_type = 'meeting'
     AND (v.subject_id = ANY (p_meetings)
          OR v.subject_id IN (SELECT mt.id FROM ludy_meetings.meeting mt WHERE mt.org_id = v_org AND mt.recorder_user_id = ANY (p_recorders)));
  GET DIAGNOSTICS v_removed = ROW_COUNT;
  RETURN v_removed;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.erase_drop_private_results(uuid[], uuid[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.erase_drop_private_results(uuid[], uuid[]) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.erase_drop_private_results(uuid[], uuid[]) TO ludy_tenant, ludy_app;
