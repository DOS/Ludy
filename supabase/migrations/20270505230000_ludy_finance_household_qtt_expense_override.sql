-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #6782, Refs #6780): per-line human confirm/override on flagged non-deductible expenses in the annual household PIT finalization 02/CNKD-TNCN-QTT (Decree 68/2026/ND-CP Art. 6.1-6.2).
-- Idempotent; applied files stay untouched.
--
-- ludy_finance.household_qtt_expense_override
--   One row per (org, legal entity, tax year, entry_id, line_no).
--   decision: 'confirm_exclude' (person confirmed the expense is non-deductible) | 'override_deductible' (person overrode the flag and included the expense as deductible).
--   note: optional short human note (up to 500 chars) explaining the decision.
--   Written only by finance.household.qtt_expense_override (R2, owner and admin, human user actors only, audited). Every member reads, as the QTT worksheet is read. Nothing deletes a row but the org's purge.
--   The entity of a row is the org's default unless the writer names one (trigger b_legal_entity with legal_entity_fill; the entity never changes after insert), and le_scope narrows reads and writes to the
--   entities the caller may see. Rows go with the org: ludy_kernel.org_purge is restated with the table added in the next file, 20270506000000_ludy_kernel_org_purge_household_qtt_expense_override.sql.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_finance.household_qtt_expense_override (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  tax_year smallint NOT NULL CHECK (tax_year BETWEEN 2000 AND 2100),
  entry_id uuid NOT NULL,
  line_no integer NOT NULL CHECK (line_no > 0),
  decision text NOT NULL CHECK (decision IN ('confirm_exclude', 'override_deductible')),
  note text CHECK (note IS NULL OR pg_catalog.length(note) <= 500),
  decided_by uuid,
  decided_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT household_qtt_expense_override_line_uq UNIQUE (org_id, legal_entity_id, tax_year, entry_id, line_no),
  CONSTRAINT household_qtt_expense_override_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT household_qtt_expense_override_member_fk FOREIGN KEY (org_id, decided_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (decided_by)
);

CREATE INDEX IF NOT EXISTS household_qtt_expense_override_entity_idx ON ludy_finance.household_qtt_expense_override (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS household_qtt_expense_override_decided_by_idx ON ludy_finance.household_qtt_expense_override (org_id, decided_by) WHERE decided_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.household_qtt_expense_override');
REVOKE ALL ON TABLE ludy_finance.household_qtt_expense_override FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.household_qtt_expense_override TO ludy_tenant;
GRANT UPDATE (decision, note, decided_by, decided_at) ON TABLE ludy_finance.household_qtt_expense_override TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.household_qtt_expense_override;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.household_qtt_expense_override
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.household_qtt_expense_override ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.household_qtt_expense_override;
CREATE POLICY le_scope ON ludy_finance.household_qtt_expense_override AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
