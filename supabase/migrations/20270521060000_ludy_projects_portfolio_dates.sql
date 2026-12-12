-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17E Slice 1 (Refs #8341): Optional portfolio schedule dates and health status on ludy_projects.project.
-- Additive columns: start_on, target_on, health_status.
-- Zero new tables and zero ludy_kernel edits; existing tenant and #2604 private-project RLS on ludy_projects.project applies automatically.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS start_on date,
  ADD COLUMN IF NOT EXISTS target_on date,
  ADD COLUMN IF NOT EXISTS health_status text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_health_status_check'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_health_status_check
      CHECK (health_status IS NULL OR health_status IN ('on_track', 'at_risk', 'off_track')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_health_status_check;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_dates_order_check'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_dates_order_check
      CHECK (start_on IS NULL OR target_on IS NULL OR target_on >= start_on) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_dates_order_check;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_portfolio_active_idx
  ON ludy_projects.project (org_id, status, target_on)
  WHERE NOT is_template;
