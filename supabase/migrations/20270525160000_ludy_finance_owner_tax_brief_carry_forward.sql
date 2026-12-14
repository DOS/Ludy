-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8732, BRIEF-1, Refs #8572):
-- 1. Append-only ludy_finance.owner_tax_confirmation: 1-page owner tax confirmation brief sign-off
--    with SHA-256 ledger_fingerprint (for read-time auto-invalidation on late postings), brief_sha256,
--    PII-free brief_snapshot, owner-only write guard, and deferred audit constraint trigger.
-- 2. ludy_finance.period_carry_forward: bounded open-item carry-forward snapshots created inside
--    finance.period.lock for the next month and dismissed on finance.period.unlock.
-- Both tables are retained with the books on org purge (Accounting Law 88/2015, Art. 41).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.owner_tax_confirmation (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.owner_tax_confirmation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period text NOT NULL CHECK (period ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  ledger_fingerprint text NOT NULL CHECK (ledger_fingerprint ~ '^[0-9a-f]{64}$'),
  brief_sha256 text NOT NULL CHECK (brief_sha256 ~ '^[0-9a-f]{64}$'),
  brief_snapshot jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(brief_snapshot) = 'object'),
  confirmed_by uuid NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  risk_level text NOT NULL CHECK (risk_level IN ('R2', 'R3')),
  PRIMARY KEY (org_id, id),
  CONSTRAINT owner_tax_confirmation_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);

-- Non-partial leading index covering FK (org_id, legal_entity_id) and latest-confirmation lookup.
CREATE INDEX IF NOT EXISTS owner_tax_confirmation_entity_period_idx
  ON ludy_finance.owner_tax_confirmation (org_id, legal_entity_id, period, confirmed_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.owner_tax_confirmation', true);
SELECT ludy_kernel.make_append_only('ludy_finance.owner_tax_confirmation');

REVOKE ALL ON TABLE ludy_finance.owner_tax_confirmation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.owner_tax_confirmation TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.owner_tax_confirmation;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.owner_tax_confirmation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.owner_tax_confirmation ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.owner_tax_confirmation;
CREATE POLICY le_scope ON ludy_finance.owner_tax_confirmation AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

CREATE OR REPLACE FUNCTION ludy_finance.owner_tax_confirmation_guard()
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
  -- no product path writes from system context, and owner_tax_confirmation_requires_audit blocks commit without a user audit row.
  IF v_org IS NOT NULL AND v_org = NEW.org_id AND v_actor = 'system' THEN
    RETURN NULL;
  END IF;
  IF v_org IS NULL
     OR v_org IS DISTINCT FROM NEW.org_id
     OR v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_user_id() IS DISTINCT FROM NEW.confirmed_by
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = NEW.confirmed_by
         AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'OWNER_TAX_CONFIRMATION_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only finance.tax_brief.confirm, run by an owner user, records an owner tax confirmation';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS owner_tax_confirmation_guard ON ludy_finance.owner_tax_confirmation;
CREATE TRIGGER owner_tax_confirmation_guard AFTER INSERT ON ludy_finance.owner_tax_confirmation
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.owner_tax_confirmation_guard();

CREATE OR REPLACE FUNCTION ludy_finance.owner_tax_confirmation_requires_audit()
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
      AND a.command = 'finance.tax_brief.confirm'
      AND a.outcome = 'ok'
      AND a.actor_type = 'user'
      AND a.actor_id = NEW.confirmed_by
      AND a.occurred_at = pg_catalog.now()
      AND a.detail ->> 'period' IS NOT DISTINCT FROM NEW.period
      AND pg_catalog.lower(a.detail ->> 'legal_entity_id') IS NOT DISTINCT FROM NEW.legal_entity_id::text
      AND a.detail ->> 'ledger_fingerprint' IS NOT DISTINCT FROM NEW.ledger_fingerprint
      AND a.detail ->> 'brief_sha256' IS NOT DISTINCT FROM NEW.brief_sha256
      AND a.detail ->> 'risk_level' IS NOT DISTINCT FROM NEW.risk_level
  ) THEN
    RAISE EXCEPTION 'OWNER_TAX_CONFIRMATION_UNAUDITED' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS owner_tax_confirmation_requires_audit ON ludy_finance.owner_tax_confirmation;
CREATE CONSTRAINT TRIGGER owner_tax_confirmation_requires_audit
  AFTER INSERT ON ludy_finance.owner_tax_confirmation
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.owner_tax_confirmation_requires_audit();

REVOKE ALL ON FUNCTION ludy_finance.owner_tax_confirmation_guard(), ludy_finance.owner_tax_confirmation_requires_audit()
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.period_carry_forward
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.period_carry_forward (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  from_month text NOT NULL CHECK (from_month ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  to_month text NOT NULL CHECK (to_month ~ '^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$'),
  item_kind text NOT NULL CHECK (item_kind IN ('missing_invoice', 'unresolved_finding', 'unlinked_bank_line')),
  source_ref text NOT NULL CHECK (char_length(source_ref) BETWEEN 1 AND 160 AND source_ref = pg_catalog.btrim(source_ref) AND source_ref !~ '[[:cntrl:]]'),
  summary_code text NOT NULL CHECK (char_length(summary_code) BETWEEN 1 AND 80 AND summary_code = pg_catalog.btrim(summary_code) AND summary_code !~ '[[:cntrl:]]'),
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(metadata) = 'object'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  resolved_at timestamptz,
  resolved_by uuid,
  PRIMARY KEY (org_id, id),
  CONSTRAINT period_carry_forward_source_uniq UNIQUE (org_id, legal_entity_id, from_month, item_kind, source_ref),
  CONSTRAINT period_carry_forward_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT period_carry_forward_month_order CHECK (to_month > from_month),
  CONSTRAINT period_carry_forward_resolved_state CHECK (
    (status = 'open' AND resolved_at IS NULL AND resolved_by IS NULL)
    OR (status IN ('resolved', 'dismissed') AND resolved_at IS NOT NULL)
  )
);

-- Non-partial leading indexes covering FK (org_id, legal_entity_id), list by to_month, and unlock cleanup by from_month.
CREATE INDEX IF NOT EXISTS period_carry_forward_entity_to_month_status_idx
  ON ludy_finance.period_carry_forward (org_id, legal_entity_id, to_month, status);
CREATE INDEX IF NOT EXISTS period_carry_forward_entity_from_month_status_idx
  ON ludy_finance.period_carry_forward (org_id, legal_entity_id, from_month, status);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.period_carry_forward', true);

REVOKE ALL ON TABLE ludy_finance.period_carry_forward FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_finance.period_carry_forward TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.period_carry_forward;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.period_carry_forward
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.period_carry_forward ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.period_carry_forward;
CREATE POLICY le_scope ON ludy_finance.period_carry_forward AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
