-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#12939, Stage 45 follow-up): extend ludy_hr.hr_stage6b_payroll_run_locked()
-- so active unlinked hr_operational delegates in the target legal entity can check boolean
-- payroll lock status before advancing L1 requests to pending_final, without exposing
-- payroll_run rows or permitting cross-org / out-of-scope / revoked probing.
-- Idempotent; applied migration files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_month text
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL OR p_month IS NULL THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: invalid organization, entity, or month context' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: a user context is required' USING ERRCODE = '42501';
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR p_legal_entity_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: legal entity outside caller scope' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: insufficient role' USING ERRCODE = '42501';
  END IF;
  IF v_role = 'member' THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_hr.payroll_employee e
       WHERE e.org_id = v_org
         AND e.legal_entity_id = p_legal_entity_id
         AND e.user_id = v_user
         AND e.erased_at IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_hr.department d
       WHERE d.org_id = v_org
         AND d.legal_entity_id = p_legal_entity_id
         AND d.manager_user_id = v_user
         AND d.archived_at IS NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_hr.department d
       WHERE d.org_id = v_org
         AND d.legal_entity_id = p_legal_entity_id
         AND d.archived_at IS NULL
         AND ludy_hr.is_active_operational_l1_delegate(d.org_id, d.id)
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_hr.work_location wl
       WHERE wl.org_id = v_org
         AND wl.legal_entity_id = p_legal_entity_id
         AND wl.archived_at IS NULL
         AND ludy_hr.is_active_location_manager(wl.org_id, wl.id)
    ) THEN
      RAISE EXCEPTION 'hr_stage6b_payroll_run_locked: caller has no HR scope in legal entity' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM ludy_hr.payroll_run r
     WHERE r.org_id = v_org
       AND r.legal_entity_id = p_legal_entity_id
       AND r.month = p_month
       AND r.status <> 'draft'
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.hr_stage6b_payroll_run_locked(uuid, uuid, text) TO ludy_tenant;
