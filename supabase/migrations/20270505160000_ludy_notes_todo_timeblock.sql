-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 14A Slice 2 (#6751, ADR-0067): adds duration_minutes and calendar_event_id to ludy_notes.todo,
-- updates column grants and RESTRICTIVE RLS policies to verify linked calendar_event ownership/kind,
-- and installs a BEFORE DELETE cleanup trigger to cancel active kind='todo' calendar blocks on hard delete.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_notes.todo ADD COLUMN IF NOT EXISTS duration_minutes integer;
ALTER TABLE ludy_notes.todo ADD COLUMN IF NOT EXISTS calendar_event_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'todo_duration_minutes_chk' AND conrelid = 'ludy_notes.todo'::regclass
  ) THEN
    ALTER TABLE ludy_notes.todo ADD CONSTRAINT todo_duration_minutes_chk
      CHECK (duration_minutes IS NULL OR (duration_minutes BETWEEN 15 AND 480));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS todo_calendar_event_idx
  ON ludy_notes.todo (org_id, calendar_event_id)
  WHERE calendar_event_id IS NOT NULL;

GRANT UPDATE (duration_minutes, calendar_event_id) ON ludy_notes.todo TO ludy_tenant;

DROP POLICY IF EXISTS todo_insert ON ludy_notes.todo;
-- migration-lint: cross-module verifies linked ludy_kernel.task and ludy_kernel.calendar_event ownership and kind (#6751).
CREATE POLICY todo_insert ON ludy_notes.todo AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    owner_user_id = (SELECT ludy_kernel.ctx_user_id())
    AND (source_note_id IS NULL OR EXISTS (SELECT 1 FROM ludy_notes.note n WHERE n.org_id = todo.org_id AND n.id = todo.source_note_id))
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM ludy_kernel.task k WHERE k.org_id = todo.org_id AND k.id = todo.task_id))
    AND (list_id IS NULL OR EXISTS (SELECT 1 FROM ludy_notes.todo_list l WHERE l.org_id = todo.org_id AND l.id = todo.list_id))
    AND (
      calendar_event_id IS NULL
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_event e
        WHERE e.org_id = todo.org_id
          AND e.id = todo.calendar_event_id
          AND e.user_id = todo.owner_user_id
          AND e.kind = 'todo'
      )
    )
  );

DROP POLICY IF EXISTS todo_update ON ludy_notes.todo;
-- migration-lint: cross-module verifies linked ludy_kernel.task and ludy_kernel.calendar_event ownership and kind (#6751).
CREATE POLICY todo_update ON ludy_notes.todo AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
  WITH CHECK (
    owner_user_id = (SELECT ludy_kernel.ctx_user_id())
    AND (task_id IS NULL OR EXISTS (SELECT 1 FROM ludy_kernel.task k WHERE k.org_id = todo.org_id AND k.id = todo.task_id))
    AND (list_id IS NULL OR EXISTS (SELECT 1 FROM ludy_notes.todo_list l WHERE l.org_id = todo.org_id AND l.id = todo.list_id))
    AND (
      calendar_event_id IS NULL
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_event e
        WHERE e.org_id = todo.org_id
          AND e.id = todo.calendar_event_id
          AND e.user_id = todo.owner_user_id
          AND e.kind = 'todo'
      )
    )
  );

-- Cancels active kind='todo' calendar blocks when a personal to-do is hard-deleted (trash_empty, member_items_purge, meeting erasure).
-- migration-lint: cross-module cancels active kind='todo' ludy_kernel.calendar_event rows when a personal to-do is hard-deleted (#6751).
CREATE OR REPLACE FUNCTION ludy_notes.todo_calendar_event_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_catalog.current_setting('ludy.org_purge', true) = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  IF OLD.calendar_event_id IS NOT NULL THEN
    UPDATE ludy_kernel.calendar_event e
       SET status = 'cancelled',
           cancelled_by = OLD.owner_user_id,
           cancelled_at = pg_catalog.now()
     WHERE e.org_id = OLD.org_id
       AND e.id = OLD.calendar_event_id
       AND e.user_id = OLD.owner_user_id
       AND e.kind = 'todo'
       AND e.status = 'active';
  END IF;
  RETURN OLD;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.todo_calendar_event_cleanup() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_calendar_event_cleanup() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_todo_calendar_event_cleanup ON ludy_notes.todo;
CREATE TRIGGER a_todo_calendar_event_cleanup
  BEFORE DELETE ON ludy_notes.todo
  FOR EACH ROW EXECUTE FUNCTION ludy_notes.todo_calendar_event_cleanup();
