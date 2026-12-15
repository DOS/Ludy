-- SPDX-License-Identifier: AGPL-3.0-only
-- Non-destructive bulk dismiss for published unaccepted action items (#9022):
--   1. Add nullable ludy_meetings.action_item.dismissed_by / dismissed_at without granting UPDATE on status, dismissed_by, or dismissed_at to ludy_tenant.
--   2. Widen action_item status CHECK constraint idempotently to ('suggested', 'accepted', 'dismissed') and enforce action_item_dismissed_ck.
--   3. Create SECURITY DEFINER ludy_meetings.action_item_dismiss(uuid, uuid), granted to ludy_app alone, recorder-only, published + suggested + no task only.
--   4. Exclude status = 'dismissed' in restated worker helper/notice/overdue functions without changing signatures, security, or grants.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.action_item ADD COLUMN IF NOT EXISTS dismissed_by uuid;
ALTER TABLE ludy_meetings.action_item ADD COLUMN IF NOT EXISTS dismissed_at timestamptz;

DO $$
DECLARE
  v_con name;
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'ludy_meetings.action_item'::pg_catalog.regclass
       AND c.contype = 'c'
       AND pg_catalog.cardinality(c.conkey) = 1
       AND a.attname = 'status'
       AND c.conname = 'action_item_status_check'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%''dismissed''%'
  ) THEN
    FOR v_con IN
      SELECT c.conname
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_attribute a
          ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
       WHERE c.conrelid = 'ludy_meetings.action_item'::pg_catalog.regclass
         AND c.contype = 'c'
         AND pg_catalog.cardinality(c.conkey) = 1
         AND a.attname = 'status'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_meetings.action_item DROP CONSTRAINT IF EXISTS %I', v_con);
    END LOOP;
    ALTER TABLE ludy_meetings.action_item
      ADD CONSTRAINT action_item_status_check
      CHECK (status IN ('suggested', 'accepted', 'dismissed'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_meetings.action_item'::pg_catalog.regclass
       AND conname = 'action_item_dismissed_ck'
  ) THEN
    ALTER TABLE ludy_meetings.action_item
      ADD CONSTRAINT action_item_dismissed_ck
      CHECK ((status = 'dismissed') = (dismissed_at IS NOT NULL AND dismissed_by IS NOT NULL) AND (status <> 'dismissed' OR task_id IS NULL));
  END IF;
END $$;

-- Marks a published unaccepted action item dismissed, non-destructively: caller user context only, org matched, meeting recorder only, not expired, and status still 'suggested'.
CREATE OR REPLACE FUNCTION ludy_meetings.action_item_dismiss(p_org_id uuid, p_item_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_meeting uuid;
  v_stage text;
  v_status text;
  v_task_id uuid;
BEGIN
  IF v_org IS NULL
     OR p_org_id IS DISTINCT FROM v_org
     OR p_item_id IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR v_user IS NULL THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT i.meeting_id, i.stage, i.status, i.task_id
    INTO v_meeting, v_stage, v_status, v_task_id
    FROM ludy_meetings.action_item i
   WHERE i.org_id = v_org AND i.id = p_item_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_NOT_FOUND' USING ERRCODE = '42501';
  END IF;

  IF NOT ludy_meetings.is_meeting_recorder(v_org, v_meeting) THEN
    IF NOT ludy_meetings.is_meeting_reader(v_org, v_meeting) THEN
      RAISE EXCEPTION 'MEETINGS_ITEM_NOT_FOUND' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'MEETINGS_ITEM_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_meetings.meeting m
     WHERE m.org_id = v_org
       AND m.id = v_meeting
       AND m.text_retention_date IS NOT NULL
       AND m.text_retention_date <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
  ) THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_NOT_FOUND' USING ERRCODE = '42501';
  END IF;

  IF v_stage IS DISTINCT FROM 'published' THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_NOT_PUBLISHED' USING ERRCODE = '42501';
  END IF;

  IF v_status = 'accepted' OR v_task_id IS NOT NULL THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_ACCEPTED' USING ERRCODE = '42501';
  END IF;

  IF v_status = 'dismissed' THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_DISMISSED' USING ERRCODE = '42501';
  END IF;

  IF v_status IS DISTINCT FROM 'suggested' THEN
    RAISE EXCEPTION 'MEETINGS_ITEM_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_meetings.action_item
     SET status = 'dismissed',
         dismissed_by = v_user,
         dismissed_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   WHERE org_id = v_org
     AND id = p_item_id;

  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION ludy_meetings.action_item_dismiss(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.action_item_dismiss(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.action_item_dismiss(uuid, uuid) TO ludy_app;

-- Restated from 20270331040000 to exclude status = 'dismissed'.
CREATE OR REPLACE FUNCTION ludy_meetings.morning_briefing_task_flags(
  p_meeting_ids uuid[],
  p_today date
) RETURNS TABLE (action_item_id uuid, is_open boolean, is_overdue boolean, is_mine boolean, due_on date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_briefing_user_id();
  v_ids uuid[];
  v_tz text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'agent'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS DISTINCT FROM 'member_briefing'
     OR v_org IS NULL
     OR v_user IS NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_meeting_ids IS NULL OR COALESCE(pg_catalog.cardinality(p_meeting_ids), 0) = 0 THEN
    RETURN;
  END IF;
  v_ids := p_meeting_ids[1:50];
  IF v_ids IS NULL OR COALESCE(pg_catalog.cardinality(v_ids), 0) = 0 THEN
    RETURN;
  END IF;

  SELECT mn.time_zone INTO v_tz
  FROM ludy_meetings.morning_notice mn
  WHERE mn.org_id = v_org
    AND mn.user_id = v_user
    AND mn.enabled = true
    AND mn.content = 'full'
    AND mn.time_zone IN (SELECT z.name FROM pg_catalog.pg_timezone_names z);
  IF v_tz IS NULL THEN
    v_tz := 'Asia/Ho_Chi_Minh';
  END IF;

  RETURN QUERY
  SELECT i.id AS action_item_id,
         COALESCE(t.id IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'), true) AS is_open,
         COALESCE(
           (t.id IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
           AND COALESCE((t.due AT TIME ZONE v_tz)::date, i.when_parsed) IS NOT NULL
           AND p_today IS NOT NULL
           AND COALESCE((t.due AT TIME ZONE v_tz)::date, i.when_parsed) < p_today,
           false
         ) AS is_overdue,
         (COALESCE(p.holder_user_id, i.who_parsed) IS NOT DISTINCT FROM v_user) AS is_mine,
         COALESCE((t.due AT TIME ZONE v_tz)::date, i.when_parsed) AS due_on
  FROM ludy_meetings.action_item i
  JOIN ludy_meetings.meeting mt
    ON mt.org_id = i.org_id
   AND mt.id = i.meeting_id
   AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
  LEFT JOIN ludy_kernel.task t
    ON t.org_id = i.org_id
   AND t.id = i.task_id
   AND (
     t.legal_entity_id IS NULL
     OR '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
     OR t.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
   )
   AND NOT EXISTS (
     SELECT 1
     FROM ludy_projects.project_task pt
     JOIN ludy_projects.project pr ON pr.org_id = pt.org_id AND pr.id = pt.project_id
     WHERE pt.org_id = t.org_id
       AND pt.task_id = t.id
       AND pr.visibility <> 'org'
       AND pr.owner_user_id IS DISTINCT FROM v_user
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_projects.project_member pm
         WHERE pm.org_id = pr.org_id AND pm.project_id = pr.id AND pm.user_id = v_user
       )
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = t.org_id AND tm.user_id = v_user AND tm.role IN ('owner', 'admin')
       )
   )
  LEFT JOIN ludy_kernel.position p
    ON p.org_id = t.org_id
   AND p.id = t.assignee_position_id
   AND p.status = 'active'
  WHERE i.org_id = v_org
    AND i.meeting_id = ANY (v_ids)
    AND i.stage = 'published'
    AND i.status <> 'dismissed'
    AND ludy_meetings.is_briefing_meeting_reader(v_org, i.meeting_id, v_user);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_briefing_task_flags(uuid[], date) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_briefing_task_flags(uuid[], date) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_briefing_task_flags(uuid[], date) TO ludy_worker;

-- Restated from 20270511090000 to exclude status = 'dismissed'.
CREATE OR REPLACE FUNCTION ludy_meetings.weekly_tracked_hits(
  p_org_id uuid,
  p_user_id uuid,
  p_now timestamptz DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR p_org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(p_org_id, 'meetings')
     OR NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org_id AND t.status = 'active')
     OR NOT EXISTS (SELECT 1 FROM ludy_kernel.user_account u WHERE u.id = p_user_id AND u.disabled_at IS NULL) THEN
    RETURN NULL;
  END IF;
  RETURN (
  WITH scoped AS (
    SELECT (m.role IN ('owner', 'admin')
            OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id)
            OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id AND a.legal_entity_id IS NULL)) AS whole_org
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = p_org_id AND m.user_id = p_user_id AND m.role IN ('owner', 'admin', 'member')
  ),
  readable AS (
    SELECT mt.id AS meeting_id,
           pg_catalog.row_number() OVER (ORDER BY mt.started_at DESC, mt.id) AS rn
    FROM scoped s
    JOIN ludy_meetings.meeting mt ON mt.org_id = p_org_id
    WHERE mt.started_at >= (((COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
      AND (
        mt.recorder_user_id = p_user_id
        OR (mt.visibility = 'org' AND s.whole_org)
        OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.user_id = p_user_id)
      )
      AND (
        EXISTS (
          SELECT 1 FROM ludy_meetings.meeting_result res, pg_catalog.jsonb_array_elements(res.decisions) e
          WHERE res.org_id = mt.org_id AND res.meeting_id = mt.id AND res.stage = 'published'
            AND pg_catalog.jsonb_typeof(e) = 'string' AND (e #>> '{}') ~ '[^[:space:]]'
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_meetings.action_item i
          LEFT JOIN ludy_kernel.task t ON t.org_id = i.org_id AND t.id = i.task_id
          AND (t.legal_entity_id IS NULL OR s.whole_org OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment ra WHERE ra.org_id = t.org_id AND ra.user_id = p_user_id AND ra.legal_entity_id = t.legal_entity_id))
          AND NOT EXISTS (
            SELECT 1 FROM ludy_projects.project_task pt
            JOIN ludy_projects.project pr ON pr.org_id = pt.org_id AND pr.id = pt.project_id
            WHERE pt.org_id = t.org_id AND pt.task_id = t.id AND pr.visibility <> 'org'
              AND pr.owner_user_id IS DISTINCT FROM p_user_id
              AND NOT EXISTS (SELECT 1 FROM ludy_projects.project_member pm WHERE pm.org_id = pr.org_id AND pm.project_id = pr.id AND pm.user_id = p_user_id)
              AND NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = t.org_id AND tm.user_id = p_user_id AND tm.role IN ('owner', 'admin'))
          )
          WHERE i.org_id = mt.org_id AND i.meeting_id = mt.id AND i.stage = 'published'
            AND i.status <> 'dismissed'
            AND (t.status IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
        )
      )
  )
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM scoped) AND EXISTS (SELECT 1 FROM ludy_meetings.tracker_term x WHERE x.org_id = p_org_id)
           THEN LEAST(999, COALESCE((
             SELECT pg_catalog.sum(h.hits)
             FROM readable r
             CROSS JOIN LATERAL ludy_meetings.tracker_hits_in(p_org_id, r.meeting_id) h
             WHERE r.rn <= 50
           ), 0))::integer
         END
  );
END;
$$;
REVOKE ALL ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) TO ludy_worker;

-- Restated from 20270526020000 to exclude status = 'dismissed'.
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
           AND i.status <> 'dismissed'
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

-- Restated from 20270526020000 to exclude status = 'dismissed'.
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
            AND i.status <> 'dismissed'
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

-- Restated from 20270526020000 to exclude status = 'dismissed'.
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
    WHERE mt.started_at >= (((COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
      AND (
        mt.recorder_user_id = s.user_id
        OR (mt.visibility = 'org' AND s.whole_org)
        OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.user_id = s.user_id)
      )
  ),
  open_rows AS (
    SELECT q.org_id, q.user_id, q.meeting_id, q.ir, q.is_overdue
    FROM (
      SELECT r.org_id, r.user_id, r.meeting_id,
             pg_catalog.row_number() OVER (PARTITION BY r.org_id, r.user_id, r.meeting_id ORDER BY i.transcript_seconds, i.created_at, i.id) AS ir,
             ((CASE WHEN t.id IS NOT NULL THEN (t.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ELSE i.when_parsed END) < (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS is_overdue
      FROM readable r
      JOIN ludy_meetings.action_item i ON i.org_id = r.org_id AND i.meeting_id = r.meeting_id AND i.stage = 'published' AND i.status <> 'dismissed'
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
