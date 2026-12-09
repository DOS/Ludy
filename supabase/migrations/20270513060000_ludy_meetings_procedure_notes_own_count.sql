-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #7693): the recorder's redaction deletes the notes and personal to-dos of EVERY member made from the meeting (source_notes_drop(..., 'all'), #6036, #6750) and now tells the recorder how many
-- of them are their OWN, and only that number: a count of the others' would tell the recorder that another member saved a private note (a to-do is read only by its owner, ADR-0067). The count of the others goes to the
-- audit row alone, the rule of the other members' Vy results (#6038). Meetings code may not name the notes schema (plan 5.4, tools/test/module-schemas.test.ts), so the own count is a definer of this module, as
-- the delete is.
--
--   ludy_meetings.procedure_notes_own_count(meeting)   the recorder's own call (the redaction command, before the delete): the number of `ludy_notes.note` rows the caller wrote plus `ludy_notes.todo` rows the caller owns
--                                                      that are made from the meeting, matched by exactly the condition the delete uses (the org and `source_meeting_id` = the meeting, no other: migration 20270505130000,
--                                                      source_notes_drop 'all'), narrowed to the caller's own rows. Refused unless the context is the meeting's recorder, as procedure_notes_erase is. No text is read.
-- Signature, owner and search path as the neighbours; callable by the tenant role only, as procedure_notes_erase. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.procedure_notes_own_count(p_meeting_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_notes integer;
  v_todos integer;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR p_meeting_id IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting_id) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- migration-lint: cross-module the recorder's own notes made from a meeting's text are counted by the condition the redaction deletes them by (#7693); the notes schema has no hook of its own for a meeting
  SELECT pg_catalog.count(*)::integer INTO v_notes FROM ludy_notes.note n WHERE n.org_id = v_org AND n.source_meeting_id = p_meeting_id AND n.author_user_id = v_user;
  -- migration-lint: cross-module the recorder's own personal to-dos made from a meeting are counted by the condition the redaction deletes them by (#7693); the notes schema has no hook of its own for a meeting
  SELECT pg_catalog.count(*)::integer INTO v_todos FROM ludy_notes.todo t WHERE t.org_id = v_org AND t.source_meeting_id = p_meeting_id AND t.owner_user_id = v_user;
  RETURN v_notes + v_todos;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.procedure_notes_own_count(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.procedure_notes_own_count(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.procedure_notes_own_count(uuid) TO ludy_tenant;
