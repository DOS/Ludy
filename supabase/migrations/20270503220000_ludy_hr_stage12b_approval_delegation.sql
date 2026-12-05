-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6671, Stage 12B): Out-of-office date-bounded operational HR approval delegation
-- (`ludy_hr.approval_delegation`) + L1 operational delegate RLS/guard support across
-- leave_request, overtime_request, attendance_correction_request, shift_swap_request, and business_trip_request.
-- Note: Bank-account MFA requests, salary advances, payroll payouts, and discipline NEVER support delegation.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.approval_delegation
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.approval_delegation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  delegator_user_id uuid NOT NULL,
  delegate_user_id uuid NOT NULL,
  starts_on date NOT NULL,
  ends_on date NOT NULL,
  scope text NOT NULL DEFAULT 'hr_operational' CHECK (scope IN ('hr_operational')),
  note text NULL CHECK (
    note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 500
  ),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_by uuid NULL,
  revoked_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT approval_delegation_dates_ck CHECK (ends_on >= starts_on),
  CONSTRAINT approval_delegation_distinct_users_ck CHECK (delegator_user_id <> delegate_user_id),
  CONSTRAINT approval_delegation_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id)
);

CREATE INDEX IF NOT EXISTS approval_delegation_delegate_active_idx
  ON ludy_hr.approval_delegation (org_id, delegate_user_id, status, starts_on, ends_on);

CREATE INDEX IF NOT EXISTS approval_delegation_delegator_idx
  ON ludy_hr.approval_delegation (org_id, delegator_user_id, status, starts_on, ends_on);

CREATE INDEX IF NOT EXISTS approval_delegation_entity_idx
  ON ludy_hr.approval_delegation (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.approval_delegation;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.approval_delegation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.approval_delegation ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.approval_delegation_write_guard()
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
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.delegator_user_id IS DISTINCT FROM OLD.delegator_user_id
     OR NEW.delegate_user_id IS DISTINCT FROM OLD.delegate_user_id
     OR NEW.starts_on IS DISTINCT FROM OLD.starts_on
     OR NEW.ends_on IS DISTINCT FROM OLD.ends_on
     OR NEW.scope IS DISTINCT FROM OLD.scope
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_IMMUTABLE_COLUMN' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
     AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'revoked' THEN
    RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_TERMINAL' USING ERRCODE = '42501';
  END IF;

  IF v_role NOT IN ('owner', 'admin') AND v_user IS DISTINCT FROM OLD.delegator_user_id THEN
    RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'revoked' THEN
    IF NEW.revoked_by IS DISTINCT FROM v_user OR NEW.revoked_at IS NULL THEN
      RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_REVOKE_STAMP' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'active' THEN
    IF NEW.revoked_by IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_ACTIVE_REVOKE_FIELDS' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_INVALID_TRANSITION' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.approval_delegation_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_approval_delegation_write_guard ON ludy_hr.approval_delegation;
CREATE TRIGGER z_approval_delegation_write_guard
  BEFORE UPDATE ON ludy_hr.approval_delegation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.approval_delegation_write_guard();
ALTER TABLE ludy_hr.approval_delegation ENABLE ALWAYS TRIGGER z_approval_delegation_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.approval_delegation_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_APPROVAL_DELEGATION_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.approval_delegation_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_approval_delegation_delete_guard ON ludy_hr.approval_delegation;
CREATE TRIGGER z_approval_delegation_delete_guard
  BEFORE DELETE ON ludy_hr.approval_delegation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.approval_delegation_delete_guard();
ALTER TABLE ludy_hr.approval_delegation ENABLE ALWAYS TRIGGER z_approval_delegation_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.approval_delegation');
REVOKE ALL ON TABLE ludy_hr.approval_delegation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.approval_delegation TO ludy_tenant;
GRANT UPDATE (
  status,
  note,
  revoked_by,
  revoked_at,
  updated_at
) ON TABLE ludy_hr.approval_delegation TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.approval_delegation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.approval_delegation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.approval_delegation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS approval_delegation_select ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY approval_delegation_select ON ludy_hr.approval_delegation AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'')'
    '      AND (delegator_user_id = (SELECT ludy_kernel.ctx_user_id()) OR delegate_user_id = (SELECT ludy_kernel.ctx_user_id())))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS approval_delegation_insert ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY approval_delegation_insert ON ludy_hr.approval_delegation AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND status = ''active'' '
    '  AND revoked_by IS NULL '
    '  AND revoked_at IS NULL '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '        AND delegator_user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '        AND EXISTS (SELECT 1 FROM ludy_hr.department d WHERE d.org_id = approval_delegation.org_id AND d.manager_user_id = (SELECT ludy_kernel.ctx_user_id()) AND d.archived_at IS NULL))'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS approval_delegation_update ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY approval_delegation_update ON ludy_hr.approval_delegation AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'')'
    '      AND delegator_user_id = (SELECT ludy_kernel.ctx_user_id()))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = approval_delegation.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'')'
    '      AND delegator_user_id = (SELECT ludy_kernel.ctx_user_id()))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS approval_delegation_delete ON ludy_hr.approval_delegation';
  EXECUTE
    'CREATE POLICY approval_delegation_delete ON ludy_hr.approval_delegation AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. Operational L1 Delegate Helpers (scoped strictly to operational HR requests)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.is_active_operational_l1_delegate(p_org_id uuid, p_department_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_department_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM ludy_hr.department d
      JOIN ludy_kernel.tenant_member mgr
        ON mgr.org_id = d.org_id
       AND mgr.user_id = d.manager_user_id
       AND mgr.role IN ('owner', 'admin', 'member')
      JOIN ludy_hr.approval_delegation del
        ON del.org_id = d.org_id
       AND del.delegator_user_id = d.manager_user_id
       AND del.delegate_user_id = v_user
     WHERE d.org_id = v_org
       AND d.id = p_department_id
       AND d.archived_at IS NULL
       AND d.manager_user_id IS NOT NULL
       AND del.status = 'active'
       AND del.scope = 'hr_operational'
       AND v_today >= del.starts_on
       AND v_today <= del.ends_on
       AND (
         '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
         OR del.legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
       )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.is_active_operational_l1_delegate(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.is_active_operational_l1_delegate(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.lock_active_department_l1_actor(p_org_id uuid, p_department_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_mgr uuid;
  v_dept_le uuid;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_department_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  IF v_le_scope IS NULL OR pg_catalog.cardinality(v_le_scope) = 0 THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN false;
  END IF;

  SELECT d.manager_user_id, d.legal_entity_id
    INTO v_mgr, v_dept_le
    FROM ludy_hr.department d
   WHERE d.org_id = v_org
     AND d.id = p_department_id
     AND d.archived_at IS NULL
     AND (
       '*' = ANY (v_le_scope)
       OR d.legal_entity_id::text = ANY (v_le_scope)
     )
   FOR SHARE;

  IF NOT FOUND OR v_mgr IS NULL THEN
    RETURN false;
  END IF;
  IF v_mgr = v_user THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member mgr
      JOIN ludy_hr.approval_delegation del
        ON del.org_id = mgr.org_id
       AND del.delegator_user_id = mgr.user_id
       AND del.delegate_user_id = v_user
     WHERE mgr.org_id = v_org
       AND mgr.user_id = v_mgr
       AND mgr.role IN ('owner', 'admin', 'member')
       AND del.status = 'active'
       AND del.scope = 'hr_operational'
       AND v_today >= del.starts_on
       AND v_today <= del.ends_on
       AND (
         '*' = ANY (v_le_scope)
         OR del.legal_entity_id::text = ANY (v_le_scope)
       )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.lock_active_department_l1_actor(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.lock_active_department_l1_actor(uuid, uuid) TO ludy_tenant;

-- ============================================================================
-- 3. Extend operational L1 name readers, shift helpers, guards, and RLS policies
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.leave_request_employee_name(p_org_id uuid, p_request_id uuid)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN NULL;
  END IF;
  SELECT lr.employee_id, lr.department_id, lr.legal_entity_id
    INTO v_emp_id, v_dept_id, v_le_id
    FROM ludy_hr.leave_request lr
   WHERE lr.org_id = v_org AND lr.id = p_request_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR v_le_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND (
        ludy_hr.is_dept_manager(v_org, v_dept_id)
        OR ludy_hr.is_active_operational_l1_delegate(v_org, v_dept_id)
      ))
    ) IS NOT TRUE THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.leave_request_employee_name(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.leave_request_employee_name(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.overtime_request_employee_name(p_org_id uuid, p_request_id uuid)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN NULL;
  END IF;
  SELECT ot.employee_id, ot.department_id, ot.legal_entity_id
    INTO v_emp_id, v_dept_id, v_le_id
    FROM ludy_hr.overtime_request ot
   WHERE ot.org_id = v_org AND ot.id = p_request_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR v_le_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND (
        ludy_hr.is_dept_manager(v_org, v_dept_id)
        OR ludy_hr.is_active_operational_l1_delegate(v_org, v_dept_id)
      ))
    ) IS NOT TRUE THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.overtime_request_employee_name(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.overtime_request_employee_name(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_correction_employee_name(
  p_org_id uuid,
  p_request_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN NULL;
  END IF;
  SELECT r.employee_id, r.department_id, r.legal_entity_id
    INTO v_emp_id, v_dept_id, v_le_id
    FROM ludy_hr.attendance_correction_request r
   WHERE r.org_id = v_org AND r.id = p_request_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR v_le_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF NOT (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND (
        ludy_hr.is_active_dept_manager(v_org, v_dept_id)
        OR ludy_hr.is_active_operational_l1_delegate(v_org, v_dept_id)
      ))
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_correction_employee_name(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.attendance_correction_employee_name(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.hr_stage6b_request_employee_name(
  p_org_id uuid,
  p_request_kind text,
  p_request_id uuid
)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN NULL;
  END IF;
  IF p_request_kind = 'salary_advance' THEN
    SELECT r.employee_id, r.department_id, r.legal_entity_id
      INTO v_emp_id, v_dept_id, v_le_id
      FROM ludy_hr.salary_advance_request r
     WHERE r.org_id = v_org AND r.id = p_request_id;
  ELSIF p_request_kind = 'business_trip' THEN
    SELECT r.employee_id, r.department_id, r.legal_entity_id
      INTO v_emp_id, v_dept_id, v_le_id
      FROM ludy_hr.business_trip_request r
     WHERE r.org_id = v_org AND r.id = p_request_id;
  ELSE
    RETURN NULL;
  END IF;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR v_le_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_dept_id))
      OR (p_request_kind = 'business_trip' AND v_dept_id IS NOT NULL AND ludy_hr.is_active_operational_l1_delegate(v_org, v_dept_id))
    ) IS NOT TRUE THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.hr_stage6b_request_employee_name(uuid, text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.hr_stage6b_request_employee_name(uuid, text, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_visible_employees(p_org_id uuid, p_legal_entity_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  department_id uuid,
  display_name text,
  status text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_linked boolean := false;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;
  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR p_legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  v_linked := ludy_hr.is_active_linked_employee(v_org, p_legal_entity_id);

  RETURN QUERY
  SELECT e.id, e.legal_entity_id, e.department_id, e.display_name, e.status
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org
     AND e.legal_entity_id = p_legal_entity_id
     AND e.erased_at IS NULL
     AND e.status = 'active'
     AND (
       v_role IN ('owner', 'admin')
       OR v_linked
       OR (e.department_id IS NOT NULL AND (
         ludy_hr.is_active_dept_manager(v_org, e.department_id)
         OR ludy_hr.is_active_operational_l1_delegate(v_org, e.department_id)
       ))
     )
   ORDER BY e.display_name ASC, e.id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.shift_visible_employees(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_visible_employees(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.lock_shift_employee_active(p_org_id uuid, p_employee_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  department_id uuid,
  display_name text,
  status text,
  is_erased boolean,
  user_id uuid
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_entity uuid;
  v_dept uuid;
  v_emp_user uuid;
  v_row ludy_hr.payroll_employee%ROWTYPE;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_employee_id IS NULL THEN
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

  SELECT e.legal_entity_id, e.department_id, e.user_id INTO v_entity, v_dept, v_emp_user
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR v_entity::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR v_emp_user IS NOT DISTINCT FROM v_user
    OR (v_dept IS NOT NULL AND (
      ludy_hr.is_active_dept_manager(v_org, v_dept)
      OR ludy_hr.is_active_operational_l1_delegate(v_org, v_dept)
    ))
    OR ludy_hr.is_active_linked_employee(v_org, v_entity)
  ) THEN
    RETURN;
  END IF;

  SELECT e.* INTO v_row
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id AND e.legal_entity_id = v_entity
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR v_row.user_id IS NOT DISTINCT FROM v_user
    OR (v_row.department_id IS NOT NULL AND (
      ludy_hr.is_active_dept_manager(v_org, v_row.department_id)
      OR ludy_hr.is_active_operational_l1_delegate(v_org, v_row.department_id)
    ))
    OR ludy_hr.is_active_linked_employee(v_org, v_row.legal_entity_id)
  ) THEN
    RETURN;
  END IF;

  id := v_row.id;
  legal_entity_id := v_row.legal_entity_id;
  department_id := v_row.department_id;
  display_name := CASE WHEN v_row.erased_at IS NULL THEN v_row.display_name ELSE NULL END;
  status := v_row.status;
  is_erased := v_row.erased_at IS NOT NULL;
  user_id := v_row.user_id;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_swap_assignment_labels(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_assignment_ids uuid[]
)
RETURNS TABLE (
  assignment_id uuid,
  shift_template_id uuid,
  shift_code text,
  shift_name text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL OR p_assignment_ids IS NULL OR pg_catalog.cardinality(p_assignment_ids) = 0 THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;
  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR p_legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT a.id AS assignment_id, a.shift_template_id, t.code AS shift_code, t.name AS shift_name
    FROM ludy_hr.shift_assignment a
    JOIN ludy_hr.shift_template t
      ON t.org_id = a.org_id
     AND t.legal_entity_id = a.legal_entity_id
     AND t.id = a.shift_template_id
   WHERE a.org_id = v_org
     AND a.legal_entity_id = p_legal_entity_id
     AND a.id = ANY (p_assignment_ids)
     AND EXISTS (
       SELECT 1
         FROM ludy_hr.shift_swap_request s
        WHERE s.org_id = v_org
          AND s.legal_entity_id = p_legal_entity_id
          AND (a.id = s.requester_assignment_id OR a.id = s.target_assignment_id)
          AND (
            v_role IN ('owner', 'admin')
            OR (s.department_id IS NOT NULL AND (
              ludy_hr.is_active_dept_manager(v_org, s.department_id)
              OR ludy_hr.is_active_operational_l1_delegate(v_org, s.department_id)
            ))
            OR ludy_hr.is_self_employee(v_org, s.requester_employee_id)
            OR ludy_hr.is_self_employee(v_org, s.target_employee_id)
          )
     );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.shift_swap_assignment_labels(uuid, uuid, uuid[]) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_swap_assignment_labels(uuid, uuid, uuid[]) TO ludy_tenant;

-- Update guards on attendance_correction_request, shift_swap_request, business_trip_request for active L1 delegates
CREATE OR REPLACE FUNCTION ludy_hr.attendance_correction_request_update_guard()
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
  v_emp_user_id uuid;
  v_emp_erased_at timestamptz;
  v_mgr_id uuid;
  v_dept_archived_at timestamptz;
  v_sole_owner boolean;
  v_is_self_or_creator boolean;
  v_has_active_non_self_mgr boolean := false;
  v_is_l1_delegate boolean := false;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.attendance_date IS DISTINCT FROM OLD.attendance_date
     OR NEW.requested_check_in IS DISTINCT FROM OLD.requested_check_in
     OR NEW.requested_check_out IS DISTINCT FROM OLD.requested_check_out
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;

  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.attendance_log_id IS NOT DISTINCT FROM OLD.attendance_log_id
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at
    INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased_at IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.attendance_log_id IS NOT DISTINCT FROM OLD.attendance_log_id
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NULL
       AND NEW.decision_note IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_ERASE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    IF OLD.status = 'approved'
       AND NEW.status = 'approved'
       AND NEW.attendance_log_id IS NULL
       AND OLD.attendance_log_id IS NOT NULL
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_TERMINAL' USING ERRCODE = '42501';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REASON_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.department_id IS NOT NULL THEN
    SELECT d.manager_user_id, d.archived_at INTO v_mgr_id, v_dept_archived_at
      FROM ludy_hr.department d
     WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id;
    IF FOUND
       AND v_dept_archived_at IS NULL
       AND v_mgr_id IS NOT NULL
       AND v_mgr_id IS DISTINCT FROM v_emp_user_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = OLD.org_id AND m.user_id = v_mgr_id AND m.role IN ('owner', 'admin', 'member')
       ) THEN
      v_has_active_non_self_mgr := true;
      v_is_l1_delegate := ludy_hr.is_active_operational_l1_delegate(OLD.org_id, OLD.department_id);
    END IF;
  END IF;

  v_sole_owner := ludy_hr.is_sole_owner_org(OLD.org_id);
  v_is_self_or_creator := (v_user = v_emp_user_id OR v_user = OLD.created_by);

  IF NEW.status = 'cancelled' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.final_acted_by IS DISTINCT FROM OLD.final_acted_by
       OR NEW.final_acted_at IS DISTINCT FROM OLD.final_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_CANCEL_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR (v_user = v_emp_user_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_CANCEL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'pending_final' AND OLD.status IN ('pending', 'pending_l1') THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
       OR NEW.l1_acted_at IS NULL
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL
       OR NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_INVALID_L1' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      RETURN NEW;
    END IF;
    IF v_has_active_non_self_mgr THEN
      IF v_mgr_id IS DISTINCT FROM v_user AND NOT v_is_l1_delegate THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_MANAGER_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' THEN
    IF OLD.status IS DISTINCT FROM 'pending_final' THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_REQUIRES_PENDING_FINAL' USING ERRCODE = '42501';
    END IF;
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ACTOR' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'rejected' THEN
    IF NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REJECT_LOG_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      IF v_is_self_or_creator AND NOT v_sole_owner THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
      END IF;
      IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
         OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
      IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ACTOR' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status IN ('pending', 'pending_l1')
       AND v_has_active_non_self_mgr
       AND (v_mgr_id = v_user OR v_is_l1_delegate)
       AND NOT v_is_self_or_creator THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
         OR NEW.l1_acted_at IS NULL
         OR NEW.final_acted_by IS NOT NULL
         OR NEW.final_acted_at IS NOT NULL THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_INVALID_L1_REJECT' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REJECT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_DISALLOWED_TRANSITION' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_correction_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_swap_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_owner boolean := false;
  v_is_admin boolean := false;
  v_is_l1_mgr boolean := false;
  v_any_erased boolean := false;
  v_req_user uuid;
  v_tgt_user uuid;
BEGIN
  IF OLD.target_assignment_id IS NOT NULL
     AND NEW.target_assignment_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.requester_employee_id = OLD.requester_employee_id
     AND NEW.target_employee_id = OLD.target_employee_id
     AND NEW.requester_assignment_id = OLD.requester_assignment_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.work_date = OLD.work_date
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.status = OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.shift_assignment a WHERE a.org_id = OLD.org_id AND a.legal_entity_id = OLD.legal_entity_id AND a.id = OLD.target_assignment_id) THEN
    RETURN NEW;
  END IF;

  IF OLD.department_id IS NOT NULL
     AND NEW.department_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.requester_employee_id = OLD.requester_employee_id
     AND NEW.target_employee_id = OLD.target_employee_id
     AND NEW.requester_assignment_id = OLD.requester_assignment_id
     AND NEW.target_assignment_id IS NOT DISTINCT FROM OLD.target_assignment_id
     AND NEW.work_date = OLD.work_date
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.status = OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.department d WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id) THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'user actor required to update shift_swap_request' USING ERRCODE = '42501';
  END IF;

  SELECT
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role = 'owner'
    ),
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    )
    INTO v_is_owner, v_is_admin;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.requester_employee_id IS DISTINCT FROM OLD.requester_employee_id
     OR NEW.target_employee_id IS DISTINCT FROM OLD.target_employee_id
     OR NEW.requester_assignment_id IS DISTINCT FROM OLD.requester_assignment_id
     OR NEW.target_assignment_id IS DISTINCT FROM OLD.target_assignment_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable shift swap fields cannot be changed' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id
       AND e.id IN (OLD.requester_employee_id, OLD.target_employee_id)
       AND e.erased_at IS NOT NULL
  ) INTO v_any_erased;

  IF v_any_erased THEN
    IF v_is_owner
       AND NEW.reason IS NULL
       AND NEW.decision_note IS NULL
       AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND (
         (OLD.status = 'pending' AND NEW.status = 'cancelled')
         OR (OLD.status IN ('approved', 'rejected', 'cancelled') AND NEW.status = OLD.status)
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'shift swap of erased employee cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'shift swap reason cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'pending'
     AND NEW.status = 'pending'
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    IF v_is_admin THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid shift swap no-op update' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'only pending shift swap requests can transition' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decision_note IS NOT NULL THEN
      RAISE EXCEPTION 'cancelled shift swap cannot set decision fields' USING ERRCODE = '23514';
    END IF;
    IF v_is_admin OR ludy_hr.is_self_employee(OLD.org_id, OLD.requester_employee_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'only requester or HR admin may cancel pending shift swap' USING ERRCODE = '42501';
  END IF;

  IF NEW.status IN ('approved', 'rejected') THEN
    IF NEW.decided_by IS DISTINCT FROM v_user OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'decision must record acting user and timestamp' USING ERRCODE = '23514';
    END IF;

    v_is_l1_mgr := OLD.department_id IS NOT NULL AND (
      ludy_hr.is_active_dept_manager(OLD.org_id, OLD.department_id)
      OR ludy_hr.is_active_operational_l1_delegate(OLD.org_id, OLD.department_id)
    );
    IF NOT (v_is_admin OR v_is_l1_mgr) THEN
      RAISE EXCEPTION 'only active L1 department manager or HR admin may decide shift swap' USING ERRCODE = '42501';
    END IF;

    SELECT e.user_id INTO v_req_user
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id AND e.id = OLD.requester_employee_id;
    SELECT e.user_id INTO v_tgt_user
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id AND e.id = OLD.target_employee_id;

    IF (v_user IS NOT DISTINCT FROM v_req_user OR v_user IS NOT DISTINCT FROM v_tgt_user OR v_user IS NOT DISTINCT FROM OLD.created_by)
       AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
      RAISE EXCEPTION 'cannot decide own shift swap request unless sole owner' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'unsupported shift swap transition' USING ERRCODE = '23514';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.shift_swap_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.business_trip_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_user_id uuid;
  v_emp_erased_at timestamptz;
  v_mgr_id uuid;
  v_dept_archived_at timestamptz;
  v_sole_owner boolean;
  v_is_self_or_creator boolean;
  v_has_active_non_self_mgr boolean := false;
  v_is_l1_delegate boolean := false;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'business_trip_request: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  IF v_role IN ('owner', 'admin')
     AND NEW.status = OLD.status
     AND NEW.destination IS NULL
     AND NEW.purpose IS NULL
     AND NEW.decision_note IS NULL
     AND (OLD.destination IS NOT NULL OR OLD.purpose IS NOT NULL OR OLD.decision_note IS NOT NULL)
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.start_on IS NOT DISTINCT FROM OLD.start_on
     AND NEW.end_on IS NOT DISTINCT FROM OLD.end_on
     AND NEW.estimated_allowance IS NOT DISTINCT FROM OLD.estimated_allowance
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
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
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.destination IS DISTINCT FROM OLD.destination
     OR NEW.purpose IS DISTINCT FROM OLD.purpose
     OR NEW.start_on IS DISTINCT FROM OLD.start_on
     OR NEW.end_on IS DISTINCT FROM OLD.end_on
     OR NEW.estimated_allowance IS DISTINCT FROM OLD.estimated_allowance
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'business_trip_request: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    IF NEW.status = OLD.status
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.destination IS NOT DISTINCT FROM OLD.destination
       AND NEW.purpose IS NOT DISTINCT FROM OLD.purpose
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'business_trip_request: terminal request cannot be modified' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = OLD.status
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.destination IS NOT DISTINCT FROM OLD.destination
     AND NEW.purpose IS NOT DISTINCT FROM OLD.purpose
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;

  IF v_emp_erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'business_trip_request: erased employee request cannot transition' USING ERRCODE = '42501';
  END IF;

  IF OLD.department_id IS NOT NULL THEN
    SELECT d.manager_user_id, d.archived_at INTO v_mgr_id, v_dept_archived_at
      FROM ludy_hr.department d
     WHERE d.org_id = v_org AND d.id = OLD.department_id;
    IF FOUND
       AND v_dept_archived_at IS NULL
       AND v_mgr_id IS NOT NULL
       AND v_mgr_id IS DISTINCT FROM v_emp_user_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = v_org AND m.user_id = v_mgr_id AND m.role IN ('owner', 'admin', 'member')
       ) THEN
      v_has_active_non_self_mgr := true;
      v_is_l1_delegate := ludy_hr.is_active_operational_l1_delegate(v_org, OLD.department_id);
    END IF;
  END IF;

  v_sole_owner := ludy_hr.is_sole_owner_org(v_org);
  v_is_self_or_creator := (v_user = v_emp_user_id OR v_user = OLD.created_by);

  IF NEW.status = 'cancelled' THEN
    IF OLD.status NOT IN ('pending_l1', 'pending_final') THEN
      RAISE EXCEPTION 'business_trip_request: invalid cancel transition' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.final_acted_by IS DISTINCT FROM OLD.final_acted_by
       OR NEW.final_acted_at IS DISTINCT FROM OLD.final_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
      RAISE EXCEPTION 'business_trip_request: cancel cannot alter approval fields' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR (v_user = v_emp_user_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'business_trip_request: caller cannot cancel request' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'pending_final' AND OLD.status = 'pending_l1' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
       OR NEW.l1_acted_at IS NULL
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL THEN
      RAISE EXCEPTION 'business_trip_request: invalid L1 transition columns' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'business_trip_request: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_has_active_non_self_mgr THEN
      IF v_mgr_id IS DISTINCT FROM v_user AND NOT v_is_l1_delegate THEN
        RAISE EXCEPTION 'business_trip_request: only active department manager can L1 approve' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'business_trip_request: L1 approval requires active department manager or admin fallback' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' THEN
    IF OLD.status <> 'pending_final' THEN
      RAISE EXCEPTION 'business_trip_request: final approval requires pending_final' USING ERRCODE = '42501';
    END IF;
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'business_trip_request: final approval requires owner or admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'business_trip_request: L1 fields cannot change during final approval' USING ERRCODE = '42501';
    END IF;
    IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
      RAISE EXCEPTION 'business_trip_request: final_acted_by must match caller' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'business_trip_request: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'rejected' THEN
    IF OLD.status NOT IN ('pending_l1', 'pending_final') THEN
      RAISE EXCEPTION 'business_trip_request: invalid reject transition' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
         OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
        RAISE EXCEPTION 'business_trip_request: reject cannot alter L1 fields' USING ERRCODE = '42501';
      END IF;
      IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
        RAISE EXCEPTION 'business_trip_request: reject final_acted_by must match caller' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status = 'pending_l1'
       AND v_has_active_non_self_mgr
       AND (v_mgr_id = v_user OR v_is_l1_delegate)
       AND NOT v_is_self_or_creator THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
         OR NEW.l1_acted_at IS NULL
         OR NEW.final_acted_by IS NOT NULL
         OR NEW.final_acted_at IS NOT NULL THEN
        RAISE EXCEPTION 'business_trip_request: L1 reject must stamp l1_approver_user_id' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'business_trip_request: caller cannot reject request' USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'business_trip_request: disallowed status transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.business_trip_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Refresh operational RLS policies on the 5 operational tables + shift_assignment
DO $$
BEGIN
  -- leave_request
  EXECUTE 'DROP POLICY IF EXISTS hr_leave_request_select ON ludy_hr.leave_request';
  EXECUTE
    'CREATE POLICY hr_leave_request_select ON ludy_hr.leave_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = leave_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(leave_request.org_id, leave_request.employee_id)'
    '  OR (leave_request.department_id IS NOT NULL AND ('
    '    ludy_hr.is_dept_manager(leave_request.org_id, leave_request.department_id)'
    '    OR ludy_hr.is_active_operational_l1_delegate(leave_request.org_id, leave_request.department_id)'
    '  ))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_leave_request_update ON ludy_hr.leave_request';
  EXECUTE
    'CREATE POLICY hr_leave_request_update ON ludy_hr.leave_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = leave_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(leave_request.org_id, leave_request.employee_id) AND leave_request.status IN (''pending_l1'', ''pending_final''))'
    '  OR (leave_request.department_id IS NOT NULL'
    '      AND (ludy_hr.is_dept_manager(leave_request.org_id, leave_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(leave_request.org_id, leave_request.department_id))'
    '      AND NOT ludy_hr.is_self_employee(leave_request.org_id, leave_request.employee_id)'
    '      AND leave_request.status = ''pending_l1'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = leave_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(leave_request.org_id, leave_request.employee_id) AND leave_request.status = ''cancelled'' AND leave_request.final_acted_by IS NULL AND leave_request.final_acted_at IS NULL AND leave_request.payroll_leave_entry_id IS NULL)'
    '  OR (leave_request.department_id IS NOT NULL'
    '      AND (ludy_hr.is_dept_manager(leave_request.org_id, leave_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(leave_request.org_id, leave_request.department_id))'
    '      AND NOT ludy_hr.is_self_employee(leave_request.org_id, leave_request.employee_id)'
    '      AND leave_request.status IN (''pending_final'', ''rejected'')'
    '      AND leave_request.l1_approver_user_id = (SELECT ludy_kernel.ctx_user_id())'
    '      AND leave_request.l1_acted_at IS NOT NULL'
    '      AND leave_request.final_acted_by IS NULL'
    '      AND leave_request.final_acted_at IS NULL'
    '      AND leave_request.payroll_leave_entry_id IS NULL)'
    '))';

  -- overtime_request
  EXECUTE 'DROP POLICY IF EXISTS hr_overtime_request_select ON ludy_hr.overtime_request';
  EXECUTE
    'CREATE POLICY hr_overtime_request_select ON ludy_hr.overtime_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = overtime_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(overtime_request.org_id, overtime_request.employee_id)'
    '  OR (overtime_request.department_id IS NOT NULL AND ('
    '    ludy_hr.is_dept_manager(overtime_request.org_id, overtime_request.department_id)'
    '    OR ludy_hr.is_active_operational_l1_delegate(overtime_request.org_id, overtime_request.department_id)'
    '  ))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_overtime_request_update ON ludy_hr.overtime_request';
  EXECUTE
    'CREATE POLICY hr_overtime_request_update ON ludy_hr.overtime_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = overtime_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(overtime_request.org_id, overtime_request.employee_id) AND overtime_request.status IN (''pending_l1'', ''pending_final''))'
    '  OR (overtime_request.department_id IS NOT NULL'
    '      AND (ludy_hr.is_dept_manager(overtime_request.org_id, overtime_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(overtime_request.org_id, overtime_request.department_id))'
    '      AND NOT ludy_hr.is_self_employee(overtime_request.org_id, overtime_request.employee_id)'
    '      AND overtime_request.status = ''pending_l1'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = overtime_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (ludy_hr.is_self_employee(overtime_request.org_id, overtime_request.employee_id) AND overtime_request.status = ''cancelled'' AND overtime_request.final_acted_by IS NULL AND overtime_request.final_acted_at IS NULL)'
    '  OR (overtime_request.department_id IS NOT NULL'
    '      AND (ludy_hr.is_dept_manager(overtime_request.org_id, overtime_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(overtime_request.org_id, overtime_request.department_id))'
    '      AND NOT ludy_hr.is_self_employee(overtime_request.org_id, overtime_request.employee_id)'
    '      AND overtime_request.status IN (''pending_final'', ''rejected'')'
    '      AND overtime_request.l1_approver_user_id = (SELECT ludy_kernel.ctx_user_id())'
    '      AND overtime_request.l1_acted_at IS NOT NULL'
    '      AND overtime_request.final_acted_by IS NULL'
    '      AND overtime_request.final_acted_at IS NULL)'
    '))';

  -- attendance_correction_request
  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_select ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_select ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_update ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_update ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    '))';

  -- shift_swap_request
  EXECUTE 'DROP POLICY IF EXISTS shift_swap_request_select ON ludy_hr.shift_swap_request';
  EXECUTE
    'CREATE POLICY shift_swap_request_select ON ludy_hr.shift_swap_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.target_employee_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_swap_request_update ON ludy_hr.shift_swap_request';
  EXECUTE
    'CREATE POLICY shift_swap_request_update ON ludy_hr.shift_swap_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    '))';

  -- shift_assignment (delegated shift_swap approval needs SELECT + UPDATE on swapped assignments)
  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_select ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_select ON ludy_hr.shift_assignment AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    '  OR ludy_hr.is_self_employee(shift_assignment.org_id, shift_assignment.employee_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_update ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_update ON ludy_hr.shift_assignment AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    '))';

  -- business_trip_request
  EXECUTE 'DROP POLICY IF EXISTS business_trip_request_select ON ludy_hr.business_trip_request';
  EXECUTE
    'CREATE POLICY business_trip_request_select ON ludy_hr.business_trip_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = business_trip_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS business_trip_request_update ON ludy_hr.business_trip_request';
  EXECUTE
    'CREATE POLICY business_trip_request_update ON ludy_hr.business_trip_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = business_trip_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = business_trip_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(org_id, department_id) OR ludy_hr.is_active_operational_l1_delegate(org_id, department_id)))'
    '))';
END $$;
