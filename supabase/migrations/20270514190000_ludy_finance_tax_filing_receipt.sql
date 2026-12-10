-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #7930, Wave 64b, Refs #7891; plan docs/plan/month-end-hub-and-managerial-pnl.md §7.1-7.2):
-- Archived electronic tax filing receipts (PDF/XML) linked to a period, return kind, and verified ludy_kernel.file
-- row (SHA-256 integrity). Append-only evidence retained for 10-year Vietnamese accounting retention (Law on
-- Accounting 88/2015/QH13 Art. 41); kept with the books on org purge (ludy_kernel.org_purge preserves its
-- referenced ludy_kernel.file rows in 20270514200000_ludy_kernel_org_purge_tax_filing_receipt.sql).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.tax_filing_receipt (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  -- Filing period: YYYY-MM (monthly), YYYY-Qn (quarterly), or YYYY (annual CIT/PIT/FS).
  period text NOT NULL CHECK (period ~ '^(20[0-9]{2}|2100)(-(0[1-9]|1[0-2]|Q[1-4]))?$'),
  return_kind text NOT NULL CHECK (return_kind IN ('vat_01_gtgt', 'vat_01_cnkd', 'pit_05_kk', 'pit_05_qtt', 'cit_03_tndn', 'fs_annual')),
  file_id uuid NOT NULL,
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name text NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255 AND file_name = pg_catalog.btrim(file_name) AND file_name !~ '[[:cntrl:]]'),
  content_type text NOT NULL CHECK (content_type IN ('application/pdf', 'application/xml', 'text/xml')),
  receipt_number text CHECK (receipt_number IS NULL OR (char_length(receipt_number) BETWEEN 1 AND 120 AND receipt_number = pg_catalog.btrim(receipt_number) AND receipt_number !~ '[[:cntrl:]]')),
  submitted_on date NOT NULL CHECK (submitted_on BETWEEN DATE '2000-01-01' AND DATE '2100-12-31'),
  supersedes_receipt_id uuid,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT tax_filing_receipt_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT tax_filing_receipt_file_fk FOREIGN KEY (org_id, file_id) REFERENCES ludy_kernel.file (org_id, id),
  CONSTRAINT tax_filing_receipt_supersedes_fk FOREIGN KEY (org_id, supersedes_receipt_id) REFERENCES ludy_finance.tax_filing_receipt (org_id, id),
  CONSTRAINT tax_filing_receipt_no_self_supersede CHECK (supersedes_receipt_id IS NULL OR supersedes_receipt_id <> id)
);

-- Non-partial leading indexes covering every FK (G3 fk-index) and primary query paths.
CREATE INDEX IF NOT EXISTS tax_filing_receipt_entity_period_idx
  ON ludy_finance.tax_filing_receipt (org_id, legal_entity_id, period, return_kind, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS tax_filing_receipt_file_idx
  ON ludy_finance.tax_filing_receipt (org_id, file_id);
CREATE INDEX IF NOT EXISTS tax_filing_receipt_supersedes_idx
  ON ludy_finance.tax_filing_receipt (org_id, supersedes_receipt_id);

-- ---------------------------------------------------------------------------
-- 2. Tenancy RLS, append-only immutability, grants, and legal entity scope
-- ---------------------------------------------------------------------------
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.tax_filing_receipt', true);
SELECT ludy_kernel.make_append_only('ludy_finance.tax_filing_receipt');

REVOKE ALL ON TABLE ludy_finance.tax_filing_receipt FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.tax_filing_receipt TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.tax_filing_receipt;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.tax_filing_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.tax_filing_receipt ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.tax_filing_receipt;
CREATE POLICY le_scope ON ludy_finance.tax_filing_receipt AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. Fail-closed write guard and deferred audit constraint trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.tax_filing_receipt_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NULL;
  END IF;
  -- Own-org system context is permitted through the row guard for the RLS matrix control insert;
  -- no product path writes from system context, and tax_filing_receipt_requires_audit blocks commit without a user audit row.
  IF v_org IS NOT NULL AND v_org = NEW.org_id AND v_actor = 'system' THEN
    RETURN NULL;
  END IF;
  IF v_org IS NULL
     OR v_org IS DISTINCT FROM NEW.org_id
     OR v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_user_id() IS DISTINCT FROM NEW.recorded_by
     OR NOT (
       EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = NEW.org_id AND m.user_id = NEW.recorded_by AND m.role IN ('owner', 'admin')
       )
       OR ludy_kernel.ctx_has_permission('finance.vat.file') IS TRUE
       OR (NEW.legal_entity_id IS NOT NULL AND NEW.legal_entity_id::text = ANY (COALESCE(ludy_kernel.ctx_permission_entities('finance.vat.file'), ARRAY[]::text[])))
     ) THEN
    RAISE EXCEPTION 'TAX_FILING_RECEIPT_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only finance.tax_filing_receipt.record, run by an owner, admin, or holder of finance.vat.file for the entity, records a filing receipt';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    WHERE f.org_id = NEW.org_id
      AND f.id = NEW.file_id
      AND f.sha256 = NEW.file_sha256
  ) THEN
    RAISE EXCEPTION 'TAX_FILING_RECEIPT_SHA256_MISMATCH' USING ERRCODE = '23514',
      DETAIL = 'file_sha256 must match ludy_kernel.file.sha256 for the referenced file';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS tax_filing_receipt_guard ON ludy_finance.tax_filing_receipt;
CREATE TRIGGER tax_filing_receipt_guard AFTER INSERT ON ludy_finance.tax_filing_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_filing_receipt_guard();

CREATE OR REPLACE FUNCTION ludy_finance.tax_filing_receipt_requires_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.audit_event a
    WHERE a.org_id = NEW.org_id
      AND a.command = 'finance.tax_filing_receipt.record'
      AND a.outcome = 'ok'
      AND a.actor_type = 'user'
      AND a.actor_id = NEW.recorded_by
      AND a.occurred_at = pg_catalog.now()
      AND a.detail ->> 'period' IS NOT DISTINCT FROM NEW.period
      AND pg_catalog.lower(a.detail ->> 'legal_entity_id') IS NOT DISTINCT FROM NEW.legal_entity_id::text
      AND pg_catalog.lower(a.detail ->> 'file_id') IS NOT DISTINCT FROM NEW.file_id::text
  ) THEN
    RAISE EXCEPTION 'TAX_FILING_RECEIPT_UNAUDITED' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS tax_filing_receipt_requires_audit ON ludy_finance.tax_filing_receipt;
CREATE CONSTRAINT TRIGGER tax_filing_receipt_requires_audit
  AFTER INSERT ON ludy_finance.tax_filing_receipt
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_filing_receipt_requires_audit();

REVOKE ALL ON FUNCTION ludy_finance.tax_filing_receipt_guard(), ludy_finance.tax_filing_receipt_requires_audit()
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
