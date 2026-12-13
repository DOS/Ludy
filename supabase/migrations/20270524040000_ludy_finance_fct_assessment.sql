-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8573, FCT-1, Refs #8572):
-- Foreign Contractor Tax (Circular 103/2014/TT-BTC & Form 01/NTNN) assessments table,
-- plus extending ludy_finance.tax_filing_receipt.return_kind CHECK to allow 'fct_01_ntnn'.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.fct_assessment
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.fct_assessment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  -- Filing period: YYYY-MM (monthly) or YYYY-Qn (quarterly).
  period text NOT NULL CHECK (period ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2]|Q[1-4])$'),
  purchase_document_id uuid,
  party_id uuid,
  contract_mode text NOT NULL CHECK (contract_mode IN ('net', 'gross')),
  service_category text NOT NULL CHECK (
    service_category IN (
      'services_saas',
      'software_royalty',
      'trading_goods',
      'equipment_lease',
      'construction_without_materials',
      'construction_with_materials',
      'loan_interest',
      'international_transport'
    )
  ),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  foreign_amount numeric(18, 2) NOT NULL CHECK (foreign_amount > 0),
  exchange_rate numeric(18, 6) NOT NULL CHECK (exchange_rate > 0),
  base_vnd numeric(18, 0) NOT NULL CHECK (base_vnd >= 0),
  cit_rate numeric(6, 4) NOT NULL CHECK (cit_rate >= 0 AND cit_rate < 1),
  vat_rate numeric(6, 4) NOT NULL CHECK (vat_rate >= 0 AND vat_rate < 1),
  cit_taxable_vnd numeric(18, 0) NOT NULL CHECK (cit_taxable_vnd >= 0),
  cit_amount_vnd numeric(18, 0) NOT NULL CHECK (cit_amount_vnd >= 0),
  vat_taxable_vnd numeric(18, 0) NOT NULL CHECK (vat_taxable_vnd >= 0),
  vat_amount_vnd numeric(18, 0) NOT NULL CHECK (vat_amount_vnd >= 0),
  deductible_vat boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'voided')),
  journal_entry_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT fct_assessment_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT fct_assessment_purchase_document_fk FOREIGN KEY (org_id, purchase_document_id) REFERENCES ludy_finance.purchase_document (org_id, id),
  CONSTRAINT fct_assessment_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id),
  CONSTRAINT fct_assessment_journal_entry_fk FOREIGN KEY (org_id, journal_entry_id) REFERENCES ludy_finance.journal_entry (org_id, id),
  CONSTRAINT fct_assessment_posted_entry_check CHECK (
    (status = 'posted' AND journal_entry_id IS NOT NULL)
    OR (status <> 'posted' AND journal_entry_id IS NULL)
  )
);

-- Non-partial leading indexes covering every FK (G3 fk-index) and primary query paths.
CREATE INDEX IF NOT EXISTS fct_assessment_entity_period_idx
  ON ludy_finance.fct_assessment (org_id, legal_entity_id, period, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS fct_assessment_purchase_document_idx
  ON ludy_finance.fct_assessment (org_id, purchase_document_id);
CREATE INDEX IF NOT EXISTS fct_assessment_party_idx
  ON ludy_finance.fct_assessment (org_id, party_id);
CREATE INDEX IF NOT EXISTS fct_assessment_journal_entry_idx
  ON ludy_finance.fct_assessment (org_id, journal_entry_id);

-- At most one active (draft or posted) FCT assessment per purchase document.
CREATE UNIQUE INDEX IF NOT EXISTS fct_assessment_active_doc_uniq
  ON ludy_finance.fct_assessment (org_id, purchase_document_id)
  WHERE purchase_document_id IS NOT NULL AND status <> 'voided';

-- ---------------------------------------------------------------------------
-- 2. Tenancy RLS, grants, and legal entity scope
-- ---------------------------------------------------------------------------
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.fct_assessment', true);

REVOKE ALL ON TABLE ludy_finance.fct_assessment FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_finance.fct_assessment TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.fct_assessment;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.fct_assessment
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.fct_assessment ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.fct_assessment;
CREATE POLICY le_scope ON ludy_finance.fct_assessment AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. Extend ludy_finance.tax_filing_receipt.return_kind to allow 'fct_01_ntnn'
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.tax_filing_receipt
  DROP CONSTRAINT IF EXISTS tax_filing_receipt_return_kind_check;
ALTER TABLE ludy_finance.tax_filing_receipt
  ADD CONSTRAINT tax_filing_receipt_return_kind_check
  CHECK (
    return_kind IN (
      'vat_01_gtgt',
      'vat_01_cnkd',
      'pit_05_kk',
      'pit_05_qtt',
      'cit_03_tndn',
      'fs_annual',
      'fct_01_ntnn'
    )
  );
