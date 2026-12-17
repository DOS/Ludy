-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#9245): scope operational L1 approval delegation SQL guards strictly to the
-- department's legal entity (`del.legal_entity_id = d.legal_entity_id`) so an active
-- delegation granted in entity A never authorizes access or L1 actions in entity B.
-- Idempotent; applied migration files stay untouched.
SET LOCAL lock_timeout = '2s';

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
       AND del.legal_entity_id = d.legal_entity_id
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
       AND del.legal_entity_id = v_dept_le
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

DROP POLICY IF EXISTS approval_delegation_insert ON ludy_hr.approval_delegation;
CREATE POLICY approval_delegation_insert ON ludy_hr.approval_delegation AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND status = 'active'
    AND revoked_by IS NULL
    AND revoked_at IS NULL
    AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id()))
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = approval_delegation.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR (
        EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member tm
           WHERE tm.org_id = approval_delegation.org_id
             AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND tm.role = 'member'
        )
        AND delegator_user_id = (SELECT ludy_kernel.ctx_user_id())
        AND EXISTS (
          SELECT 1 FROM ludy_hr.department d
           WHERE d.org_id = approval_delegation.org_id
             AND d.legal_entity_id = approval_delegation.legal_entity_id
             AND d.manager_user_id = (SELECT ludy_kernel.ctx_user_id())
             AND d.archived_at IS NULL
        )
      )
    )
  );

DROP POLICY IF EXISTS hr_department_select ON ludy_hr.department;
CREATE POLICY hr_department_select ON ludy_hr.department AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = department.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
      OR (
        EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
           WHERE m.org_id = department.org_id
             AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND m.role = 'member'
        )
        AND (
          department.manager_user_id = (SELECT ludy_kernel.ctx_user_id())
          OR ludy_hr.is_self_department(department.org_id, department.id)
          OR ludy_hr.is_active_operational_l1_delegate(department.org_id, department.id)
        )
      )
    )
  );
