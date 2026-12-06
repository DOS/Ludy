-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6750, Wave 14A Slice 1, ADR-0067): extend meeting erasure paths so personal to-dos
-- derived from a meeting's action items (ludy_notes.todo.source_meeting_id) go with the meeting on delete,
-- owner delete, text retention shred, archive replay shred, recorder redaction, and PDPL personal_erase.
-- Draft transcript expiry (meeting_draft_purge calling source_notes_drop(..., 'procedure')) keeps summary
-- notes and personal to-dos intact, matching #6036.
-- Signatures, owners, search paths, and grants stay unchanged. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.source_notes_drop(p_org_id uuid, p_meeting_id uuid, p_kind text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_n integer := 0;
  v_k integer := 0;
BEGIN
  IF p_kind IS NULL OR p_kind = 'all' THEN
    -- migration-lint: cross-module notes made from a meeting go when the meeting is erased or redacted (#5888, #6036, #6750); the notes schema has no hook of its own for a meeting
    DELETE FROM ludy_notes.note n WHERE n.org_id = p_org_id AND n.source_meeting_id = p_meeting_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    -- migration-lint: cross-module personal to-dos derived from a meeting go when the meeting is erased or redacted (#6750); the notes schema has no hook of its own for a meeting
    DELETE FROM ludy_notes.todo t WHERE t.org_id = p_org_id AND t.source_meeting_id = p_meeting_id;
    GET DIAGNOSTICS v_k = ROW_COUNT;
    RETURN v_n + v_k;
  ELSIF p_kind = 'todo' THEN
    -- migration-lint: cross-module personal to-dos derived from a meeting go when the meeting is erased or redacted (#6750); the notes schema has no hook of its own for a meeting
    DELETE FROM ludy_notes.todo t WHERE t.org_id = p_org_id AND t.source_meeting_id = p_meeting_id;
    GET DIAGNOSTICS v_k = ROW_COUNT;
    RETURN v_k;
  END IF;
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

CREATE OR REPLACE FUNCTION ludy_meetings.procedure_notes_drop(p_org_id uuid, p_meeting_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  RETURN ludy_meetings.source_notes_drop(p_org_id, p_meeting_id, 'all');
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.procedure_notes_drop(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.procedure_notes_drop(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;

-- Restated from 20270420060000_ludy_meetings_copies_clear.sql with the addition of deleting derived ludy_notes.todo rows (#6750).
CREATE OR REPLACE FUNCTION ludy_meetings.meeting_discard_transcribe() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- The notes made from this meeting's transcript or summary (#5888, #6036) and personal to-dos derived from its action items (#6750) go with it first.
  -- migration-lint: cross-module the meeting's delete removes the notes made from its transcript or summary (#5888, #6036); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.note n WHERE n.org_id = OLD.org_id AND n.source_meeting_id = OLD.id;
  -- migration-lint: cross-module the meeting's delete removes personal to-dos derived from its action items (#6750); the notes schema has no hook of its own for a meeting
  DELETE FROM ludy_notes.todo t WHERE t.org_id = OLD.org_id AND t.source_meeting_id = OLD.id;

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
