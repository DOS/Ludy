-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #7590, from the outcome audit of plan rows L42 to L46): the deal-update note kept on a task goes with its meeting whatever the case of the meeting id it was made with.
-- kernel.task.create_from_source stores the source id exactly as the caller sent it, and the contract's id type accepts upper-case hex, so a client that sent an upper-case meeting id left a task with source_ref.id in upper case;
-- ludy_meetings.meeting_copies_clear(uuid) compared that text with the meeting's id in lower case, so the note stayed in ludy_kernel.task.description after the meeting was deleted, redacted or text-shredded.
-- Restates the definer from 20270511030000_ludy_meetings_portal_update_clear.sql with one change: the task's source id is compared in lower case (the signal and triage rows have uuid columns, which Postgres normalises, and are
-- unchanged). Then a one-time backfill of the upper-case rows whose meeting no longer exists, the same rules as the #6245 backfill of 20270421110000_ludy_meetings_deal_update_note_clear.sql, each row joined to its own org;
-- a repeat changes nothing. Idempotent; applied files stay untouched.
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
  v_portal integer;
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
     AND pg_catalog.lower(t.source_ref ->> 'id') = p_meeting::text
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

  -- migration-lint: cross-module a client-portal update still in draft that was made from this meeting (source_meeting_id, #7196) loses its text with the meeting; the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.portal_update u
     SET title = '[đã xóa]', body_md = '[đã xóa]', updated_at = pg_catalog.now()
   WHERE u.org_id = v_org AND u.source_meeting_id = p_meeting AND u.status = 'draft'
     AND (u.title <> '[đã xóa]' OR u.body_md <> '[đã xóa]');
  GET DIAGNOSTICS v_portal = ROW_COUNT;

  RETURN v_signals + v_items + v_tasks + v_portal;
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

-- The backfill: deal-update notes on tasks whose source id is in upper case and whose meeting no longer exists (marked, or pre-#6245 unedited and unassigned, not in a project and not from a triage item). Rows with a lower-case id were
-- covered by 20270421110000; a meeting that is still there keeps its note.
-- migration-lint: cross-module backfill of #7590 for deal-update task descriptions whose meetings were deleted before this step and whose source id was written in upper case
UPDATE ludy_kernel.task t
   SET description = NULL,
       source_ref = t.source_ref - 'noteFromSource'
 WHERE pg_catalog.jsonb_typeof(t.source_ref) = 'object'
   AND t.source_ref ->> 'type' = 'meetings.meeting'
   AND t.source_ref ->> 'id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
   AND t.source_ref ->> 'id' <> pg_catalog.lower(t.source_ref ->> 'id')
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
          WHEN t.source_ref ->> 'id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
        END
   );

-- The same notes whose meeting is still there but was redacted (meetings.transcript.redact) or had its drafts shredded (meetings.retention.shred, kind draft, applied) before this step: the definer of that time compared the id in lower
-- case and missed them, so they still hold the text of the meeting as it was. Cleared when the org's own audit log has such a row for that meeting dated after the task was made (a redaction or shred before the task was made
-- could not have left this text in it). The audit rows are read in the org of the task; the cast is CASE-guarded; a repeat changes nothing (the note is gone, or the task is no longer an upper-case-id deal-update note).
-- migration-lint: cross-module backfill of #7590 for deal-update task descriptions whose meetings were redacted or draft-shredded before this step and whose source id was written in upper case
UPDATE ludy_kernel.task t
   SET description = NULL,
       source_ref = t.source_ref - 'noteFromSource'
 WHERE pg_catalog.jsonb_typeof(t.source_ref) = 'object'
   AND t.source_ref ->> 'type' = 'meetings.meeting'
   AND t.source_ref ->> 'id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
   AND t.source_ref ->> 'id' <> pg_catalog.lower(t.source_ref ->> 'id')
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
   AND EXISTS (
     SELECT 1 FROM ludy_kernel.audit_event a
      WHERE a.org_id = t.org_id
        AND a.outcome = 'ok'
        AND a.occurred_at > t.created_at
        AND a.target_id = CASE
          WHEN t.source_ref ->> 'id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          THEN (pg_catalog.lower(t.source_ref ->> 'id'))::uuid
        END
        AND (
          a.command = 'meetings.transcript.redact'
          OR (a.command = 'meetings.retention.shred' AND a.detail ->> 'kind' = 'draft' AND a.detail ->> 'applied' = 'true')
        )
   );
