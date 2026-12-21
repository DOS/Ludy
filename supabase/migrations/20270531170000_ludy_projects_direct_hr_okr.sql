-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 27 Slice 1 (#9636, Refs #9635): direct Project to Company OKR (HR OKR) link.
-- Adds two nullable soft references on ludy_projects.project (no cross-schema FK: the HR module
-- may be off or uninstalled, and ids resolve only through ctx.query('hr.okr.alignment_options')).
-- Zero new tables, zero ludy_kernel edits. Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS hr_okr_objective_id uuid,
  ADD COLUMN IF NOT EXISTS hr_okr_key_result_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_hr_okr_kr_requires_obj_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_hr_okr_kr_requires_obj_ck
      CHECK (hr_okr_key_result_id IS NULL OR hr_okr_objective_id IS NOT NULL) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_hr_okr_kr_requires_obj_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_template_no_hr_okr_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_template_no_hr_okr_ck
      CHECK (NOT is_template OR (hr_okr_objective_id IS NULL AND hr_okr_key_result_id IS NULL)) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_template_no_hr_okr_ck;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_hr_okr_objective_idx
  ON ludy_projects.project (org_id, hr_okr_objective_id)
  WHERE hr_okr_objective_id IS NOT NULL AND NOT is_template;

CREATE INDEX IF NOT EXISTS project_hr_okr_key_result_idx
  ON ludy_projects.project (org_id, hr_okr_key_result_id)
  WHERE hr_okr_key_result_id IS NOT NULL AND NOT is_template;
