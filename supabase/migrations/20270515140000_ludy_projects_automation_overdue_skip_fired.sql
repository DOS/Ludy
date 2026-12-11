-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects automation overdue sweep hardening (#7597, item 2 of L44): skip already-fired overdue action items in ludy_meetings.automation_overdue_action_items and ludy_meetings.automation_overdue_orgs via an anti-join against ludy_projects.project_automation_run. Idempotent; applied files (20270510070300, 20270511070000) stay untouched.
-- Why: previously the 15-minute sweep re-dispatched every already-fired late item up to LIMIT 200 and wrote a no-op audit row per pass, and orgs with >200 late items could starve older unfired items.
-- Semantics:
--   * When an org has at least one enabled meeting.action_item_overdue rule (owned, non-template, non-archived), an overdue action item is returned only if some eligible rule whose owner can see the project and read the meeting (ludy_meetings.automation_meeting_reader) has no settled run for (rule_id, actionItemId, dueOn).
--   * A run is settled when status = 'applied', or when status IN ('failed', 'skipped') and the rule has not been edited since (run.updated_at >= r.updated_at). Editing a broken rule (e.g. fixing a deleted column) re-admits the item on the next sweep.
--   * If an org has no enabled overdue rule at all, automation_overdue_action_items still returns its overdue items (preserving direct diagnostic/test reads), while automation_overdue_orgs omits the org as in 20270511070000.
--   * Same worker-only SECURITY DEFINER contract, search_path = pg_catalog, pg_temp, and exact proacl (REVOKE ALL / GRANT EXECUTE TO ludy_worker) as 20270510070300 and 20270511070000.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS project_automation_run_meeting_overdue_idx
  ON ludy_projects.project_automation_run (org_id, rule_id, (detail->>'actionItemId'), (detail->>'dueOn'))
  WHERE trigger_event = 'meeting.action_item_overdue';

-- migration-lint: cross-module #7597: skip already-fired meeting overdue action items by anti-joining ludy_projects.project_automation_rule and project_automation_run against ludy_meetings.action_item, ids and due date only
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
       AND (
         NOT EXISTS (
           SELECT 1
             FROM ludy_projects.project_automation_rule r
             JOIN ludy_projects.project p
               ON p.org_id = r.org_id AND p.id = r.project_id
            WHERE r.org_id = p_org
              AND r.enabled IS TRUE
              AND r.trigger_event = 'meeting.action_item_overdue'
              AND r.created_by IS NOT NULL
              AND p.is_template IS NOT TRUE
              AND p.status <> 'archived'
         )
         OR EXISTS (
           SELECT 1
             FROM ludy_projects.project_automation_rule r
             JOIN ludy_projects.project p
               ON p.org_id = r.org_id AND p.id = r.project_id
            WHERE r.org_id = p_org
              AND r.enabled IS TRUE
              AND r.trigger_event = 'meeting.action_item_overdue'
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
              AND ludy_meetings.automation_meeting_reader(p_org, d.meeting_id, r.created_by)
              AND NOT EXISTS (
                SELECT 1
                  FROM ludy_projects.project_automation_run run
                 WHERE run.org_id = p_org
                   AND run.rule_id = r.id
                   AND run.trigger_event = 'meeting.action_item_overdue'
                   AND run.detail->>'actionItemId' = d.item_id::text
                   AND run.detail->>'dueOn' = d.due::text
                   AND (
                     run.status = 'applied'
                     OR (run.status IN ('failed', 'skipped') AND run.updated_at >= r.updated_at)
                   )
              )
         )
       )
     ORDER BY d.due DESC, d.item_id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 200));
END $$;

-- migration-lint: cross-module #7597: maintain exact proacl on ludy_meetings.automation_overdue_action_items
REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    -- migration-lint: cross-module #7597: revoke execute on ludy_meetings.automation_overdue_action_items from non-owner ludy_* roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #7597: grant execute on ludy_meetings.automation_overdue_action_items to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_meetings.automation_overdue_action_items(uuid, date, integer) TO ludy_worker;

-- migration-lint: cross-module #7597: narrow overdue org list to orgs with at least one unfired eligible overdue action item, ids only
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
       -- Kept aligned with automation_overdue_action_items: only list orgs that have at least one overdue item with an eligible unfired rule.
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
                 AND (
                   p.visibility = 'org'
                   OR p.owner_user_id = r.created_by
                   OR EXISTS (
                     SELECT 1 FROM ludy_projects.project_member pm
                      WHERE pm.org_id = p.org_id AND pm.project_id = p.id AND pm.user_id = r.created_by
                   )
                 )
                 AND ludy_meetings.automation_meeting_reader(tn.org_id, i.meeting_id, r.created_by)
                 AND NOT EXISTS (
                   SELECT 1
                     FROM ludy_projects.project_automation_run run
                    WHERE run.org_id = tn.org_id
                      AND run.rule_id = r.id
                      AND run.trigger_event = 'meeting.action_item_overdue'
                      AND run.detail->>'actionItemId' = i.id::text
                      AND run.detail->>'dueOn' = (COALESCE((t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, i.when_parsed))::text
                      AND (
                        run.status = 'applied'
                        OR (run.status IN ('failed', 'skipped') AND run.updated_at >= r.updated_at)
                      )
                 )
            )
       )
     ORDER BY tn.org_id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
END $$;

-- migration-lint: cross-module #7597: maintain exact proacl on ludy_meetings.automation_overdue_orgs
REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    -- migration-lint: cross-module #7597: revoke execute on ludy_meetings.automation_overdue_orgs from non-owner ludy_* roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #7597: grant execute on ludy_meetings.automation_overdue_orgs to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_meetings.automation_overdue_orgs(date, uuid, integer) TO ludy_worker;
