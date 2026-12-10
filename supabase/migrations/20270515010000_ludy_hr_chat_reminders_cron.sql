-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#7267): Scheduled worker cron sweep for deterministic VN (+07:00) HR chat reminders.
-- Adds worker-only SECURITY DEFINER helpers for due-org cursor pagination, non-sensitive snapshot reads,
-- idempotent batch system delivery queueing, and delivery-time active member verification
-- while keeping all ludy_hr.* user-only RLS intact.
SET LOCAL lock_timeout = '2s';

-- 1. Keyset-paginated due-org discovery for the HR chat reminders worker sweep (ADR-0053 'work').
CREATE OR REPLACE FUNCTION ludy_hr.chat_reminders_due_orgs(
  p_limit integer,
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
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'HR_CHAT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT DISTINCT t.org_id
  FROM ludy_kernel.tenant t
  WHERE t.status = 'active'
    AND NOT ('hr' = ANY (COALESCE(t.apps_off, ARRAY[]::text[])))
    AND (p_after_org_id IS NULL OR t.org_id > p_after_org_id)
    AND EXISTS (
      SELECT 1
      FROM ludy_hr.chat_channel c
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = c.org_id
       AND m.user_id = c.saved_by
       AND m.role IN ('owner', 'admin')
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE c.org_id = t.org_id
        AND c.enabled = true
    )
  ORDER BY t.org_id ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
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
    'soleOwner', (
      SELECT pg_catalog.count(*) FILTER (WHERE tm.role = 'owner') = 1
         AND pg_catalog.count(*) FILTER (WHERE tm.role = 'admin') = 0
      FROM ludy_kernel.tenant_member tm
      WHERE tm.org_id = v_org
        AND tm.role IN ('owner', 'admin')
    ),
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
            'id', emp.id,
            'legal_entity_id', emp.legal_entity_id,
            'department_id', emp.department_id,
            'user_id', emp.user_id,
            'display_name', emp.display_name,
            'status', emp.status,
            'ended_on', emp.ended_on
          )
          ORDER BY emp.created_at ASC, emp.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT e.id, e.legal_entity_id, e.department_id, e.user_id, e.display_name, e.status, e.ended_on, e.created_at
        FROM ludy_hr.payroll_employee e
        WHERE e.org_id = v_org
          AND e.erased_at IS NULL
          AND e.id IN (
            SELECT active_linked.id
            FROM (
              SELECT pe.id
              FROM ludy_hr.payroll_employee pe
              WHERE pe.org_id = v_org
                AND pe.erased_at IS NULL
                AND pe.status = 'active'
                AND pe.user_id IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM ludy_hr.member_chat_link mcl
                  WHERE mcl.org_id = pe.org_id
                    AND mcl.user_id = pe.user_id
                    AND mcl.kind IN ('telegram', 'zalo_oa')
                    AND mcl.consent_given_at IS NOT NULL
                    AND mcl.revoked_at IS NULL
                )
              ORDER BY pe.created_at ASC, pe.id ASC
              LIMIT 2000
            ) active_linked
            UNION
            SELECT lr.employee_id
            FROM ludy_hr.leave_request lr
            WHERE lr.org_id = v_org
              AND lr.status IN ('pending_l1', 'pending_final')
            UNION
            SELECT ot.employee_id
            FROM ludy_hr.overtime_request ot
            WHERE ot.org_id = v_org
              AND ot.status IN ('pending_l1', 'pending_final')
            UNION
            SELECT acr.employee_id
            FROM ludy_hr.attendance_correction_request acr
            WHERE acr.org_id = v_org
              AND acr.status IN ('pending', 'pending_l1', 'pending_final')
            UNION
            SELECT ssr.requester_employee_id
            FROM ludy_hr.shift_swap_request ssr
            WHERE ssr.org_id = v_org
              AND ssr.status = 'pending'
            UNION
            SELECT ssr.target_employee_id
            FROM ludy_hr.shift_swap_request ssr
            WHERE ssr.org_id = v_org
              AND ssr.status = 'pending'
            UNION
            SELECT btr.employee_id
            FROM ludy_hr.business_trip_request btr
            WHERE btr.org_id = v_org
              AND btr.status IN ('pending_l1', 'pending_final')
            UNION
            SELECT epcr.employee_id
            FROM ludy_hr.employee_profile_change_request epcr
            WHERE epcr.org_id = v_org
              AND epcr.status = 'pending'
            UNION
            SELECT elr.employee_id
            FROM ludy_hr.employment_letter_request elr
            WHERE elr.org_id = v_org
              AND elr.status = 'pending'
          )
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
    ),
    'departments', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', d.id,
            'legal_entity_id', d.legal_entity_id,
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
            'legal_entity_id', ad.legal_entity_id,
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
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT lr.id, lr.legal_entity_id, lr.employee_id, lr.department_id, lr.status, lr.created_at
        FROM ludy_hr.leave_request lr
        WHERE lr.org_id = v_org
          AND lr.status IN ('pending_l1', 'pending_final')
        ORDER BY lr.created_at ASC, lr.id ASC
        LIMIT 2000
      ) r
    ),
    'otPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT ot.id, ot.legal_entity_id, ot.employee_id, ot.department_id, ot.status, ot.created_at
        FROM ludy_hr.overtime_request ot
        WHERE ot.org_id = v_org
          AND ot.status IN ('pending_l1', 'pending_final')
        ORDER BY ot.created_at ASC, ot.id ASC
        LIMIT 2000
      ) r
    ),
    'corrPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT acr.id, acr.legal_entity_id, acr.employee_id, acr.department_id, acr.status, acr.created_at
        FROM ludy_hr.attendance_correction_request acr
        WHERE acr.org_id = v_org
          AND acr.status IN ('pending', 'pending_l1', 'pending_final')
        ORDER BY acr.created_at ASC, acr.id ASC
        LIMIT 2000
      ) r
    ),
    'swapPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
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
        SELECT ssr.id, ssr.legal_entity_id, ssr.requester_employee_id, ssr.target_employee_id, ssr.department_id, ssr.status, ssr.created_at
        FROM ludy_hr.shift_swap_request ssr
        WHERE ssr.org_id = v_org
          AND ssr.status = 'pending'
        ORDER BY ssr.created_at ASC, ssr.id ASC
        LIMIT 2000
      ) r
    ),
    'tripPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id,
            'department_id', r.department_id,
            'status', r.status
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT btr.id, btr.legal_entity_id, btr.employee_id, btr.department_id, btr.status, btr.created_at
        FROM ludy_hr.business_trip_request btr
        WHERE btr.org_id = v_org
          AND btr.status IN ('pending_l1', 'pending_final')
        ORDER BY btr.created_at ASC, btr.id ASC
        LIMIT 2000
      ) r
    ),
    'profilePending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT epcr.id, epcr.legal_entity_id, epcr.employee_id, epcr.created_at
        FROM ludy_hr.employee_profile_change_request epcr
        WHERE epcr.org_id = v_org
          AND epcr.status = 'pending'
        ORDER BY epcr.created_at ASC, epcr.id ASC
        LIMIT 2000
      ) r
    ),
    'letterPending', (
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'legal_entity_id', r.legal_entity_id,
            'employee_id', r.employee_id
          )
          ORDER BY r.created_at ASC, r.id ASC
        ),
        '[]'::jsonb
      )
      FROM (
        SELECT elr.id, elr.legal_entity_id, elr.employee_id, elr.created_at
        FROM ludy_hr.employment_letter_request elr
        WHERE elr.org_id = v_org
          AND elr.status = 'pending'
        ORDER BY elr.created_at ASC, elr.id ASC
        LIMIT 2000
      ) r
    )
  );
END $$;

-- 3. Idempotent batch system-actor enqueue into ludy_hr.chat_delivery with strict PDPL, active-member & standing validation.
CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_enqueue_batch(p_items jsonb)
RETURNS TABLE (
  attendance_queued integer,
  approval_digest_queued integer,
  deduplicated integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_total integer;
  v_item jsonb;
  v_channel_id uuid;
  v_recipient_user_id uuid;
  v_kind text;
  v_dedupe_key text;
  v_deep_link_path text;
  v_summary_meta jsonb;
  v_existing_keys text[];
  v_att_queued integer := 0;
  v_appr_queued integer := 0;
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

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
  END IF;

  v_total := pg_catalog.jsonb_array_length(p_items);
  IF v_total > 2000 THEN
    RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
  END IF;

  IF v_total = 0 THEN
    RETURN QUERY SELECT 0::integer, 0::integer, 0::integer;
    RETURN;
  END IF;

  SELECT COALESCE(pg_catalog.array_agg(d.dedupe_key), ARRAY[]::text[])
  INTO v_existing_keys
  FROM ludy_hr.chat_delivery d
  WHERE d.org_id = v_org
    AND d.dedupe_key = ANY (
      SELECT DISTINCT (e.val ->> 'dedupe_key')
      FROM pg_catalog.jsonb_array_elements(p_items) AS e(val)
      WHERE pg_catalog.jsonb_typeof(e.val) = 'object'
        AND (e.val ->> 'dedupe_key') IS NOT NULL
    );

  FOR v_item IN SELECT e.value FROM pg_catalog.jsonb_array_elements(p_items) AS e(value) LOOP
    IF v_item IS NULL OR pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
    END IF;

    IF (v_item ->> 'channel_id') IS NULL THEN
      RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_channel_id := (v_item ->> 'channel_id')::uuid;
      IF (v_item -> 'recipient_user_id') IS NULL
         OR pg_catalog.jsonb_typeof(v_item -> 'recipient_user_id') = 'null' THEN
        v_recipient_user_id := NULL;
      ELSE
        v_recipient_user_id := (v_item ->> 'recipient_user_id')::uuid;
      END IF;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
    END;

    v_kind := v_item ->> 'kind';
    v_dedupe_key := v_item ->> 'dedupe_key';
    v_deep_link_path := v_item ->> 'deep_link_path';
    v_summary_meta := v_item -> 'summary_meta';

    IF v_kind = 'attendance_reminder' AND v_recipient_user_id IS NULL THEN
      RAISE EXCEPTION 'HR_CHAT_RECIPIENT_REQUIRED' USING ERRCODE = '22023';
    END IF;

    IF v_kind IS NULL
       OR v_kind NOT IN ('attendance_reminder', 'approval_digest')
       OR v_channel_id IS NULL
       OR v_dedupe_key IS NULL
       OR pg_catalog.char_length(pg_catalog.btrim(v_dedupe_key)) NOT BETWEEN 1 AND 200
       OR v_deep_link_path IS NULL
       OR pg_catalog.char_length(v_deep_link_path) NOT BETWEEN 1 AND 500
       OR pg_catalog.left(v_deep_link_path, 1) <> '/'
       OR NOT ludy_hr.chat_summary_meta_ok(v_summary_meta) THEN
      RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
    END IF;

    IF NOT (v_dedupe_key = ANY (v_existing_keys)) THEN
      IF NOT ludy_hr.chat_standing(v_org, v_channel_id)
         OR NOT EXISTS (
           SELECT 1
           FROM ludy_hr.chat_channel c
           WHERE c.org_id = v_org
             AND c.id = v_channel_id
             AND c.enabled = true
         ) THEN
        RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
      END IF;

      IF v_recipient_user_id IS NOT NULL AND (
        NOT EXISTS (
          SELECT 1
          FROM ludy_hr.member_chat_link l
          WHERE l.org_id = v_org
            AND l.user_id = v_recipient_user_id
            AND l.channel_id = v_channel_id
            AND l.consent_given_at IS NOT NULL
            AND l.revoked_at IS NULL
        )
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member tm
          JOIN ludy_kernel.user_account ua ON ua.id = tm.user_id
          WHERE tm.org_id = v_org
            AND tm.user_id = v_recipient_user_id
            AND tm.role IN ('owner', 'admin', 'member')
            AND ua.disabled_at IS NULL
            AND (
              v_kind <> 'attendance_reminder'
              OR EXISTS (
                SELECT 1
                FROM ludy_hr.payroll_employee pe
                WHERE pe.org_id = tm.org_id
                  AND pe.user_id = tm.user_id
                  AND pe.erased_at IS NULL
                  AND pe.status = 'active'
                  AND (
                    tm.role IN ('owner', 'admin')
                    OR EXISTS (
                      SELECT 1
                      FROM ludy_kernel.role_assignment ra
                      WHERE ra.org_id = tm.org_id
                        AND ra.user_id = tm.user_id
                        AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = pe.legal_entity_id)
                    )
                    OR NOT EXISTS (
                      SELECT 1
                      FROM ludy_kernel.role_assignment ra
                      WHERE ra.org_id = tm.org_id
                        AND ra.user_id = tm.user_id
                    )
                  )
              )
            )
        )
      ) THEN
        RAISE EXCEPTION 'HR_CHAT_DELIVERY_INVALID' USING ERRCODE = '22023';
      END IF;
    END IF;
  END LOOP;

  WITH input_rows AS (
    SELECT DISTINCT ON ((e.val ->> 'dedupe_key'))
      (e.val ->> 'channel_id')::uuid AS channel_id,
      CASE
        WHEN (e.val -> 'recipient_user_id') IS NULL
          OR pg_catalog.jsonb_typeof(e.val -> 'recipient_user_id') = 'null'
          THEN NULL::uuid
        ELSE (e.val ->> 'recipient_user_id')::uuid
      END AS recipient_user_id,
      (e.val ->> 'kind') AS kind,
      (e.val ->> 'dedupe_key') AS dedupe_key,
      (e.val ->> 'deep_link_path') AS deep_link_path,
      (e.val -> 'summary_meta') AS summary_meta
    FROM pg_catalog.jsonb_array_elements(p_items) WITH ORDINALITY AS e(val, ord)
    WHERE NOT ((e.val ->> 'dedupe_key') = ANY (v_existing_keys))
    ORDER BY (e.val ->> 'dedupe_key'), e.ord ASC
  ),
  inserted AS (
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
    SELECT
      v_org,
      r.channel_id,
      r.recipient_user_id,
      r.kind,
      r.dedupe_key,
      r.deep_link_path,
      r.summary_meta,
      'queued'
    FROM input_rows r
    ON CONFLICT ON CONSTRAINT chat_delivery_dedupe_uq DO NOTHING
    RETURNING kind
  )
  SELECT
    COALESCE(pg_catalog.count(*) FILTER (WHERE kind = 'attendance_reminder'), 0)::integer,
    COALESCE(pg_catalog.count(*) FILTER (WHERE kind = 'approval_digest'), 0)::integer
  INTO v_att_queued, v_appr_queued
  FROM inserted;

  RETURN QUERY SELECT
    v_att_queued,
    v_appr_queued,
    (v_total - (v_att_queued + v_appr_queued))::integer;
END $$;

-- 4. Delivery-time active tenant_member and non-disabled user_account verification in chat_delivery_context.
CREATE OR REPLACE FUNCTION ludy_hr.chat_delivery_context(p_id uuid)
RETURNS TABLE (
  id uuid,
  channel_id uuid,
  channel_kind text,
  channel_enabled boolean,
  channel_standing boolean,
  recipient_user_id uuid,
  recipient_chat_id text,
  recipient_consented boolean,
  kind text,
  deep_link_path text,
  summary_meta jsonb,
  status text,
  attempts integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
BEGIN
  RETURN QUERY
  SELECT
    d.id,
    d.channel_id,
    c.kind,
    c.enabled,
    ludy_hr.chat_standing(d.org_id, d.channel_id),
    d.recipient_user_id,
    l.external_chat_id,
    (l.id IS NOT NULL AND l.revoked_at IS NULL AND l.consent_given_at IS NOT NULL
     AND EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member tm
       JOIN ludy_kernel.user_account ua ON ua.id = tm.user_id
       JOIN ludy_hr.payroll_employee pe
         ON pe.org_id = tm.org_id
        AND pe.user_id = tm.user_id
        AND pe.erased_at IS NULL
        AND pe.status = 'active'
       WHERE tm.org_id = d.org_id
         AND tm.user_id = d.recipient_user_id
         AND tm.role IN ('owner', 'admin', 'member')
         AND ua.disabled_at IS NULL
         AND (
           d.kind <> 'attendance_reminder'
           OR tm.role IN ('owner', 'admin')
           OR EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = tm.org_id
               AND ra.user_id = tm.user_id
               AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = pe.legal_entity_id)
           )
           OR NOT EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = tm.org_id
               AND ra.user_id = tm.user_id
           )
         )
     )),
    d.kind,
    d.deep_link_path,
    d.summary_meta,
    d.status,
    d.attempts
  FROM ludy_hr.chat_delivery d
  JOIN ludy_hr.chat_channel c ON c.org_id = d.org_id AND c.id = d.channel_id
  LEFT JOIN LATERAL (
    SELECT mcl.id, mcl.external_chat_id, mcl.revoked_at, mcl.consent_given_at
    FROM ludy_hr.member_chat_link mcl
    WHERE mcl.org_id = d.org_id
      AND mcl.channel_id = d.channel_id
      AND mcl.user_id = d.recipient_user_id
      AND mcl.revoked_at IS NULL
    ORDER BY mcl.created_at DESC
    LIMIT 1
  ) l ON d.recipient_user_id IS NOT NULL
  WHERE d.org_id = v_org AND d.id = p_id;
END $$;

-- 5. Strict worker-only function grants
REVOKE ALL ON FUNCTION
  ludy_hr.chat_reminders_due_orgs(integer, uuid),
  ludy_hr.chat_reminders_snapshot(date),
  ludy_hr.chat_delivery_enqueue_batch(jsonb),
  ludy_hr.chat_delivery_context(uuid)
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
      'ludy_hr.chat_reminders_due_orgs(integer, uuid), '
      'ludy_hr.chat_reminders_snapshot(date), '
      'ludy_hr.chat_delivery_enqueue_batch(jsonb), '
      'ludy_hr.chat_delivery_context(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_hr.chat_reminders_due_orgs(integer, uuid),
  ludy_hr.chat_reminders_snapshot(date),
  ludy_hr.chat_delivery_enqueue_batch(jsonb),
  ludy_hr.chat_delivery_context(uuid)
TO ludy_worker;
