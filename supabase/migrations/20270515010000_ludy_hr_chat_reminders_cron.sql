-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7267): Scheduled worker cron sweep for deterministic VN (+07:00) HR chat reminders.
-- Adds worker-only SECURITY DEFINER helpers for due-org discovery, non-sensitive snapshot reads,
-- and idempotent system delivery queueing while keeping all ludy_hr.* user-only RLS intact.
SET LOCAL lock_timeout = '2s';

-- 1. Due-org discovery for the HR chat reminders worker sweep (ADR-0053 'work').
CREATE OR REPLACE FUNCTION ludy_hr.chat_reminders_due_orgs(p_limit integer)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT DISTINCT t.org_id
  FROM ludy_kernel.tenant t
  WHERE t.status = 'active'
    AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
    AND EXISTS (
      SELECT 1
      FROM ludy_hr.chat_channel c
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = c.org_id
       AND m.user_id = c.saved_by
       AND m.role IN ('owner', 'admin')
      WHERE c.org_id = t.org_id
        AND c.enabled = true
    )
  ORDER BY t.org_id ASC
  LIMIT pg_catalog.greatest(1, pg_catalog.least(COALESCE(p_limit, 200), 500));
END $$;

-- 2. Non-sensitive single-org snapshot for deterministic VN (+07:00) reminders evaluation.
--    Omits all CCCD, phone, email, bank, and salary columns; external_chat_id stays in worker-only delivery context.
CREATE OR REPLACE FUNCTION ludy_hr.chat_reminders_snapshot(p_date_vn date)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_slug text;
  v_status text;
  v_apps_off text[];
BEGIN
  IF p_date_vn IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.slug, t.status, t.apps_off
  INTO v_slug, v_status, v_apps_off
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;

  IF NOT FOUND OR v_status IS DISTINCT FROM 'active' OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'tenantSlug', v_slug,
    'members', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'user_id', tm.user_id,
            'role', tm.role
          )
          ORDER BY tm.user_id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_kernel.tenant_member tm
      WHERE tm.org_id = v_org
    ),
    'channels', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', c.id,
            'kind', c.kind,
            'enabled', c.enabled,
            'saved_by', c.saved_by,
            'created_at', c.created_at
          )
          ORDER BY c.created_at ASC, c.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.chat_channel c
      WHERE c.org_id = v_org
        AND c.enabled = true
    ),
    'links', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', l.id,
            'user_id', l.user_id,
            'channel_id', l.channel_id,
            'consent_given_at', l.consent_given_at,
            'revoked_at', l.revoked_at,
            'created_at', l.created_at
          )
          ORDER BY l.created_at DESC, l.id DESC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.member_chat_link l
      WHERE l.org_id = v_org
        AND l.kind IN ('telegram', 'zalo_oa')
        AND l.revoked_at IS NULL
    ),
    'employees', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'department_id', r.department_id,
            'user_id', r.user_id,
            'display_name', r.display_name,
            'status', r.status,
            'ended_on', r.ended_on
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT e.id, e.legal_entity_id, e.department_id, e.user_id, e.display_name, e.status, e.ended_on, e.created_at
        FROM ludy_hr.payroll_employee e
        WHERE e.org_id = v_org
          AND e.erased_at IS NULL
        ORDER BY e.created_at ASC, e.id ASC
        LIMIT 2000
      ) r
    ),
    'holidays', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', h.id,
            'legal_entity_id', h.legal_entity_id,
            'override_date', h.override_date,
            'kind', h.kind,
            'label', h.label,
            'note', h.note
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
    ),
    'departments', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', d.id,
            'manager_user_id', d.manager_user_id
          )
          ORDER BY d.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.department d
      WHERE d.org_id = v_org
        AND d.archived_at IS NULL
    ),
    'delegations', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'delegator_user_id', ad.delegator_user_id,
            'delegate_user_id', ad.delegate_user_id
          )
          ORDER BY ad.id ASC
        ),
        '[]'::jsonb
      )
      FROM ludy_hr.approval_delegation ad
      WHERE ad.org_id = v_org
        AND ad.status = 'active'
        AND ad.scope = 'hr_operational'
        AND ad.starts_on <= p_date_vn
        AND ad.ends_on >= p_date_vn
    ),
    'leavePending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT lr.id, lr.employee_id, lr.department_id, lr.status, lr.created_at
        FROM ludy_hr.leave_request lr
        WHERE lr.org_id = v_org
          AND lr.status IN ('pending_l1', 'pending_final')
        ORDER BY lr.created_at ASC, lr.id ASC
        LIMIT 500
      ) r
    ),
    'otPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT ot.id, ot.employee_id, ot.department_id, ot.status, ot.created_at
        FROM ludy_hr.overtime_request ot
        WHERE ot.org_id = v_org
          AND ot.status IN ('pending_l1', 'pending_final')
        ORDER BY ot.created_at ASC, ot.id ASC
        LIMIT 500
      ) r
    ),
    'corrPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT acr.id, acr.employee_id, acr.department_id, acr.status, acr.created_at
        FROM ludy_hr.attendance_correction_request acr
        WHERE acr.org_id = v_org
          AND acr.status IN ('pending', 'pending_l1', 'pending_final')
        ORDER BY acr.created_at ASC, acr.id ASC
        LIMIT 500
      ) r
    ),
    'swapPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'requester_employee_id', r.requester_employee_id,
            'target_employee_id', r.target_employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT ssr.id, ssr.requester_employee_id, ssr.target_employee_id, ssr.department_id, ssr.status, ssr.created_at
        FROM ludy_hr.shift_swap_request ssr
        WHERE ssr.org_id = v_org
          AND ssr.status = 'pending'
        ORDER BY ssr.created_at ASC, ssr.id ASC
        LIMIT 500
      ) r
    ),
    'tripPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT btr.id, btr.employee_id, btr.department_id, btr.status, btr.created_at
        FROM ludy_hr.business_trip_request btr
        WHERE btr.org_id = v_org
          AND btr.status IN ('pending_l1', 'pending_final')
        ORDER BY btr.created_at ASC, btr.id ASC
        LIMIT 500
      ) r
    ),
    'profilePending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT epcr.id, epcr.employee_id, epcr.created_at
        FROM ludy_hr.employee_profile_change_request epcr
        WHERE epcr.org_id = v_org
          AND epcr.status = 'pending'
        ORDER BY epcr.created_at ASC, epcr.id ASC
        LIMIT 500
      ) r
    ),
    'letterPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'employee_id', r.employee_id
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT elr.id, elr.employee_id, elr.created_at
        FROM ludy_hr.employment_letter_request elr
        WHERE elr.org_id = v_org
          AND elr.status = 'pending'
        ORDER BY elr.created_at ASC, elr.id ASC
        LIMIT 500
      ) r
    )
  );
END $$;

-- 3. Idempotent system-actor enqueue into ludy_hr.chat_delivery with strict PDPL & standing validation.
CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_enqueue_system(
  p_channel_id uuid,
  p_recipient_user_id uuid,
  p_kind text,
  p_dedupe_key text,
  p_deep_link_path text,
  p_summary_meta jsonb
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_id uuid;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org
      AND t.status = 'active'
      AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
  ) THEN
    RAISE EXCEPTION 'HR_CHAT_ORG_INACTIVE' USING ERRCODE = '42501';
  END IF;

  IF p_kind IS NULL
     OR p_kind NOT IN ('attendance_reminder', 'approval_digest')
     OR p_channel_id IS NULL
     OR p_dedupe_key IS NULL
     OR pg_catalog.char_length(pg_catalog.btrim(p_dedupe_key)) NOT BETWEEN 1 AND 200
     OR p_deep_link_path IS NULL
     OR pg_catalog.char_length(p_deep_link_path) NOT BETWEEN 1 AND 500
     OR pg_catalog.left(p_deep_link_path, 1) <> '/'
     OR NOT ludy_hr.chat_standing(v_org, p_channel_id)
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_hr.chat_channel c
       WHERE c.org_id = v_org
         AND c.id = p_channel_id
         AND c.enabled = true
     )
     OR NOT ludy_hr.chat_summary_meta_ok(p_summary_meta) THEN
    RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
  END IF;

  IF p_recipient_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM ludy_hr.member_chat_link l
    WHERE l.org_id = v_org
      AND l.user_id = p_recipient_user_id
      AND l.channel_id = p_channel_id
      AND l.consent_given_at IS NOT NULL
      AND l.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_hr.chat_delivery (
    org_id,
    channel_id,
    recipient_user_id,
    kind,
    dedupe_key,
    deep_link_path,
    summary_meta,
    status
  )
  VALUES (
    v_org,
    p_channel_id,
    p_recipient_user_id,
    p_kind,
    p_dedupe_key,
    p_deep_link_path,
    p_summary_meta,
    'queued'
  )
  ON CONFLICT ON CONSTRAINT chat_delivery_dedupe_uq DO NOTHING
  RETURNING id INTO v_id;

  RETURN v_id IS NOT NULL;
END $$;

-- 4. Strict worker-only function grants
REVOKE ALL ON FUNCTION
  ludy_hr.chat_reminders_due_orgs(integer),
  ludy_hr.chat_reminders_snapshot(date),
  ludy_hr.chat_delivery_enqueue_system(uuid, uuid, text, text, text, jsonb)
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
      'ludy_hr.chat_reminders_due_orgs(integer), '
      'ludy_hr.chat_reminders_snapshot(date), '
      'ludy_hr.chat_delivery_enqueue_system(uuid, uuid, text, text, text, jsonb) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_reminders_due_orgs(integer),
  ludy_hr.chat_reminders_snapshot(date),
  ludy_hr.chat_delivery_enqueue_system(uuid, uuid, text, text, text, jsonb)
TO ludy_worker;
