-- SPDX-License-Identifier: AGPL-3.0-only
-- The overdue sweep lists only orgs it can start something for (#7240, follow-up of #7122 and #7090). Idempotent; applied files stay untouched.
--   ludy_meetings.automation_overdue_orgs(today, after, limit)  restated from 20270510070300 with three more conditions, all narrowings: the Meetings app and the Projects app are on for the org
--                                                               (ludy_kernel.org_app_on), and the org has an enabled `meeting.action_item_overdue` rule that has an owner, in a project that is
--                                                               neither a template nor archived (the rule predicate of ludy_projects.automation_meeting_rules, without the per-meeting owner check, which stays per meeting).
-- Before this, every active org with a late item was listed, and the worker looked up the rules once per meeting of orgs that could never match; nothing leaked and nothing ran, it was only work.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #7240: the worker lists the orgs that have a late action item and an enabled overdue rule, joining the rule table to the late-item predicate, ids only
CREATE OR REPLACE FUNCTION ludy_meetings.automation_overdue_orgs(p_today date, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 50)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_AUTOMATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_today IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT tn.org_id
      FROM ludy_kernel.tenant tn
     WHERE tn.status = 'active'
       AND (p_after IS NULL OR tn.org_id > p_after)
       AND ludy_kernel.org_app_on(tn.org_id, 'meetings')
       AND ludy_kernel.org_app_on(tn.org_id, 'projects')
       -- An org with no enabled overdue rule has nothing for the sweep to start.
       AND EXISTS (
         SELECT 1
           FROM ludy_projects.project_automation_rule r
           JOIN ludy_projects.project p
             ON p.org_id = r.org_id AND p.id = r.project_id
          WHERE r.org_id = tn.org_id
            AND r.enabled IS TRUE
            AND r.trigger_event = 'meeting.action_item_overdue'
            AND r.created_by IS NOT NULL
            AND p.is_template IS NOT TRUE
            AND p.status <> 'archived'
       )
       -- The same predicate as automation_overdue_action_items, written out here so the planner can join it (a plpgsql call per tenant cannot be inlined): keep the two together.
       AND EXISTS (
         SELECT 1
           FROM ludy_meetings.action_item i
           JOIN ludy_meetings.meeting mt
             ON mt.org_id = i.org_id
            AND mt.id = i.meeting_id
            AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
           LEFT JOIN ludy_kernel.task t
             ON t.org_id = i.org_id
            AND t.id = i.task_id
          WHERE i.org_id = tn.org_id
            AND i.stage = 'published'
            AND EXISTS (
              SELECT 1 FROM ludy_meetings.meeting_result r
               WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.stage = 'published'
            )
            AND (t.id IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
            AND COALESCE((t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, i.when_parsed) < p_today
            AND COALESCE((t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, i.when_parsed) >= p_today - 14
       )
     ORDER BY tn.org_id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) TO ludy_worker;
