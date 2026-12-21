-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 33D Slice 1 (#10397): Weekly Timesheet Matrix, Approval, Direct Finance Draft & HR CTV Payout Engine.
-- Additive columns, validated CHECK constraints, and supporting indexes on ludy_projects.time_entry.
-- Zero new tables, zero ludy_kernel.org_purge edits, zero hot tables touched; existing tenant and private-project
-- RLS on ludy_projects.time_entry apply automatically. Zero cross-schema foreign keys (IDs only).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.time_entry
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS submitted_by uuid NULL,
  ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS approved_by uuid NULL,
  ADD COLUMN IF NOT EXISTS rejection_note text NULL,
  ADD COLUMN IF NOT EXISTS finance_draft_id uuid NULL,
  ADD COLUMN IF NOT EXISTS finance_handoff_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS hr_contractor_payout_id uuid NULL,
  ADD COLUMN IF NOT EXISTS hr_payout_handoff_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_approval_status_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_approval_status_ck
      CHECK (approval_status IN ('draft', 'submitted', 'approved')) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_approval_status_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_approval_state_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_approval_state_ck
      CHECK (
        (
          approval_status = 'draft'
          AND submitted_at IS NULL
          AND submitted_by IS NULL
          AND approved_at IS NULL
          AND approved_by IS NULL
        )
        OR (
          approval_status = 'submitted'
          AND ended_at IS NOT NULL
          AND submitted_at IS NOT NULL
          AND approved_at IS NULL
          AND approved_by IS NULL
        )
        OR (
          approval_status = 'approved'
          AND ended_at IS NOT NULL
          AND approved_at IS NOT NULL
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_approval_state_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_rejection_note_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_rejection_note_ck
      CHECK (
        rejection_note IS NULL
        OR pg_catalog.char_length(pg_catalog.btrim(rejection_note)) BETWEEN 1 AND 500
      ) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_rejection_note_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_finance_handoff_pair_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_finance_handoff_pair_ck
      CHECK ((finance_draft_id IS NULL) = (finance_handoff_at IS NULL)) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_finance_handoff_pair_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_finance_draft_billed_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_finance_draft_billed_ck
      CHECK (finance_draft_id IS NULL OR billed_at IS NOT NULL) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_finance_draft_billed_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND t.relname = 'time_entry'
      AND c.conname = 'time_entry_hr_payout_pair_ck'
  ) THEN
    ALTER TABLE ludy_projects.time_entry
      ADD CONSTRAINT time_entry_hr_payout_pair_ck
      CHECK ((hr_contractor_payout_id IS NULL) = (hr_payout_handoff_at IS NULL)) NOT VALID;
    ALTER TABLE ludy_projects.time_entry
      VALIDATE CONSTRAINT time_entry_hr_payout_pair_ck;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS time_entry_user_week_approval_idx
  ON ludy_projects.time_entry (org_id, user_id, started_at, approval_status)
  WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS time_entry_project_approval_idx
  ON ludy_projects.time_entry (org_id, project_id, approval_status, started_at DESC);

CREATE INDEX IF NOT EXISTS time_entry_finance_draft_idx
  ON ludy_projects.time_entry (org_id, finance_draft_id)
  WHERE finance_draft_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS time_entry_hr_payout_idx
  ON ludy_projects.time_entry (org_id, hr_contractor_payout_id)
  WHERE hr_contractor_payout_id IS NOT NULL;
