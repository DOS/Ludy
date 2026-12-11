-- SPDX-License-Identifier: AGPL-3.0-only
-- Universal Multi-File Intake Dropzone & 3-Tier Classifier (Wave 66a, issue #7989, Refs #7895):
-- org- and legal-entity-scoped intake_batch, intake_item, and Tier 1.5 learned intake_classification_rule tables.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Universal intake batch header
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.intake_batch (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'archived')),
  label text CHECK (label IS NULL OR pg_catalog.char_length(label) <= 200),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT intake_batch_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT intake_batch_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);

CREATE INDEX IF NOT EXISTS intake_batch_org_created_idx ON ludy_finance.intake_batch (org_id, legal_entity_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS intake_batch_entity_idx ON ludy_finance.intake_batch (legal_entity_id, org_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.intake_batch', true);
GRANT UPDATE (status, label, updated_at) ON ludy_finance.intake_batch TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.intake_batch;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.intake_batch
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.intake_batch ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.intake_batch;
CREATE POLICY le_scope ON ludy_finance.intake_batch AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 2. Tier 1.5 org-scoped learned intake classification rules
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.intake_classification_rule (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  match_kind text NOT NULL CHECK (match_kind IN ('tax_code', 'filename_keyword', 'header_keyword')),
  match_text text NOT NULL CHECK (pg_catalog.char_length(match_text) BETWEEN 1 AND 200),
  target_kind text NOT NULL CHECK (target_kind IN ('purchase_invoice', 'sale_invoice', 'bank_statement', 'cash_voucher', 'portal_list', 'supporting_doc')),
  direction text CHECK (direction IS NULL OR direction IN ('purchase', 'sale')),
  confirmed_by uuid NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  source_item_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT intake_classification_rule_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT intake_classification_rule_match_uq UNIQUE (org_id, legal_entity_id, match_kind, match_text)
);

CREATE INDEX IF NOT EXISTS intake_classification_rule_org_le_idx ON ludy_finance.intake_classification_rule (org_id, legal_entity_id, confirmed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS intake_classification_rule_entity_idx ON ludy_finance.intake_classification_rule (legal_entity_id, org_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.intake_classification_rule');
REVOKE UPDATE ON ludy_finance.intake_classification_rule FROM ludy_tenant;
GRANT UPDATE (target_kind, direction, confirmed_by, confirmed_at, source_item_id, updated_at) ON ludy_finance.intake_classification_rule TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.intake_classification_rule;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.intake_classification_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.intake_classification_rule ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.intake_classification_rule;
CREATE POLICY le_scope ON ludy_finance.intake_classification_rule AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. Per-file intake items inside an intake batch
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.intake_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  file_id uuid NOT NULL,
  filename text NOT NULL CHECK (pg_catalog.char_length(filename) BETWEEN 1 AND 512),
  content_type text NOT NULL CHECK (pg_catalog.char_length(content_type) BETWEEN 1 AND 255),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'classified', 'approved', 'routed', 'rejected', 'failed')),
  target_kind text NOT NULL DEFAULT 'unknown' CHECK (target_kind IN ('purchase_invoice', 'sale_invoice', 'bank_statement', 'cash_voucher', 'portal_list', 'supporting_doc', 'unknown')),
  direction text CHECK (direction IS NULL OR direction IN ('purchase', 'sale')),
  confidence_tier text NOT NULL DEFAULT 'low' CHECK (confidence_tier IN ('high', 'medium', 'low')),
  classifier_tier text NOT NULL DEFAULT 'tier1_deterministic' CHECK (classifier_tier IN ('tier1_deterministic', 'tier1_5_memory', 'tier2_ai', 'manual')),
  reason text CHECK (reason IS NULL OR pg_catalog.char_length(reason) <= 500),
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(warnings) = 'array'),
  extracted_preview jsonb CHECK (extracted_preview IS NULL OR pg_catalog.jsonb_typeof(extracted_preview) = 'object'),
  matched_rule_id uuid,
  routed_command text CHECK (routed_command IS NULL OR pg_catalog.char_length(routed_command) <= 120),
  routed_entity_id uuid,
  created_by uuid NOT NULL,
  reclassified_by uuid,
  reclassified_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT intake_item_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT intake_item_batch_fk FOREIGN KEY (org_id, batch_id) REFERENCES ludy_finance.intake_batch (org_id, id),
  CONSTRAINT intake_item_file_fk FOREIGN KEY (org_id, file_id) REFERENCES ludy_kernel.file (org_id, id)
);

CREATE INDEX IF NOT EXISTS intake_item_batch_idx ON ludy_finance.intake_item (org_id, batch_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS intake_item_file_idx ON ludy_finance.intake_item (org_id, file_id);
CREATE INDEX IF NOT EXISTS intake_item_org_le_status_idx ON ludy_finance.intake_item (org_id, legal_entity_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS intake_item_entity_idx ON ludy_finance.intake_item (legal_entity_id, org_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.intake_item', true);
GRANT UPDATE (status, target_kind, direction, confidence_tier, classifier_tier, reason, warnings, extracted_preview, matched_rule_id, routed_command, routed_entity_id, reclassified_by, reclassified_at, approved_by, approved_at, updated_at) ON ludy_finance.intake_item TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.intake_item;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.intake_item
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.intake_item ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.intake_item;
CREATE POLICY le_scope ON ludy_finance.intake_item AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
