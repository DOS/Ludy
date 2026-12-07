-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7001): Harden ludy_hr.shift_swap_employees_active SECURITY DEFINER with
-- caller role, ctx_le_scope(), and member visibility checks matching shift_swap_request_select.
-- Idempotent forward migration; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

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
  v_le_id uuid;
  v_dept_id uuid;
  v_req_emp uuid;
  v_tgt_emp uuid;
BEGIN
  IF p_org_id IS NULL OR p_swap_id IS NULL THEN
    RETURN false;
  END IF;

  IF v_actor IS DISTINCT FROM 'user'
     OR v_org IS DISTINCT FROM p_org_id
     OR v_user IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.role
    INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = p_org_id
     AND m.user_id = v_user;

  IF NOT FOUND OR v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN false;
  END IF;

  SELECT s.legal_entity_id, s.department_id, s.requester_employee_id, s.target_employee_id
    INTO v_le_id, v_dept_id, v_req_emp, v_tgt_emp
    FROM ludy_hr.shift_swap_request s
   WHERE s.org_id = p_org_id
     AND s.id = p_swap_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR v_le_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) IS NOT TRUE THEN
    RETURN false;
  END IF;

  IF v_role = 'member' THEN
    IF (
      ludy_hr.is_self_employee(p_org_id, v_req_emp)
      OR ludy_hr.is_self_employee(p_org_id, v_tgt_emp)
      OR (
        v_dept_id IS NOT NULL
        AND (
          ludy_hr.is_active_dept_manager(p_org_id, v_dept_id)
          OR ludy_hr.is_active_operational_l1_delegate(p_org_id, v_dept_id)
        )
      )
    ) IS NOT TRUE THEN
      RETURN false;
    END IF;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = p_org_id
       AND e.id = v_req_emp
       AND e.erased_at IS NULL
  )
  AND EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = p_org_id
       AND e.id = v_tgt_emp
       AND e.erased_at IS NULL
  );
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  TO ludy_tenant;
