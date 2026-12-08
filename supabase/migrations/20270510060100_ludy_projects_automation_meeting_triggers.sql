-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects automations (#7090, step 1 of 2): a rule can start from two meeting events, `meeting.minutes_published` and `meeting.action_item_overdue`.
-- The trigger list is enforced by the database as well as by the contract, so this widens the trigger_event CHECK of the rule table and of the run table
-- (20270504150000_ludy_projects_automations.sql) by those two values and nothing else. No data changes, no new column, no function, no grant: step 2 emits and matches the events.
-- Idempotent; applied files stay untouched. Each constraint is replaced by a named v2 one in the same block (the old one is found by what it checks, not by its generated name), so there is no moment without a check.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_rule_trigger_event_v2' AND conrelid = 'ludy_projects.project_automation_rule'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_rule ADD CONSTRAINT project_automation_rule_trigger_event_v2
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
          'meeting.action_item_overdue'
        )
      );
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_rule'::regclass AND c.contype = 'c'
        AND c.conname <> 'project_automation_rule_trigger_event_v2'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_rule DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_run_trigger_event_v2' AND conrelid = 'ludy_projects.project_automation_run'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_run ADD CONSTRAINT project_automation_run_trigger_event_v2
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
          'meeting.action_item_overdue'
        )
      );
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_run'::regclass AND c.contype = 'c'
        AND c.conname <> 'project_automation_run_trigger_event_v2'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(trigger_event = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_run DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;
END $$;
