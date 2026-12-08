-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 15D Slice 2 (#7214, parent #7212): Objective -> Key Results hierarchy,
-- key task links, KPI metric rollups, and weekly health check-ins on project_goal
-- and project_goal_link. Zero new tables and zero shared-core changes.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_projects.project_goal for Objective -> KR hierarchy,
--    KPI metrics, and weekly check-in metadata
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_goal
  ADD COLUMN IF NOT EXISTS parent_goal_id uuid,
  ADD COLUMN IF NOT EXISTS health text NOT NULL DEFAULT 'on_track',
  ADD COLUMN IF NOT EXISTS metric_type text NOT NULL DEFAULT 'percent',
  ADD COLUMN IF NOT EXISTS target_value numeric(18,4),
  ADD COLUMN IF NOT EXISTS current_value numeric(18,4),
  ADD COLUMN IF NOT EXISTS unit text,
  ADD COLUMN IF NOT EXISTS last_checkin_note text,
  ADD COLUMN IF NOT EXISTS last_checkin_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_checkin_by uuid;

DO $$
DECLARE
  v_conname text;
BEGIN
  -- Drop any existing progress_mode CHECK constraint so we can expand the allowed modes cleanly.
  FOR v_conname IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_projects'
       AND t.relname = 'project_goal'
       AND c.contype = 'c'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%progress_mode%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_goal DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE ludy_projects.project_goal
    ADD CONSTRAINT project_goal_progress_mode_ck
    CHECK (progress_mode IN ('auto_tasks', 'auto_milestones', 'auto_children', 'metric', 'manual'));

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_parent_fk'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_parent_fk
      FOREIGN KEY (org_id, parent_goal_id)
      REFERENCES ludy_projects.project_goal (org_id, id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_parent_not_self_ck'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_parent_not_self_ck
      CHECK (parent_goal_id IS DISTINCT FROM id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_health_ck'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_health_ck
      CHECK (health IN ('on_track', 'at_risk', 'off_track'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_metric_type_ck'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_metric_type_ck
      CHECK (metric_type IN ('percent', 'number', 'currency'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_unit_len_ck'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_unit_len_ck
      CHECK (unit IS NULL OR pg_catalog.char_length(unit) <= 24);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_last_checkin_note_len_ck'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_last_checkin_note_len_ck
      CHECK (last_checkin_note IS NULL OR pg_catalog.char_length(last_checkin_note) <= 2000);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_last_checkin_by_fk'
       AND conrelid = 'ludy_projects.project_goal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal
      ADD CONSTRAINT project_goal_last_checkin_by_fk
      FOREIGN KEY (org_id, last_checkin_by)
      REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (last_checkin_by);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_goal_org_parent_idx
  ON ludy_projects.project_goal (org_id, parent_goal_id);

CREATE INDEX IF NOT EXISTS project_goal_last_checkin_by_idx
  ON ludy_projects.project_goal (org_id, last_checkin_by)
  WHERE last_checkin_by IS NOT NULL;

GRANT UPDATE (
  parent_goal_id,
  health,
  metric_type,
  target_value,
  current_value,
  unit,
  last_checkin_note,
  last_checkin_at,
  last_checkin_by
) ON ludy_projects.project_goal TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_projects.project_goal_max_depth_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.parent_goal_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_projects.project_goal p
     WHERE p.org_id = NEW.org_id
       AND p.id = NEW.parent_goal_id
       AND p.parent_goal_id IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'PROJECT_GOAL_MAX_DEPTH_EXCEEDED'
      USING ERRCODE = '23514',
            DETAIL = 'Key results cannot have child goals (max depth 1)';
  END IF;

  IF TG_OP = 'UPDATE' AND EXISTS (
    SELECT 1
      FROM ludy_projects.project_goal c
     WHERE c.org_id = NEW.org_id
       AND c.parent_goal_id = NEW.id
  ) THEN
    RAISE EXCEPTION 'PROJECT_GOAL_HAS_CHILDREN'
      USING ERRCODE = '23514',
            DETAIL = 'An objective with existing key results cannot become a child key result';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_goal_max_depth_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_goal_max_depth_guard ON ludy_projects.project_goal;
CREATE TRIGGER project_goal_max_depth_guard
  BEFORE INSERT OR UPDATE OF parent_goal_id ON ludy_projects.project_goal
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_goal_max_depth_guard();

-- ---------------------------------------------------------------------------
-- 2. Extend ludy_projects.project_goal_link for key task links
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_goal_link
  ADD COLUMN IF NOT EXISTS task_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_link_task_fk'
       AND conrelid = 'ludy_projects.project_goal_link'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal_link
      ADD CONSTRAINT project_goal_link_task_fk
      FOREIGN KEY (org_id, project_id, task_id)
      REFERENCES ludy_projects.project_task (org_id, project_id, task_id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'project_goal_link_target_excl_ck'
       AND conrelid = 'ludy_projects.project_goal_link'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_goal_link
      ADD CONSTRAINT project_goal_link_target_excl_ck
      CHECK (NOT (milestone_id IS NOT NULL AND task_id IS NOT NULL));
  END IF;

  ALTER TABLE ludy_projects.project_goal_link
    DROP CONSTRAINT IF EXISTS project_goal_link_uq;

  ALTER TABLE ludy_projects.project_goal_link
    ADD CONSTRAINT project_goal_link_uq
    UNIQUE NULLS NOT DISTINCT (org_id, goal_id, project_id, milestone_id, task_id);
END $$;

CREATE INDEX IF NOT EXISTS project_goal_link_task_idx
  ON ludy_projects.project_goal_link (org_id, project_id, task_id)
  WHERE task_id IS NOT NULL;
