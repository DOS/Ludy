-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects side of Projects automations, step 2a of #7090 (the Meetings reader check is in 20270510060200): which rules a meeting event may start. Idempotent; applied files stay untouched.
--   ludy_projects.automation_meeting_rules(org, trigger, meeting) the enabled rules of that meeting trigger in open projects of the org whose owner (the member who made the rule) passes
--                                                                ludy_meetings.automation_meeting_reader and can see the project (an org project, or one they own or belong to). A rule with no
--                                                                owner (the member was removed) never matches. Ids only, at most 200 rows. Worker login only (42501 otherwise), search_path pinned, no grant to the app or tenant logins.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #7090: the worker lists the enabled meeting-trigger rules whose owner may read the meeting, joining the rule table to the meetings reader check, ids only
CREATE OR REPLACE FUNCTION ludy_projects.automation_meeting_rules(p_org uuid, p_trigger text, p_meeting uuid)
RETURNS TABLE (project_id uuid, rule_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'PROJECTS_AUTOMATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org IS NULL OR p_meeting IS NULL OR p_trigger IS NULL OR p_trigger NOT IN ('meeting.minutes_published', 'meeting.action_item_overdue') THEN
    RETURN;
  END IF;
  -- The Projects app switched off for the org: nothing is listed, so no rule starts.
  IF NOT ludy_kernel.org_app_on(p_org, 'projects') THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT r.project_id, r.id
      FROM ludy_projects.project_automation_rule r
      JOIN ludy_projects.project p
        ON p.org_id = r.org_id AND p.id = r.project_id
     WHERE r.org_id = p_org
       AND r.enabled IS TRUE
       AND r.trigger_event = p_trigger
       AND r.created_by IS NOT NULL
       AND p.is_template IS NOT TRUE
       AND p.status <> 'archived'
       AND (
         p.visibility = 'org'
         OR p.owner_user_id = r.created_by
         OR EXISTS (
           SELECT 1 FROM ludy_projects.project_member pm
            WHERE pm.org_id = p.org_id AND pm.project_id = p.id AND pm.user_id = r.created_by
         )
       )
       AND ludy_meetings.automation_meeting_reader(r.org_id, p_meeting, r.created_by)
     ORDER BY r.project_id, r.position, r.created_at, r.id
     LIMIT 200;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.automation_meeting_rules(uuid, text, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.automation_meeting_rules(uuid, text, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.automation_meeting_rules(uuid, text, uuid) TO ludy_worker;
