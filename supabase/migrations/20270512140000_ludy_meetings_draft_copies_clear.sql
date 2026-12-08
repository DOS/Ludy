-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #7594, plan row L42): the draft retention shred blanks only the copies that can have been made from a draft. Idempotent; applied files stay untouched.
--
-- meetings.retention.shred kind 'draft' deleted the expired draft lines and then called ludy_meetings.meeting_copies_clear(uuid), which blanks every copy of the meeting. A copy exists to remove meeting text the meeting no
-- longer holds, and expiring draft lines removes nothing a copy of published minutes was made from. Each copy source was read: the deal-update note (meetings.deal_update.facts reads stage 'published' only) and the client-portal
-- update draft (meetings.portal_update.facts reads stage 'published' only) are made from published minutes, so a draft shred leaves them. The roadmap signal quote and the triage item text are made from formatMeetingTaskSource,
-- which reads the draft summary, decisions and action items before the published ones, so a draft shred still clears those two. This restates their two statements from
-- 20270511030000_ludy_meetings_portal_update_clear.sql in a worker-only definer for the draft shred (it still runs when the purge deleted only a live line or a chapter, and then also clears a signal or an item made from
-- published minutes, which no source link tells apart); ludy_meetings.meeting_copies_clear(uuid) is unchanged and still serves a delete, a redaction, the text shred and the replay.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_draft_copies_clear(p_meeting uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_signals integer;
  v_items integer;
BEGIN
  -- The retention job's own context: the worker login, a system actor, an org and a meeting named.
  IF v_org IS NULL OR p_meeting IS NULL
     OR (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  -- migration-lint: cross-module the quote copied from a meeting's draft into a roadmap signal goes with the draft (#6037, #7594); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.roadmap_signal s
     SET quote_excerpt = NULL, updated_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.source_type = 'meetings.meeting' AND s.source_id = p_meeting AND s.quote_excerpt IS NOT NULL;
  GET DIAGNOSTICS v_signals = ROW_COUNT;

  -- migration-lint: cross-module the title and description copied from a meeting's draft into a triage item go with the draft (#6037, #7594); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.project_triage_item t
     SET title = '[đã xóa]', description = NULL, updated_at = pg_catalog.now()
   WHERE t.org_id = v_org AND t.source_type = 'meetings.meeting' AND t.source_id = p_meeting AND (t.title <> '[đã xóa]' OR t.description IS NOT NULL);
  GET DIAGNOSTICS v_items = ROW_COUNT;

  RETURN v_signals + v_items;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_draft_copies_clear(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user AND rolname <> 'ludy_worker' LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_draft_copies_clear(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_draft_copies_clear(uuid) TO ludy_worker;
