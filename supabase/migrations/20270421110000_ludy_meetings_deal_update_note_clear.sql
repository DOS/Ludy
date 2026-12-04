-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #6245, extending #6037 step 2): the deal-update note kept as a task's description (ludy_kernel.task.description, written by crm.deal.meeting_update.apply via kernel.task.create_from_source) goes with the meeting. Idempotent; applied files stay untouched.
--
-- Restates ludy_meetings.meeting_copies_clear(uuid) from 20270420060000_ludy_meetings_copies_clear.sql, adding the unedited deal-update task clear:
--   - source_ref.type = 'meetings.meeting' and source_ref.id = p_meeting::text, org-scoped;
--   - marked with source_ref.noteFromSource = true (set by kernel.task.create_from_source when given a non-empty description, and stripped by kernel.task.update when a person edits the description), OR a pre-#6245 unedited deal-update task (no noteFromSource key, revision = 1, assignee_position_id IS NULL, parent_task_id IS NULL, not in ludy_projects.project_task or ludy_projects.project_triage_item.accepted_task_id);
--   - sets description = NULL and removes noteFromSource from source_ref; tasks made from accepted action items, accepted triage items ("type A"), human-edited descriptions, and other meetings or orgs stay untouched.
-- ludy_meetings.meeting_discard_transcribe() already calls ludy_meetings.meeting_copies_clear(OLD.id) (skipping org_purge) from 20270420060000, so delete, owner delete, text retention shred and archive shred replay reach it without restating the trigger.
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
  v_tasks integer;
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

  -- migration-lint: cross-module clear the deal-update note kept as a task description when its meeting is deleted, redacted, or text-shredded (#6245, #6037); the kernel schema has no hook of its own for a meeting
  UPDATE ludy_kernel.task t
     SET description = NULL,
         source_ref = t.source_ref - 'noteFromSource'
   WHERE t.org_id = v_org
     AND pg_catalog.jsonb_typeof(t.source_ref) = 'object'
     AND t.source_ref ->> 'type' = 'meetings.meeting'
     AND t.source_ref ->> 'id' = p_meeting::text
     AND t.description IS NOT NULL
     AND (
       (t.source_ref -> 'noteFromSource') = 'true'::jsonb
       OR (
         NOT (t.source_ref ? 'noteFromSource')
         AND t.revision = 1
         AND t.assignee_position_id IS NULL
         AND t.parent_task_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM ludy_projects.project_task pt
            WHERE pt.org_id = t.org_id AND pt.task_id = t.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM ludy_projects.project_triage_item ti
            WHERE ti.org_id = t.org_id AND ti.accepted_task_id = t.id
         )
       )
     );
  GET DIAGNOSTICS v_tasks = ROW_COUNT;

  RETURN v_signals + v_items + v_tasks;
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

-- The backfill: deal-update notes kept on tasks whose meeting no longer exists (including pre-#6245 unedited deal-update tasks without noteFromSource). Each statement joins on the org of the row, so no org's meeting is taken for another's; a repeat changes nothing.
-- migration-lint: cross-module backfill of #6245 for deal-update task descriptions whose meetings were deleted before this step
UPDATE ludy_kernel.task t
   SET description = NULL,
       source_ref = t.source_ref - 'noteFromSource'
 WHERE pg_catalog.jsonb_typeof(t.source_ref) = 'object'
   AND t.source_ref ->> 'type' = 'meetings.meeting'
   AND t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
   AND t.description IS NOT NULL
   AND (
     (t.source_ref -> 'noteFromSource') = 'true'::jsonb
     OR (
       NOT (t.source_ref ? 'noteFromSource')
       AND t.revision = 1
       AND t.assignee_position_id IS NULL
       AND t.parent_task_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_projects.project_task pt
          WHERE pt.org_id = t.org_id AND pt.task_id = t.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM ludy_projects.project_triage_item ti
          WHERE ti.org_id = t.org_id AND ti.accepted_task_id = t.id
       )
     )
   )
   AND NOT EXISTS (
     SELECT 1 FROM ludy_meetings.meeting m
      WHERE m.org_id = t.org_id
        AND m.id = CASE
          WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN (t.source_ref ->> 'id')::uuid
        END
   );
