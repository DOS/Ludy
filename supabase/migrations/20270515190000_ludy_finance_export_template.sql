-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (Wave 66c, Refs #7990, #7895): org-scoped custom Excel export templates
-- (Fast Accounting, Bravo, and user-defined voucher column layouts) per legal entity.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.export_template (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  voucher_kind text NOT NULL CHECK (voucher_kind IN ('purchase', 'sale', 'cash')),
  sheet_name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(sheet_name)) BETWEEN 1 AND 31),
  date_format text NOT NULL CHECK (date_format IN ('DD/MM/YYYY', 'YYYY-MM-DD')),
  columns jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(columns) = 'array'
    AND pg_catalog.jsonb_array_length(columns) BETWEEN 1 AND 60
  ),
  updated_by uuid NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT export_template_name_uq UNIQUE (org_id, legal_entity_id, name),
  CONSTRAINT export_template_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);

-- Non-partial FK and query indexes (G3 fk-index).
CREATE INDEX IF NOT EXISTS export_template_entity_idx
  ON ludy_finance.export_template (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS export_template_org_kind_idx
  ON ludy_finance.export_template (org_id, legal_entity_id, voucher_kind, updated_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.export_template');
REVOKE ALL ON TABLE ludy_finance.export_template FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_finance.export_template TO ludy_tenant;
GRANT UPDATE (name, voucher_kind, sheet_name, date_format, columns, updated_by, updated_at) ON TABLE ludy_finance.export_template TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.export_template;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.export_template
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.export_template ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.export_template;
CREATE POLICY le_scope ON ludy_finance.export_template AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
