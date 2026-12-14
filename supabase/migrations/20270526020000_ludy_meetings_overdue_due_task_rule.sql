-- SPDX-License-Identifier: AGPL-3.0-only
-- The due date of an open action item follows its task once there is one (#8869, after #8856). Three worker-only functions still read an item's due date as COALESCE(task due, spoken date), so a due date cleared when the
-- item was accepted came back as the date spoken in the meeting: the overdue automation and the weekly notice counted such an item as overdue while the Open actions list (the rule of #8856: the task's own due once a
-- task is readable, the spoken date only when there is none) shows it with no date and not overdue. Restated with that one change, applied migrations stay untouched:
--   * ludy_meetings.automation_overdue_action_items and ludy_meetings.automation_overdue_orgs from 20270515140000_ludy_projects_automation_overdue_skip_fired.sql (the due the item is listed with, the window of 14 days
--     and the "already fired" key of a run, detail->>'dueOn', all read the same expression);
--   * ludy_meetings.weekly_notices_due from 20270513050000_ludy_meetings_weekly_overdue_shown.sql (is_overdue; the task is joined as the reader may read it, so a task the member cannot read keeps the spoken date, as
--     the list does).
-- In the two automation functions the definer reads every task, so an item whose task exists takes the task's due (NULL when it was cleared: not overdue, not listed); an item with no task, or whose task was deleted,
-- keeps the spoken date. Nothing else changes: the windows, the rules, the open-task filter, the caps and the grants (worker-only, exact proacl) are as they were.
SET LOCAL lock_timeout = '2s';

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
               (CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END) AS due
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
            AND (CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END) < p_today
            AND (CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END) >= p_today - 14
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
                      AND run.detail->>'dueOn' = ((CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END))::text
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

CREATE OR REPLACE FUNCTION ludy_meetings.weekly_notices_due(
  p_limit integer,
  p_org_id uuid DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_day date DEFAULT NULL,
  p_now timestamptz DEFAULT NULL
)
RETURNS TABLE (org_id uuid, user_id uuid, day date, meetings integer, decisions integer, open_items integer, overdue integer, cut boolean, english boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH known AS MATERIALIZED (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language
    FROM ludy_meetings.weekly_notice n
    WHERE (p_org_id IS NULL OR n.org_id = p_org_id)
      AND (p_user_id IS NULL OR n.user_id = p_user_id)
      AND n.time_zone IN (SELECT z.name FROM pg_catalog.pg_timezone_names z)
  ),
  local AS (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language, COALESCE(p_now, pg_catalog.now()) AT TIME ZONE n.time_zone AS local_now
    FROM known n
    JOIN ludy_kernel.tenant t ON t.org_id = n.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = n.user_id AND u.disabled_at IS NULL
    WHERE EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = n.org_id AND m.user_id = n.user_id AND m.role IN ('owner', 'admin', 'member')
      )
      AND ludy_kernel.org_app_on(n.org_id, 'meetings')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.notification_mute x
        WHERE x.org_id = n.org_id AND x.user_id = n.user_id AND x.kind = 'meetings.weekly'
      )
  ),
  due AS (
    SELECT l.org_id, l.user_id, l.time_zone, l.language, l.local_now::date AS day
    FROM local l
    WHERE pg_catalog.date_part('isodow', l.local_now) = 1
      AND (pg_catalog.date_part('hour', l.local_now) * 60 + pg_catalog.date_part('minute', l.local_now))::integer >= l.send_minute
      AND (pg_catalog.date_part('hour', l.local_now) * 60 + pg_catalog.date_part('minute', l.local_now))::integer < l.send_minute + 360
      AND (p_day IS NULL OR l.local_now::date = p_day)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.notification x
        WHERE x.org_id = l.org_id AND x.user_id = l.user_id AND x.dedupe_key = 'weekly:' || l.local_now::date::text
      )
  ),
  scoped AS (
    SELECT d.*,
           (m.role IN ('owner', 'admin')
            OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = d.org_id AND a.user_id = d.user_id)
            OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = d.org_id AND a.user_id = d.user_id AND a.legal_entity_id IS NULL)) AS whole_org
    FROM due d
    JOIN ludy_kernel.tenant_member m ON m.org_id = d.org_id AND m.user_id = d.user_id
  ),
  readable AS (
    SELECT s.org_id, s.user_id, s.day, s.language, s.time_zone, s.whole_org, mt.id AS meeting_id, mt.started_at
    FROM scoped s
    JOIN ludy_meetings.meeting mt ON mt.org_id = s.org_id
    -- The window is Vietnam calendar days, as the card's: the start of the Vietnam day six days before the one p_now falls in (the card's "7 days" is that day and the six after it), not a rolling 7 x 24 hours.
    WHERE mt.started_at >= (((COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
      AND (
        mt.recorder_user_id = s.user_id
        OR (mt.visibility = 'org' AND s.whole_org)
        OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.user_id = s.user_id)
      )
  ),
  -- The published items of each readable meeting that are still open, one row each, in the card's own order (transcript second with the unset last, then creation, then id) with the rule the card reads them by, and whether the
  -- item is overdue at the Vietnam day of p_now. The open count and the overdue count below both read these rows, so they cannot count different sets (#7665).
  open_rows AS (
    SELECT q.org_id, q.user_id, q.meeting_id, q.ir, q.is_overdue
    FROM (
      SELECT r.org_id, r.user_id, r.meeting_id,
             pg_catalog.row_number() OVER (PARTITION BY r.org_id, r.user_id, r.meeting_id ORDER BY i.transcript_seconds, i.created_at, i.id) AS ir,
             ((CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END) < (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS is_overdue
      FROM readable r
      JOIN ludy_meetings.action_item i ON i.org_id = r.org_id AND i.meeting_id = r.meeting_id AND i.stage = 'published'
      LEFT JOIN ludy_kernel.task t ON t.org_id = i.org_id AND t.id = i.task_id
      AND (t.legal_entity_id IS NULL OR r.whole_org OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment ra WHERE ra.org_id = t.org_id AND ra.user_id = r.user_id AND ra.legal_entity_id = t.legal_entity_id))
      AND NOT EXISTS (
        SELECT 1 FROM ludy_projects.project_task pt
        JOIN ludy_projects.project pr ON pr.org_id = pt.org_id AND pr.id = pt.project_id
        WHERE pt.org_id = t.org_id AND pt.task_id = t.id AND pr.visibility <> 'org'
          AND pr.owner_user_id IS DISTINCT FROM r.user_id
          AND NOT EXISTS (SELECT 1 FROM ludy_projects.project_member pm WHERE pm.org_id = pr.org_id AND pm.project_id = pr.id AND pm.user_id = r.user_id)
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = t.org_id AND tm.user_id = r.user_id AND tm.role IN ('owner', 'admin'))
      )
      WHERE (t.status IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
    ) q
    WHERE q.ir <= 100
  ),
  -- The open count of each meeting (at most 100, as before): one grouped pass over open_rows, joined to the meetings below, with no scalar subquery that scans the CTE once per meeting.
  open_counts AS (
    SELECT x.org_id, x.user_id, x.meeting_id, pg_catalog.count(*)::integer AS cnt
    FROM open_rows x
    GROUP BY x.org_id, x.user_id, x.meeting_id
  ),
  counted AS (
    SELECT r.org_id, r.user_id, r.day, r.language, r.meeting_id, r.started_at,
           COALESCE((
             SELECT pg_catalog.count(*)
             FROM ludy_meetings.meeting_result res, pg_catalog.jsonb_array_elements(res.decisions) e
             WHERE res.org_id = r.org_id AND res.meeting_id = r.meeting_id AND res.stage = 'published'
               AND pg_catalog.jsonb_typeof(e) = 'string' AND (e #>> '{}') ~ '[^[:space:]]'
           ), 0)::integer AS d,
           LEAST(100, COALESCE(oc.cnt, 0))::integer AS o
    FROM readable r
    LEFT JOIN open_counts oc ON oc.org_id = r.org_id AND oc.user_id = r.user_id AND oc.meeting_id = r.meeting_id
  ),
  -- A meeting takes one of the 50 places only if it has something to show: a published decision or a published item still open, counted by the rules above (the card's rule, #7313). Minutes-only meetings and meetings whose items are all finished take none.
  ranked AS (
    SELECT c.*, pg_catalog.row_number() OVER (PARTITION BY c.org_id, c.user_id ORDER BY c.started_at DESC, c.meeting_id) AS rn
    FROM counted c
    WHERE c.d > 0 OR c.o > 0
  ),
  per_meeting AS (
    SELECT * FROM ranked r WHERE r.rn <= 50
  ),
  sliced AS (
    SELECT p.*,
           LEAST(p.d, GREATEST(0, 30 - COALESCE(pg_catalog.sum(p.d) OVER (PARTITION BY p.org_id, p.user_id ORDER BY p.rn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)))::integer AS d_shown,
           LEAST(p.o, GREATEST(0, 30 - COALESCE(pg_catalog.sum(p.o) OVER (PARTITION BY p.org_id, p.user_id ORDER BY p.rn ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)))::integer AS o_shown
    FROM per_meeting p
  ),
  -- The overdue items among the open items each meeting shows (the first o_shown of them, in the card's order), so the notice never counts more overdue items than the card lists (#7665): the meetings that show items are
  -- joined to their open_rows with ir <= o_shown and counted by a grouped pass (a hash join and a hash aggregate over at most 100 rows a meeting), then joined back to every meeting that shows something.
  overdue_shown AS (
    SELECT s.org_id, s.user_id, s.meeting_id, pg_catalog.count(*)::integer AS od_shown
    FROM sliced s
    JOIN open_rows x ON x.org_id = s.org_id AND x.user_id = s.user_id AND x.meeting_id = s.meeting_id AND x.ir <= s.o_shown AND x.is_overdue
    GROUP BY s.org_id, s.user_id, s.meeting_id
  ),
  shown AS (
    SELECT s.*, COALESCE(od.od_shown, 0)::integer AS od_shown
    FROM sliced s
    LEFT JOIN overdue_shown od ON od.org_id = s.org_id AND od.user_id = s.user_id AND od.meeting_id = s.meeting_id
  ),
  totals AS (
    SELECT s.org_id, s.user_id, s.day, s.language,
           (pg_catalog.count(*) FILTER (WHERE s.d_shown > 0 OR s.o_shown > 0))::integer AS meetings,
           pg_catalog.sum(s.d_shown)::integer AS decisions,
           pg_catalog.sum(s.o_shown)::integer AS open_items,
           pg_catalog.sum(s.od_shown)::integer AS overdue_all,
           (pg_catalog.bool_or(s.d_shown < s.d OR s.o_shown < s.o)
            OR EXISTS (SELECT 1 FROM ranked x WHERE x.org_id = s.org_id AND x.user_id = s.user_id AND x.rn > 50)) AS cut
    FROM shown s
    GROUP BY s.org_id, s.user_id, s.day, s.language
  )
  SELECT t.org_id, t.user_id, t.day, t.meetings, t.decisions, t.open_items, LEAST(t.overdue_all, t.open_items), t.cut, (t.language OPERATOR(pg_catalog.=) 'en')
  FROM totals t
  WHERE t.meetings > 0
  ORDER BY pg_catalog.random()
  LIMIT GREATEST(1, LEAST(p_limit, 500));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.weekly_notices_due(integer, uuid, uuid, date, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.weekly_notices_due(integer, uuid, uuid, date, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.weekly_notices_due(integer, uuid, uuid, date, timestamptz) TO ludy_worker;
