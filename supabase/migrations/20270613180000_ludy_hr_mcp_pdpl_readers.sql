-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 37-3 (#13753): Strictly read-only, PDPL-safe SECURITY DEFINER readers in schema ludy_hr
-- for the 3 HRM MCP company-grant tools and Vy Routines `hr_operations_pulse`.
--
-- Keeps 100% of ludy_hr.* table RLS policies completely sealed (owner_admin, *_select user-only,
-- mcp_sealed_closed, member_vy_sealed_closed stay untouched), following the exact precedent of
-- 20261204213500_crove_hr_payroll_run_totals.sql.
--
-- Strict Stage 15 PDPL boundary:
-- - Zero employee names, zero raw employee UUIDs, zero salaries/wages/rates, zero CCCD/BHXH/tax IDs,
--   zero bank account numbers/codes, zero emails/phones/addresses, zero job titles, zero confidential notes.
-- - Zero sensitive journey items (`j.is_sensitive = false`).
-- - Zero undisclosed exit journey items (`j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL`).
-- - Zero erased employees (`e.erased_at IS NULL`).
-- - Returns ONLY integer counts, ephemeral masked aliases (`E1..En`), alert kinds, and day buckets.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Pending HR approvals counts (owner/admin mcp_company grant only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_hr.mcp_pending_approvals_counts(
  p_org_id uuid,
  p_legal_entity_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := (v_ctx ->> 'org')::uuid;
  v_scope text[] := ARRAY(
    SELECT pg_catalog.jsonb_array_elements_text(v_ctx -> 'le_scope')
    WHERE pg_catalog.jsonb_typeof(v_ctx -> 'le_scope') = 'array'
  );
  v_grantor uuid;
  v_grant_id uuid;
  v_leave bigint;
  v_overtime bigint;
  v_corr bigint;
  v_swap bigint;
  v_trip bigint;
  v_profile bigint;
  v_letter bigint;
BEGIN
  IF v_org IS NULL OR p_org_id IS NULL OR v_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'hr_mcp_pending_approvals: org context mismatch' USING ERRCODE = '42501';
  END IF;
  IF (v_ctx ->> 'actor') IS DISTINCT FROM 'agent'
     OR (v_ctx ->> 'max_risk') IS DISTINCT FROM 'R0'
     OR (v_ctx ->> 'module') IS DISTINCT FROM 'kernel'
     OR coalesce(v_ctx ->> 'role', '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'hr_mcp_pending_approvals: owner/admin company MCP read context required' USING ERRCODE = '42501';
  END IF;
  BEGIN
    v_grantor := (v_ctx ->> 'grantor')::uuid;
    v_grant_id := (v_ctx ->> 'agent')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_grantor := NULL;
    v_grant_id := NULL;
  END;
  IF v_grantor IS NULL OR v_grant_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.agent_grant g
      INNER JOIN ludy_kernel.tenant_member m ON m.org_id = g.org_id AND m.user_id = g.user_id
      INNER JOIN ludy_kernel.user_account u ON u.id = m.user_id
     WHERE g.org_id = v_org
       AND g.id = v_grant_id
       AND g.user_id = v_grantor
       AND g.kind = 'company'
       AND g.revoked_at IS NULL
       AND g.expires_at > pg_catalog.clock_timestamp()
       AND m.role IN ('owner', 'admin')
       AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'hr_mcp_pending_approvals: grantor is not an active owner/admin company grant' USING ERRCODE = '42501';
  END IF;
  IF p_legal_entity_id IS NOT NULL AND NOT ('*' = ANY (v_scope) OR p_legal_entity_id::text = ANY (v_scope)) THEN
    RAISE EXCEPTION 'hr_mcp_pending_approvals: legal entity outside caller scope' USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.count(*) INTO v_leave
    FROM ludy_hr.leave_request r
   WHERE r.org_id = v_org
     AND r.status IN ('pending_l1', 'pending_final')
     AND ('*' = ANY (v_scope) OR r.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR r.legal_entity_id = p_legal_entity_id);

  SELECT pg_catalog.count(*) INTO v_overtime
    FROM ludy_hr.overtime_request ot
   WHERE ot.org_id = v_org
     AND ot.status IN ('pending_l1', 'pending_final')
     AND ('*' = ANY (v_scope) OR ot.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR ot.legal_entity_id = p_legal_entity_id);

  SELECT pg_catalog.count(*) INTO v_corr
    FROM ludy_hr.attendance_correction_request c
   WHERE c.org_id = v_org
     AND c.status IN ('pending', 'pending_l1', 'pending_final')
     AND ('*' = ANY (v_scope) OR c.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR c.legal_entity_id = p_legal_entity_id);

  SELECT pg_catalog.count(*) INTO v_swap
    FROM ludy_hr.shift_swap_request s
   WHERE s.org_id = v_org
     AND s.status = 'pending'
     AND ('*' = ANY (v_scope) OR s.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR s.legal_entity_id = p_legal_entity_id);

  SELECT pg_catalog.count(*) INTO v_trip
    FROM ludy_hr.business_trip_request t
   WHERE t.org_id = v_org
     AND t.status IN ('pending_l1', 'pending_final')
     AND ('*' = ANY (v_scope) OR t.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR t.legal_entity_id = p_legal_entity_id);

  SELECT pg_catalog.count(*) INTO v_profile
    FROM ludy_hr.employee_profile_change_request p
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = p.org_id AND e.id = p.employee_id
   WHERE p.org_id = v_org
     AND p.status = 'pending'
     AND e.erased_at IS NULL
     AND ('*' = ANY (v_scope) OR p.legal_entity_id::text = ANY (v_scope))
     AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR (p.legal_entity_id = p_legal_entity_id AND e.legal_entity_id = p_legal_entity_id));

  SELECT pg_catalog.count(*) INTO v_letter
    FROM ludy_hr.employment_letter_request l
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = l.org_id AND e.id = l.employee_id
   WHERE l.org_id = v_org
     AND l.status = 'pending'
     AND e.erased_at IS NULL
     AND ('*' = ANY (v_scope) OR l.legal_entity_id::text = ANY (v_scope))
     AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope))
     AND (p_legal_entity_id IS NULL OR (l.legal_entity_id = p_legal_entity_id AND e.legal_entity_id = p_legal_entity_id));

  RETURN pg_catalog.jsonb_build_object(
    'totalPending', (v_leave + v_overtime + v_corr + v_swap + v_trip + v_profile + v_letter),
    'counts', pg_catalog.jsonb_build_object(
      'leave', v_leave,
      'overtime', v_overtime,
      'attendanceCorrection', v_corr,
      'shiftSwap', v_swap,
      'businessTrip', v_trip,
      'profileChange', v_profile,
      'employmentLetter', v_letter
    )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.mcp_pending_approvals_counts(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.mcp_pending_approvals_counts(uuid, uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Lifecycle alerts (probation ending / contract expiring; masked E1..En + day buckets only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_hr.mcp_lifecycle_alerts(
  p_org_id uuid,
  p_legal_entity_id uuid DEFAULT NULL,
  p_as_of date DEFAULT NULL,
  p_horizon_days integer DEFAULT 30
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := (v_ctx ->> 'org')::uuid;
  v_scope text[] := ARRAY(
    SELECT pg_catalog.jsonb_array_elements_text(v_ctx -> 'le_scope')
    WHERE pg_catalog.jsonb_typeof(v_ctx -> 'le_scope') = 'array'
  );
  v_grantor uuid;
  v_grant_id uuid;
  v_cutoff date;
  v_counts jsonb;
  v_alerts jsonb;
  v_total bigint;
BEGIN
  IF v_org IS NULL OR p_org_id IS NULL OR v_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'hr_mcp_lifecycle_alerts: org context mismatch' USING ERRCODE = '42501';
  END IF;
  IF (v_ctx ->> 'actor') IS DISTINCT FROM 'agent'
     OR (v_ctx ->> 'max_risk') IS DISTINCT FROM 'R0'
     OR (v_ctx ->> 'module') IS DISTINCT FROM 'kernel'
     OR coalesce(v_ctx ->> 'role', '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'hr_mcp_lifecycle_alerts: owner/admin company MCP read context required' USING ERRCODE = '42501';
  END IF;
  BEGIN
    v_grantor := (v_ctx ->> 'grantor')::uuid;
    v_grant_id := (v_ctx ->> 'agent')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_grantor := NULL;
    v_grant_id := NULL;
  END;
  IF v_grantor IS NULL OR v_grant_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.agent_grant g
      INNER JOIN ludy_kernel.tenant_member m ON m.org_id = g.org_id AND m.user_id = g.user_id
      INNER JOIN ludy_kernel.user_account u ON u.id = m.user_id
     WHERE g.org_id = v_org
       AND g.id = v_grant_id
       AND g.user_id = v_grantor
       AND g.kind = 'company'
       AND g.revoked_at IS NULL
       AND g.expires_at > pg_catalog.clock_timestamp()
       AND m.role IN ('owner', 'admin')
       AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'hr_mcp_lifecycle_alerts: grantor is not an active owner/admin company grant' USING ERRCODE = '42501';
  END IF;
  IF p_legal_entity_id IS NOT NULL AND NOT ('*' = ANY (v_scope) OR p_legal_entity_id::text = ANY (v_scope)) THEN
    RAISE EXCEPTION 'hr_mcp_lifecycle_alerts: legal entity outside caller scope' USING ERRCODE = '42501';
  END IF;
  IF p_as_of IS NULL OR p_horizon_days IS NULL OR p_horizon_days < 1 OR p_horizon_days > 90 THEN
    RAISE EXCEPTION 'hr_mcp_lifecycle_alerts: invalid date or horizon' USING ERRCODE = '22023';
  END IF;

  v_cutoff := p_as_of + p_horizon_days;

  WITH latest_probation_review AS (
    SELECT DISTINCT ON (pr.employee_id)
      pr.employee_id,
      pr.decision,
      pr.decided_at,
      pr.period_start,
      pr.period_end,
      pr.probation_end_on,
      pr.extended_until
    FROM ludy_hr.probation_review pr
    WHERE pr.org_id = v_org
      AND ('*' = ANY (v_scope) OR pr.legal_entity_id::text = ANY (v_scope))
      AND (p_legal_entity_id IS NULL OR pr.legal_entity_id = p_legal_entity_id)
    ORDER BY pr.employee_id ASC, pr.decided_at DESC, pr.created_at DESC, pr.id DESC
  ),
  latest_emp AS (
    SELECT DISTINCT ON (pe.employee_id)
      pe.employee_id,
      pe.effective_from,
      pe.contract_type,
      pe.term_months,
      CASE
        WHEN pe.probation_end_on IS NULL THEN NULL
        WHEN lpr.decision IN ('pass', 'terminate') AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment conv
           WHERE conv.org_id = v_org
             AND conv.employee_id = pe.employee_id
             AND conv.probation_end_on IS NULL
             AND (
               conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
               OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
             )
        ) THEN NULL
        WHEN lpr.decision = 'extend' AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment conv
           WHERE conv.org_id = v_org
             AND conv.employee_id = pe.employee_id
             AND conv.probation_end_on IS NULL
             AND (
               conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
               OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
             )
        ) THEN coalesce(lpr.extended_until, pe.probation_end_on)
        ELSE pe.probation_end_on
      END AS effective_probation_end_on,
      pe.contract_end_on AS raw_contract_end_on,
      CASE
        WHEN pe.contract_type = 'fixed_term' THEN
          coalesce(
            pe.contract_end_on,
            CASE
              WHEN pe.term_months IS NOT NULL
                THEN (pe.effective_from + pg_catalog.make_interval(months => pe.term_months) - interval '1 day')::date
              ELSE NULL
            END
          )
        WHEN pe.contract_type = 'none' AND pe.probation_end_on IS NULL AND pe.contract_end_on IS NOT NULL
          THEN pe.contract_end_on
        ELSE NULL
      END AS effective_contract_end_on
    FROM ludy_hr.payroll_employment pe
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = pe.org_id
     AND e.id = pe.employee_id
     AND e.legal_entity_id = pe.legal_entity_id
    LEFT JOIN latest_probation_review lpr
      ON lpr.employee_id = pe.employee_id
    WHERE pe.org_id = v_org
      AND e.org_id = v_org
      AND e.status = 'active'
      AND e.erased_at IS NULL
      AND pe.effective_from <= p_as_of
      AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope))
      AND ('*' = ANY (v_scope) OR pe.legal_entity_id::text = ANY (v_scope))
      AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
    ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
  ),
  raw_alerts AS (
    SELECT
      le.employee_id,
      'probation_ending'::text AS kind,
      (le.effective_probation_end_on - p_as_of)::integer AS days_until
    FROM latest_emp le
    WHERE le.effective_probation_end_on IS NOT NULL
      AND le.effective_probation_end_on <= v_cutoff
      AND NOT EXISTS (
        SELECT 1
          FROM ludy_hr.payroll_employment fut
         WHERE fut.org_id = v_org
           AND fut.employee_id = le.employee_id
           AND fut.effective_from > GREATEST(p_as_of, le.effective_probation_end_on)
           AND fut.probation_end_on IS NULL
      )
    UNION ALL
    SELECT
      le.employee_id,
      'contract_expiring'::text AS kind,
      (le.effective_contract_end_on - p_as_of)::integer AS days_until
    FROM latest_emp le
    WHERE le.effective_contract_end_on IS NOT NULL
      AND le.effective_contract_end_on <= v_cutoff
      AND NOT EXISTS (
        SELECT 1
          FROM ludy_hr.payroll_employment fut
         WHERE fut.org_id = v_org
           AND fut.employee_id = le.employee_id
           AND fut.effective_from > le.effective_from
           AND (
             fut.contract_end_on IS DISTINCT FROM le.raw_contract_end_on
             OR (le.raw_contract_end_on IS NOT NULL AND fut.effective_from > le.raw_contract_end_on)
           )
      )
  ),
  ordered AS (
    SELECT
      employee_id,
      kind,
      days_until,
      CASE
        WHEN days_until < 0 THEN 'overdue'
        WHEN days_until <= 7 THEN 'd0_7'
        WHEN days_until <= 14 THEN 'd8_14'
        WHEN days_until <= 30 THEN 'd15_30'
        ELSE 'd31_90'
      END AS day_bucket,
      pg_catalog.row_number() OVER (ORDER BY days_until ASC, kind ASC, employee_id ASC) AS rn
    FROM raw_alerts
  ),
  top_rows AS (
    SELECT employee_id, kind, day_bucket, rn
    FROM ordered
    WHERE rn <= 50
  ),
  emp_first AS (
    SELECT employee_id, pg_catalog.min(rn) AS first_rn
    FROM top_rows
    GROUP BY employee_id
  ),
  emp_alias AS (
    SELECT
      employee_id,
      'E' || (pg_catalog.row_number() OVER (ORDER BY first_rn ASC))::text AS alias
    FROM emp_first
  )
  SELECT
    (SELECT pg_catalog.count(*) FROM raw_alerts),
    (SELECT pg_catalog.jsonb_build_object(
      'probationEnding', pg_catalog.count(*) FILTER (WHERE kind = 'probation_ending'),
      'contractExpiring', pg_catalog.count(*) FILTER (WHERE kind = 'contract_expiring'),
      'overdue', pg_catalog.count(*) FILTER (WHERE days_until < 0),
      'd0_7', pg_catalog.count(*) FILTER (WHERE days_until BETWEEN 0 AND 7),
      'd8_14', pg_catalog.count(*) FILTER (WHERE days_until BETWEEN 8 AND 14),
      'd15_30', pg_catalog.count(*) FILTER (WHERE days_until BETWEEN 15 AND 30),
      'd31_90', pg_catalog.count(*) FILTER (WHERE days_until > 30)
    ) FROM raw_alerts),
    (SELECT coalesce(pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'alias', ea.alias,
        'kind', tr.kind,
        'dayBucket', tr.day_bucket
      ) ORDER BY tr.rn ASC
    ), '[]'::jsonb)
     FROM top_rows tr
     INNER JOIN emp_alias ea ON ea.employee_id = tr.employee_id)
  INTO v_total, v_counts, v_alerts;

  RETURN pg_catalog.jsonb_build_object(
    'counts', v_counts,
    'alerts', v_alerts,
    'truncated', (v_total > 50)
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.mcp_lifecycle_alerts(uuid, uuid, date, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.mcp_lifecycle_alerts(uuid, uuid, date, integer) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Onboarding / disclosed exit journey gaps (excludes is_sensitive=true and exit with ended_on IS NULL)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_hr.mcp_journey_gaps(
  p_org_id uuid,
  p_legal_entity_id uuid DEFAULT NULL,
  p_as_of date DEFAULT NULL,
  p_journey_kind text DEFAULT 'all'
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := (v_ctx ->> 'org')::uuid;
  v_scope text[] := ARRAY(
    SELECT pg_catalog.jsonb_array_elements_text(v_ctx -> 'le_scope')
    WHERE pg_catalog.jsonb_typeof(v_ctx -> 'le_scope') = 'array'
  );
  v_grantor uuid;
  v_grant_id uuid;
  v_counts jsonb;
  v_by_milestone jsonb;
  v_by_owner_role jsonb;
BEGIN
  IF v_org IS NULL OR p_org_id IS NULL OR v_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'hr_mcp_journey_gaps: org context mismatch' USING ERRCODE = '42501';
  END IF;
  IF (v_ctx ->> 'actor') IS DISTINCT FROM 'agent'
     OR (v_ctx ->> 'max_risk') IS DISTINCT FROM 'R0'
     OR (v_ctx ->> 'module') IS DISTINCT FROM 'kernel'
     OR coalesce(v_ctx ->> 'role', '') NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'hr_mcp_journey_gaps: owner/admin company MCP read context required' USING ERRCODE = '42501';
  END IF;
  BEGIN
    v_grantor := (v_ctx ->> 'grantor')::uuid;
    v_grant_id := (v_ctx ->> 'agent')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_grantor := NULL;
    v_grant_id := NULL;
  END;
  IF v_grantor IS NULL OR v_grant_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.agent_grant g
      INNER JOIN ludy_kernel.tenant_member m ON m.org_id = g.org_id AND m.user_id = g.user_id
      INNER JOIN ludy_kernel.user_account u ON u.id = m.user_id
     WHERE g.org_id = v_org
       AND g.id = v_grant_id
       AND g.user_id = v_grantor
       AND g.kind = 'company'
       AND g.revoked_at IS NULL
       AND g.expires_at > pg_catalog.clock_timestamp()
       AND m.role IN ('owner', 'admin')
       AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'hr_mcp_journey_gaps: grantor is not an active owner/admin company grant' USING ERRCODE = '42501';
  END IF;
  IF p_legal_entity_id IS NOT NULL AND NOT ('*' = ANY (v_scope) OR p_legal_entity_id::text = ANY (v_scope)) THEN
    RAISE EXCEPTION 'hr_mcp_journey_gaps: legal entity outside caller scope' USING ERRCODE = '42501';
  END IF;
  IF p_as_of IS NULL OR p_journey_kind IS NULL OR p_journey_kind NOT IN ('all', 'onboarding', 'exit') THEN
    RAISE EXCEPTION 'hr_mcp_journey_gaps: invalid date or journey kind' USING ERRCODE = '22023';
  END IF;

  WITH visible_gaps AS (
    SELECT
      j.journey_kind,
      j.milestone,
      j.owner_role,
      (j.due_on IS NOT NULL AND j.due_on < p_as_of) AS is_overdue
    FROM ludy_hr.employee_journey_item j
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = j.org_id AND e.id = j.employee_id
    WHERE j.org_id = v_org
      AND e.org_id = v_org
      AND j.status = 'pending'
      AND j.is_sensitive = false
      AND e.erased_at IS NULL
      AND (j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL)
      AND ('*' = ANY (v_scope) OR j.legal_entity_id::text = ANY (v_scope))
      AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope))
      AND (p_legal_entity_id IS NULL OR (j.legal_entity_id = p_legal_entity_id AND e.legal_entity_id = p_legal_entity_id))
      AND (p_journey_kind = 'all' OR j.journey_kind = p_journey_kind)
  )
  SELECT
    (SELECT pg_catalog.jsonb_build_object(
      'totalPending', pg_catalog.count(*),
      'totalOverdue', pg_catalog.count(*) FILTER (WHERE is_overdue),
      'onboardingPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding'),
      'onboardingOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'onboarding' AND is_overdue),
      'exitPending', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit'),
      'exitOverdue', pg_catalog.count(*) FILTER (WHERE journey_kind = 'exit' AND is_overdue)
    ) FROM visible_gaps),
    (SELECT coalesce(pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'milestone', m.milestone,
        'pending', m.pending,
        'overdue', m.overdue
      ) ORDER BY m.milestone ASC
    ), '[]'::jsonb)
     FROM (
       SELECT milestone, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
       FROM visible_gaps
       GROUP BY milestone
     ) m),
    (SELECT coalesce(pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'ownerRole', o.owner_role,
        'pending', o.pending,
        'overdue', o.overdue
      ) ORDER BY o.owner_role ASC
    ), '[]'::jsonb)
     FROM (
       SELECT owner_role, pg_catalog.count(*) AS pending, pg_catalog.count(*) FILTER (WHERE is_overdue) AS overdue
       FROM visible_gaps
       GROUP BY owner_role
     ) o)
  INTO v_counts, v_by_milestone, v_by_owner_role;

  RETURN pg_catalog.jsonb_build_object(
    'counts', v_counts,
    'byMilestone', v_by_milestone,
    'byOwnerRole', v_by_owner_role
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.mcp_journey_gaps(uuid, uuid, date, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.mcp_journey_gaps(uuid, uuid, date, text) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 4. Vy Routines `hr_operations_pulse` counts-only reader (owner/admin member_vy or system only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_hr.vy_routine_hr_pulse_counts(
  p_org_id uuid,
  p_legal_entity_ids uuid[] DEFAULT NULL,
  p_as_of date DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid := (v_ctx ->> 'org')::uuid;
  v_actor text := v_ctx ->> 'actor';
  v_kind text := v_ctx ->> 'kind';
  v_role text := v_ctx ->> 'role';
  v_scope text[] := ARRAY(
    SELECT pg_catalog.jsonb_array_elements_text(v_ctx -> 'le_scope')
    WHERE pg_catalog.jsonb_typeof(v_ctx -> 'le_scope') = 'array'
  );
  v_pending bigint;
  v_probation bigint;
  v_contract bigint;
  v_gaps_pending bigint;
  v_gaps_overdue bigint;
  v_cutoff date;
  v_le_id uuid;
BEGIN
  IF v_org IS NULL OR p_org_id IS NULL OR v_org IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'vy_routine_hr_pulse_counts: org context mismatch' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (v_actor = 'agent' AND v_kind = 'member_vy' AND v_role IN ('owner', 'admin'))
    OR (v_actor = 'system')
  ) THEN
    RAISE EXCEPTION 'vy_routine_hr_pulse_counts: owner/admin member_vy or system context required' USING ERRCODE = '42501';
  END IF;
  IF p_as_of IS NULL THEN
    RAISE EXCEPTION 'vy_routine_hr_pulse_counts: as_of date required' USING ERRCODE = '22023';
  END IF;
  IF v_actor = 'agent' AND p_legal_entity_ids IS NOT NULL THEN
    FOREACH v_le_id IN ARRAY p_legal_entity_ids LOOP
      IF v_le_id IS NULL OR NOT ('*' = ANY (v_scope) OR v_le_id::text = ANY (v_scope)) THEN
        RAISE EXCEPTION 'vy_routine_hr_pulse_counts: legal entity outside caller scope' USING ERRCODE = '42501';
      END IF;
    END LOOP;
  END IF;

  v_cutoff := p_as_of + 30;

  SELECT
    (SELECT pg_catalog.count(*) FROM ludy_hr.leave_request r
      WHERE r.org_id = v_org AND r.status IN ('pending_l1', 'pending_final')
        AND (p_legal_entity_ids IS NULL OR r.legal_entity_id = ANY (p_legal_entity_ids))
        AND (v_actor = 'system' OR '*' = ANY (v_scope) OR r.legal_entity_id::text = ANY (v_scope)))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.overtime_request ot
      WHERE ot.org_id = v_org AND ot.status IN ('pending_l1', 'pending_final')
        AND (p_legal_entity_ids IS NULL OR ot.legal_entity_id = ANY (p_legal_entity_ids))
        AND (v_actor = 'system' OR '*' = ANY (v_scope) OR ot.legal_entity_id::text = ANY (v_scope)))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.attendance_correction_request c
      WHERE c.org_id = v_org AND c.status IN ('pending', 'pending_l1', 'pending_final')
        AND (p_legal_entity_ids IS NULL OR c.legal_entity_id = ANY (p_legal_entity_ids))
        AND (v_actor = 'system' OR '*' = ANY (v_scope) OR c.legal_entity_id::text = ANY (v_scope)))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.shift_swap_request s
      WHERE s.org_id = v_org AND s.status = 'pending'
        AND (p_legal_entity_ids IS NULL OR s.legal_entity_id = ANY (p_legal_entity_ids))
        AND (v_actor = 'system' OR '*' = ANY (v_scope) OR s.legal_entity_id::text = ANY (v_scope)))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.business_trip_request t
      WHERE t.org_id = v_org AND t.status IN ('pending_l1', 'pending_final')
        AND (p_legal_entity_ids IS NULL OR t.legal_entity_id = ANY (p_legal_entity_ids))
        AND (v_actor = 'system' OR '*' = ANY (v_scope) OR t.legal_entity_id::text = ANY (v_scope)))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.employee_profile_change_request p
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = p.org_id AND e.id = p.employee_id
      WHERE p.org_id = v_org AND p.status = 'pending' AND e.erased_at IS NULL
        AND (p_legal_entity_ids IS NULL OR (p.legal_entity_id = ANY (p_legal_entity_ids) AND e.legal_entity_id = ANY (p_legal_entity_ids)))
        AND (v_actor = 'system' OR (('*' = ANY (v_scope) OR p.legal_entity_id::text = ANY (v_scope)) AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope)))))
    + (SELECT pg_catalog.count(*) FROM ludy_hr.employment_letter_request l
        INNER JOIN ludy_hr.payroll_employee e ON e.org_id = l.org_id AND e.id = l.employee_id
      WHERE l.org_id = v_org AND l.status = 'pending' AND e.erased_at IS NULL
        AND (p_legal_entity_ids IS NULL OR (l.legal_entity_id = ANY (p_legal_entity_ids) AND e.legal_entity_id = ANY (p_legal_entity_ids)))
        AND (v_actor = 'system' OR (('*' = ANY (v_scope) OR l.legal_entity_id::text = ANY (v_scope)) AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope)))))
  INTO v_pending;

  WITH latest_probation_review AS (
    SELECT DISTINCT ON (pr.employee_id)
      pr.employee_id,
      pr.decision,
      pr.decided_at,
      pr.period_start,
      pr.period_end,
      pr.probation_end_on,
      pr.extended_until
    FROM ludy_hr.probation_review pr
    WHERE pr.org_id = v_org
      AND (p_legal_entity_ids IS NULL OR pr.legal_entity_id = ANY (p_legal_entity_ids))
      AND (v_actor = 'system' OR '*' = ANY (v_scope) OR pr.legal_entity_id::text = ANY (v_scope))
    ORDER BY pr.employee_id ASC, pr.decided_at DESC, pr.created_at DESC, pr.id DESC
  ),
  latest_emp AS (
    SELECT DISTINCT ON (pe.employee_id)
      pe.employee_id,
      pe.effective_from,
      pe.contract_type,
      pe.term_months,
      CASE
        WHEN pe.probation_end_on IS NULL THEN NULL
        WHEN lpr.decision IN ('pass', 'terminate') AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment conv
           WHERE conv.org_id = v_org
             AND conv.employee_id = pe.employee_id
             AND conv.probation_end_on IS NULL
             AND (
               conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
               OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
             )
        ) THEN NULL
        WHEN lpr.decision = 'extend' AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment conv
           WHERE conv.org_id = v_org
             AND conv.employee_id = pe.employee_id
             AND conv.probation_end_on IS NULL
             AND (
               conv.effective_from > coalesce(lpr.extended_until, lpr.probation_end_on, lpr.period_end)
               OR (lpr.decided_at IS NOT NULL AND conv.created_at > lpr.decided_at AND conv.effective_from > lpr.period_start)
             )
        ) THEN coalesce(lpr.extended_until, pe.probation_end_on)
        ELSE pe.probation_end_on
      END AS effective_probation_end_on,
      pe.contract_end_on AS raw_contract_end_on,
      CASE
        WHEN pe.contract_type = 'fixed_term' THEN
          coalesce(
            pe.contract_end_on,
            CASE
              WHEN pe.term_months IS NOT NULL
                THEN (pe.effective_from + pg_catalog.make_interval(months => pe.term_months) - interval '1 day')::date
              ELSE NULL
            END
          )
        WHEN pe.contract_type = 'none' AND pe.probation_end_on IS NULL AND pe.contract_end_on IS NOT NULL
          THEN pe.contract_end_on
        ELSE NULL
      END AS effective_contract_end_on
    FROM ludy_hr.payroll_employment pe
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = pe.org_id
     AND e.id = pe.employee_id
     AND e.legal_entity_id = pe.legal_entity_id
    LEFT JOIN latest_probation_review lpr
      ON lpr.employee_id = pe.employee_id
    WHERE pe.org_id = v_org
      AND e.org_id = v_org
      AND e.status = 'active'
      AND e.erased_at IS NULL
      AND pe.effective_from <= p_as_of
      AND (p_legal_entity_ids IS NULL OR e.legal_entity_id = ANY (p_legal_entity_ids))
      AND (v_actor = 'system' OR (('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope)) AND ('*' = ANY (v_scope) OR pe.legal_entity_id::text = ANY (v_scope))))
    ORDER BY pe.employee_id ASC, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
  )
  SELECT
    pg_catalog.count(*) FILTER (
      WHERE le.effective_probation_end_on IS NOT NULL
        AND le.effective_probation_end_on BETWEEN p_as_of AND v_cutoff
        AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment fut
           WHERE fut.org_id = v_org
             AND fut.employee_id = le.employee_id
             AND fut.effective_from > GREATEST(p_as_of, le.effective_probation_end_on)
             AND fut.probation_end_on IS NULL
        )
    ),
    pg_catalog.count(*) FILTER (
      WHERE le.effective_contract_end_on IS NOT NULL
        AND le.effective_contract_end_on BETWEEN p_as_of AND v_cutoff
        AND NOT EXISTS (
          SELECT 1
            FROM ludy_hr.payroll_employment fut
           WHERE fut.org_id = v_org
             AND fut.employee_id = le.employee_id
             AND fut.effective_from > le.effective_from
             AND (
               fut.contract_end_on IS DISTINCT FROM le.raw_contract_end_on
               OR (le.raw_contract_end_on IS NOT NULL AND fut.effective_from > le.raw_contract_end_on)
             )
        )
    )
  INTO v_probation, v_contract
  FROM latest_emp le;

  SELECT
    pg_catalog.count(*),
    pg_catalog.count(*) FILTER (WHERE j.due_on IS NOT NULL AND j.due_on < p_as_of)
  INTO v_gaps_pending, v_gaps_overdue
  FROM ludy_hr.employee_journey_item j
  INNER JOIN ludy_hr.payroll_employee e
    ON e.org_id = j.org_id AND e.id = j.employee_id
  WHERE j.org_id = v_org
    AND e.org_id = v_org
    AND j.status = 'pending'
    AND j.is_sensitive = false
    AND e.erased_at IS NULL
    AND (j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL)
    AND (p_legal_entity_ids IS NULL OR (j.legal_entity_id = ANY (p_legal_entity_ids) AND e.legal_entity_id = ANY (p_legal_entity_ids)))
    AND (v_actor = 'system' OR (('*' = ANY (v_scope) OR j.legal_entity_id::text = ANY (v_scope)) AND ('*' = ANY (v_scope) OR e.legal_entity_id::text = ANY (v_scope))));

  RETURN pg_catalog.jsonb_build_object(
    'pendingApprovals', v_pending,
    'probationEnding30d', v_probation,
    'contractExpiring30d', v_contract,
    'journeyGapsPending', v_gaps_pending,
    'journeyGapsOverdue', v_gaps_overdue
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.vy_routine_hr_pulse_counts(uuid, uuid[], date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.vy_routine_hr_pulse_counts(uuid, uuid[], date) TO ludy_tenant;
