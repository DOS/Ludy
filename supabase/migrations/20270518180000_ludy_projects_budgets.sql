-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17B Slice 1 (Refs #8346, Refs #8338): Optional project budgets on ludy_projects.project.
-- Additive columns: billing_mode, budget_amount, budget_currency, budget_hours, client_party_id.
-- Zero ludy_kernel edits (0 shared-core changes); existing tenant and private-project RLS on ludy_projects.project applies automatically.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS billing_mode text,
  ADD COLUMN IF NOT EXISTS budget_amount numeric(18, 2),
  ADD COLUMN IF NOT EXISTS budget_currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS budget_hours numeric(10, 2),
  ADD COLUMN IF NOT EXISTS client_party_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_billing_mode_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_billing_mode_ck
      CHECK (billing_mode IS NULL OR billing_mode IN ('fixed_fee', 'time_and_materials', 'retainer')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_billing_mode_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_budget_amount_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_budget_amount_ck
      CHECK (budget_amount IS NULL OR budget_amount >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_budget_amount_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_budget_hours_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_budget_hours_ck
      CHECK (budget_hours IS NULL OR budget_hours >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_budget_hours_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_budget_currency_ck'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_budget_currency_ck
      CHECK (budget_currency IN ('VND', 'USD', 'EUR')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_budget_currency_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'project'
      AND c.conname = 'project_client_party_fk'
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_client_party_fk
      FOREIGN KEY (org_id, client_party_id)
      REFERENCES ludy_kernel.party (org_id, id)
      ON DELETE SET NULL (client_party_id) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_client_party_fk;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_client_party_idx
  ON ludy_projects.project (org_id, client_party_id)
  WHERE client_party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_active_budget_idx
  ON ludy_projects.project (org_id, id)
  WHERE NOT is_template AND status = 'active' AND (budget_amount IS NOT NULL OR budget_hours IS NOT NULL);
