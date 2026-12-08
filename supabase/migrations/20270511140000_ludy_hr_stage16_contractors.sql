-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7406, Stage 16a): CTV/freelancer/seasonal contractor directory, SubjectVault PII sealing,
-- 08/CK-TNCN tax commitment tracking, contractor payouts schema, and 10-year PDPL/Accounting retention guard.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.contractor
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.contractor (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  display_name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(display_name)) > 0),
  residency_status text NOT NULL DEFAULT 'resident' CHECK (residency_status IN ('resident', 'non_resident')),
  service_category text,
  email text,
  phone text,
  bank_code text,
  national_id_sealed text CHECK (national_id_sealed IS NULL OR national_id_sealed ~ '^ludy:s1:'),
  tax_code_sealed text CHECK (tax_code_sealed IS NULL OR tax_code_sealed ~ '^ludy:s1:'),
  bank_account_sealed text CHECK (bank_account_sealed IS NULL OR bank_account_sealed ~ '^ludy:s1:'),
  has_tax_code boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'ended')),
  ended_on date,
  erased_at timestamptz,
  notes text,
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT contractor_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT contractor_ended_ck CHECK ((status = 'ended') = (ended_on IS NOT NULL)),
  CONSTRAINT contractor_erased_ck CHECK (erased_at IS NULL OR status = 'ended')
);

CREATE INDEX IF NOT EXISTS contractor_org_entity_status_idx
  ON ludy_hr.contractor (org_id, legal_entity_id, status);

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.contractor');
REVOKE ALL ON TABLE ludy_hr.contractor FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.contractor FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_hr.contractor TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.contractor';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.contractor AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.contractor';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.contractor AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS owner_admin ON ludy_hr.contractor';
  EXECUTE
    'CREATE POLICY owner_admin ON ludy_hr.contractor AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS contractor_delete ON ludy_hr.contractor';
  EXECUTE
    'CREATE POLICY contractor_delete ON ludy_hr.contractor AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. ludy_hr.contractor_commitment (08/CK-TNCN)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.contractor_commitment (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  contractor_id uuid NOT NULL,
  tax_year integer NOT NULL CHECK (tax_year BETWEEN 2020 AND 2100),
  commitment_code text NOT NULL DEFAULT '08/CK-TNCN' CHECK (commitment_code = '08/CK-TNCN'),
  signed_on date NOT NULL,
  estimated_annual_income_below_threshold boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at timestamptz,
  notes text,
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT contractor_commitment_contractor_fk FOREIGN KEY (org_id, contractor_id)
    REFERENCES ludy_hr.contractor (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS contractor_commitment_active_uq
  ON ludy_hr.contractor_commitment (org_id, contractor_id, tax_year)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS contractor_commitment_org_contractor_idx
  ON ludy_hr.contractor_commitment (org_id, contractor_id, tax_year);

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.contractor_commitment');
REVOKE ALL ON TABLE ludy_hr.contractor_commitment FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.contractor_commitment FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_hr.contractor_commitment TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.contractor_commitment';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.contractor_commitment AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.contractor_commitment';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.contractor_commitment AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (EXISTS (SELECT 1 FROM ludy_hr.contractor c WHERE c.org_id = contractor_commitment.org_id AND c.id = contractor_commitment.contractor_id '
    '  AND (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR c.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])))) '
    'WITH CHECK (EXISTS (SELECT 1 FROM ludy_hr.contractor c WHERE c.org_id = contractor_commitment.org_id AND c.id = contractor_commitment.contractor_id '
    '  AND (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR c.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))))';

  EXECUTE 'DROP POLICY IF EXISTS owner_admin ON ludy_hr.contractor_commitment';
  EXECUTE
    'CREATE POLICY owner_admin ON ludy_hr.contractor_commitment AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor_commitment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor_commitment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS contractor_commitment_delete ON ludy_hr.contractor_commitment';
  EXECUTE
    'CREATE POLICY contractor_commitment_delete ON ludy_hr.contractor_commitment AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. ludy_hr.contractor_payout
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.contractor_payout (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  contractor_id uuid NOT NULL,
  payout_month text NOT NULL CHECK (payout_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  payout_date date NOT NULL,
  description text NOT NULL,
  cost_function text NOT NULL DEFAULT 'admin' CHECK (cost_function IN ('admin', 'sales', 'production', 'overhead', 'construction')),
  gross_amount numeric(18,0) NOT NULL CHECK (gross_amount >= 0),
  pit_rate numeric(5,4) NOT NULL CHECK (pit_rate = 0 OR pit_rate = 0.1 OR pit_rate = 0.2),
  pit_amount numeric(18,0) NOT NULL CHECK (pit_amount >= 0 AND pit_amount <= gross_amount),
  net_amount numeric(18,0) NOT NULL CHECK (net_amount = gross_amount - pit_amount),
  exemption_commitment_id uuid,
  split_payment_warning boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'paid', 'void')),
  approved_by uuid,
  approved_at timestamptz,
  paid_on date,
  payment_method text NOT NULL DEFAULT 'bank' CHECK (payment_method IN ('bank', 'cash')),
  finance_proposal_id uuid,
  notes text,
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT contractor_payout_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT contractor_payout_contractor_fk FOREIGN KEY (org_id, contractor_id)
    REFERENCES ludy_hr.contractor (org_id, id) ON DELETE CASCADE,
  CONSTRAINT contractor_payout_commitment_fk FOREIGN KEY (org_id, exemption_commitment_id)
    REFERENCES ludy_hr.contractor_commitment (org_id, id)
);

CREATE INDEX IF NOT EXISTS contractor_payout_org_entity_month_idx
  ON ludy_hr.contractor_payout (org_id, legal_entity_id, payout_month);

CREATE INDEX IF NOT EXISTS contractor_payout_org_contractor_date_idx
  ON ludy_hr.contractor_payout (org_id, contractor_id, payout_date DESC);

CREATE INDEX IF NOT EXISTS contractor_payout_org_commitment_idx
  ON ludy_hr.contractor_payout (org_id, exemption_commitment_id)
  WHERE exemption_commitment_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.contractor_payout');
REVOKE ALL ON TABLE ludy_hr.contractor_payout FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.contractor_payout FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON TABLE ludy_hr.contractor_payout TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.contractor_payout';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.contractor_payout AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.contractor_payout';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.contractor_payout AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS owner_admin ON ludy_hr.contractor_payout';
  EXECUTE
    'CREATE POLICY owner_admin ON ludy_hr.contractor_payout AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor_payout.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m '
    '        WHERE m.org_id = contractor_payout.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS contractor_payout_delete ON ludy_hr.contractor_payout';
  EXECUTE
    'CREATE POLICY contractor_payout_delete ON ludy_hr.contractor_payout AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 4. 10-year retention guard trigger on ludy_hr.contractor
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.contractor_retention_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_latest_payout date;
  v_anchor date;
  v_anchor_year int;
  v_target_year int;
  v_until date;
  v_vn_day date;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.erased_at IS NOT NULL THEN
    IF NEW.erased_at IS NULL THEN
      RAISE EXCEPTION 'erased contractor record cannot clear erased_at' USING ERRCODE = '23514';
    END IF;
    IF NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
      RAISE EXCEPTION 'erased contractor record cannot change erased_at' USING ERRCODE = '23514';
    END IF;
    IF NEW.ended_on IS DISTINCT FROM OLD.ended_on THEN
      RAISE EXCEPTION 'erased contractor record cannot change ended_on' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'erased contractor record cannot change status' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.erased_at IS NOT NULL THEN
    IF NEW.status IS DISTINCT FROM 'ended' OR NEW.ended_on IS NULL THEN
      RAISE EXCEPTION 'contractor cannot be erased before engagement has ended' USING ERRCODE = '23514';
    END IF;
    SELECT pg_catalog.max(p.payout_date) INTO v_latest_payout
    FROM ludy_hr.contractor_payout p
    WHERE p.org_id = NEW.org_id AND p.contractor_id = NEW.id;

    v_anchor := GREATEST(NEW.ended_on, COALESCE(v_latest_payout, NEW.ended_on));
    v_anchor_year := extract(year FROM v_anchor)::int;
    v_target_year := v_anchor_year + 10;
    IF extract(month FROM v_anchor)::int = 2
       AND extract(day FROM v_anchor)::int = 29
       AND NOT ((v_target_year % 4 = 0 AND v_target_year % 100 <> 0) OR (v_target_year % 400 = 0)) THEN
      v_until := pg_catalog.make_date(v_target_year, 3, 1);
    ELSE
      v_until := (v_anchor + interval '10 years')::date;
    END IF;
    v_vn_day := ((NEW.erased_at AT TIME ZONE 'UTC') + interval '7 hours')::date;
    IF v_vn_day <= v_until THEN
      RAISE EXCEPTION 'contractor retention period has not passed (anchor %, retention until %)', v_anchor, v_until USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.contractor_retention_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_contractor_retention ON ludy_hr.contractor;
CREATE TRIGGER b_contractor_retention BEFORE INSERT OR UPDATE ON ludy_hr.contractor
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.contractor_retention_guard();
