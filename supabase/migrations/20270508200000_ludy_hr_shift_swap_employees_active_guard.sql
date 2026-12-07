-- SPDX-License-Identifier: AGPL-3.0-only
-- Harden ludy_hr.shift_swap_employees_active(uuid, uuid) (Refs #6971):
-- Enforce tenant membership role, ctx_le_scope() legal-entity boundary, and caller authorization
-- (owner/admin, active L1 department manager or operational L1 delegate, or swap participant),
-- and scope payroll_employee lookups by legal_entity_id.

CREATE OR REPLACE FUNCTION ludy_hr.shift_swap_employees_active(
  p_org_id uuid,
  p_swap_id uuid
)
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
  v_role text;
  v_legal_entity_id uuid;
  v_department_id uuid;
  v_req_emp uuid;
  v_tgt_emp uuid;
  v_req_active boolean := false;
  v_tgt_active boolean := false;
BEGIN
  IF v_actor IS DISTINCT FROM 'user'
     OR v_org IS NULL
     OR p_org_id IS DISTINCT FROM v_org
     OR v_user IS NULL
     OR p_swap_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.role
    INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org
     AND m.user_id = v_user;

  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN false;
  END IF;

  SELECT s.legal_entity_id, s.department_id, s.requester_employee_id, s.target_employee_id
    INTO v_legal_entity_id, v_department_id, v_req_emp, v_tgt_emp
    FROM ludy_hr.shift_swap_request s
   WHERE s.org_id = v_org
     AND s.id = p_swap_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR v_legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN false;
  END IF;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR (
      v_department_id IS NOT NULL
      AND (
        ludy_hr.is_active_dept_manager(v_org, v_department_id)
        OR ludy_hr.is_active_operational_l1_delegate(v_org, v_department_id)
      )
    )
    OR ludy_hr.is_self_employee(v_org, v_req_emp)
    OR (v_tgt_emp IS NOT NULL AND ludy_hr.is_self_employee(v_org, v_tgt_emp))
  ) THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org
       AND e.legal_entity_id = v_legal_entity_id
       AND e.id = v_req_emp
       AND e.erased_at IS NULL
  ) INTO v_req_active;

  IF NOT v_req_active THEN
    RETURN false;
  END IF;

  IF v_tgt_emp IS NULL THEN
    RETURN true;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org
       AND e.legal_entity_id = v_legal_entity_id
       AND e.id = v_tgt_emp
       AND e.erased_at IS NULL
  ) INTO v_tgt_active;

  RETURN v_tgt_active;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  TO ludy_tenant;
