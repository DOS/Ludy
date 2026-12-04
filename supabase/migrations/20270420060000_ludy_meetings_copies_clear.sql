-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6037, step 2 of 2 for the definer pre-registered in #6131): the text a meeting's results were copied into two Projects tables goes with the meeting. Idempotent; applied files stay untouched.
--
-- A roadmap signal made from a meeting (ludy_projects.roadmap_signal, source_type 'meetings.meeting') holds a quote of it (quote_excerpt), and a triage item made from one (ludy_projects.project_triage_item) holds its
-- title and description as raw text until a person triages it. Neither has a key to the meeting, so a delete, a redaction and the text shred of the meeting left the quote and the text where they were.
-- ludy_meetings.meeting_copies_clear(meeting) clears them: quote_excerpt becomes NULL (the signal stays, with its votes, its party and its counts), a triage item's title becomes the mark '[đã xóa]' and its description NULL
-- for every status (the status, priority, accepted task and a decline reason a person typed stay; an accepted item's task is the team's own work and has its own rules). It writes only rows of the context org whose
-- source is that meeting, takes a meeting id and nothing else, and returns how many rows it changed (never text). Who may call it is checked here, not trusted from the caller: a signed-in member who is the meeting's recorder or an
-- owner or admin of the org who is not a viewer now (the recorder's redaction and delete, an owner's compliance delete), or the system context of the worker login (the retention job's draft shred and the
-- replay of a shred); any other context is refused.
-- Called by: the delete trigger of ludy_meetings.meeting (restated below from 20270412020000 with the call added, only when the context is the org of the row and a member or the system, and not the org purge (the
-- ludy.org_purge setting, or the system context of an offboarding or closed org: the purge deletes the signals and the triage items itself); a delete by a database operator has no such context and runs as before), so the recorder's and an owner's delete, the retention text shred (it deletes the meeting) and the
-- replay of a shred reach it through the trigger; meetings.transcript.redact and meetings.retention.shred kind draft call it themselves, as those two keep the meeting.
-- A backfill clears the same copies of meetings that no longer exist, org by org through the join, which is safe to run again.
-- EXECUTE goes to the tenant login (the recorder's commands), the worker (the retention job) and the app login, which #6131 registered this definer for (the org-app-public-definers registry pins it; the caller check above
-- is the real gate); nobody else.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_copies_clear(p_meeting uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_signals integer;
  v_items integer;
BEGIN
  -- A context in an org and a meeting named: a signed-in member or the system, nothing else.
  IF v_org IS NULL OR p_meeting IS NULL OR v_actor IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    -- The recorder of THIS meeting (while still a member who is not a viewer), or an owner or admin of the org; a meeting that is not there or is another's is refused the same way.
    IF v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_meetings.meeting m
        JOIN ludy_kernel.tenant_member tm ON tm.org_id = m.org_id AND tm.user_id = v_user
       WHERE m.org_id = v_org AND m.id = p_meeting
         AND (
           (m.recorder_user_id = v_user AND tm.role <> 'viewer')
           OR tm.role IN ('owner', 'admin')
         )
    ) THEN
      RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    -- The system context is the worker's: the retention job and the replay of a shred run on that login only.
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- migration-lint: cross-module the quote copied from a meeting into a roadmap signal goes with the meeting (#6037); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.roadmap_signal s
     SET quote_excerpt = NULL, updated_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.source_type = 'meetings.meeting' AND s.source_id = p_meeting AND s.quote_excerpt IS NOT NULL;
  GET DIAGNOSTICS v_signals = ROW_COUNT;

  -- migration-lint: cross-module the title and description copied from a meeting into a triage item go with the meeting (#6037); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.project_triage_item t
     SET title = '[đã xóa]', description = NULL, updated_at = pg_catalog.now()
   WHERE t.org_id = v_org AND t.source_type = 'meetings.meeting' AND t.source_id = p_meeting AND (t.title <> '[đã xóa]' OR t.description IS NOT NULL);
  GET DIAGNOSTICS v_items = ROW_COUNT;

  RETURN v_signals + v_items;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app', 'ludy_worker') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) TO ludy_tenant, ludy_app, ludy_worker;

-- The delete trigger of ludy_meetings.meeting, the one every meeting removal runs through (the recorder's delete, an owner's delete, the replay shred): the body of 20270412020000_ludy_meetings_discard_vy_by_subject.sql
-- with one call added at the end, before the private Vy results go. Signature, SECURITY DEFINER, search_path, trigger binding and zero login-role EXECUTE grants stay as they were.
CREATE OR REPLACE FUNCTION ludy_meetings.meeting_discard_transcribe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- The notes made from this meeting's transcript by "Viết thành quy trình" (#5888) go with it, first: the delete of a note takes the per-org note lock (note_discard_vy) before any ai_run row
  -- is locked, so it comes before the update of the runs below. A note the member wrote or linked by hand has no source_meeting_id and stays (its link then shows the meeting as gone).
  -- migration-lint: cross-module the meeting's delete removes the notes made from its transcript (#5888); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.note n WHERE n.org_id = OLD.org_id AND n.source_meeting_id = OLD.id;

  -- The quote and the text copied into roadmap signals and triage items (#6037). Only in the org's own member or system context, and not in the org purge: it runs in the system context of the org it closes and
  -- deletes the signals and the triage items itself, so a call per meeting would be two scans of a triage table with no index on its source for rows about to go. Two guards, because ludy_kernel.org_purge sets
  -- ludy.org_purge only around its first block of deletes and resets it before the per-table deletes that reach the meetings: the setting, and the system context of an org whose tenant row is offboarding or
  -- closed (ludy_kernel.org_purge_refusal lets a purge run only for an offboarding org, and its copies go with the purge). A database operator has no such context.
  IF ludy_kernel.ctx_org_id() IS NOT DISTINCT FROM OLD.org_id AND ludy_kernel.ctx_actor_type() IN ('user', 'system')
     AND pg_catalog.current_setting('ludy.org_purge', true) IS DISTINCT FROM OLD.org_id::text
     AND NOT (
       ludy_kernel.ctx_actor_type() = 'system'
       AND EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id AND t.status IN ('offboarding', 'closed'))
     ) THEN
    PERFORM ludy_meetings.meeting_copies_clear(OLD.id);
  END IF;

  WITH locked_runs AS (
    SELECT a.org_id, a.id AS run_id, v.feature
      FROM ludy_kernel.member_vy_result v
      JOIN ludy_kernel.ai_run a
        ON a.org_id = v.org_id AND a.id = v.run_id
     WHERE v.org_id = OLD.org_id
       AND v.subject_type = 'meeting'
       AND v.subject_id = OLD.id
       AND v.run_id IS NOT NULL
       AND a.status = 'running'
     ORDER BY a.id
     FOR UPDATE OF a
  ),
  cancelled AS (
    UPDATE ludy_kernel.ai_run a
       SET status = 'cancelled', finished_at = pg_catalog.now(), error = 'MEETING_REMOVED'
      FROM locked_runs lr
     WHERE a.org_id = lr.org_id AND a.id = lr.run_id AND a.status = 'running'
     RETURNING lr.run_id, lr.feature
  )
  INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
  SELECT OLD.org_id, 'system', NULL, 'meetings.vy.run_cancelled', ludy_kernel.uuid_v7(), 'ok', 'kernel.ai_run', c.run_id,
         pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(c.run_id::text, 'UTF8')), 'hex'),
         pg_catalog.jsonb_build_object('runId', c.run_id, 'meetingId', OLD.id, 'feature', c.feature, 'reason', 'MEETING_REMOVED')
    FROM cancelled c;

  DELETE FROM ludy_kernel.member_vy_result v
  WHERE v.org_id = OLD.org_id AND v.subject_type = 'meeting' AND v.subject_id = OLD.id;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_discard_transcribe() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_discard_transcribe() FROM %I', r.rolname);
  END LOOP;
END $$;

-- The backfill: the quote and the text copied from a meeting that no longer exists. Each statement joins on the org of the row, so no org's meeting is taken for another's; a repeat changes nothing (the quote is
-- already NULL, the title already the mark).
-- migration-lint: cross-module backfill of #6037 for the quotes copied from meetings that were deleted before this step
UPDATE ludy_projects.roadmap_signal s
   SET quote_excerpt = NULL, updated_at = pg_catalog.now()
 WHERE s.source_type = 'meetings.meeting' AND s.quote_excerpt IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = s.org_id AND m.id = s.source_id);

-- migration-lint: cross-module backfill of #6037 for the triage text copied from meetings that were deleted before this step
UPDATE ludy_projects.project_triage_item t
   SET title = '[đã xóa]', description = NULL, updated_at = pg_catalog.now()
 WHERE t.source_type = 'meetings.meeting' AND (t.title <> '[đã xóa]' OR t.description IS NOT NULL)
   AND NOT EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = t.org_id AND m.id = t.source_id);
