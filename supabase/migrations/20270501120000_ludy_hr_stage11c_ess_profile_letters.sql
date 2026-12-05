-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6515, Stage 11C S11-3): Employee self-service profile/bank-change requests and employment/income verification PDF -> eSign.
-- Adds phone & emergency_contact to ludy_hr.payroll_employee, and creates two sealed-closed ESS tables:
--   1. ludy_hr.employee_profile_change_request
--   2. ludy_hr.employment_letter_request
-- Both carry apply_tenant_rls, le_scope, mcp_sealed_closed, member_vy_sealed_closed, write/delete guards, and PDPL erasure scrubbing.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Extend ludy_hr.payroll_employee with optional phone & emergency_contact
-- ============================================================================
ALTER TABLE ludy_hr.payroll_employee
  ADD COLUMN IF NOT EXISTS phone text NULL,
  ADD COLUMN IF NOT EXISTS emergency_contact text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'payroll_employee'
       AND con.conname = 'payroll_employee_phone_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.payroll_employee
      ADD CONSTRAINT payroll_employee_phone_len_ck
      CHECK (phone IS NULL OR pg_catalog.length(pg_catalog.btrim(phone)) BETWEEN 1 AND 40);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'payroll_employee'
       AND con.conname = 'payroll_employee_emergency_contact_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.payroll_employee
      ADD CONSTRAINT payroll_employee_emergency_contact_len_ck
      CHECK (emergency_contact IS NULL OR pg_catalog.length(pg_catalog.btrim(emergency_contact)) BETWEEN 1 AND 200);
  END IF;
END $$;

GRANT UPDATE (phone, emergency_contact) ON TABLE ludy_hr.payroll_employee TO ludy_tenant;

-- ============================================================================
-- 2. ludy_hr.employee_profile_change_request
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.employee_profile_change_request (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  requester_user_id uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  request_kind text NOT NULL DEFAULT 'contact' CHECK (request_kind IN ('bank_account', 'contact', 'address', 'emergency_contact')),
  proposed_bank_code text NULL CHECK (
    proposed_bank_code IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_bank_code)) BETWEEN 1 AND 32
  ),
  proposed_bank_name text NULL CHECK (
    proposed_bank_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_bank_name)) BETWEEN 1 AND 120
  ),
  proposed_bank_account_masked text NULL CHECK (
    proposed_bank_account_masked IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_bank_account_masked)) BETWEEN 1 AND 64
  ),
  proposed_bank_account_sealed text NULL CHECK (
    proposed_bank_account_sealed IS NULL
    OR (
      pg_catalog.length(proposed_bank_account_sealed) <= 1000
      AND proposed_bank_account_sealed ~ '^(?:ludy|crove):s1:[0-9a-f-]{36}:[A-Za-z0-9_-]+$'
    )
  ),
  proposed_phone text NULL CHECK (
    proposed_phone IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_phone)) BETWEEN 1 AND 40
  ),
  proposed_address text NULL CHECK (
    proposed_address IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_address)) BETWEEN 1 AND 500
  ),
  proposed_emergency_contact text NULL CHECK (
    proposed_emergency_contact IS NULL
    OR pg_catalog.length(pg_catalog.btrim(proposed_emergency_contact)) BETWEEN 1 AND 200
  ),
  reason text NULL CHECK (
    reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 1 AND 1000
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decision_note text NULL CHECK (
    decision_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  decided_by uuid NULL,
  decided_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_profile_change_request_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employee_profile_change_request_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS employee_profile_change_request_emp_idx
  ON ludy_hr.employee_profile_change_request (org_id, legal_entity_id, employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS employee_profile_change_request_status_idx
  ON ludy_hr.employee_profile_change_request (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS employee_profile_change_request_entity_idx
  ON ludy_hr.employee_profile_change_request (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employee_profile_change_request;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.employee_profile_change_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employee_profile_change_request ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.employee_profile_change_request_update_guard()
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
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'employee_profile_change_request: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id AND m.user_id = v_user;

  -- Allow PDPL erasure scrub by owner/admin once employee.erased_at is stamped.
  IF v_role IN ('owner', 'admin')
     AND NEW.status = OLD.status
     AND NEW.proposed_bank_code IS NULL
     AND NEW.proposed_bank_name IS NULL
     AND NEW.proposed_bank_account_masked IS NULL
     AND NEW.proposed_bank_account_sealed IS NULL
     AND NEW.proposed_phone IS NULL
     AND NEW.proposed_address IS NULL
     AND NEW.proposed_emergency_contact IS NULL
     AND NEW.reason IS NULL
     AND NEW.decision_note IS NULL
     AND (
       OLD.proposed_bank_code IS NOT NULL
       OR OLD.proposed_bank_name IS NOT NULL
       OR OLD.proposed_bank_account_masked IS NOT NULL
       OR OLD.proposed_bank_account_sealed IS NOT NULL
       OR OLD.proposed_phone IS NOT NULL
       OR OLD.proposed_address IS NOT NULL
       OR OLD.proposed_emergency_contact IS NOT NULL
       OR OLD.reason IS NOT NULL
       OR OLD.decision_note IS NOT NULL
     )
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.requester_user_id IS NOT DISTINCT FROM OLD.requester_user_id
     AND NEW.request_kind IS NOT DISTINCT FROM OLD.request_kind
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.requester_user_id IS DISTINCT FROM OLD.requester_user_id
     OR NEW.request_kind IS DISTINCT FROM OLD.request_kind
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'employee_profile_change_request: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  IF NEW.proposed_bank_code IS DISTINCT FROM OLD.proposed_bank_code
     OR NEW.proposed_bank_name IS DISTINCT FROM OLD.proposed_bank_name
     OR NEW.proposed_bank_account_masked IS DISTINCT FROM OLD.proposed_bank_account_masked
     OR NEW.proposed_bank_account_sealed IS DISTINCT FROM OLD.proposed_bank_account_sealed
     OR NEW.proposed_phone IS DISTINCT FROM OLD.proposed_phone
     OR NEW.proposed_address IS DISTINCT FROM OLD.proposed_address
     OR NEW.proposed_emergency_contact IS DISTINCT FROM OLD.proposed_emergency_contact
     OR NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'employee_profile_change_request: proposed payload is immutable' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'employee_profile_change_request: terminal request cannot change' USING ERRCODE = '42501';
  END IF;

  SELECT e.erased_at INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;
  IF v_emp_erased IS NOT NULL THEN
    RAISE EXCEPTION 'employee_profile_change_request: erased employee request cannot transition' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.decided_by IS NOT NULL
       OR NEW.decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'employee_profile_change_request: cancel cannot carry decision fields' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'employee_profile_change_request: caller cannot cancel request' USING ERRCODE = '42501';
  END IF;

  IF NEW.status IN ('approved', 'rejected') THEN
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'employee_profile_change_request: decision requires owner or admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.decided_by IS DISTINCT FROM v_user OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'employee_profile_change_request: decided_by must match caller' USING ERRCODE = '42501';
    END IF;
    IF ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id)
       AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
      RAISE EXCEPTION 'employee_profile_change_request: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'employee_profile_change_request: disallowed transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.employee_profile_change_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_profile_change_request_write_guard ON ludy_hr.employee_profile_change_request;
CREATE TRIGGER z_employee_profile_change_request_write_guard
  BEFORE UPDATE ON ludy_hr.employee_profile_change_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_profile_change_request_update_guard();
ALTER TABLE ludy_hr.employee_profile_change_request ENABLE ALWAYS TRIGGER z_employee_profile_change_request_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employee_profile_change_request_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PROFILE_CHANGE_REQUEST_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.employee_profile_change_request_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_profile_change_request_delete_guard ON ludy_hr.employee_profile_change_request;
CREATE TRIGGER z_employee_profile_change_request_delete_guard
  BEFORE DELETE ON ludy_hr.employee_profile_change_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_profile_change_request_delete_guard();
ALTER TABLE ludy_hr.employee_profile_change_request ENABLE ALWAYS TRIGGER z_employee_profile_change_request_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employee_profile_change_request');
REVOKE ALL ON TABLE ludy_hr.employee_profile_change_request FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.employee_profile_change_request TO ludy_tenant;
GRANT UPDATE (
  status,
  proposed_bank_code,
  proposed_bank_name,
  proposed_bank_account_masked,
  proposed_bank_account_sealed,
  proposed_phone,
  proposed_address,
  proposed_emergency_contact,
  reason,
  decision_note,
  decided_by,
  decided_at,
  updated_at
) ON TABLE ludy_hr.employee_profile_change_request TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_profile_change_request_select ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY hr_profile_change_request_select ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_profile_change_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_profile_change_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_profile_change_request_insert ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY hr_profile_change_request_insert ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND status = ''pending'' '
    '  AND decided_by IS NULL '
    '  AND decided_at IS NULL '
    '  AND decision_note IS NULL '
    '  AND (requester_user_id IS NULL OR requester_user_id = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_profile_change_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS hr_profile_change_request_update ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY hr_profile_change_request_update ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_profile_change_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(org_id, employee_id) AND status = ''pending'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_profile_change_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(org_id, employee_id) AND status = ''cancelled'' AND decided_by IS NULL AND decided_at IS NULL AND decision_note IS NULL)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_profile_change_request_delete ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY hr_profile_change_request_delete ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.employee_profile_change_request';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.employee_profile_change_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;

-- ============================================================================
-- 3. ludy_hr.employment_letter_request
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.employment_letter_request (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  requester_user_id uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  letter_kind text NOT NULL DEFAULT 'employment_verification' CHECK (letter_kind IN ('employment_verification', 'income_verification')),
  include_salary boolean NOT NULL DEFAULT false,
  purpose text NULL CHECK (
    purpose IS NULL
    OR pg_catalog.length(pg_catalog.btrim(purpose)) BETWEEN 1 AND 500
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'issued', 'cancelled')),
  decision_note text NULL CHECK (
    decision_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  decided_by uuid NULL,
  decided_at timestamptz NULL,
  sign_envelope_id uuid NULL,
  pdf_file_id uuid NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employment_letter_request_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT employment_letter_request_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT employment_letter_request_salary_kind_ck
    CHECK (letter_kind = 'income_verification' OR include_salary = false)
);

CREATE INDEX IF NOT EXISTS employment_letter_request_emp_idx
  ON ludy_hr.employment_letter_request (org_id, legal_entity_id, employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS employment_letter_request_status_idx
  ON ludy_hr.employment_letter_request (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS employment_letter_request_entity_idx
  ON ludy_hr.employment_letter_request (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS employment_letter_request_sign_idx
  ON ludy_hr.employment_letter_request (org_id, sign_envelope_id)
  WHERE sign_envelope_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.employment_letter_request;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.employment_letter_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.employment_letter_request ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.employment_letter_request_update_guard()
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
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'employment_letter_request: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id AND m.user_id = v_user;

  -- Allow PDPL erasure scrub by owner/admin once employee.erased_at is stamped.
  IF v_role IN ('owner', 'admin')
     AND NEW.status = OLD.status
     AND NEW.purpose IS NULL
     AND NEW.decision_note IS NULL
     AND (OLD.purpose IS NOT NULL OR OLD.decision_note IS NOT NULL)
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.requester_user_id IS NOT DISTINCT FROM OLD.requester_user_id
     AND NEW.letter_kind IS NOT DISTINCT FROM OLD.letter_kind
     AND NEW.include_salary IS NOT DISTINCT FROM OLD.include_salary
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
     AND NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.requester_user_id IS DISTINCT FROM OLD.requester_user_id
     OR NEW.letter_kind IS DISTINCT FROM OLD.letter_kind
     OR NEW.include_salary IS DISTINCT FROM OLD.include_salary
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'employment_letter_request: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
     AND NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'employment_letter_request: terminal request cannot change' USING ERRCODE = '42501';
  END IF;

  SELECT e.erased_at INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;
  IF v_emp_erased IS NOT NULL THEN
    RAISE EXCEPTION 'employment_letter_request: erased employee request cannot transition' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'issued' THEN
    -- Once issued, only attaching sign_envelope_id / pdf_file_id when currently NULL is allowed by owner/admin.
    IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'employment_letter_request: only owner or admin can link eSign envelope' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'issued'
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND (OLD.sign_envelope_id IS NULL OR NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id)
       AND (OLD.pdf_file_id IS NULL OR NEW.pdf_file_id IS NOT DISTINCT FROM OLD.pdf_file_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'employment_letter_request: issued request cannot change decision or overwrite existing envelope' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF OLD.status NOT IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'employment_letter_request: invalid cancel transition' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'approved' AND (v_role IS NULL OR v_role NOT IN ('owner', 'admin')) THEN
      RAISE EXCEPTION 'employment_letter_request: only owner or admin can cancel approved letter' USING ERRCODE = '42501';
    END IF;
    IF NEW.sign_envelope_id IS NOT NULL OR NEW.pdf_file_id IS NOT NULL THEN
      RAISE EXCEPTION 'employment_letter_request: cancelled request cannot carry envelope or file' USING ERRCODE = '42501';
    END IF;
    IF OLD.status = 'pending' AND (
       NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.decided_by IS NOT NULL
       OR NEW.decided_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'employment_letter_request: cancel cannot carry decision fields' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'employment_letter_request: caller cannot cancel request' USING ERRCODE = '42501';
  END IF;

  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'employment_letter_request: decision requires owner or admin' USING ERRCODE = '42501';
  END IF;

  IF ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id)
     AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
    RAISE EXCEPTION 'employment_letter_request: self-approval forbidden' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'issued') THEN
    IF NEW.decided_by IS DISTINCT FROM v_user OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'employment_letter_request: decided_by must match caller' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IN ('approved', 'rejected') AND (NEW.sign_envelope_id IS NOT NULL OR NEW.pdf_file_id IS NOT NULL) THEN
      RAISE EXCEPTION 'employment_letter_request: only issued requests can attach envelope or pdf' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'approved' AND NEW.status = 'issued' THEN
    IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
      RAISE EXCEPTION 'employment_letter_request: approved decision stamp is immutable' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'employment_letter_request: disallowed transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.employment_letter_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employment_letter_request_write_guard ON ludy_hr.employment_letter_request;
CREATE TRIGGER z_employment_letter_request_write_guard
  BEFORE UPDATE ON ludy_hr.employment_letter_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employment_letter_request_update_guard();
ALTER TABLE ludy_hr.employment_letter_request ENABLE ALWAYS TRIGGER z_employment_letter_request_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.employment_letter_request_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_EMPLOYMENT_LETTER_REQUEST_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.employment_letter_request_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employment_letter_request_delete_guard ON ludy_hr.employment_letter_request;
CREATE TRIGGER z_employment_letter_request_delete_guard
  BEFORE DELETE ON ludy_hr.employment_letter_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employment_letter_request_delete_guard();
ALTER TABLE ludy_hr.employment_letter_request ENABLE ALWAYS TRIGGER z_employment_letter_request_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employment_letter_request');
REVOKE ALL ON TABLE ludy_hr.employment_letter_request FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.employment_letter_request TO ludy_tenant;
GRANT UPDATE (
  purpose,
  status,
  decision_note,
  decided_by,
  decided_at,
  sign_envelope_id,
  pdf_file_id,
  updated_at
) ON TABLE ludy_hr.employment_letter_request TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employment_letter_request_select ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY hr_employment_letter_request_select ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employment_letter_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employment_letter_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employment_letter_request_insert ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY hr_employment_letter_request_insert ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND status = ''pending'' '
    '  AND decided_by IS NULL '
    '  AND decided_at IS NULL '
    '  AND decision_note IS NULL '
    '  AND sign_envelope_id IS NULL '
    '  AND pdf_file_id IS NULL '
    '  AND (requester_user_id IS NULL OR requester_user_id = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employment_letter_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employment_letter_request_update ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY hr_employment_letter_request_update ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employment_letter_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(org_id, employee_id) AND status = ''pending'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employment_letter_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(org_id, employee_id) AND status = ''cancelled'' AND decided_by IS NULL AND decided_at IS NULL AND decision_note IS NULL AND sign_envelope_id IS NULL AND pdf_file_id IS NULL)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_employment_letter_request_delete ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY hr_employment_letter_request_delete ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.employment_letter_request';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.employment_letter_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
