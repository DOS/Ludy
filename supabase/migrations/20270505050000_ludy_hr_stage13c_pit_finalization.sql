-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 13C (#6742, S13-3): Annual PIT finalization checklist & 08/UQ-QTT-TNCN authorization to Ludy Sign.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.pit_finalization_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  tax_year integer NOT NULL CHECK (tax_year BETWEEN 2020 AND 2100),
  employee_id uuid NOT NULL,
  eligibility_status text NOT NULL DEFAULT 'unverified' CHECK (
    eligibility_status IN (
      'eligible',
      'ineligible_mid_year',
      'ineligible_multi_income',
      'ineligible_ended',
      'ineligible_flat_tax',
      'unverified'
    )
  ),
  continuous_12m boolean NOT NULL DEFAULT false,
  single_income_attested boolean NOT NULL DEFAULT false,
  authorization_status text NOT NULL DEFAULT 'not_requested' CHECK (
    authorization_status IN (
      'not_requested',
      'pending_employee',
      'pending_sign',
      'authorized',
      'declined',
      'not_applicable'
    )
  ),
  -- Logical reference to ludy_sign.envelope (zero cross-schema FK per ADR-0050).
  sign_envelope_id uuid NULL,
  signed_pdf_file_id uuid NULL,
  certificate_03_issued boolean NOT NULL DEFAULT false,
  certificate_03_ref text NULL CHECK (
    certificate_03_ref IS NULL
    OR pg_catalog.length(pg_catalog.btrim(certificate_03_ref)) BETWEEN 1 AND 120
  ),
  employee_note text NULL CHECK (
    employee_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(employee_note)) BETWEEN 1 AND 1000
  ),
  hr_note text NULL CHECK (
    hr_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(hr_note)) BETWEEN 1 AND 1000
  ),
  attested_at timestamptz NULL,
  decided_by uuid NULL,
  decided_at timestamptz NULL,
  erased_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT pit_finalization_item_year_emp_uq UNIQUE (org_id, tax_year, employee_id),
  CONSTRAINT pit_finalization_item_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT pit_finalization_item_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS pit_finalization_item_emp_fk_idx
  ON ludy_hr.pit_finalization_item (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS pit_finalization_item_year_status_idx
  ON ludy_hr.pit_finalization_item (org_id, legal_entity_id, tax_year, authorization_status);

CREATE INDEX IF NOT EXISTS pit_finalization_item_emp_year_idx
  ON ludy_hr.pit_finalization_item (org_id, employee_id, tax_year);

CREATE INDEX IF NOT EXISTS pit_finalization_item_entity_idx
  ON ludy_hr.pit_finalization_item (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS pit_finalization_item_sign_idx
  ON ludy_hr.pit_finalization_item (org_id, sign_envelope_id)
  WHERE sign_envelope_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.pit_finalization_item;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.pit_finalization_item
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.pit_finalization_item ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.pit_finalization_item_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_status text;
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'HR_PIT_FINALIZATION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT m.role
    INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.tax_year IS DISTINCT FROM OLD.tax_year
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PIT_FINALIZATION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.eligibility_status IS NOT DISTINCT FROM OLD.eligibility_status
     AND NEW.continuous_12m IS NOT DISTINCT FROM OLD.continuous_12m
     AND NEW.single_income_attested IS NOT DISTINCT FROM OLD.single_income_attested
     AND NEW.authorization_status IS NOT DISTINCT FROM OLD.authorization_status
     AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
     AND NEW.signed_pdf_file_id IS NOT DISTINCT FROM OLD.signed_pdf_file_id
     AND NEW.certificate_03_issued IS NOT DISTINCT FROM OLD.certificate_03_issued
     AND NEW.certificate_03_ref IS NOT DISTINCT FROM OLD.certificate_03_ref
     AND NEW.employee_note IS NOT DISTINCT FROM OLD.employee_note
     AND NEW.hr_note IS NOT DISTINCT FROM OLD.hr_note
     AND NEW.attested_at IS NOT DISTINCT FROM OLD.attested_at
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.erased_at IS NOT DISTINCT FROM OLD.erased_at THEN
    RETURN NEW;
  END IF;

  IF OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_PIT_FINALIZATION_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  SELECT e.status, e.erased_at
    INTO v_emp_status, v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- Allow PDPL erasure scrub by owner/admin once employee.erased_at is stamped.
  IF v_emp_erased IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.erased_at IS NOT NULL
       AND NEW.employee_note IS NULL
       AND NEW.hr_note IS NULL
       AND NEW.certificate_03_ref IS NULL
       AND NEW.eligibility_status IS NOT DISTINCT FROM OLD.eligibility_status
       AND NEW.continuous_12m IS NOT DISTINCT FROM OLD.continuous_12m
       AND NEW.single_income_attested IS NOT DISTINCT FROM OLD.single_income_attested
       AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
       AND NEW.signed_pdf_file_id IS NOT DISTINCT FROM OLD.signed_pdf_file_id
       AND NEW.certificate_03_issued IS NOT DISTINCT FROM OLD.certificate_03_issued
       AND NEW.attested_at IS NOT DISTINCT FROM OLD.attested_at
       AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND (
         NEW.authorization_status IS NOT DISTINCT FROM OLD.authorization_status
         OR (
           OLD.authorization_status IN ('not_requested', 'pending_employee', 'pending_sign')
           AND NEW.authorization_status = 'not_applicable'
         )
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PIT_FINALIZATION_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF NEW.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_PIT_FINALIZATION_ERASE_REQUIRES_EMPLOYEE_ERASE' USING ERRCODE = '23514';
  END IF;

  IF v_role IN ('owner', 'admin') THEN
    RETURN NEW;
  END IF;

  -- Linked member may only update own attestation fields and move status to pending_employee.
  IF v_role = 'member' AND ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
    IF v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_PIT_FINALIZATION_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF OLD.authorization_status NOT IN ('not_requested', 'pending_employee')
       OR NEW.authorization_status <> 'pending_employee'
       OR NEW.attested_at IS NULL
       OR NEW.eligibility_status IS DISTINCT FROM OLD.eligibility_status
       OR NEW.continuous_12m IS DISTINCT FROM OLD.continuous_12m
       OR NEW.sign_envelope_id IS DISTINCT FROM OLD.sign_envelope_id
       OR NEW.signed_pdf_file_id IS DISTINCT FROM OLD.signed_pdf_file_id
       OR NEW.certificate_03_issued IS DISTINCT FROM OLD.certificate_03_issued
       OR NEW.certificate_03_ref IS DISTINCT FROM OLD.certificate_03_ref
       OR NEW.hr_note IS DISTINCT FROM OLD.hr_note
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
      RAISE EXCEPTION 'HR_PIT_FINALIZATION_SELF_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_PIT_FINALIZATION_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pit_finalization_item_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pit_finalization_item_write_guard ON ludy_hr.pit_finalization_item;
CREATE TRIGGER z_pit_finalization_item_write_guard
  BEFORE UPDATE ON ludy_hr.pit_finalization_item
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pit_finalization_item_write_guard();
ALTER TABLE ludy_hr.pit_finalization_item ENABLE ALWAYS TRIGGER z_pit_finalization_item_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.pit_finalization_item_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PIT_FINALIZATION_ITEM_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pit_finalization_item_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pit_finalization_item_delete_guard ON ludy_hr.pit_finalization_item;
CREATE TRIGGER z_pit_finalization_item_delete_guard
  BEFORE DELETE ON ludy_hr.pit_finalization_item
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pit_finalization_item_delete_guard();
ALTER TABLE ludy_hr.pit_finalization_item ENABLE ALWAYS TRIGGER z_pit_finalization_item_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.pit_finalization_item');
REVOKE ALL ON TABLE ludy_hr.pit_finalization_item FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.pit_finalization_item TO ludy_tenant;
GRANT UPDATE (
  eligibility_status,
  continuous_12m,
  single_income_attested,
  authorization_status,
  sign_envelope_id,
  signed_pdf_file_id,
  certificate_03_issued,
  certificate_03_ref,
  employee_note,
  hr_note,
  attested_at,
  decided_by,
  decided_at,
  erased_at,
  updated_at
) ON TABLE ludy_hr.pit_finalization_item TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_pit_finalization_item_select ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY hr_pit_finalization_item_select ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_pit_finalization_item_insert ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY hr_pit_finalization_item_insert ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND erased_at IS NULL '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR ('
    '      EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND ludy_hr.is_self_employee(org_id, employee_id) '
    '      AND eligibility_status = ''unverified'' '
    '      AND continuous_12m = false '
    '      AND authorization_status = ''pending_employee'' '
    '      AND attested_at IS NOT NULL '
    '      AND sign_envelope_id IS NULL '
    '      AND signed_pdf_file_id IS NULL '
    '      AND certificate_03_issued = false '
    '      AND certificate_03_ref IS NULL '
    '      AND hr_note IS NULL '
    '      AND decided_by IS NULL '
    '      AND decided_at IS NULL '
    '      AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e WHERE e.org_id = pit_finalization_item.org_id AND e.id = pit_finalization_item.employee_id AND e.status = ''active'' AND e.erased_at IS NULL)'
    '    )'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS hr_pit_finalization_item_update ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY hr_pit_finalization_item_update ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id) AND authorization_status IN (''not_requested'', ''pending_employee'') AND erased_at IS NULL)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pit_finalization_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '    AND ludy_hr.is_self_employee(org_id, employee_id) '
    '    AND authorization_status = ''pending_employee'' '
    '    AND attested_at IS NOT NULL '
    '    AND sign_envelope_id IS NULL '
    '    AND signed_pdf_file_id IS NULL '
    '    AND certificate_03_issued = false '
    '    AND certificate_03_ref IS NULL '
    '    AND hr_note IS NULL '
    '    AND decided_by IS NULL '
    '    AND decided_at IS NULL '
    '    AND erased_at IS NULL'
    '  )'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_pit_finalization_item_delete ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY hr_pit_finalization_item_delete ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.pit_finalization_item';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.pit_finalization_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
