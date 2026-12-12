-- SPDX-License-Identifier: AGPL-3.0-only
-- Allow append-only regeneration attempts in ludy_finance.recurring_expense_generation after a prior
-- voucher proposal is rejected, failed, or expired (Issue #8255, Audit A1 from #8165).
-- The table stays strictly append-only (SELECT and INSERT only for ludy_tenant); concurrent draft runs
-- are serialized by the per-(org_id, legal_entity_id, period_ym) advisory lock in
-- finance.recurring_expense.generate_drafts, and each linked proposal remains unique per org.
SET LOCAL lock_timeout = '2s';

DROP INDEX IF EXISTS ludy_finance.recurring_expense_generation_template_period_uq;
DROP INDEX IF EXISTS ludy_finance.recurring_expense_generation_proposal_idx;

CREATE INDEX IF NOT EXISTS recurring_expense_generation_template_period_latest_idx
  ON ludy_finance.recurring_expense_generation (org_id, template_id, period_ym, created_at DESC, id DESC)
  WHERE template_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS recurring_expense_generation_proposal_uq
  ON ludy_finance.recurring_expense_generation (org_id, proposal_id);
