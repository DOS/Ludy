-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 14A Slice 4 (#6753, ADR-0067): adds opt-in two-way write-back flags on ludy_kernel.calendar_connection
-- (write_back_todos and todo_write_back_titles, both defaulting to false) and a narrow ludy_worker-only
-- SECURITY DEFINER lookup ludy_notes.todo_writeback_titles for opted-in personal to-do titles.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.calendar_connection
  ADD COLUMN IF NOT EXISTS write_back_todos boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_kernel.calendar_connection
  ADD COLUMN IF NOT EXISTS todo_write_back_titles boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'calendar_connection_todo_titles_chk'
      AND conrelid = 'ludy_kernel.calendar_connection'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.calendar_connection
      ADD CONSTRAINT calendar_connection_todo_titles_chk
      CHECK (NOT todo_write_back_titles OR write_back_todos);
  END IF;
END $$;

GRANT UPDATE (write_back_todos, todo_write_back_titles) ON ludy_kernel.calendar_connection TO ludy_tenant;

-- Narrow worker-only definer returning real personal to-do titles solely for an active, enabled editor member's
-- connection that explicitly opted into both write_back_todos and todo_write_back_titles while Notes is on.
-- migration-lint: cross-module narrow ludy_worker-only definer in ludy_notes for calendar write-back (#6753).
CREATE OR REPLACE FUNCTION ludy_notes.todo_writeback_titles(
  p_org_id uuid,
  p_connection_id uuid,
  p_event_ids uuid[]
)
RETURNS TABLE (event_id uuid, title text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'NOTES_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NOTES_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'notes') THEN
    RETURN;
  END IF;
  IF p_connection_id IS NULL OR p_event_ids IS NULL OR pg_catalog.cardinality(p_event_ids) = 0 THEN
    RETURN;
  END IF;

  SELECT c.user_id
    INTO v_user
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = c.org_id
     AND m.user_id = c.user_id
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
   WHERE c.org_id = v_org
     AND c.id = p_connection_id
     AND c.status = 'active'
     AND c.write_back_todos = true
     AND c.todo_write_back_titles = true
     AND m.role IN ('owner', 'admin', 'member')
     AND u.disabled_at IS NULL;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT t.calendar_event_id AS event_id, t.title
    FROM ludy_notes.todo t
    JOIN ludy_kernel.calendar_event e
      ON e.org_id = t.org_id
     AND e.id = t.calendar_event_id
   WHERE t.org_id = v_org
     AND t.owner_user_id = v_user
     AND t.calendar_event_id = ANY(p_event_ids)
     AND t.deleted_at IS NULL
     AND t.status = 'open'
     AND e.user_id = v_user
     AND e.kind = 'todo'
     AND e.status = 'active';
END $$;

-- migration-lint: cross-module revokes ludy_notes.todo_writeback_titles from PUBLIC (#6753).
REVOKE ALL ON FUNCTION ludy_notes.todo_writeback_titles(uuid, uuid, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%' OR rolname IN ('anon', 'authenticated', 'service_role'))
       AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module revokes ludy_notes.todo_writeback_titles from non-worker roles (#6753).
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_writeback_titles(uuid, uuid, uuid[]) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module grants ludy_notes.todo_writeback_titles exclusively to ludy_worker (#6753).
GRANT EXECUTE ON FUNCTION ludy_notes.todo_writeback_titles(uuid, uuid, uuid[]) TO ludy_worker;
