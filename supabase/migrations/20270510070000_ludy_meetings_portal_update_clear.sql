-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #7196, from the AI integration audit of the meeting outcome pushes): a client-portal update drafted from a meeting goes with the meeting while it is still a draft. Idempotent; applied files stay untouched.
--
-- ludy_projects.portal_update had no key to the meeting its draft was made from, so a delete, a redaction or the text shred of the meeting left the draft where it was, and it could still be published to the customer.
-- source_meeting_id (nullable, no foreign key: the meeting lives in another module and a delete must reach the draft through the definer, not be blocked or cascaded) is set by projects.portal.update.save_draft when the meeting card
-- passes the meeting; a draft made by hand has none and is not touched. Restates ludy_meetings.meeting_copies_clear(uuid) from 20270421110000_ludy_meetings_deal_update_note_clear.sql with one more clear: a draft of this meeting (status
-- 'draft', same org) gets the mark '[đã xóa]' as its title and its body (the checks want both non-empty); the draft row, its link and its author stay. A published update is the team's own statement to its customer and is not touched here (a person
-- deletes it from the portal panel); projects.portal.update.publish refuses a draft that still holds the mark. A person who rewrites the text can publish it: the text is then theirs and the draft is unlinked from the meeting.
-- ludy_meetings.meeting_discard_transcribe() already calls ludy_meetings.meeting_copies_clear(OLD.id) (skipping org_purge), and meetings.transcript.redact and meetings.retention.shred kind draft call it themselves, so every path that
-- deletes, redacts or shreds a meeting reaches this clear without restating the trigger. No backfill: a draft made before this step has no link to its meeting and cannot be told apart.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module the link of a portal update draft to the meeting it was made from (#7196); the meeting card sets it, the Meetings definer below clears by it
ALTER TABLE ludy_projects.portal_update ADD COLUMN IF NOT EXISTS source_meeting_id uuid;

-- migration-lint: cross-module the lookup the Meetings definer below does by meeting (#7196)
CREATE INDEX IF NOT EXISTS portal_update_source_meeting_idx
  ON ludy_projects.portal_update (org_id, source_meeting_id)
  WHERE source_meeting_id IS NOT NULL;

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
