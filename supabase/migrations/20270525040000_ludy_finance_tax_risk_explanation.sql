-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8645, RISK-2, Refs #8572):
-- Append-only versioned tax risk explanations linked to a period, legal entity, and finding_key,
-- with server-computed SHA-256 evidence_fingerprint and evidence_snapshot for deterministic read-time
-- auto-reopen when underlying ledger/evidence changes.
-- Retained with the books on org purge (ludy_kernel.org_purge preserves referenced attachment_file_id
-- rows in 20270525050000_ludy_kernel_org_purge_tax_risk_explanation.sql).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.tax_risk_explanation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period text NOT NULL CHECK (period ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  finding_key text NOT NULL CHECK (char_length(finding_key) BETWEEN 1 AND 160 AND finding_key = pg_catalog.btrim(finding_key) AND finding_key !~ '[[:cntrl:]]'),
  finding_code text NOT NULL CHECK (char_length(finding_code) BETWEEN 1 AND 80 AND finding_code = pg_catalog.btrim(finding_code) AND finding_code !~ '[[:cntrl:]]'),
  version integer NOT NULL CHECK (version >= 1),
  supersedes_id uuid,
  disposition text NOT NULL CHECK (disposition IN ('explained', 'accepted_risk', 'remediation_planned')),
  evidence_fingerprint text NOT NULL CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
  evidence_snapshot jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(evidence_snapshot) = 'object'),
  explanation text NOT NULL CHECK (
    char_length(explanation) BETWEEN 1 AND 2000
    AND explanation = pg_catalog.btrim(explanation)
    AND pg_catalog.regexp_replace(explanation, E'[\n\t]', '', 'g') !~ '[[:cntrl:]]'
  ),
  attachment_file_id uuid,
  recorded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT tax_risk_explanation_version_uniq UNIQUE (org_id, legal_entity_id, period, finding_key, version),
  CONSTRAINT tax_risk_explanation_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT tax_risk_explanation_supersedes_fk FOREIGN KEY (org_id, supersedes_id) REFERENCES ludy_finance.tax_risk_explanation (org_id, id),
  CONSTRAINT tax_risk_explanation_attachment_file_fk FOREIGN KEY (org_id, attachment_file_id) REFERENCES ludy_kernel.file (org_id, id),
  CONSTRAINT tax_risk_explanation_no_self_supersede CHECK (supersedes_id IS NULL OR supersedes_id <> id),
  CONSTRAINT tax_risk_explanation_version_chain CHECK ((version = 1 AND supersedes_id IS NULL) OR (version > 1 AND supersedes_id IS NOT NULL))
);

-- Non-partial leading indexes covering every FK (G3 fk-index) and primary query paths.
CREATE INDEX IF NOT EXISTS tax_risk_explanation_entity_period_finding_idx
  ON ludy_finance.tax_risk_explanation (org_id, legal_entity_id, period, finding_key, version DESC);
CREATE INDEX IF NOT EXISTS tax_risk_explanation_supersedes_idx
  ON ludy_finance.tax_risk_explanation (org_id, supersedes_id);
CREATE INDEX IF NOT EXISTS tax_risk_explanation_attachment_file_idx
  ON ludy_finance.tax_risk_explanation (org_id, attachment_file_id);

-- ---------------------------------------------------------------------------
-- 2. Tenancy RLS, append-only immutability, grants, and legal entity scope
-- ---------------------------------------------------------------------------
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.tax_risk_explanation', true);
SELECT ludy_kernel.make_append_only('ludy_finance.tax_risk_explanation');

REVOKE ALL ON TABLE ludy_finance.tax_risk_explanation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.tax_risk_explanation TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.tax_risk_explanation;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.tax_risk_explanation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.tax_risk_explanation ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.tax_risk_explanation;
CREATE POLICY le_scope ON ludy_finance.tax_risk_explanation AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- ---------------------------------------------------------------------------
-- 3. Fail-closed write guard and deferred audit constraint trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.tax_risk_explanation_guard()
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
  -- no product path writes from system context, and tax_risk_explanation_requires_audit blocks commit without a user audit row.
  IF v_org IS NOT NULL AND v_org = NEW.org_id AND v_actor = 'system' THEN
    RETURN NULL;
  END IF;
  IF v_org IS NULL
     OR v_org IS DISTINCT FROM NEW.org_id
     OR v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_user_id() IS DISTINCT FROM NEW.recorded_by
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = NEW.recorded_by
         AND m.role IN ('owner', 'admin', 'member')
     ) THEN
    RAISE EXCEPTION 'TAX_RISK_EXPLANATION_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only finance.tax_risk_explanation.record, run by an owner, admin, or member user, records a tax risk explanation';
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_finance.tax_risk_explanation prev
    WHERE prev.org_id = NEW.org_id
      AND prev.id = NEW.supersedes_id
      AND prev.legal_entity_id = NEW.legal_entity_id
      AND prev.period = NEW.period
      AND prev.finding_key = NEW.finding_key
      AND prev.version = NEW.version - 1
  ) THEN
    RAISE EXCEPTION 'TAX_RISK_EXPLANATION_VERSION_CHAIN_INVALID' USING ERRCODE = '23514',
      DETAIL = 'supersedes_id must reference version - 1 of the same (org_id, legal_entity_id, period, finding_key)';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS tax_risk_explanation_guard ON ludy_finance.tax_risk_explanation;
CREATE TRIGGER tax_risk_explanation_guard AFTER INSERT ON ludy_finance.tax_risk_explanation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_risk_explanation_guard();

CREATE OR REPLACE FUNCTION ludy_finance.tax_risk_explanation_requires_audit()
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
      AND a.command = 'finance.tax_risk_explanation.record'
      AND a.outcome = 'ok'
      AND a.actor_type = 'user'
      AND a.actor_id = NEW.recorded_by
      AND a.occurred_at = pg_catalog.now()
      AND a.detail ->> 'period' IS NOT DISTINCT FROM NEW.period
      AND pg_catalog.lower(a.detail ->> 'legal_entity_id') IS NOT DISTINCT FROM NEW.legal_entity_id::text
      AND a.detail ->> 'finding_key' IS NOT DISTINCT FROM NEW.finding_key
      AND a.detail ->> 'evidence_fingerprint' IS NOT DISTINCT FROM NEW.evidence_fingerprint
      AND a.detail ->> 'version' IS NOT DISTINCT FROM NEW.version::text
  ) THEN
    RAISE EXCEPTION 'TAX_RISK_EXPLANATION_UNAUDITED' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS tax_risk_explanation_requires_audit ON ludy_finance.tax_risk_explanation;
CREATE CONSTRAINT TRIGGER tax_risk_explanation_requires_audit
  AFTER INSERT ON ludy_finance.tax_risk_explanation
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.tax_risk_explanation_requires_audit();

REVOKE ALL ON FUNCTION ludy_finance.tax_risk_explanation_guard(), ludy_finance.tax_risk_explanation_requires_audit()
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
