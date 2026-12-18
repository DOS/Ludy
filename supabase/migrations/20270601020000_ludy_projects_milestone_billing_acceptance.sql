-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 28A Slice 1 (#9732, Refs #9731): Milestone Acceptance & Cash-Loop Billing schema.
--   1. Extends ludy_projects.project_milestone with optional billable acceptance, invoice, and collection columns.
--   2. Extends ludy_projects.project_automation_proposal with nullable milestone_id FK, widens action_type CHECK
--      to include 'create_milestone_invoice_draft', and adds partial unique idempotency index.
-- Zero new tables; zero cross-schema FKs; public client portal milestone projection stays untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_projects.project_milestone
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_milestone
  ADD COLUMN IF NOT EXISTS billable_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS billing_currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS billing_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS billing_due_on date,
  ADD COLUMN IF NOT EXISTS acceptance_envelope_id uuid,
  ADD COLUMN IF NOT EXISTS acceptance_certificate_code text,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS billing_proposal_id uuid,
  ADD COLUMN IF NOT EXISTS finance_draft_id uuid,
  ADD COLUMN IF NOT EXISTS payment_intent_id uuid,
  ADD COLUMN IF NOT EXISTS invoice_ref text,
  ADD COLUMN IF NOT EXISTS billed_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS billed_at timestamptz,
  ADD COLUMN IF NOT EXISTS collected_amount numeric(18, 4),
  ADD COLUMN IF NOT EXISTS collected_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_billable_amount_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_billable_amount_ck
      CHECK (billable_amount IS NULL OR billable_amount > 0) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_billable_amount_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_billing_currency_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_billing_currency_ck
      CHECK (billing_currency IN ('VND', 'USD', 'EUR')) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_billing_currency_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_billing_status_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_billing_status_ck
      CHECK (
        billing_status IN (
          'none',
          'ready_for_acceptance',
          'acceptance_sent',
          'accepted',
          'invoice_proposed',
          'invoiced',
          'partially_collected',
          'collected'
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_billing_status_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_acceptance_cert_code_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_acceptance_cert_code_ck
      CHECK (
        acceptance_certificate_code IS NULL
        OR pg_catalog.char_length(pg_catalog.btrim(acceptance_certificate_code)) BETWEEN 1 AND 64
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_acceptance_cert_code_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_invoice_ref_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_invoice_ref_ck
      CHECK (
        invoice_ref IS NULL
        OR pg_catalog.char_length(pg_catalog.btrim(invoice_ref)) BETWEEN 1 AND 120
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_invoice_ref_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_billed_amount_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_billed_amount_ck
      CHECK (billed_amount IS NULL OR billed_amount >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_billed_amount_ck;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_milestone_collected_amount_ck'
      AND conrelid = 'ludy_projects.project_milestone'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_milestone
      ADD CONSTRAINT project_milestone_collected_amount_ck
      CHECK (collected_amount IS NULL OR collected_amount >= 0) NOT VALID;
    ALTER TABLE ludy_projects.project_milestone
      VALIDATE CONSTRAINT project_milestone_collected_amount_ck;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_milestone_acceptance_envelope_idx
  ON ludy_projects.project_milestone (org_id, project_id, acceptance_envelope_id)
  WHERE acceptance_envelope_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_milestone_payment_intent_idx
  ON ludy_projects.project_milestone (org_id, payment_intent_id)
  WHERE payment_intent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_milestone_billing_status_idx
  ON ludy_projects.project_milestone (org_id, project_id, billing_status)
  WHERE billable_amount IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Extend ludy_projects.project_automation_proposal
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_automation_proposal
  ADD COLUMN IF NOT EXISTS milestone_id uuid;

DO $$
DECLARE
  r record;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_proposal_milestone_fk'
      AND conrelid = 'ludy_projects.project_automation_proposal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_proposal
      ADD CONSTRAINT project_automation_proposal_milestone_fk
      FOREIGN KEY (org_id, project_id, milestone_id)
      REFERENCES ludy_projects.project_milestone (org_id, project_id, id)
      ON DELETE SET NULL (milestone_id) NOT VALID;
    ALTER TABLE ludy_projects.project_automation_proposal
      VALIDATE CONSTRAINT project_automation_proposal_milestone_fk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'project_automation_proposal_action_type_v2'
      AND conrelid = 'ludy_projects.project_automation_proposal'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_automation_proposal
      ADD CONSTRAINT project_automation_proposal_action_type_v2
      CHECK (
        action_type IN (
          'send_portal_reply',
          'bulk_edit',
          'change_committed_due_date',
          'triage_suggest',
          'summarize_thread',
          'draft_subtasks',
          'draft_release_notes',
          'draft_portal_reply',
          'create_milestone_invoice_draft'
        )
      ) NOT VALID;
    ALTER TABLE ludy_projects.project_automation_proposal
      VALIDATE CONSTRAINT project_automation_proposal_action_type_v2;
    FOR r IN
      SELECT c.conname FROM pg_catalog.pg_constraint c
      WHERE c.conrelid = 'ludy_projects.project_automation_proposal'::regclass
        AND c.contype = 'c'
        AND c.conname <> 'project_automation_proposal_action_type_v2'
        AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%(action_type = ANY%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_projects.project_automation_proposal DROP CONSTRAINT %I', r.conname);
    END LOOP;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_automation_proposal_milestone_idx
  ON ludy_projects.project_automation_proposal (org_id, project_id, milestone_id)
  WHERE milestone_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS project_automation_proposal_milestone_invoice_uq
  ON ludy_projects.project_automation_proposal (org_id, project_id, milestone_id)
  WHERE action_type = 'create_milestone_invoice_draft'
    AND status IN ('pending', 'approved')
    AND milestone_id IS NOT NULL;
