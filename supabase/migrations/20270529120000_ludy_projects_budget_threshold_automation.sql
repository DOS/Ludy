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

-- Full-project cost alert evaluator (Wave 25 Slice 2, #9541): computes coarse (cost_alert_tier, margin_negative)
-- across all completed time entries and matching-currency expenses of a visible non-template project regardless of
-- caller legal-entity task scope, returning only coarse tier/boolean flags (never internal amounts or hidden rows).
CREATE OR REPLACE FUNCTION ludy_projects.project_cost_alert_state(
  p_org_id uuid,
  p_project_id uuid
) RETURNS TABLE (cost_alert_tier text, margin_negative boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_budget_amount numeric(18, 2);
  v_budget_currency text;
  v_default_rate numeric(18, 4);
  v_labor_cost numeric(24, 4) := 0;
  v_has_explicit_rate boolean := false;
  v_expense_total numeric(24, 4) := 0;
  v_expense_count integer := 0;
  v_total_cost numeric(24, 4) := 0;
  v_has_cost_data boolean := false;
  v_tier text := 'none';
BEGIN
  IF ludy_kernel.ctx_org_id() IS NULL
     OR p_org_id IS DISTINCT FROM ludy_kernel.ctx_org_id()
     OR ludy_kernel.ctx_actor_type() NOT IN ('user', 'system')
     OR ((ludy_kernel.ctx_verified()) ->> 'kind') = 'member_briefing'
     OR NOT ludy_projects.project_visible(p_org_id, p_project_id) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT p.budget_amount, p.budget_currency, p.default_hourly_cost_rate
    INTO v_budget_amount, v_budget_currency, v_default_rate
    FROM ludy_projects.project p
   WHERE p.org_id = p_org_id
     AND p.id = p_project_id
     AND p.is_template IS FALSE;

  IF NOT FOUND OR v_budget_amount IS NULL OR v_budget_amount <= 0 THEN
    RETURN QUERY SELECT 'none'::text, false;
    RETURN;
  END IF;

  SELECT COALESCE(
           pg_catalog.sum(
             pg_catalog.round(
               (te.duration_minutes::numeric * COALESCE(te.cost_rate, v_default_rate, 0)) / 60,
               4
             )
           ),
           0
         ),
         COALESCE(pg_catalog.bool_or(te.cost_rate IS NOT NULL), false)
    INTO v_labor_cost, v_has_explicit_rate
    FROM ludy_projects.time_entry te
   WHERE te.org_id = p_org_id
     AND te.project_id = p_project_id
     AND te.ended_at IS NOT NULL
     AND te.duration_minutes IS NOT NULL
     AND te.duration_minutes > 0;

  SELECT COALESCE(pg_catalog.sum(pe.amount), 0),
         pg_catalog.count(*)::int
    INTO v_expense_total, v_expense_count
    FROM ludy_projects.project_expense pe
   WHERE pe.org_id = p_org_id
     AND pe.project_id = p_project_id
     AND pe.currency = v_budget_currency;

  v_total_cost := v_labor_cost + v_expense_total;
  v_has_cost_data := (v_default_rate IS NOT NULL)
    OR v_has_explicit_rate
    OR (v_expense_count > 0)
    OR (v_total_cost > 0);

  IF v_total_cost >= v_budget_amount THEN
    v_tier := 'over_100';
  ELSIF (v_total_cost * 100) >= (v_budget_amount * 80) THEN
    v_tier := 'warning_80';
  ELSE
    v_tier := 'none';
  END IF;

  RETURN QUERY SELECT v_tier, (v_has_cost_data AND v_total_cost > v_budget_amount);
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_cost_alert_state(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.project_cost_alert_state(uuid, uuid) TO ludy_tenant;
