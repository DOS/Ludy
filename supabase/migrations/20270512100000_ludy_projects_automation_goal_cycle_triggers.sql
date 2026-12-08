-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 15E Slice 3 (#7479): Widen Projects Automation trigger_event CHECK constraints on
-- ludy_projects.project_automation_rule and ludy_projects.project_automation_run from v2 to v3,
-- adding 'goal.health_changed', 'cycle.started', and 'milestone.completed' while preserving all
-- 10 existing trigger values (including both meeting.* triggers untouched).
-- Idempotent; replaces the previous CHECK constraint atomically in the same DO block.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_rule_trigger_event_v3'
      AND conrelid = 'ludy_projects.project_automation_rule'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_rule
      ADD CONSTRAINT project_automation_rule_trigger_event_v3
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
        AND c.conname <> 'project_automation_rule_trigger_event_v3'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_rule DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_run_trigger_event_v3'
      AND conrelid = 'ludy_projects.project_automation_run'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_run
      ADD CONSTRAINT project_automation_run_trigger_event_v3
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
        AND c.conname <> 'project_automation_run_trigger_event_v3'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_run DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;
END $$;
