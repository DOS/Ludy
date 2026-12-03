-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6036): an org note saved from a meeting's summary carries the meeting it came from (ludy_notes.note.source_meeting_id with source_kind 'summary', 20270411230000), so the meeting's
-- erasure reaches that copy as it reaches a procedure note (#5888): the delete trigger of ludy_meetings.meeting, the recorder's redaction (procedure_notes_erase) and the owner's personal-data erasure
-- (procedure_notes_drop) already delete the notes of a meeting whatever their kind. Two changes here:
--   ludy_meetings.source_notes_drop(org, meeting, kind)   the same delete limited to one kind, for the one path where the kinds differ:
--   ludy_meetings.meeting_draft_purge                      restated from 20270410220200 (its newest body) with ONE change: when draft transcript lines expire, only the notes made from the transcript
--                                                          (kind 'procedure') go. A summary note was made from a published summary or the recorder's reviewed draft summary; it outlives the draft it was saved from by design (the draft summary row
--                                                          expires, the shared note is the reader's own save), and a leftover draft line of a redo does not touch it.
-- A note saved from a summary before this change has no source and is not guessed at: a hand-linked note looks the same. Signatures, owners, search paths and grants are as they were. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.source_notes_drop(p_org_id uuid, p_meeting_id uuid, p_kind text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_n integer;
BEGIN
  -- migration-lint: cross-module the notes made from a meeting's text go when that text goes (#6036); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.note n WHERE n.org_id = p_org_id AND n.source_meeting_id = p_meeting_id AND n.source_kind = p_kind;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.source_notes_drop(uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.source_notes_drop(uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_draft_purge(p_org_id uuid, p_meeting_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_n integer := 0;
  v_k integer;
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_meetings.action_item
  WHERE org_id = p_org_id AND meeting_id = p_meeting_id AND stage = 'draft' AND created_at < pg_catalog.now() - interval '30 days';
  GET DIAGNOSTICS v_k = ROW_COUNT;
  v_n := v_n + v_k;
  DELETE FROM ludy_meetings.meeting_result
  WHERE org_id = p_org_id AND meeting_id = p_meeting_id AND stage = 'draft' AND created_at < pg_catalog.now() - interval '30 days';
  GET DIAGNOSTICS v_k = ROW_COUNT;
  v_n := v_n + v_k;
  DELETE FROM ludy_meetings.transcript_segment
  WHERE org_id = p_org_id AND meeting_id = p_meeting_id AND stage = 'draft' AND created_at < pg_catalog.now() - interval '30 days';
  GET DIAGNOSTICS v_k = ROW_COUNT;
  v_n := v_n + v_k;
  -- A procedure saved as a note from draft lines that have just expired is text copied from them (#5888): it goes with them. A note saved from a summary (#6036) stays: it is not made from these lines.
  IF v_k > 0 THEN
    PERFORM ludy_meetings.source_notes_drop(p_org_id, p_meeting_id, 'procedure');
  END IF;
  -- The live preview (#3125): the recorder's tainted lines of a recording that never finished.
  DELETE FROM ludy_meetings.live_line
  WHERE org_id = p_org_id AND meeting_id = p_meeting_id AND created_at < pg_catalog.now() - interval '30 days';
  GET DIAGNOSTICS v_k = ROW_COUNT;
  v_n := v_n + v_k;
  -- The draft chapters (#3844): hand-typed or copied from the recorder's own Vy, never published.
  DELETE FROM ludy_meetings.meeting_chapter
  WHERE org_id = p_org_id AND meeting_id = p_meeting_id AND stage = 'draft' AND created_at < pg_catalog.now() - interval '30 days';
  GET DIAGNOSTICS v_k = ROW_COUNT;
  RETURN v_n + v_k;
END;
$$;
REVOKE ALL ON FUNCTION ludy_meetings.meeting_draft_purge(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_draft_purge(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_draft_purge(uuid, uuid) TO ludy_worker;
