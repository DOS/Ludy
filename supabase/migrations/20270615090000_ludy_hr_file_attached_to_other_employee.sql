-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow SECURITY DEFINER boolean helper so member uploader preview/attach of un-erased hr_evidence files
-- cannot leak a file attached (currently or previously via previous_file_ids) to another employee's
-- ludy_hr.employee_certificate or ludy_hr.employee_document row hidden by RLS or le_scope (#14515 Option B).
-- Prevents downgraded ex-admin members from reading another employee's HR files they previously uploaded.
-- Returns boolean only; derives org/user/actor strictly from sealed context; fails closed (TRUE) on NULL.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.is_file_attached_to_other_employee(p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_kind text := COALESCE((ludy_kernel.ctx_verified()) ->> 'kind', '');
BEGIN
  IF v_org IS NULL
     OR v_actor IS DISTINCT FROM 'user'
     OR v_user IS NULL
     OR pg_catalog.left(v_kind, 4) = 'mcp_'
     OR v_kind = 'member_vy' THEN
    RAISE EXCEPTION 'HR_DOCUMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RAISE EXCEPTION 'HR_DOCUMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Fail closed (TRUE) on NULL so an accidental NULL never grants read access.
  IF p_file_id IS NULL THEN
    RETURN TRUE;
  END IF;

  -- Restrict probing strictly to the caller's own un-erased hr_evidence file row.
  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.file f
     WHERE f.org_id = v_org
       AND f.id = p_file_id
       AND f.source = 'hr_evidence'
       AND f.created_by = v_user
       AND f.erased_at IS NULL
  ) THEN
    RAISE EXCEPTION 'HR_DOCUMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Return TRUE if any certificate or document belonging to another employee (or erased employee)
  -- references p_file_id currently (file_id) or historically (previous_file_ids).
  RETURN EXISTS (
    SELECT 1
      FROM ludy_hr.employee_certificate c
     WHERE c.org_id = v_org
       AND (c.file_id = p_file_id OR p_file_id = ANY (c.previous_file_ids))
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_hr.payroll_employee e
          WHERE e.org_id = v_org
            AND e.id = c.employee_id
            AND e.user_id = v_user
            AND e.erased_at IS NULL
       )
  ) OR EXISTS (
    SELECT 1
      FROM ludy_hr.employee_document d
     WHERE d.org_id = v_org
       AND (d.file_id = p_file_id OR p_file_id = ANY (d.previous_file_ids))
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_hr.payroll_employee e
          WHERE e.org_id = v_org
            AND e.id = d.employee_id
            AND e.user_id = v_user
            AND e.erased_at IS NULL
       )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.is_file_attached_to_other_employee(uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
      FROM pg_catalog.pg_roles
     WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
        OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_hr.is_file_attached_to_other_employee(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.is_file_attached_to_other_employee(uuid)
  TO ludy_tenant;
