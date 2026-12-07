-- SPDX-License-Identifier: AGPL-3.0-only
-- Meetings side of the overdue sweep of Projects automations, step 2b-sweep of #7090: which action items of published minutes are past their due date and still open. Idempotent; applied files stay untouched.
--   ludy_meetings.automation_overdue_action_items(org, today, limit)  the open action items of published minutes of one org whose due date is before `today` (a date the worker computes in Asia/Ho_Chi_Minh), newest due
--                                                                     date first, at most 200 and at most 14 days late (an older one has had its chance to fire; the run row of a rule makes a second pass a no-op).
--                                                                     Ids and the due date only, never a title or any text. Worker login only (42501 for any other session), search_path pinned, no grant to the app or tenant logins.
--   ludy_meetings.automation_overdue_orgs(today, after, limit)        the active orgs that have at least one such item (the same predicate, written out so it can be planned), after a cursor, so the sweep pages through orgs without a list of its own.
-- "Open" and "due" are the words of the morning briefing (morning_briefing_task_flags): an item with no task is open; one with a task is open while the task is not done or cancelled; the due date is the task's
-- (a day in Asia/Ho_Chi_Minh) when there is a task and the item's parsed date otherwise. An item of an erased meeting (text retention passed) is never listed.
-- Which rules such an item starts, and whether the rule's owner may read the meeting, is not asked here: ludy_projects.automation_meeting_rules answers that, per meeting, as the owner.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.automation_overdue_action_items(p_org uuid, p_today date, p_limit integer DEFAULT 200)
RETURNS TABLE (meeting_id uuid, action_item_id uuid, due_on date)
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
  IF p_org IS NULL OR p_today IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT d.meeting_id, d.item_id, d.due
      FROM (
        SELECT i.meeting_id AS meeting_id,
               i.id AS item_id,
               COALESCE((t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, i.when_parsed) AS due
          FROM ludy_kernel.tenant tn
          JOIN ludy_meetings.action_item i
            ON i.org_id = tn.org_id
          JOIN ludy_meetings.meeting mt
            ON mt.org_id = i.org_id
           AND mt.id = i.meeting_id
           AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
          LEFT JOIN ludy_kernel.task t
            ON t.org_id = i.org_id
           AND t.id = i.task_id
         WHERE tn.org_id = p_org
           AND tn.status = 'active'
           AND i.stage = 'published'
           AND EXISTS (
             SELECT 1 FROM ludy_meetings.meeting_result r
              WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.stage = 'published'
           )
           AND (t.id IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
      ) d
     WHERE d.due IS NOT NULL
       AND d.due < p_today
       AND d.due >= p_today - 14
     ORDER BY d.due DESC, d.item_id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 200));
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) TO ludy_worker;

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
