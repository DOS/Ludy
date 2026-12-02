-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #5888, plan section 9): "Viết thành quy trình". Two changes to the delete trigger of ludy_meetings.meeting, the one every meeting removal runs through (the recorder's delete, an owner's delete,
-- the text-retention purge, the replay shred):
--   1. The feature `meetings.procedure` (the recorder's Vy writes a procedure from the transcript) starts its run with subject_type 'meeting' and the meeting's id, and its private result holds the checked proposal
--      itself, which the save copies into a note (not text from the browser). It is added to the list of those features, in both statements, so the result of a deleted meeting is dropped and a run in flight is cancelled.
--   2. The notes made from the meeting's transcript (ludy_notes.note.source_meeting_id, 20270410220000) are deleted first.
-- This is the body of 20270410170000_ludy_meetings_discard_notes_minutes.sql's function (the newest, which adds meetings.notes_minutes) with those two changes. Signature, owner and search path are as they were; the
-- function is the trigger's and nobody's to call, so it keeps no EXECUTE for any login role. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_discard_transcribe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
BEGIN
  -- The notes made from this meeting's transcript by "Viết thành quy trình" (#5888) go with it, first: the delete of a note takes the per-org note lock (note_discard_vy) before any ai_run row
  -- is locked, so it comes before the update of the runs below. A note the member wrote or linked by hand has no source_meeting_id and stays (its link then shows the meeting as gone).
  -- migration-lint: cross-module the meeting's delete removes the notes made from its transcript (#5888); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.note n WHERE n.org_id = OLD.org_id AND n.source_meeting_id = OLD.id;
  FOR r IN
    UPDATE ludy_kernel.ai_run a SET status = 'cancelled', finished_at = pg_catalog.now(), error = 'MEETING_REMOVED'
    WHERE a.org_id = OLD.org_id AND a.status = 'running'
      AND a.id IN (SELECT v.run_id FROM ludy_kernel.member_vy_result v
                   WHERE v.org_id = OLD.org_id AND v.feature IN ('meetings.transcribe', 'meetings.summary', 'meetings.live_notes', 'meetings.live_summary', 'meetings.translate', 'meetings.chapters', 'meetings.title', 'meetings.commitments', 'meetings.followup_note', 'meetings.deal_update', 'meetings.label_suggest', 'meetings.notes_minutes', 'meetings.procedure') AND v.subject_type = 'meeting' AND v.subject_id = OLD.id)
    RETURNING a.id AS run_id,
              (SELECT v.feature FROM ludy_kernel.member_vy_result v WHERE v.org_id = OLD.org_id AND v.run_id = a.id AND v.subject_type = 'meeting' AND v.subject_id = OLD.id LIMIT 1) AS feature
  LOOP
    INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
    VALUES (OLD.org_id, 'system', NULL, 'meetings.vy.run_cancelled', ludy_kernel.uuid_v7(), 'ok', 'kernel.ai_run', r.run_id,
            pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(r.run_id::text, 'UTF8')), 'hex'),
            pg_catalog.jsonb_build_object('runId', r.run_id, 'meetingId', OLD.id, 'feature', r.feature, 'reason', 'MEETING_REMOVED'));
  END LOOP;
  DELETE FROM ludy_kernel.member_vy_result v
  WHERE v.org_id = OLD.org_id AND v.feature IN ('meetings.transcribe', 'meetings.summary', 'meetings.live_notes', 'meetings.live_summary', 'meetings.translate', 'meetings.chapters', 'meetings.title', 'meetings.commitments', 'meetings.followup_note', 'meetings.deal_update', 'meetings.label_suggest', 'meetings.notes_minutes', 'meetings.procedure') AND v.subject_type = 'meeting' AND v.subject_id = OLD.id;
  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_discard_transcribe() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_discard_transcribe() FROM %I', r.rolname);
  END LOOP;
END $$;
