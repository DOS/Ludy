-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 23 Slice 1 (#9408, Refs #9407): Add Projects Automation triggers 'task.due_soon' and 'custom_field.changed':
--   1. Add trigger_config jsonb column (NOT NULL DEFAULT '{}'::jsonb) on ludy_projects.project_automation_rule
--      for trigger-specific configuration (daysBefore 1..7 on task.due_soon, optional fieldId on custom_field.changed).
--   2. Widen trigger_event CHECK constraints on ludy_projects.project_automation_rule and ludy_projects.project_automation_run
--      from v3 to v4, adding 'task.due_soon' and 'custom_field.changed' while preserving all 13 existing triggers.
--   3. Add partial index on project_automation_run for task.due_soon deduplication by (org_id, rule_id, task_id, detail->>'dueOn')
--      and worker-only SECURITY DEFINER ludy_projects.automation_due_soon_due(p_limit integer DEFAULT 200).
-- Idempotent; applied migration files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_automation_rule
  ADD COLUMN IF NOT EXISTS trigger_config jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_rule_trigger_config_ok'
      AND conrelid = 'ludy_projects.project_automation_rule'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_rule
      ADD CONSTRAINT project_automation_rule_trigger_config_ok
      CHECK (
        pg_catalog.jsonb_typeof(trigger_config) = 'object'
        AND pg_catalog.octet_length(trigger_config::text) <= 512
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_rule_trigger_event_v4'
      AND conrelid = 'ludy_projects.project_automation_rule'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_rule
      ADD CONSTRAINT project_automation_rule_trigger_event_v4
      CHECK (
        trigger_event IN (
          'task.created',
          'task.status_changed',
          'task.priority_changed',
          'task.subtasks_all_done',
          'github.pr_merged',
          'triage.received',
          'cycle.completed',
          'task.overdue',
          'task.due_soon',
          'custom_field.changed',
          'meeting.minutes_published',
          'meeting.action_item_overdue',
          'goal.health_changed',
          'cycle.started',
          'milestone.completed'
        )
      );
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_rule'::regclass
        AND c.contype = 'c'
        AND c.conname <> 'project_automation_rule_trigger_event_v4'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_rule DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_run_trigger_event_v4'
      AND conrelid = 'ludy_projects.project_automation_run'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_run
      ADD CONSTRAINT project_automation_run_trigger_event_v4
      CHECK (
        trigger_event IN (
          'task.created',
          'task.status_changed',
          'task.priority_changed',
          'task.subtasks_all_done',
          'github.pr_merged',
          'triage.received',
          'cycle.completed',
          'task.overdue',
          'task.due_soon',
          'custom_field.changed',
          'meeting.minutes_published',
          'meeting.action_item_overdue',
          'goal.health_changed',
          'cycle.started',
          'milestone.completed'
        )
      );
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_run'::regclass
        AND c.contype = 'c'
        AND c.conname <> 'project_automation_run_trigger_event_v4'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_run DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_automation_run_due_soon_idx
  ON ludy_projects.project_automation_run (org_id, rule_id, task_id, (detail->>'dueOn'))
  WHERE trigger_event = 'task.due_soon' AND task_id IS NOT NULL;

-- migration-lint: cross-module #9408: read open due-soon project tasks via ludy_kernel.task join for worker automation sweep, returning IDs and Vietnam due_on date only while anti-joining project_automation_run so settled (rule_id, task_id, due_on) pairs never re-fire
CREATE OR REPLACE FUNCTION ludy_projects.automation_due_soon_due(p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid, project_id uuid, task_id uuid, due_on date)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_today_vn date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'PROJECTS_AUTOMATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT pt.org_id,
           pt.project_id,
           pt.task_id,
           (kt.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS due_on
      FROM ludy_projects.project_task pt
      JOIN ludy_projects.project p
        ON p.org_id = pt.org_id AND p.id = pt.project_id
      JOIN ludy_kernel.tenant tn
        ON tn.org_id = pt.org_id
      JOIN ludy_kernel.task kt
        ON kt.org_id = pt.org_id AND kt.id = pt.task_id
     WHERE tn.status = 'active'
       AND ludy_kernel.org_app_on(pt.org_id, 'projects')
       AND p.status = 'active'
       AND p.is_template IS FALSE
       AND kt.due IS NOT NULL
       AND kt.status IN ('todo', 'in_progress', 'waiting', 'in_review')
       AND (kt.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= v_today_vn
       AND EXISTS (
         SELECT 1
           FROM ludy_projects.project_automation_rule r
          WHERE r.org_id = pt.org_id
            AND r.project_id = pt.project_id
            AND r.enabled IS TRUE
            AND r.trigger_event = 'task.due_soon'
            AND (kt.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date <= (
              v_today_vn + LEAST(
                7,
                GREATEST(
                  1,
                  CASE
                    WHEN pg_catalog.jsonb_typeof(r.trigger_config->'daysBefore') = 'number'
                     AND (r.trigger_config->>'daysBefore') ~ '^[1-7]$'
                      THEN (r.trigger_config->>'daysBefore')::integer
                    ELSE 2
                  END
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1
                FROM ludy_projects.project_automation_run run
               WHERE run.org_id = pt.org_id
                 AND run.rule_id = r.id
                 AND run.task_id = pt.task_id
                 AND run.trigger_event = 'task.due_soon'
                 AND run.detail->>'dueOn' = ((kt.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)::text
                 AND (
                   run.status IN ('applied', 'deferred_locked')
                   OR (run.status IN ('failed', 'skipped') AND run.updated_at >= r.updated_at)
                 )
            )
       )
     ORDER BY (kt.due AT TIME ZONE 'Asia/Ho_Chi_Minh')::date ASC, pt.org_id, pt.project_id, pt.task_id
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 200));
END $$;

REVOKE ALL ON FUNCTION ludy_projects.automation_due_soon_due(integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.automation_due_soon_due(integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.automation_due_soon_due(integer) TO ludy_worker;
