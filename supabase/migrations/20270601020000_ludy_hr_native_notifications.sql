-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 37 S37-1 (#9727): Worker-only SECURITY DEFINER helpers for native HR notifications and attendance reminder sweep.
-- Preserves all ludy_hr.* user-only RLS policies while allowing worker system commands to resolve
-- non-sensitive, PII-free recipient sets and due orgs (requiring zero chat broker or Telegram/Slack links).
SET LOCAL lock_timeout = '2s';

-- Keyset-paginated due-org discovery for native HR attendance reminder sweep.
CREATE OR REPLACE FUNCTION ludy_hr.notification_reminders_due_orgs(
  p_limit integer DEFAULT 200,
  p_after_org_id uuid DEFAULT NULL
)
 RETURNS TABLE (org_id uuid)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'HR_NOTIFICATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT t.org_id
  FROM ludy_kernel.tenant t
  WHERE t.status = 'active'
    AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
    AND (p_after_org_id IS NULL OR t.org_id > p_after_org_id)
    AND EXISTS (
      SELECT 1
      FROM ludy_hr.payroll_employee e
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = e.org_id
       AND m.user_id = e.user_id
       AND m.role IN ('owner', 'admin', 'member')
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE e.org_id = t.org_id
        AND e.erased_at IS NULL
        AND e.status = 'active'
        AND e.user_id IS NOT NULL
    )
  ORDER BY t.org_id ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
END $$;

-- Strictly non-sensitive, PII-free single-org snapshot for native HR attendance reminders.
-- Omits display_name, email, phone, CCCD, bank, and salary columns completely.
CREATE OR REPLACE FUNCTION ludy_hr.notification_reminders_snapshot(p_date_vn date)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
BEGIN
  IF p_date_vn IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.status, t.apps_off
  INTO v_status, v_apps_off
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'members', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'user_id', tm.user_id,
            'role', tm.role,
            'le_scope', CASE
              WHEN tm.role IN ('owner', 'admin')
                OR EXISTS (
                  SELECT 1
                  FROM ludy_kernel.role_assignment ra
                  WHERE ra.org_id = tm.org_id
                    AND ra.user_id = tm.user_id
                    AND ra.legal_entity_id IS NULL
                )
                OR NOT EXISTS (
                  SELECT 1
                  FROM ludy_kernel.role_assignment ra
                  WHERE ra.org_id = tm.org_id
                    AND ra.user_id = tm.user_id
                )
                THEN '["*"]'::jsonb
              ELSE COALESCE(
                (
                  SELECT pg_catalog.jsonb_agg(DISTINCT ra.legal_entity_id::text ORDER BY ra.legal_entity_id::text)
                  FROM ludy_kernel.role_assignment ra
                  WHERE ra.org_id = tm.org_id
                    AND ra.user_id = tm.user_id
                    AND ra.legal_entity_id IS NOT NULL
                ),
                '[]'::jsonb
              )
            END
          )
          ORDER BY tm.user_id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
      WHERE tm.org_id = v_org
        AND tm.role IN ('owner', 'admin', 'member')
    ),
    'employees', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', emp.id,
            'legal_entity_id', emp.legal_entity_id,
            'user_id', emp.user_id,
            'status', emp.status,
            'ended_on', emp.ended_on
          )
          ORDER BY emp.created_at ASC, emp.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT e.id, e.legal_entity_id, e.user_id, e.status, e.ended_on, e.created_at
        FROM ludy_hr.payroll_employee e
        JOIN ludy_kernel.tenant_member tm
          ON tm.org_id = e.org_id
         AND tm.user_id = e.user_id
         AND tm.role IN ('owner', 'admin', 'member')
        JOIN ludy_kernel.user_account u
          ON u.id = tm.user_id
         AND u.disabled_at IS NULL
        WHERE e.org_id = v_org
          AND e.erased_at IS NULL
          AND e.status = 'active'
          AND e.user_id IS NOT NULL
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT 2000
      ) emp
    ),
    'holidays', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', h.id,
            'legal_entity_id', h.legal_entity_id,
            'override_date', h.override_date,
            'kind', h.kind
          )
          ORDER BY h.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.org_holiday_override h
      WHERE h.org_id = v_org
        AND h.override_date = p_date_vn
    ),
    'shiftAssignments', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'employee_id', sa.employee_id,
            'start_minute', st.start_minute,
            'end_minute', st.end_minute,
            'grace_late_minutes', st.grace_late_minutes,
            'grace_early_minutes', st.grace_early_minutes,
            'crosses_midnight', st.crosses_midnight
          )
          ORDER BY sa.created_at ASC, sa.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.shift_assignment sa
      JOIN ludy_hr.shift_template st
        ON st.org_id = sa.org_id
       AND st.id = sa.shift_template_id
      WHERE sa.org_id = v_org
        AND sa.work_date = p_date_vn
        AND sa.publish_status = 'published'
        AND st.archived_at IS NULL
    ),
    'attendanceLogs', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'employee_id', al.employee_id,
            'checked_in_at', al.checked_in_at,
            'checked_out_at', al.checked_out_at,
            'status', al.status
          )
          ORDER BY al.created_at ASC, al.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.attendance_log al
      WHERE al.org_id = v_org
        AND al.work_date = p_date_vn
    ),
    'approvedLeaves', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'employee_id', lr.employee_id
          )
          ORDER BY lr.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.leave_request lr
      WHERE lr.org_id = v_org
        AND lr.status = 'approved'
        AND lr.start_on <= p_date_vn
        AND lr.end_on >= p_date_vn
    )
  );
END $$;

-- Resolves live eligible approver user_ids for a pending HR request in worker system context.
CREATE OR REPLACE FUNCTION ludy_hr.notification_approval_recipients(
  p_request_kind text,
  p_request_id uuid
)
 RETURNS TABLE (user_id uuid, legal_entity_id uuid)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_le_id uuid;
  v_employee_id uuid;
  v_department_id uuid;
  v_req_status text;
  v_requester_user_id uuid;
  v_today_vn date := ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date;
BEGIN
  IF p_request_id IS NULL OR p_request_kind IS NULL THEN
    RETURN;
  END IF;

  SELECT t.status, t.apps_off
  INTO v_status, v_apps_off
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  IF p_request_kind = 'leave' THEN
    SELECT r.legal_entity_id, r.employee_id, r.department_id, r.status
    INTO v_le_id, v_employee_id, v_department_id, v_req_status
    FROM ludy_hr.leave_request r
    WHERE r.org_id = v_org AND r.id = p_request_id AND r.status IN ('pending_l1', 'pending_final');
  ELSIF p_request_kind = 'overtime' THEN
    SELECT r.legal_entity_id, r.employee_id, r.department_id, r.status
    INTO v_le_id, v_employee_id, v_department_id, v_req_status
    FROM ludy_hr.overtime_request r
    WHERE r.org_id = v_org AND r.id = p_request_id AND r.status IN ('pending_l1', 'pending_final');
  ELSIF p_request_kind = 'correction' THEN
    SELECT r.legal_entity_id, r.employee_id, r.department_id, r.status
    INTO v_le_id, v_employee_id, v_department_id, v_req_status
    FROM ludy_hr.attendance_correction_request r
    WHERE r.org_id = v_org AND r.id = p_request_id AND r.status IN ('pending', 'pending_l1', 'pending_final');
  ELSIF p_request_kind = 'business_trip' THEN
    SELECT r.legal_entity_id, r.employee_id, r.department_id, r.status
    INTO v_le_id, v_employee_id, v_department_id, v_req_status
    FROM ludy_hr.business_trip_request r
    WHERE r.org_id = v_org AND r.id = p_request_id AND r.status IN ('pending_l1', 'pending_final');
  ELSIF p_request_kind = 'salary_advance' THEN
    SELECT r.legal_entity_id, r.employee_id, r.department_id, r.status
    INTO v_le_id, v_employee_id, v_department_id, v_req_status
    FROM ludy_hr.salary_advance_request r
    WHERE r.org_id = v_org AND r.id = p_request_id AND r.status IN ('pending_l1', 'pending_final');
  ELSE
    RETURN;
  END IF;

  IF NOT FOUND OR v_le_id IS NULL OR v_employee_id IS NULL THEN
    RETURN;
  END IF;

  SELECT e.user_id
  INTO v_requester_user_id
  FROM ludy_hr.payroll_employee e
  WHERE e.org_id = v_org
    AND e.id = v_employee_id
    AND e.erased_at IS NULL;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidate_users AS (
    SELECT m.user_id
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org
      AND m.role IN ('owner', 'admin')
    UNION
    SELECT d.manager_user_id AS user_id
    FROM ludy_hr.department d
    WHERE v_req_status IN ('pending', 'pending_l1')
      AND v_department_id IS NOT NULL
      AND d.org_id = v_org
      AND d.id = v_department_id
      AND d.legal_entity_id = v_le_id
      AND d.archived_at IS NULL
      AND d.manager_user_id IS NOT NULL
    UNION
    SELECT del.delegate_user_id AS user_id
    FROM ludy_hr.department d
    JOIN ludy_kernel.tenant_member mgr
      ON mgr.org_id = d.org_id
     AND mgr.user_id = d.manager_user_id
     AND mgr.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account mgr_u
      ON mgr_u.id = mgr.user_id
     AND mgr_u.disabled_at IS NULL
    JOIN ludy_hr.approval_delegation del
      ON del.org_id = d.org_id
     AND del.legal_entity_id = d.legal_entity_id
     AND del.delegator_user_id = d.manager_user_id
     AND del.status = 'active'
     AND del.scope = 'hr_operational'
     AND del.starts_on <= v_today_vn
     AND del.ends_on >= v_today_vn
    WHERE v_req_status IN ('pending', 'pending_l1')
      AND p_request_kind <> 'salary_advance'
      AND v_department_id IS NOT NULL
      AND d.org_id = v_org
      AND d.id = v_department_id
      AND d.legal_entity_id = v_le_id
      AND d.archived_at IS NULL
      AND d.manager_user_id IS NOT NULL
  )
  SELECT DISTINCT m.user_id, v_le_id AS legal_entity_id
  FROM candidate_users c
  JOIN ludy_kernel.tenant_member m
    ON m.org_id = v_org
   AND m.user_id = c.user_id
   AND m.role IN ('owner', 'admin', 'member')
  JOIN ludy_kernel.user_account u
    ON u.id = m.user_id
   AND u.disabled_at IS NULL
  WHERE (v_requester_user_id IS NULL OR m.user_id <> v_requester_user_id)
    AND (
      m.role IN ('owner', 'admin')
      OR NOT EXISTS (
        SELECT 1 FROM ludy_kernel.role_assignment ra
        WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
      )
      OR EXISTS (
        SELECT 1 FROM ludy_kernel.role_assignment ra
        WHERE ra.org_id = m.org_id
          AND ra.user_id = m.user_id
          AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = v_le_id)
      )
    )
  ORDER BY m.user_id ASC
  LIMIT 2000;
END $$;

-- Resolves live eligible employee recipients for published timesheet, shift roster, or approved payroll run.
CREATE OR REPLACE FUNCTION ludy_hr.notification_publish_recipients(
  p_kind text,
  p_subject_id uuid DEFAULT NULL,
  p_legal_entity_id uuid DEFAULT NULL,
  p_week_start date DEFAULT NULL,
  p_department_id uuid DEFAULT NULL
)
 RETURNS TABLE (user_id uuid, legal_entity_id uuid)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_le_id uuid;
BEGIN
  SELECT t.status, t.apps_off
  INTO v_status, v_apps_off
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  IF p_kind = 'timesheet_published' THEN
    IF p_subject_id IS NULL THEN
      RETURN;
    END IF;
    SELECT p.legal_entity_id
    INTO v_le_id
    FROM ludy_hr.timesheet_period p
    WHERE p.org_id = v_org
      AND p.id = p_subject_id
      AND p.status = 'published';
    IF NOT FOUND OR v_le_id IS NULL THEN
      RETURN;
    END IF;

    RETURN QUERY
    SELECT DISTINCT e.user_id, v_le_id AS legal_entity_id
    FROM ludy_hr.timesheet_confirmation tc
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = tc.org_id
     AND e.id = tc.employee_id
     AND e.erased_at IS NULL
     AND e.status = 'active'
     AND e.user_id IS NOT NULL
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = e.org_id
     AND m.user_id = e.user_id
     AND m.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
     AND u.disabled_at IS NULL
    WHERE tc.org_id = v_org
      AND tc.period_id = p_subject_id
      AND (
        m.role IN ('owner', 'admin')
        OR NOT EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id
            AND ra.user_id = m.user_id
            AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = v_le_id)
        )
      )
    ORDER BY e.user_id ASC
    LIMIT 2000;
    RETURN;
  END IF;

  IF p_kind = 'shift_published' THEN
    IF p_legal_entity_id IS NULL OR p_week_start IS NULL THEN
      RETURN;
    END IF;

    RETURN QUERY
    SELECT DISTINCT e.user_id, p_legal_entity_id AS legal_entity_id
    FROM ludy_hr.shift_assignment sa
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = sa.org_id
     AND e.id = sa.employee_id
     AND e.legal_entity_id = p_legal_entity_id
     AND e.erased_at IS NULL
     AND e.status = 'active'
     AND e.user_id IS NOT NULL
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = e.org_id
     AND m.user_id = e.user_id
     AND m.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
     AND u.disabled_at IS NULL
    WHERE sa.org_id = v_org
      AND sa.legal_entity_id = p_legal_entity_id
      AND sa.work_date >= p_week_start
      AND sa.work_date <= p_week_start + 6
      AND sa.publish_status = 'published'
      AND (p_department_id IS NULL OR sa.department_id = p_department_id)
      AND (
        m.role IN ('owner', 'admin')
        OR NOT EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id
            AND ra.user_id = m.user_id
            AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = p_legal_entity_id)
        )
      )
    ORDER BY e.user_id ASC
    LIMIT 2000;
    RETURN;
  END IF;

  IF p_kind = 'payslip_published' THEN
    IF p_subject_id IS NULL THEN
      RETURN;
    END IF;
    SELECT r.legal_entity_id
    INTO v_le_id
    FROM ludy_hr.payroll_run r
    WHERE r.org_id = v_org
      AND r.id = p_subject_id
      AND r.status IN ('approved', 'paid', 'closed');
    IF NOT FOUND OR v_le_id IS NULL THEN
      RETURN;
    END IF;

    RETURN QUERY
    SELECT DISTINCT e.user_id, v_le_id AS legal_entity_id
    FROM ludy_hr.payroll_line l
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = l.org_id
     AND e.id = l.employee_id
     AND e.erased_at IS NULL
     AND e.status = 'active'
     AND e.user_id IS NOT NULL
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = e.org_id
     AND m.user_id = e.user_id
     AND m.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
     AND u.disabled_at IS NULL
    WHERE l.org_id = v_org
      AND l.run_id = p_subject_id
      AND l.kind = 'pay'
      AND l.status = 'calculated'
      AND (
        m.role IN ('owner', 'admin')
        OR NOT EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id AND ra.user_id = m.user_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = m.org_id
            AND ra.user_id = m.user_id
            AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = v_le_id)
        )
      )
    ORDER BY e.user_id ASC
    LIMIT 2000;
    RETURN;
  END IF;
END $$;

REVOKE ALL ON FUNCTION
  ludy_hr.notification_reminders_due_orgs(integer, uuid),
  ludy_hr.notification_reminders_snapshot(date),
  ludy_hr.notification_approval_recipients(text, uuid),
  ludy_hr.notification_publish_recipients(text, uuid, uuid, date, uuid)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_hr.notification_reminders_due_orgs(integer, uuid), '
      'ludy_hr.notification_reminders_snapshot(date), '
      'ludy_hr.notification_approval_recipients(text, uuid), '
      'ludy_hr.notification_publish_recipients(text, uuid, uuid, date, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_hr.notification_reminders_due_orgs(integer, uuid),
  ludy_hr.notification_reminders_snapshot(date),
  ludy_hr.notification_approval_recipients(text, uuid),
  ludy_hr.notification_publish_recipients(text, uuid, uuid, date, uuid)
TO ludy_worker;
