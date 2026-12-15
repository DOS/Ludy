-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #8905, TT58-1, Refs #8461):
-- Append-only ludy_finance.micro_enterprise_profile: dated Circular 58/2026/TT-BTC micro-enterprise
-- opt-in profiles (View-Over-TT133 pattern, mirroring household_profile).
-- Kept with the books on org purge (Accounting Law 88/2015, Art. 41).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_finance.micro_enterprise_profile (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  effective_from date NOT NULL CHECK (effective_from >= DATE '2026-07-01'),
  enabled boolean NOT NULL,
  vat_method text NOT NULL CHECK (vat_method IN ('deduction', 'percentage')),
  cit_method text NOT NULL CHECK (cit_method IN ('income', 'percentage')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT micro_enterprise_profile_entity_date_uq UNIQUE (org_id, legal_entity_id, effective_from),
  CONSTRAINT micro_enterprise_profile_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);

-- Non-partial leading composite index covering FK (org_id, legal_entity_id) and latest-profile lookup.
CREATE INDEX IF NOT EXISTS micro_enterprise_profile_entity_effective_idx
  ON ludy_finance.micro_enterprise_profile (org_id, legal_entity_id, effective_from DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.micro_enterprise_profile', true);
SELECT ludy_kernel.make_append_only('ludy_finance.micro_enterprise_profile');

REVOKE ALL ON TABLE ludy_finance.micro_enterprise_profile FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.micro_enterprise_profile TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.micro_enterprise_profile;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.micro_enterprise_profile
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.micro_enterprise_profile ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.micro_enterprise_profile;
CREATE POLICY le_scope ON ludy_finance.micro_enterprise_profile AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

-- Defense-in-depth: households use Circular 152 (household_profile), never micro_enterprise_profile.
-- AFTER INSERT so cross-org or out-of-scope writes fail on RLS/FK before this trigger runs.
CREATE OR REPLACE FUNCTION ludy_finance.micro_enterprise_profile_kind()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.legal_entity e
    WHERE e.org_id = NEW.org_id
      AND e.id = NEW.legal_entity_id
      AND e.kind = 'household'
  ) THEN
    RAISE EXCEPTION 'TT58_HOUSEHOLD_NOT_ELIGIBLE' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.micro_enterprise_profile_kind()
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS micro_enterprise_profile_kind ON ludy_finance.micro_enterprise_profile;
CREATE TRIGGER micro_enterprise_profile_kind AFTER INSERT ON ludy_finance.micro_enterprise_profile
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.micro_enterprise_profile_kind();
ALTER TABLE ludy_finance.micro_enterprise_profile ENABLE ALWAYS TRIGGER micro_enterprise_profile_kind;
