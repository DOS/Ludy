-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6040, review follow-up): align ludy_meetings.meeting_discard_transcribe() with the by-subject erasure rule used by ludy_notes.note_discard_vy() and the #5950 erase definer.
-- Every private member Vy run in flight and every member_vy_result row bound to (org_id, 'meeting', meeting.id) is cancelled or deleted regardless of feature, instead of a hand-maintained 13-feature allowlist.
-- Restates 20270410220100_ludy_meetings_procedure_note_erasure.sql's function body with deterministic run locking (ORDER BY a.id FOR UPDATE OF a) and keeps the cross-module ludy_notes.note delete first so note_discard_vy() acquires its per-org lock before any ai_run lock.
-- Signature, SECURITY DEFINER, search_path, trigger binding and zero login-role EXECUTE grants stay unchanged. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_discard_transcribe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- The notes made from this meeting's transcript by "Viết thành quy trình" (#5888) go with it, first: the delete of a note takes the per-org note lock (note_discard_vy) before any ai_run row
  -- is locked, so it comes before the update of the runs below. A note the member wrote or linked by hand has no source_meeting_id and stays (its link then shows the meeting as gone).
  -- migration-lint: cross-module the meeting's delete removes the notes made from its transcript (#5888); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.note n WHERE n.org_id = OLD.org_id AND n.source_meeting_id = OLD.id;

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
