-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 32C Slice 1 (#10251): Project Expense & Pass-through Cost to Finance Handoff Engine.
--   1. Extends ludy_projects.project_expense with orthogonal Finance link columns (IDs only, zero cross-schema FKs):
--      - voucher_handoff_status ('none', 'proposed', 'posted')
--      - finance_voucher_proposal_id (uuid, nullable)
--      - finance_invoice_draft_id (uuid, nullable)
--   2. Adds validated CHECK constraints enforcing valid handoff status, status/proposal-id consistency,
--      and draft-id/billed-at consistency (NOT VALID + VALIDATE CONSTRAINT).
--   3. Adds partial unique and filter indexes for idempotent proposal lookup and unbilled pass-through queries.
-- No new table; existing project_expense manager-only RLS and org_purge stay intact (zero shared-core edits).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_expense
  ADD COLUMN IF NOT EXISTS voucher_handoff_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS finance_voucher_proposal_id uuid,
  ADD COLUMN IF NOT EXISTS finance_invoice_draft_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_expense_voucher_handoff_status_ck'
      AND conrelid = 'ludy_projects.project_expense'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_expense
      ADD CONSTRAINT project_expense_voucher_handoff_status_ck
      CHECK (voucher_handoff_status IN ('none', 'proposed', 'posted')) NOT VALID;
    ALTER TABLE ludy_projects.project_expense
      VALIDATE CONSTRAINT project_expense_voucher_handoff_status_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_expense_voucher_handoff_link_ck'
      AND conrelid = 'ludy_projects.project_expense'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_expense
      ADD CONSTRAINT project_expense_voucher_handoff_link_ck
      CHECK (
        (voucher_handoff_status = 'none' AND finance_voucher_proposal_id IS NULL)
        OR (voucher_handoff_status IN ('proposed', 'posted') AND finance_voucher_proposal_id IS NOT NULL)
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_expense
      VALIDATE CONSTRAINT project_expense_voucher_handoff_link_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_expense_invoice_draft_billed_ck'
      AND conrelid = 'ludy_projects.project_expense'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_expense
      ADD CONSTRAINT project_expense_invoice_draft_billed_ck
      CHECK (finance_invoice_draft_id IS NULL OR billed_at IS NOT NULL) NOT VALID;
    ALTER TABLE ludy_projects.project_expense
      VALIDATE CONSTRAINT project_expense_invoice_draft_billed_ck;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS project_expense_finance_voucher_proposal_uq
  ON ludy_projects.project_expense (org_id, finance_voucher_proposal_id)
  WHERE finance_voucher_proposal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_expense_voucher_handoff_status_idx
  ON ludy_projects.project_expense (org_id, project_id, voucher_handoff_status);

CREATE INDEX IF NOT EXISTS project_expense_unbilled_billable_idx
  ON ludy_projects.project_expense (org_id, project_id, billable, billed_at, incurred_on, id)
  WHERE billable = true AND billed_at IS NULL;
