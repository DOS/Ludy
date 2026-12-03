-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6010, Stage 9B): BHXH sickness/maternity leave requests (`sickness_bhxh`, `maternity_bhxh` +
-- optional hospital claim metadata), employee self-service PIT dependent registration drafts
-- (`ludy_hr.dependent_request`), and optional birth_date / sealed identifier columns on
-- `ludy_hr.payroll_dependent` for 20-DK-TH-TCT & child age-18 expiry alerts.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Extend ludy_hr.leave_request for BHXH sickness & maternity claims
-- ============================================================================
DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT con.conname
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'leave_request'
       AND con.contype = 'c'
       AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%annual_leave%'
       AND con.conname <> 'leave_request_kind_check'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_hr.leave_request DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'leave_request'
       AND con.conname = 'leave_request_kind_check'
       AND pg_catalog.pg_get_constraintdef(con.oid) LIKE '%sickness_bhxh%'
  ) THEN
    ALTER TABLE ludy_hr.leave_request DROP CONSTRAINT IF EXISTS leave_request_kind_check;
    ALTER TABLE ludy_hr.leave_request
      ADD CONSTRAINT leave_request_kind_check
      CHECK (kind IN ('annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh'));
  END IF;
END $$;

ALTER TABLE ludy_hr.leave_request
  ADD COLUMN IF NOT EXISTS hospital_discharge_on date NULL,
  ADD COLUMN IF NOT EXISTS bhxh_certificate_no text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'leave_request'
       AND con.conname = 'leave_request_bhxh_cert_len_ck'
  ) THEN
    ALTER TABLE ludy_hr.leave_request
      ADD CONSTRAINT leave_request_bhxh_cert_len_ck
      CHECK (bhxh_certificate_no IS NULL OR pg_catalog.length(pg_catalog.btrim(bhxh_certificate_no)) BETWEEN 1 AND 80);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'leave_request'
       AND con.conname = 'leave_request_bhxh_meta_kind_ck'
  ) THEN
    ALTER TABLE ludy_hr.leave_request
      ADD CONSTRAINT leave_request_bhxh_meta_kind_ck
      CHECK (kind IN ('sickness_bhxh', 'maternity_bhxh') OR (hospital_discharge_on IS NULL AND bhxh_certificate_no IS NULL));
  END IF;
END $$;

GRANT UPDATE (hospital_discharge_on, bhxh_certificate_no) ON TABLE ludy_hr.leave_request TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.leave_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Allow hr.payroll.employee.erase to clear free-text PII notes and BHXH claim metadata after retention (any status).
  IF NEW.status = OLD.status
     AND NEW.reason IS NULL
     AND NEW.decision_note IS NULL
     AND NEW.hospital_discharge_on IS NULL
     AND NEW.bhxh_certificate_no IS NULL
     AND (
       OLD.reason IS NOT NULL
       OR OLD.decision_note IS NOT NULL
       OR OLD.hospital_discharge_on IS NOT NULL
       OR OLD.bhxh_certificate_no IS NOT NULL
     )
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.payroll_leave_entry_id IS NOT DISTINCT FROM OLD.payroll_leave_entry_id
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.hospital_discharge_on IS DISTINCT FROM OLD.hospital_discharge_on
     OR NEW.bhxh_certificate_no IS DISTINCT FROM OLD.bhxh_certificate_no THEN
    RAISE EXCEPTION 'leave request BHXH claim metadata is immutable' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    -- Allow FK ON DELETE SET NULL clearing payroll_leave_entry_id while preserving status and decision fields.
    IF NEW.status = OLD.status
       AND NEW.payroll_leave_entry_id IS NULL
       AND OLD.payroll_leave_entry_id IS NOT NULL
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      RETURN NEW;
    END IF;
    -- Allow no-op updated_at updates when status and approval fields are unchanged.
    IF NEW.status = OLD.status
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.payroll_leave_entry_id IS NOT DISTINCT FROM OLD.payroll_leave_entry_id THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'leave request % is already %', OLD.id, OLD.status USING ERRCODE = '42501';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'leave request reason is immutable' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'pending_l1' THEN
    IF NEW.status NOT IN ('pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'invalid leave request transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.status = 'pending_final' THEN
    IF NEW.status NOT IN ('pending_final', 'approved', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'invalid leave request transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'cannot alter L1 approval fields after %', OLD.status USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL
       OR NEW.payroll_leave_entry_id IS NOT NULL THEN
      RAISE EXCEPTION 'cancelled leave request cannot carry approval fields' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.status <> 'approved' AND NEW.payroll_leave_entry_id IS NOT NULL THEN
    RAISE EXCEPTION 'only approved leave requests may link a payroll_leave_entry' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.leave_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 2. Extend ludy_hr.payroll_dependent with optional birth_date & sealed IDs
-- ============================================================================
ALTER TABLE ludy_hr.payroll_dependent
  ADD COLUMN IF NOT EXISTS birth_date date NULL,
  ADD COLUMN IF NOT EXISTS national_id_sealed text NULL,
  ADD COLUMN IF NOT EXISTS tax_code_sealed text NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'payroll_dependent'
       AND con.conname = 'payroll_dependent_birth_date_ck'
  ) THEN
    ALTER TABLE ludy_hr.payroll_dependent
      ADD CONSTRAINT payroll_dependent_birth_date_ck
      CHECK (birth_date IS NULL OR birth_date >= '1900-01-01');
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'payroll_dependent'
       AND con.conname = 'payroll_dependent_national_id_sealed_ck'
  ) THEN
    ALTER TABLE ludy_hr.payroll_dependent
      ADD CONSTRAINT payroll_dependent_national_id_sealed_ck
      CHECK (
        national_id_sealed IS NULL
        OR (pg_catalog.length(national_id_sealed) <= 1000 AND national_id_sealed ~ '^(?:ludy|crove):s1:[0-9a-f-]{36}:[A-Za-z0-9_-]+$')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class cls ON cls.oid = con.conrelid
      JOIN pg_catalog.pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = 'ludy_hr'
       AND cls.relname = 'payroll_dependent'
       AND con.conname = 'payroll_dependent_tax_code_sealed_ck'
  ) THEN
    ALTER TABLE ludy_hr.payroll_dependent
      ADD CONSTRAINT payroll_dependent_tax_code_sealed_ck
      CHECK (
        tax_code_sealed IS NULL
        OR (pg_catalog.length(tax_code_sealed) <= 1000 AND tax_code_sealed ~ '^(?:ludy|crove):s1:[0-9a-f-]{36}:[A-Za-z0-9_-]+$')
      );
  END IF;
END $$;

GRANT UPDATE (birth_date, national_id_sealed, tax_code_sealed) ON TABLE ludy_hr.payroll_dependent TO ludy_tenant;

-- ============================================================================
-- 3. Self-service PIT dependent registration drafts (ludy_hr.dependent_request)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.dependent_request (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  full_name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(full_name)) BETWEEN 1 AND 200),
  relationship text NOT NULL CHECK (relationship IN ('child', 'spouse', 'parent', 'other')),
  birth_date date NULL CHECK (birth_date IS NULL OR birth_date >= '1900-01-01'),
  registered_on date NOT NULL DEFAULT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  national_id_sealed text NULL CHECK (
    national_id_sealed IS NULL
    OR (pg_catalog.length(national_id_sealed) <= 1000 AND national_id_sealed ~ '^(?:ludy|crove):s1:[0-9a-f-]{36}:[A-Za-z0-9_-]+$')
  ),
  tax_code_sealed text NULL CHECK (
    tax_code_sealed IS NULL
    OR (pg_catalog.length(tax_code_sealed) <= 1000 AND tax_code_sealed ~ '^(?:ludy|crove):s1:[0-9a-f-]{36}:[A-Za-z0-9_-]+$')
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  note text NULL CHECK (note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 2000),
  decision_note text NULL CHECK (decision_note IS NULL OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 2000),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  payroll_dependent_id uuid NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT dependent_request_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT dependent_request_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT dependent_request_payroll_dependent_fk FOREIGN KEY (org_id, payroll_dependent_id)
    REFERENCES ludy_hr.payroll_dependent (org_id, id)
    ON DELETE SET NULL (payroll_dependent_id)
);

CREATE INDEX IF NOT EXISTS dependent_request_employee_idx
  ON ludy_hr.dependent_request (org_id, legal_entity_id, employee_id, created_at DESC);
CREATE INDEX IF NOT EXISTS dependent_request_status_idx
  ON ludy_hr.dependent_request (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS dependent_request_payroll_dep_idx
  ON ludy_hr.dependent_request (org_id, payroll_dependent_id)
  WHERE payroll_dependent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS dependent_request_entity_idx
  ON ludy_hr.dependent_request (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.dependent_request;
CREATE TRIGGER b_legal_entity BEFORE INSERT ON ludy_hr.dependent_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.dependent_request ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.dependent_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Allow hr.payroll.employee.erase to redact/clear dependent PII and sealed IDs after retention (any status).
  IF NEW.status = OLD.status
     AND NEW.full_name = 'Đã xóa theo yêu cầu'
     AND NEW.birth_date IS NULL
     AND NEW.national_id_sealed IS NULL
     AND NEW.tax_code_sealed IS NULL
     AND NEW.note IS NULL
     AND NEW.decision_note IS NULL
     AND (
       OLD.full_name IS DISTINCT FROM 'Đã xóa theo yêu cầu'
       OR OLD.birth_date IS NOT NULL
       OR OLD.national_id_sealed IS NOT NULL
       OR OLD.tax_code_sealed IS NOT NULL
       OR OLD.note IS NOT NULL
       OR OLD.decision_note IS NOT NULL
     )
     AND NEW.relationship IS NOT DISTINCT FROM OLD.relationship
     AND NEW.registered_on IS NOT DISTINCT FROM OLD.registered_on
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.payroll_dependent_id IS NOT DISTINCT FROM OLD.payroll_dependent_id
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    IF NEW.status = OLD.status
       AND NEW.payroll_dependent_id IS NULL
       AND OLD.payroll_dependent_id IS NOT NULL
       AND NEW.full_name IS NOT DISTINCT FROM OLD.full_name
       AND NEW.relationship IS NOT DISTINCT FROM OLD.relationship
       AND NEW.birth_date IS NOT DISTINCT FROM OLD.birth_date
       AND NEW.registered_on IS NOT DISTINCT FROM OLD.registered_on
       AND NEW.national_id_sealed IS NOT DISTINCT FROM OLD.national_id_sealed
       AND NEW.tax_code_sealed IS NOT DISTINCT FROM OLD.tax_code_sealed
       AND NEW.note IS NOT DISTINCT FROM OLD.note
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at THEN
      RETURN NEW;
    END IF;
    IF NEW.status = OLD.status
       AND NEW.full_name IS NOT DISTINCT FROM OLD.full_name
       AND NEW.relationship IS NOT DISTINCT FROM OLD.relationship
       AND NEW.birth_date IS NOT DISTINCT FROM OLD.birth_date
       AND NEW.registered_on IS NOT DISTINCT FROM OLD.registered_on
       AND NEW.national_id_sealed IS NOT DISTINCT FROM OLD.national_id_sealed
       AND NEW.tax_code_sealed IS NOT DISTINCT FROM OLD.tax_code_sealed
       AND NEW.note IS NOT DISTINCT FROM OLD.note
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.payroll_dependent_id IS NOT DISTINCT FROM OLD.payroll_dependent_id THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'dependent request % is already %', OLD.id, OLD.status USING ERRCODE = '42501';
  END IF;

  IF NEW.full_name IS DISTINCT FROM OLD.full_name
     OR NEW.relationship IS DISTINCT FROM OLD.relationship
     OR NEW.birth_date IS DISTINCT FROM OLD.birth_date
     OR NEW.registered_on IS DISTINCT FROM OLD.registered_on
     OR NEW.national_id_sealed IS DISTINCT FROM OLD.national_id_sealed
     OR NEW.tax_code_sealed IS DISTINCT FROM OLD.tax_code_sealed
     OR NEW.note IS DISTINCT FROM OLD.note THEN
    RAISE EXCEPTION 'dependent request payload is immutable' USING ERRCODE = '42501';
  END IF;

  IF NEW.status NOT IN ('pending', 'approved', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'invalid dependent request transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.payroll_dependent_id IS NOT NULL THEN
      RAISE EXCEPTION 'cancelled dependent request cannot carry review fields' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.status = 'approved' THEN
    IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL OR NEW.payroll_dependent_id IS NULL THEN
      RAISE EXCEPTION 'approved dependent request requires reviewer stamp and payroll_dependent_id' USING ERRCODE = '42501';
    END IF;
    IF ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id)
       AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
      RAISE EXCEPTION 'dependent request self-approval is forbidden' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.status = 'rejected' THEN
    IF NEW.reviewed_by IS NULL OR NEW.reviewed_at IS NULL OR NEW.payroll_dependent_id IS NOT NULL THEN
      RAISE EXCEPTION 'rejected dependent request requires reviewer stamp and null payroll_dependent_id' USING ERRCODE = '42501';
    END IF;
    IF ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id)
       AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
      RAISE EXCEPTION 'dependent request self-approval is forbidden' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.dependent_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS dependent_request_update_guard ON ludy_hr.dependent_request;
CREATE TRIGGER dependent_request_update_guard BEFORE UPDATE ON ludy_hr.dependent_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.dependent_request_update_guard();
ALTER TABLE ludy_hr.dependent_request ENABLE ALWAYS TRIGGER dependent_request_update_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.dependent_request');
REVOKE ALL ON TABLE ludy_hr.dependent_request FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.dependent_request TO ludy_tenant;
GRANT UPDATE (
  status,
  full_name,
  birth_date,
  national_id_sealed,
  tax_code_sealed,
  note,
  decision_note,
  reviewed_by,
  reviewed_at,
  payroll_dependent_id,
  updated_at
) ON TABLE ludy_hr.dependent_request TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.dependent_request';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.dependent_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_dependent_request_select ON ludy_hr.dependent_request';
  EXECUTE
    'CREATE POLICY hr_dependent_request_select ON ludy_hr.dependent_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = dependent_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '       OR ludy_hr.is_self_employee(dependent_request.org_id, dependent_request.employee_id)))';

  EXECUTE 'DROP POLICY IF EXISTS hr_dependent_request_insert ON ludy_hr.dependent_request';
  EXECUTE
    'CREATE POLICY hr_dependent_request_insert ON ludy_hr.dependent_request AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND dependent_request.status = ''pending'' '
    '  AND dependent_request.reviewed_by IS NULL '
    '  AND dependent_request.reviewed_at IS NULL '
    '  AND dependent_request.decision_note IS NULL '
    '  AND dependent_request.payroll_dependent_id IS NULL '
    '  AND (dependent_request.created_by IS NULL OR dependent_request.created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = dependent_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '       OR ludy_hr.is_self_employee(dependent_request.org_id, dependent_request.employee_id)))';

  EXECUTE 'DROP POLICY IF EXISTS hr_dependent_request_update ON ludy_hr.dependent_request';
  EXECUTE
    'CREATE POLICY hr_dependent_request_update ON ludy_hr.dependent_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = dependent_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '       OR (ludy_hr.is_self_employee(dependent_request.org_id, dependent_request.employee_id) AND dependent_request.status = ''pending''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = dependent_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '       OR (ludy_hr.is_self_employee(dependent_request.org_id, dependent_request.employee_id) '
    '           AND dependent_request.status = ''cancelled'' '
    '           AND dependent_request.reviewed_by IS NULL '
    '           AND dependent_request.reviewed_at IS NULL '
    '           AND dependent_request.decision_note IS NULL '
    '           AND dependent_request.payroll_dependent_id IS NULL)))';

  EXECUTE 'DROP POLICY IF EXISTS hr_dependent_request_delete ON ludy_hr.dependent_request';
  EXECUTE
    'CREATE POLICY hr_dependent_request_delete ON ludy_hr.dependent_request AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 4. Narrow SECURITY DEFINER self-service reader for registered dependents
--    (`payroll_dependent` keeps owner_admin RLS; members see only non-sealed
--    display fields and boolean presence flags for their own linked employee).
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.self_payroll_dependents(p_org_id uuid)
RETURNS TABLE (
  id uuid,
  display_name text,
  relation text,
  birth_date text,
  registered_on text,
  ended_on text,
  has_identity_number boolean,
  has_tax_code boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    d.id,
    d.display_name,
    d.relation,
    CASE WHEN e.erased_at IS NULL AND d.birth_date IS NOT NULL THEN d.birth_date::text ELSE NULL END AS birth_date,
    d.registered_on::text AS registered_on,
    CASE WHEN d.ended_on IS NOT NULL THEN d.ended_on::text ELSE NULL END AS ended_on,
    (e.erased_at IS NULL AND d.national_id_sealed IS NOT NULL) AS has_identity_number,
    (e.erased_at IS NULL AND d.tax_code_sealed IS NOT NULL) AS has_tax_code
  FROM ludy_hr.payroll_dependent d
  JOIN ludy_hr.payroll_employee e
    ON e.org_id = d.org_id
   AND e.id = d.employee_id
  WHERE d.org_id = v_org
    AND e.user_id = v_user
    AND ('*' = ANY (v_le_scope) OR d.legal_entity_id::text = ANY (v_le_scope))
  ORDER BY d.registered_on ASC, d.id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.self_payroll_dependents(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.self_payroll_dependents(uuid) TO ludy_tenant;
