-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 29D Slice 1 (#9791, Refs #9790): Retainer configuration & cycle milestone snapshot columns.
--   1. Extends ludy_projects.project with 10 additive retainer configuration columns and 2 partial org-scoped indexes.
--   2. Extends ludy_projects.project_milestone with 5 additive retainer cycle snapshot columns and a partial unique
--      idempotency index on (org_id, project_id, retainer_period_key).
-- Zero new tables; zero PII columns; zero cross-schema FKs; public client portal milestone projection stays untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_projects.project
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project
  ADD COLUMN IF NOT EXISTS retainer_cadence text,
  ADD COLUMN IF NOT EXISTS retainer_hours_cap numeric(10, 2),
  ADD COLUMN IF NOT EXISTS retainer_fee_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS retainer_fee_currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS retainer_rollover_mode text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS retainer_rollover_cap_hours numeric(10, 2),
  ADD COLUMN IF NOT EXISTS retainer_auto_rollover boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS retainer_next_cycle_on date,
  ADD COLUMN IF NOT EXISTS retainer_renewal_on date,
  ADD COLUMN IF NOT EXISTS retainer_template_ids uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_cadence_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_cadence_ck
      CHECK (retainer_cadence IS NULL OR retainer_cadence IN ('monthly', 'quarterly')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_cadence_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_hours_cap_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_hours_cap_ck
      CHECK (retainer_hours_cap IS NULL OR retainer_hours_cap > 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_hours_cap_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_fee_amount_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_fee_amount_ck
      CHECK (retainer_fee_amount IS NULL OR retainer_fee_amount > 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_fee_amount_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_fee_currency_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_fee_currency_ck
      CHECK (retainer_fee_currency IN ('VND', 'USD', 'EUR')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_fee_currency_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_rollover_mode_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_rollover_mode_ck
      CHECK (retainer_rollover_mode IN ('none', 'carry_unused')) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_rollover_mode_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_rollover_cap_hours_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_rollover_cap_hours_ck
      CHECK (retainer_rollover_cap_hours IS NULL OR retainer_rollover_cap_hours >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_rollover_cap_hours_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_retainer_template_ids_ck'
      AND conrelid = 'ludy_projects.project'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project
      ADD CONSTRAINT project_retainer_template_ids_ck
      CHECK (retainer_template_ids IS NULL OR pg_catalog.cardinality(retainer_template_ids) <= 20) NOT VALID;
    ALTER TABLE ludy_projects.project
      VALIDATE CONSTRAINT project_retainer_template_ids_ck;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_retainer_due_idx
  ON ludy_projects.project (org_id, retainer_next_cycle_on)
  WHERE billing_mode = 'retainer'
    AND retainer_auto_rollover = true
    AND retainer_next_cycle_on IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_retainer_renewal_idx
  ON ludy_projects.project (org_id, retainer_renewal_on)
  WHERE billing_mode = 'retainer'
    AND retainer_renewal_on IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Extend ludy_projects.project_milestone
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_milestone
  ADD COLUMN IF NOT EXISTS retainer_period_key text,
  ADD COLUMN IF NOT EXISTS retainer_period_start_on date,
  ADD COLUMN IF NOT EXISTS retainer_period_end_on date,
  ADD COLUMN IF NOT EXISTS retainer_hours_cap_snapshot numeric(10, 2),
  ADD COLUMN IF NOT EXISTS retainer_carry_in_hours numeric(10, 2);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_retainer_period_key_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_retainer_period_key_ck
      CHECK (
        retainer_period_key IS NULL
        OR retainer_period_key ~ '^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$'
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_retainer_period_key_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_retainer_period_range_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_retainer_period_range_ck
      CHECK (
        (retainer_period_start_on IS NULL AND retainer_period_end_on IS NULL)
        OR (
          retainer_period_start_on IS NOT NULL
          AND retainer_period_end_on IS NOT NULL
          AND retainer_period_end_on >= retainer_period_start_on
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_retainer_period_range_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_retainer_hours_cap_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_retainer_hours_cap_ck
      CHECK (retainer_hours_cap_snapshot IS NULL OR retainer_hours_cap_snapshot > 0) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_retainer_hours_cap_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_retainer_carry_in_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_retainer_carry_in_ck
      CHECK (retainer_carry_in_hours IS NULL OR retainer_carry_in_hours >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_retainer_carry_in_ck;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS project_milestone_retainer_period_uq
  ON ludy_projects.project_milestone (org_id, project_id, retainer_period_key)
  WHERE retainer_period_key IS NOT NULL;
