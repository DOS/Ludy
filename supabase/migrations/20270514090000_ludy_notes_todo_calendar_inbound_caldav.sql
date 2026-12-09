-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 15H Slice 3 (#7763, Refs #7760, ADR-0037, ADR-0067): extends ludy_notes.todo_calendar_inbound_reconcile
-- to accept active CalDAV connections with write_back_todos = true and caldav.write scope (reconciled via
-- XML-free single-resource GET ludy-<externalId>.ics without reading non-Ludy private events).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- Narrow worker-only definer reconciling externally rescheduled or deleted Ludy-owned kind='todo'
-- events back to ludy_notes.todo and ludy_kernel.calendar_event (keeping title = NULL per ADR-0037).
-- Strictly gated on ludy_worker login, system context, Notes app enabled, active editor member,
-- an active written calendar_event_link for the event, and:
--   - Google/Microsoft: write_back_todos = true, read_events = true, and matching write/read scopes;
--   - CalDAV: write_back_todos = true and caldav.write scope (single-resource Ludy-owned .ics only).
CREATE OR REPLACE FUNCTION ludy_notes.todo_calendar_inbound_reconcile(
  p_org_id uuid,
  p_connection_id uuid,
  p_event_id uuid,
  p_action text,
  p_starts_at timestamptz DEFAULT NULL,
  p_duration_minutes integer DEFAULT NULL,
  p_now timestamptz DEFAULT pg_catalog.now()
)
RETURNS TABLE (
  reconciled boolean,
  todo_id uuid,
  revision integer,
  due_on text,
  starts_at timestamptz,
  ends_at timestamptz,
  duration_minutes integer,
  write_back_title text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := coalesce(p_now, pg_catalog.now());
  v_user uuid;
  v_titles boolean := false;
  v_todo record;
  v_event record;
  v_duration integer;
  v_ends_at timestamptz;
  v_due_on date;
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
  IF p_connection_id IS NULL OR p_event_id IS NULL OR p_action IS NULL OR p_action NOT IN ('reschedule', 'untimeblock') THEN
    RETURN;
  END IF;

  SELECT c.user_id, c.todo_write_back_titles
    INTO v_user, v_titles
    FROM ludy_kernel.calendar_connection c
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = c.org_id
     AND m.user_id = c.user_id
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
   WHERE c.org_id = v_org
     AND c.id = p_connection_id
     AND c.status = 'active'
     AND c.provider IN ('google', 'microsoft', 'caldav')
     AND c.write_back_todos = true
     AND (
       (c.provider = 'google'
         AND c.read_events = true
         AND c.scopes @> ARRAY['https://www.googleapis.com/auth/calendar.events.owned', 'https://www.googleapis.com/auth/calendar.events.owned.readonly']::text[])
       OR
       (c.provider = 'microsoft'
         AND c.read_events = true
         AND c.scopes @> ARRAY['Calendars.ReadWrite', 'Calendars.ReadBasic']::text[])
       OR
       (c.provider = 'caldav'
         AND c.scopes @> ARRAY['caldav.write']::text[])
     )
     AND m.role IN ('owner', 'admin', 'member')
     AND u.disabled_at IS NULL;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  -- Verify the event is actively linked as written on this connection for this member.
  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.calendar_event_link l
     WHERE l.org_id = v_org
       AND l.connection_id = p_connection_id
       AND l.event_id = p_event_id
       AND l.user_id = v_user
       AND l.state = 'written'
       AND l.synced_hash <> 'deleted'
  ) THEN
    RETURN;
  END IF;

  -- Lock DAG: ludy_notes.todo FOR UPDATE -> ludy_kernel.calendar_event FOR UPDATE.
  SELECT t.id, t.title, t.time_zone, t.revision, t.due_on, t.due_at, t.duration_minutes
    INTO v_todo
    FROM ludy_notes.todo t
   WHERE t.org_id = v_org
     AND t.owner_user_id = v_user
     AND t.calendar_event_id = p_event_id
     AND t.status = 'open'
     AND t.deleted_at IS NULL
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT e.id, e.starts_at, e.ends_at
    INTO v_event
    FROM ludy_kernel.calendar_event e
   WHERE e.org_id = v_org
     AND e.id = p_event_id
     AND e.user_id = v_user
     AND e.kind = 'todo'
     AND e.status = 'active'
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF p_action = 'reschedule' THEN
    IF p_starts_at IS NULL OR p_duration_minutes IS NULL THEN
      RETURN;
    END IF;
    v_duration := LEAST(480, GREATEST(15, p_duration_minutes));
    v_ends_at := p_starts_at + pg_catalog.make_interval(mins => v_duration);
    v_due_on := (p_starts_at AT TIME ZONE v_todo.time_zone)::date;

    IF v_event.starts_at = p_starts_at
       AND v_event.ends_at = v_ends_at
       AND v_todo.due_at = p_starts_at
       AND v_todo.duration_minutes = v_duration
       AND v_todo.due_on = v_due_on THEN
      RETURN QUERY
      SELECT
        false,
        v_todo.id,
        v_todo.revision::integer,
        pg_catalog.to_char(v_todo.due_on, 'YYYY-MM-DD'),
        v_event.starts_at,
        v_event.ends_at,
        v_todo.duration_minutes::integer,
        CASE WHEN v_titles THEN v_todo.title ELSE NULL END;
      RETURN;
    END IF;

    UPDATE ludy_kernel.calendar_event
       SET starts_at = p_starts_at,
           ends_at = v_ends_at,
           title = NULL
     WHERE org_id = v_org
       AND id = v_event.id;

    UPDATE ludy_notes.todo
       SET due_on = v_due_on,
           due_at = p_starts_at,
           duration_minutes = v_duration,
           revision = v_todo.revision + 1,
           updated_at = v_now
     WHERE org_id = v_org
       AND id = v_todo.id;

    RETURN QUERY
    SELECT
      true,
      v_todo.id,
      (v_todo.revision + 1)::integer,
      pg_catalog.to_char(v_due_on, 'YYYY-MM-DD'),
      p_starts_at,
      v_ends_at,
      v_duration::integer,
      CASE WHEN v_titles THEN v_todo.title ELSE NULL END;
    RETURN;
  END IF;

  -- External delete/cancel: clear timeblock without deleting the personal to-do itself.
  UPDATE ludy_kernel.calendar_event
     SET status = 'cancelled',
         cancelled_by = v_user,
         cancelled_at = v_now,
         title = NULL
   WHERE org_id = v_org
     AND id = v_event.id;

  UPDATE ludy_notes.todo
     SET calendar_event_id = NULL,
         duration_minutes = NULL,
         due_at = NULL,
         revision = v_todo.revision + 1,
         updated_at = v_now
   WHERE org_id = v_org
     AND id = v_todo.id;

  RETURN QUERY
  SELECT
    true,
    v_todo.id,
    (v_todo.revision + 1)::integer,
    pg_catalog.to_char(v_todo.due_on, 'YYYY-MM-DD'),
    NULL::timestamptz,
    NULL::timestamptz,
    NULL::integer,
    NULL::text;
END $$;

REVOKE ALL ON FUNCTION ludy_notes.todo_calendar_inbound_reconcile(uuid, uuid, uuid, text, timestamptz, integer, timestamptz) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_notes.todo_calendar_inbound_reconcile(uuid, uuid, uuid, text, timestamptz, integer, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_notes.todo_calendar_inbound_reconcile(uuid, uuid, uuid, text, timestamptz, integer, timestamptz) TO ludy_worker;
