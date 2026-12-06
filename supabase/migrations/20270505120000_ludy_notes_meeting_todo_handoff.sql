-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Notes (issue #6750, Wave 14A Slice 1, ADR-0067): personal to-dos derived from meeting action items,
-- and idempotent deduplication for meeting summary notes and personal to-dos.
--   1. Add nullable source_meeting_id and source_action_item_id columns to ludy_notes.todo, with a CHECK
--      requiring source_meeting_id whenever source_action_item_id is set.
--   2. Enforce immutability of source_meeting_id and source_action_item_id after insert (REVOKE UPDATE from
--      ludy_tenant plus a BEFORE UPDATE trigger rejecting any change).
--   3. Add partial indexes: todo_source_meeting_idx for cascading meeting erasure, todo_source_action_item_uq
--      for idempotent personal to-do creation per (org_id, owner_user_id, source_action_item_id), and
--      note_author_meeting_summary_uq for idempotent summary note creation per (org_id, author_user_id, source_meeting_id).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.todo
  ADD COLUMN IF NOT EXISTS source_meeting_id uuid,
  ADD COLUMN IF NOT EXISTS source_action_item_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_notes'
       AND t.relname = 'todo'
       AND c.conname = 'todo_source_action_item_needs_meeting'
  ) THEN
    ALTER TABLE ludy_notes.todo
      ADD CONSTRAINT todo_source_action_item_needs_meeting
      CHECK (source_action_item_id IS NULL OR source_meeting_id IS NOT NULL);
  END IF;
END $$;

REVOKE UPDATE (source_meeting_id, source_action_item_id) ON ludy_notes.todo FROM ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_notes.todo_source_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.source_meeting_id IS DISTINCT FROM OLD.source_meeting_id
     OR NEW.source_action_item_id IS DISTINCT FROM OLD.source_action_item_id THEN
    RAISE EXCEPTION 'TODO_SOURCE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.todo_source_immutable() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_source_immutable() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_todo_source_immutable ON ludy_notes.todo;
CREATE TRIGGER a_todo_source_immutable
  BEFORE UPDATE OF source_meeting_id, source_action_item_id ON ludy_notes.todo
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.todo_source_immutable();

CREATE INDEX IF NOT EXISTS todo_source_meeting_idx
  ON ludy_notes.todo (org_id, source_meeting_id)
  WHERE source_meeting_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS todo_source_action_item_uq
  ON ludy_notes.todo (org_id, owner_user_id, source_action_item_id)
  WHERE source_action_item_id IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS note_author_meeting_summary_uq
  ON ludy_notes.note (org_id, author_user_id, source_meeting_id, source_kind)
  WHERE source_meeting_id IS NOT NULL AND source_kind = 'summary' AND deleted_at IS NULL;
