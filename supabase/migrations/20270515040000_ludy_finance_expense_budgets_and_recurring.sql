-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #7929, Wave 65a; Refs #7892, plan docs/plan/expense-budgets-and-recurring-vouchers.md):
-- Monthly operating expense budgets and recurring fixed-expense voucher templates + generation log.
-- Idempotent; applied files stay untouched.
--
-- ludy_finance.expense_budget                per org, legal entity, calendar month (YYYY-MM), and fixed SME category:
--                                            optional manual monthly cap (NUMERIC >= 0). Categories without a row fall
--                                            back to the trailing 3-month posted 641/642/154 average in the read query.
-- ludy_finance.recurring_expense_template    per org and legal entity: monthly fixed-expense voucher template. label is
--                                            the owner's own words (classified pii, never written to audit_event or
--                                            sent to an LLM, erased via personal-data erasure).
-- ludy_finance.recurring_expense_generation  per org, template, and period_ym: append-only idempotency log linking each
--                                            generated unposted voucher proposal to its template and month so repeated
--                                            or concurrent draft runs never create duplicate proposals.
--
-- All three tables take the org's default legal entity via b_legal_entity (ludy_finance.legal_entity_fill), carry
-- RESTRICTIVE le_scope RLS matching ludy_finance.cash_forecast_item, and install the agent write guard via
-- ludy_kernel.apply_tenant_rls. Rows are purged with the org in 20270515050000_ludy_kernel_org_purge_expense_budgets.sql.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.expense_budget
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.expense_budget (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_ym text NOT NULL CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  category text NOT NULL CHECK (category IN ('rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other')),
  budget_amount numeric(20, 4) NOT NULL CHECK (budget_amount >= 0 AND budget_amount <= 1000000000000000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT expense_budget_entity_month_cat_uq UNIQUE (org_id, legal_entity_id, period_ym, category),
  CONSTRAINT expense_budget_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT expense_budget_member_fk FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS expense_budget_entity_idx ON ludy_finance.expense_budget (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS expense_budget_created_by_idx ON ludy_finance.expense_budget (org_id, created_by) WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.expense_budget');
REVOKE ALL ON TABLE ludy_finance.expense_budget FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_finance.expense_budget TO ludy_tenant;
GRANT UPDATE (budget_amount, updated_at) ON TABLE ludy_finance.expense_budget TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.expense_budget;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.expense_budget
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.expense_budget ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.expense_budget;
CREATE POLICY le_scope ON ludy_finance.expense_budget AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.recurring_expense_template
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.recurring_expense_template (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 120 AND label = pg_catalog.btrim(label) AND label !~ '[[:cntrl:]]'),
  category text NOT NULL CHECK (category IN ('rent', 'payroll_bhxh', 'ads', 'saas_software', 'utilities', 'logistics', 'office_other')),
  voucher_type text NOT NULL CHECK (voucher_type IN ('cash_payment', 'bank_debit')),
  amount numeric(20, 4) NOT NULL CHECK (amount > 0 AND amount <= 1000000000000000),
  party_id uuid,
  expense_account text NOT NULL CHECK (char_length(expense_account) BETWEEN 1 AND 20 AND expense_account = pg_catalog.btrim(expense_account) AND expense_account !~ '[[:cntrl:]]'),
  cash_account text NOT NULL CHECK (char_length(cash_account) BETWEEN 1 AND 20 AND cash_account = pg_catalog.btrim(cash_account) AND cash_account !~ '[[:cntrl:]]'),
  day_of_month smallint NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT recurring_expense_template_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT recurring_expense_template_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id),
  CONSTRAINT recurring_expense_template_member_fk FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS recurring_expense_template_entity_active_idx ON ludy_finance.recurring_expense_template (org_id, legal_entity_id, active);
CREATE INDEX IF NOT EXISTS recurring_expense_template_entity_idx ON ludy_finance.recurring_expense_template (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS recurring_expense_template_party_idx ON ludy_finance.recurring_expense_template (org_id, party_id) WHERE party_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS recurring_expense_template_created_by_idx ON ludy_finance.recurring_expense_template (org_id, created_by) WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.recurring_expense_template');
REVOKE ALL ON TABLE ludy_finance.recurring_expense_template FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_finance.recurring_expense_template TO ludy_tenant;
GRANT UPDATE (label, category, voucher_type, amount, party_id, expense_account, cash_account, day_of_month, active, updated_at) ON TABLE ludy_finance.recurring_expense_template TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.recurring_expense_template;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.recurring_expense_template
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.recurring_expense_template ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.recurring_expense_template;
CREATE POLICY le_scope ON ludy_finance.recurring_expense_template AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. ludy_finance.recurring_expense_generation
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.recurring_expense_generation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  template_id uuid,
  period_ym text NOT NULL CHECK (period_ym ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  proposal_id uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT recurring_expense_generation_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT recurring_expense_generation_template_fk FOREIGN KEY (org_id, template_id) REFERENCES ludy_finance.recurring_expense_template (org_id, id) ON DELETE SET NULL (template_id),
  CONSTRAINT recurring_expense_generation_proposal_fk FOREIGN KEY (org_id, proposal_id) REFERENCES ludy_kernel.proposal (org_id, id),
  CONSTRAINT recurring_expense_generation_member_fk FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE UNIQUE INDEX IF NOT EXISTS recurring_expense_generation_template_period_uq
  ON ludy_finance.recurring_expense_generation (org_id, template_id, period_ym)
  WHERE template_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS recurring_expense_generation_entity_period_idx ON ludy_finance.recurring_expense_generation (org_id, legal_entity_id, period_ym);
CREATE INDEX IF NOT EXISTS recurring_expense_generation_entity_idx ON ludy_finance.recurring_expense_generation (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS recurring_expense_generation_proposal_idx ON ludy_finance.recurring_expense_generation (org_id, proposal_id);
CREATE INDEX IF NOT EXISTS recurring_expense_generation_created_by_idx ON ludy_finance.recurring_expense_generation (org_id, created_by) WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.recurring_expense_generation');
REVOKE ALL ON TABLE ludy_finance.recurring_expense_generation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.recurring_expense_generation TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.recurring_expense_generation;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.recurring_expense_generation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.recurring_expense_generation ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.recurring_expense_generation;
CREATE POLICY le_scope ON ludy_finance.recurring_expense_generation AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
