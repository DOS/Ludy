-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 25 Slice 2 (#9541, Refs #9538): Add Projects Automation trigger 'budget.threshold_crossed':
--   Widen trigger_event CHECK constraints on ludy_projects.project_automation_rule and
--   ludy_projects.project_automation_run from v4 to v5, adding 'budget.threshold_crossed' while
--   preserving all 15 existing triggers.
-- Idempotent; applied migration files stay untouched.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_rule_trigger_event_v5'
      AND conrelid = 'ludy_projects.project_automation_rule'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_rule
      ADD CONSTRAINT project_automation_rule_trigger_event_v5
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
          'milestone.completed',
          'budget.threshold_crossed'
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_automation_rule
      VALIDATE CONSTRAINT project_automation_rule_trigger_event_v5;
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_rule'::regclass
        AND c.contype = 'c'
        AND c.conname <> 'project_automation_rule_trigger_event_v5'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_rule DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_run_trigger_event_v5'
      AND conrelid = 'ludy_projects.project_automation_run'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_run
      ADD CONSTRAINT project_automation_run_trigger_event_v5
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
          'milestone.completed',
          'budget.threshold_crossed'
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_automation_run
      VALIDATE CONSTRAINT project_automation_run_trigger_event_v5;
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_run'::regclass
        AND c.contype = 'c'
        AND c.conname <> 'project_automation_run_trigger_event_v5'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_run DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;
END $$;
