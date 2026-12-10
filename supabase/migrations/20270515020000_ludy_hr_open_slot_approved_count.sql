-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7909 Step 1): Privacy-safe approved claim count helper for open shift slots.
-- Returns only aggregate approved counts per open_slot_id without exposing peer claimant PII.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.count_approved_open_slot_claims(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_slot_ids uuid[]
)
RETURNS TABLE (
  open_slot_id uuid,
  approved_count integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_verified jsonb := ludy_kernel.ctx_verified();
  v_role text;
  v_emp_dept_id uuid;
  v_has_managed boolean := false;
  v_is_active_emp boolean := false;
BEGIN
  IF v_org IS NULL
     OR p_org_id IS DISTINCT FROM v_org
     OR p_legal_entity_id IS NULL
     OR p_slot_ids IS NULL
     OR pg_catalog.cardinality(p_slot_ids) = 0
     OR pg_catalog.cardinality(p_slot_ids) > 500 THEN
    RETURN;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;

  IF pg_catalog.left((v_verified ->> 'kind'), 4) = 'mcp_'
     OR (v_verified ->> 'kind') = 'member_vy' THEN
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
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
   WHERE m.org_id = v_org
     AND m.user_id = v_user
     AND u.disabled_at IS NULL;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  IF v_role = 'member' THEN
    SELECT e.department_id INTO v_emp_dept_id
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org
       AND e.legal_entity_id = p_legal_entity_id
       AND e.user_id = v_user
       AND e.erased_at IS NULL
       AND e.status = 'active'
     LIMIT 1;

    v_has_managed := ludy_hr.has_managed_department(v_org, p_legal_entity_id);
    v_is_active_emp := ludy_hr.is_active_linked_employee(v_org, p_legal_entity_id);

    IF NOT v_has_managed AND NOT v_is_active_emp THEN
      RETURN;
    END IF;
  END IF;

  RETURN QUERY
  SELECT c.open_slot_id, pg_catalog.count(*)::integer AS approved_count
    FROM ludy_hr.shift_open_claim c
    JOIN ludy_hr.shift_open_slot s
      ON s.org_id = c.org_id
     AND s.legal_entity_id = c.legal_entity_id
     AND s.id = c.open_slot_id
   WHERE c.org_id = v_org
     AND c.legal_entity_id = p_legal_entity_id
     AND c.open_slot_id = ANY (p_slot_ids)
     AND c.status = 'approved'
     AND (
       v_role IN ('owner', 'admin')
       OR s.department_id IS NULL
       OR (v_is_active_emp AND v_emp_dept_id IS NOT NULL AND s.department_id = v_emp_dept_id)
       OR (v_has_managed AND s.department_id IS NOT NULL AND (
             ludy_hr.is_active_dept_manager(v_org, s.department_id)
          OR ludy_hr.is_active_operational_l1_delegate(v_org, s.department_id)
       ))
     )
   GROUP BY c.open_slot_id;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.count_approved_open_slot_claims(uuid, uuid, uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.count_approved_open_slot_claims(uuid, uuid, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.count_approved_open_slot_claims(uuid, uuid, uuid[]) TO ludy_tenant;
