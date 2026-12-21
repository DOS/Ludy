-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 32A Slice 1 (#10249, per docs/plan/cross-app-deep-linking.md section 6 Wave 2A):
-- Additive CRM source linkage columns on ludy_projects.project for atomic Quote/Deal -> Project kickoff.
-- IDs only (zero cross-schema foreign keys); zero new tables; zero ludy_kernel edits (0 shared-core changes).
-- Existing tenant RLS, private-project RLS, and org_purge on ludy_projects.project apply automatically.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS crm_quote_id uuid,
  ADD COLUMN IF NOT EXISTS crm_deal_id uuid,
  ADD COLUMN IF NOT EXISTS crm_sales_order_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'project_template_no_crm_source_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_template_no_crm_source_ck
      CHECK (
        NOT (
          is_template
          AND (
            crm_quote_id IS NOT NULL
            OR crm_deal_id IS NOT NULL
            OR crm_sales_order_id IS NOT NULL
          )
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_template_no_crm_source_ck;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS project_crm_quote_uq
  ON ludy_projects.project (org_id, crm_quote_id)
  WHERE crm_quote_id IS NOT NULL AND is_template = false;

CREATE INDEX IF NOT EXISTS project_crm_deal_idx
  ON ludy_projects.project (org_id, crm_deal_id)
  WHERE crm_deal_id IS NOT NULL;
