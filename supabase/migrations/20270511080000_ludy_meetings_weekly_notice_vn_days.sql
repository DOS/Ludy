-- SPDX-License-Identifier: AGPL-3.0-only
-- The weekly notice reads its week as the "This week" card does (#7371, follow-up of #7313 and #7312). Two changes, one restated function and two backfills; applied migrations stay untouched.
--   1. ludy_meetings.weekly_notices_due is restated from 20270330040000 with two changes:
--      - the window is Vietnam calendar days, not rolling hours: a meeting counts when it started on or after the start of the Vietnam day six days before the one p_now falls in (the card's "7 days" is that day and the
--        six after it), so a meeting does not drop out in the middle of a day;
--      - a meeting takes one of the 50 places only if it has something to show, a published decision (text with something in it) or a published item still open, counted by the very rules the numbers use; the places
--        were taken by any meeting with a published result or item, so minutes-only meetings and meetings whose items were all finished could push out older meetings with a decision.
--      Nothing else changes: the readers' rule, the member-briefing refusal, the numbers, the limits (50 meetings, 30 decisions, 30 open items, 100 items of one meeting) and the grants (worker-only) are as they were.
--   2. The zone of a stored notice is the database's own spelling (#7312): the sweep keeps only a name pg_timezone_names lists exactly, but the save accepted any letter case, so a row saved as "asia/ho_chi_minh"
--      was never due. The two UPDATEs below rewrite such a row of the weekly and the morning notice to the spelling the database lists; a row with a name the database does not list at all is left as it is (the saves
--      refuse such a name from now on).
SET LOCAL lock_timeout = '2s';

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
  counted AS (
    SELECT r.org_id, r.user_id, r.day, r.language, r.meeting_id, r.started_at,
           COALESCE((
             SELECT pg_catalog.count(*)
             FROM ludy_meetings.meeting_result res, pg_catalog.jsonb_array_elements(res.decisions) e
             WHERE res.org_id = r.org_id AND res.meeting_id = r.meeting_id AND res.stage = 'published'
               AND pg_catalog.jsonb_typeof(e) = 'string' AND (e #>> '{}') ~ '[^[:space:]]'
           ), 0)::integer AS d,
           LEAST(100, COALESCE((
             SELECT pg_catalog.count(*)
             FROM ludy_meetings.action_item i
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
             WHERE i.org_id = r.org_id AND i.meeting_id = r.meeting_id AND i.stage = 'published'
               AND (t.status IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
           ), 0))::integer AS o,
           LEAST(100, COALESCE((
             SELECT pg_catalog.count(*)
             FROM ludy_meetings.action_item i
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
             WHERE i.org_id = r.org_id AND i.meeting_id = r.meeting_id AND i.stage = 'published'
               AND (t.status IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
               AND COALESCE((t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, i.when_parsed) < (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
           ), 0))::integer AS od
    FROM readable r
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
  totals AS (
    SELECT s.org_id, s.user_id, s.day, s.language,
           (pg_catalog.count(*) FILTER (WHERE s.d_shown > 0 OR s.o_shown > 0))::integer AS meetings,
           pg_catalog.sum(s.d_shown)::integer AS decisions,
           pg_catalog.sum(s.o_shown)::integer AS open_items,
           pg_catalog.sum(s.od)::integer AS overdue_all,
           (pg_catalog.bool_or(s.d_shown < s.d OR s.o_shown < s.o)
            OR EXISTS (SELECT 1 FROM ranked x WHERE x.org_id = s.org_id AND x.user_id = s.user_id AND x.rn > 50)) AS cut
    FROM sliced s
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

-- Backfill the zone of a weekly notice saved in another letter case, to the spelling the database lists (the sweep keeps only a listed name, exactly).
UPDATE ludy_meetings.weekly_notice n
SET time_zone = z.name, updated_at = pg_catalog.now()
FROM pg_catalog.pg_timezone_names z
WHERE pg_catalog.lower(z.name) = pg_catalog.lower(n.time_zone)
  AND z.name <> n.time_zone
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names e WHERE e.name = n.time_zone);

UPDATE ludy_meetings.morning_notice n
SET time_zone = z.name, updated_at = pg_catalog.now()
FROM pg_catalog.pg_timezone_names z
WHERE pg_catalog.lower(z.name) = pg_catalog.lower(n.time_zone)
  AND z.name <> n.time_zone
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names e WHERE e.name = n.time_zone);
