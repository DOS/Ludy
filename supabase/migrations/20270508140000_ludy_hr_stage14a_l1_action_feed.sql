-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 14A (#6971): additive SECURITY DEFINER helpers for L1 department manager action feed:
-- 1) ludy_hr.l1_managed_probation_contract_summary: zero-PII aggregate counts and earliest dates
--    for active non-erased non-self employees in departments actively managed by the caller.
-- 2) ludy_hr.shift_swap_employees_active: checks that shift_swap_request participants are active (not erased).

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.l1_managed_probation_contract_summary(
  p_org_id uuid,
  p_legal_entity_id uuid DEFAULT NULL,
  p_today date DEFAULT NULL,
  p_window_days integer DEFAULT 30
)
RETURNS TABLE (
  probation_overdue_count integer,
  probation_overdue_earliest date,
  probation_upcoming_count integer,
  probation_upcoming_earliest date,
  contract_expired_count integer,
  contract_expired_earliest date,
  contract_upcoming_count integer,
  contract_upcoming_earliest date
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_today date := COALESCE(p_today, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
  v_window integer := pg_catalog.least(60, pg_catalog.greatest(1, COALESCE(p_window_days, 30)));
BEGIN
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR ludy_kernel.ctx_user_id() IS NULL THEN
    RETURN QUERY SELECT 0, NULL::date, 0, NULL::date, 0, NULL::date, 0, NULL::date;
    RETURN;
  END IF;

  RETURN QUERY
  WITH current_pe AS (
    SELECT DISTINCT ON (pe.employee_id)
      pe.org_id,
      pe.employee_id,
      pe.effective_from,
      pe.contract_type,
      pe.term_months,
      pe.contract_end_on,
      pe.probation_end_on
    FROM ludy_hr.payroll_employment pe
    WHERE pe.org_id = p_org_id
      AND pe.effective_from <= v_today
    ORDER BY pe.employee_id, pe.effective_from DESC, pe.created_at DESC, pe.id DESC
  ),
  scoped_emp AS (
    SELECT
      e.id AS employee_id,
      cp.effective_from,
      cp.contract_type,
      COALESCE(
        cp.contract_end_on,
        CASE
          WHEN cp.contract_type = 'fixed_term' AND cp.term_months IS NOT NULL
            THEN (cp.effective_from + pg_catalog.make_interval(months => cp.term_months) - pg_catalog.make_interval(days => 1))::date
          ELSE NULL::date
        END
      ) AS eff_contract_end_on,
      cp.probation_end_on,
      EXISTS (
        SELECT 1
        FROM ludy_hr.payroll_employment fut
        WHERE fut.org_id = e.org_id
          AND fut.employee_id = e.id
          AND fut.effective_from > v_today
          AND fut.probation_end_on IS NULL
          AND (cp.probation_end_on IS NULL OR fut.effective_from > cp.probation_end_on)
      ) AS probation_converted,
      EXISTS (
        SELECT 1
        FROM ludy_hr.payroll_employment fut
        WHERE fut.org_id = e.org_id
          AND fut.employee_id = e.id
          AND fut.effective_from > v_today
          AND (
            fut.contract_end_on IS DISTINCT FROM cp.contract_end_on
            OR (cp.contract_end_on IS NOT NULL AND fut.effective_from > cp.contract_end_on)
          )
      ) AS contract_renewed
    FROM ludy_hr.payroll_employee e
    JOIN current_pe cp
      ON cp.org_id = e.org_id
     AND cp.employee_id = e.id
    WHERE e.org_id = p_org_id
      AND e.erased_at IS NULL
      AND e.status = 'active'
      AND e.department_id IS NOT NULL
      AND ludy_hr.is_active_dept_manager(e.org_id, e.department_id)
      AND NOT ludy_hr.is_self_employee(e.org_id, e.id)
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR e.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      )
      AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
  )
  SELECT
    pg_catalog.count(*) FILTER (
      WHERE NOT probation_converted
        AND probation_end_on IS NOT NULL
        AND probation_end_on < v_today
    )::integer AS probation_overdue_count,
    pg_catalog.min(probation_end_on) FILTER (
      WHERE NOT probation_converted
        AND probation_end_on IS NOT NULL
        AND probation_end_on < v_today
    ) AS probation_overdue_earliest,
    pg_catalog.count(*) FILTER (
      WHERE NOT probation_converted
        AND probation_end_on IS NOT NULL
        AND probation_end_on >= v_today
        AND probation_end_on <= (v_today + v_window)
    )::integer AS probation_upcoming_count,
    pg_catalog.min(probation_end_on) FILTER (
      WHERE NOT probation_converted
        AND probation_end_on IS NOT NULL
        AND probation_end_on >= v_today
        AND probation_end_on <= (v_today + v_window)
    ) AS probation_upcoming_earliest,
    pg_catalog.count(*) FILTER (
      WHERE NOT contract_renewed
        AND contract_type = 'fixed_term'
        AND eff_contract_end_on IS NOT NULL
        AND eff_contract_end_on < v_today
    )::integer AS contract_expired_count,
    pg_catalog.min(eff_contract_end_on) FILTER (
      WHERE NOT contract_renewed
        AND contract_type = 'fixed_term'
        AND eff_contract_end_on IS NOT NULL
        AND eff_contract_end_on < v_today
    ) AS contract_expired_earliest,
    pg_catalog.count(*) FILTER (
      WHERE NOT contract_renewed
        AND contract_type = 'fixed_term'
        AND eff_contract_end_on IS NOT NULL
        AND eff_contract_end_on >= v_today
        AND eff_contract_end_on <= (v_today + v_window)
    )::integer AS contract_upcoming_count,
    pg_catalog.min(eff_contract_end_on) FILTER (
      WHERE NOT contract_renewed
        AND contract_type = 'fixed_term'
        AND eff_contract_end_on IS NOT NULL
        AND eff_contract_end_on >= v_today
        AND eff_contract_end_on <= (v_today + v_window)
    ) AS contract_upcoming_earliest
  FROM scoped_emp;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.l1_managed_probation_contract_summary(uuid, uuid, date, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.l1_managed_probation_contract_summary(uuid, uuid, date, integer)
  TO ludy_tenant;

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
  v_req_emp uuid;
  v_tgt_emp uuid;
  v_req_active boolean := false;
  v_tgt_active boolean := false;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR ludy_kernel.ctx_user_id() IS NULL
     OR p_org_id IS NULL
     OR p_swap_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT s.requester_employee_id, s.target_employee_id
    INTO v_req_emp, v_tgt_emp
    FROM ludy_hr.shift_swap_request s
   WHERE s.org_id = p_org_id
     AND s.id = p_swap_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = p_org_id
      AND e.id = v_req_emp
      AND e.erased_at IS NULL
  ) INTO v_req_active;

  IF NOT v_req_active THEN
    RETURN false;
  END IF;

  IF v_tgt_emp IS NULL THEN
    RETURN true;
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = p_org_id
      AND e.id = v_tgt_emp
      AND e.erased_at IS NULL
  ) INTO v_tgt_active;

  RETURN v_tgt_active;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_swap_employees_active(uuid, uuid)
  TO ludy_tenant;
