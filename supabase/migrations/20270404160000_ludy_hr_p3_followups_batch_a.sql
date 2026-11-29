-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR P3 follow-ups (#4844, #5234):
-- 1. Freeze title, quarter, department_id, and parent_objective_id in ludy_hr.okr_objective_write_guard
--    for PDPL-erased individual objectives (owner_employee_id IS NULL), matching hr.okr.objective.update.
-- 2. Style parity cleanup in ludy_hr.lock_shift_employee_active to guard v_le_scope NULL/empty early
--    without COALESCE(v_le_scope, ...).
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.okr_objective_write_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_parent_scope text;
  v_is_admin boolean := false;
  v_is_erased boolean := false;
BEGIN
  IF NEW.scope = 'company' AND NEW.parent_objective_id IS NOT NULL THEN
    RAISE EXCEPTION 'company objective cannot have a parent objective' USING ERRCODE = '42501';
  END IF;

  IF NEW.parent_objective_id IS NOT NULL THEN
    SELECT o.scope INTO v_parent_scope
      FROM ludy_hr.okr_objective o
     WHERE o.org_id = NEW.org_id
       AND o.legal_entity_id = NEW.legal_entity_id
       AND o.id = NEW.parent_objective_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'parent objective % not found in legal entity', NEW.parent_objective_id USING ERRCODE = '23503';
    END IF;
    IF NEW.scope = 'department' AND v_parent_scope <> 'company' THEN
      RAISE EXCEPTION 'department objective parent must be a company objective' USING ERRCODE = '42501';
    END IF;
    IF NEW.scope = 'individual' AND v_parent_scope NOT IN ('company', 'department') THEN
      RAISE EXCEPTION 'individual objective parent must be a company or department objective' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_actor = 'user' AND v_user IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.scope = 'individual' AND NEW.owner_employee_id IS NULL THEN
      RAISE EXCEPTION 'individual objective requires owner_employee_id' USING ERRCODE = '23514';
    END IF;
    IF v_actor = 'user' THEN
      IF NOT v_is_admin THEN
        -- Check L1 manager department alignment BEFORE any erasure check so active out-of-department
        -- employees and PDPL-erased (department_id IS NULL) rows fail uniformly with zero oracle.
        IF NEW.scope = 'individual'
           AND NEW.owner_employee_id IS NOT NULL
           AND NEW.department_id IS NOT NULL
           AND NOT ludy_hr.okr_employee_in_department(NEW.org_id, NEW.department_id, NEW.owner_employee_id) THEN
          RAISE EXCEPTION 'individual objective owner must belong to target department' USING ERRCODE = '42501';
        END IF;
        IF NEW.scope = 'department'
           AND NEW.owner_employee_id IS NOT NULL
           AND (
             NEW.department_id IS NULL
             OR NOT ludy_hr.okr_department_owner_allowed(NEW.org_id, NEW.department_id, NEW.owner_employee_id)
           ) THEN
          RAISE EXCEPTION 'department objective owner must belong to target department' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END IF;
      IF NEW.owner_employee_id IS NOT NULL AND ludy_hr.okr_employee_is_erased(NEW.org_id, NEW.owner_employee_id) THEN
        RAISE EXCEPTION 'cannot assign objective to erased employee' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.owner_employee_id IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
          FROM ludy_hr.payroll_employee e
         WHERE e.org_id = NEW.org_id
           AND e.id = NEW.owner_employee_id
           AND e.erased_at IS NOT NULL
      ) INTO v_is_erased;
      IF v_is_erased THEN
        RAISE EXCEPTION 'cannot assign objective to erased employee' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.scope <> OLD.scope THEN
    RAISE EXCEPTION 'objective scope cannot be changed after creation' USING ERRCODE = '42501';
  END IF;

  IF OLD.scope = 'individual' AND OLD.owner_employee_id IS NULL THEN
    IF NEW.owner_employee_id IS NOT NULL THEN
      RAISE EXCEPTION 'cannot reassign erased individual objective' USING ERRCODE = '42501';
    END IF;
    IF NEW.status <> 'archived' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'cannot reopen erased individual objective' USING ERRCODE = '42501';
    END IF;
    IF NEW.title IS DISTINCT FROM OLD.title
       OR NEW.quarter IS DISTINCT FROM OLD.quarter
       OR NEW.department_id IS DISTINCT FROM OLD.department_id
       OR (
         NEW.parent_objective_id IS DISTINCT FROM OLD.parent_objective_id
         AND NOT (
           NEW.parent_objective_id IS NULL
           AND pg_catalog.pg_trigger_depth() > 1
           AND (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER)
             = (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = 'ludy_hr.okr_objective'::pg_catalog.regclass)
           AND NOT EXISTS (
             SELECT 1
               FROM ludy_hr.okr_objective p
              WHERE p.org_id = OLD.org_id
                AND p.legal_entity_id = OLD.legal_entity_id
                AND p.id = OLD.parent_objective_id
           )
         )
       ) THEN
      RAISE EXCEPTION 'cannot edit erased individual objective' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Allow PDPL erasure (owner/admin or superuser/non-user) to clear owner_employee_id after employee.erased_at is stamped.
  IF NEW.owner_employee_id IS NULL AND OLD.owner_employee_id IS NOT NULL THEN
    IF OLD.scope = 'individual' THEN
      IF v_actor = 'user' THEN
        v_is_erased := v_is_admin AND ludy_hr.okr_employee_is_erased(OLD.org_id, OLD.owner_employee_id);
      ELSE
        SELECT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employee e
           WHERE e.org_id = OLD.org_id
             AND e.id = OLD.owner_employee_id
             AND e.erased_at IS NOT NULL
        ) INTO v_is_erased;
      END IF;
      IF NOT v_is_erased THEN
        RAISE EXCEPTION 'individual objective requires owner_employee_id until employee erasure' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF v_actor = 'user' AND NOT v_is_admin THEN
    IF NEW.scope = 'individual'
       AND NEW.owner_employee_id IS NOT NULL
       AND NEW.department_id IS NOT NULL
       AND NOT ludy_hr.okr_employee_in_department(NEW.org_id, NEW.department_id, NEW.owner_employee_id) THEN
      RAISE EXCEPTION 'individual objective owner must belong to target department' USING ERRCODE = '42501';
    END IF;
    IF NEW.scope = 'department'
       AND NEW.owner_employee_id IS NOT NULL
       AND (
         NEW.owner_employee_id IS DISTINCT FROM OLD.owner_employee_id
         OR NEW.department_id IS DISTINCT FROM OLD.department_id
       )
       AND (
         NEW.department_id IS NULL
         OR NOT ludy_hr.okr_department_owner_allowed(NEW.org_id, NEW.department_id, NEW.owner_employee_id)
       ) THEN
      RAISE EXCEPTION 'department objective owner must belong to target department' USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.owner_employee_id IS NOT NULL AND NEW.owner_employee_id IS DISTINCT FROM OLD.owner_employee_id THEN
    IF v_actor = 'user' THEN
      v_is_erased := ludy_hr.okr_employee_is_erased(NEW.org_id, NEW.owner_employee_id);
    ELSE
      SELECT EXISTS (
        SELECT 1
          FROM ludy_hr.payroll_employee e
         WHERE e.org_id = NEW.org_id
           AND e.id = NEW.owner_employee_id
           AND e.erased_at IS NOT NULL
      ) INTO v_is_erased;
    END IF;
    IF v_is_erased THEN
      RAISE EXCEPTION 'cannot assign objective to erased employee' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.okr_objective_write_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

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
  IF v_le_scope IS NULL OR pg_catalog.cardinality(v_le_scope) = 0 THEN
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

  IF NOT COALESCE('*' = ANY (v_le_scope) OR v_entity::text = ANY (v_le_scope), false) THEN
    RETURN;
  END IF;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR v_emp_user IS NOT DISTINCT FROM v_user
    OR (v_dept IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_dept))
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
    OR (v_row.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_row.department_id))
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
REVOKE ALL ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid) TO ludy_tenant;
