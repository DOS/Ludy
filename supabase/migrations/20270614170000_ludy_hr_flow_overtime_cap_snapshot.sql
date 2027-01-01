-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 43-5 (#14064): worker-only, strictly non-PII aggregate SECURITY DEFINER snapshot for
-- Ludy Flows scheduled trigger hr.overtime.cap_warning (Vietnam Labor Code 2019 Art. 107).
-- ludy_hr.overtime_request, ludy_hr.shift_assignment, and ludy_hr.payroll_employee enforce
-- RESTRICTIVE RLS requiring ctx_actor_type() = 'user' (hr_overtime_request_select), so
-- SystemActor flow sweeps and dispatch read ONLY non-PII aggregate counts per
-- (legal_entity_id, period_month): zero employee names, UUIDs, CCCDs, salaries, or OT rows.
-- Strictly excludes erased employees (erased_at IS NOT NULL) and respects org_id / hr app active checks.
-- Thresholds mirror evaluateLaborCodeArt107Caps in modules/hr/src/overtime-caps.ts
-- (daily 12h = 720 min, monthly 40h / 32h near, annual 200h or 300h / 80% near).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_overtime_cap_snapshot(
  p_as_of_date date,
  p_legal_entity_id uuid DEFAULT NULL
)
RETURNS TABLE (
  legal_entity_id uuid,
  period_month text,
  annual_cap_hours integer,
  near_monthly_count integer,
  over_monthly_count integer,
  near_annual_count integer,
  over_annual_count integer,
  over_daily_12h_count integer,
  bucket text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_hr.chat_system();
  v_status text;
  v_apps_off text[];
  v_annual_cap_int integer := 200;
  v_annual_cap numeric := 200::numeric;
  v_annual_near numeric := 160::numeric;
  v_monthly_cap numeric := 40::numeric;
  v_monthly_near numeric := 32::numeric;
  v_daily_cap_minutes numeric := 720::numeric;
  v_year integer;
  v_month integer;
  v_period_month text;
  v_year_start date;
  v_year_end date;
  v_month_start date;
  v_month_end date;
BEGIN
  IF p_as_of_date IS NULL THEN
    RETURN;
  END IF;

  SELECT t.status, t.apps_off, t.hr_overtime_annual_cap_hours
    INTO v_status, v_apps_off, v_annual_cap_int
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org;

  IF NOT FOUND
     OR v_status IS DISTINCT FROM 'active'
     OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  v_annual_cap_int := CASE WHEN v_annual_cap_int = 300 THEN 300 ELSE 200 END;
  v_annual_cap := v_annual_cap_int::numeric;
  v_annual_near := v_annual_cap * 0.8::numeric;

  v_year := EXTRACT(YEAR FROM p_as_of_date)::integer;
  v_month := EXTRACT(MONTH FROM p_as_of_date)::integer;
  v_period_month := pg_catalog.to_char(p_as_of_date, 'YYYY-MM');
  v_year_start := pg_catalog.make_date(v_year, 1, 1);
  v_year_end := pg_catalog.make_date(v_year, 12, 31);
  v_month_start := pg_catalog.make_date(v_year, v_month, 1);
  v_month_end := (v_month_start + INTERVAL '1 month' - INTERVAL '1 day')::date;

  RETURN QUERY
  WITH active_ot AS (
    SELECT
      o.legal_entity_id AS le_id,
      o.employee_id AS emp_id,
      o.work_date,
      o.month,
      o.hours::numeric AS hours
    FROM ludy_hr.overtime_request o
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = o.org_id
     AND e.id = o.employee_id
     AND e.legal_entity_id = o.legal_entity_id
    WHERE o.org_id = v_org
      AND e.org_id = v_org
      AND e.erased_at IS NULL
      AND o.status IN ('pending_l1', 'pending_final', 'approved')
      AND o.work_date >= v_year_start
      AND o.work_date <= v_year_end
      AND (p_legal_entity_id IS NULL OR o.legal_entity_id = p_legal_entity_id)
  ),
  daily_ot AS (
    SELECT
      a.le_id,
      a.emp_id,
      a.work_date,
      SUM(a.hours)::numeric AS ot_hours
    FROM active_ot a
    WHERE a.month = v_period_month
    GROUP BY a.le_id, a.emp_id, a.work_date
  ),
  daily_shift AS (
    SELECT
      sa.legal_entity_id AS le_id,
      sa.employee_id AS emp_id,
      sa.work_date,
      SUM(
        GREATEST(
          0,
          (CASE
            WHEN st.crosses_midnight THEN 1440 - st.start_minute + st.end_minute
            ELSE st.end_minute - st.start_minute
          END) - GREATEST(0, st.break_minutes)
        )
      )::numeric AS shift_minutes
    FROM ludy_hr.shift_assignment sa
    INNER JOIN ludy_hr.shift_template st
      ON st.org_id = sa.org_id
     AND st.legal_entity_id = sa.legal_entity_id
     AND st.id = sa.shift_template_id
    WHERE sa.org_id = v_org
      AND sa.work_date >= v_month_start
      AND sa.work_date <= v_month_end
      AND (p_legal_entity_id IS NULL OR sa.legal_entity_id = p_legal_entity_id)
      AND EXISTS (
        SELECT 1
          FROM daily_ot d
         WHERE d.le_id = sa.legal_entity_id
           AND d.emp_id = sa.employee_id
           AND d.work_date = sa.work_date
      )
    GROUP BY sa.legal_entity_id, sa.employee_id, sa.work_date
  ),
  emp_daily_over AS (
    SELECT DISTINCT
      d.le_id,
      d.emp_id
    FROM daily_ot d
    LEFT JOIN daily_shift s
      ON s.le_id = d.le_id
     AND s.emp_id = d.emp_id
     AND s.work_date = d.work_date
    WHERE (COALESCE(s.shift_minutes, 0::numeric) + (d.ot_hours * 60::numeric)) > v_daily_cap_minutes
  ),
  emp_totals AS (
    SELECT
      a.le_id,
      a.emp_id,
      SUM(CASE WHEN a.month = v_period_month THEN a.hours ELSE 0::numeric END)::numeric AS month_hours,
      SUM(a.hours)::numeric AS year_hours
    FROM active_ot a
    GROUP BY a.le_id, a.emp_id
  ),
  entity_counts AS (
    SELECT
      et.le_id,
      COUNT(*) FILTER (WHERE et.month_hours >= v_monthly_near AND et.month_hours <= v_monthly_cap)::integer AS near_monthly_cnt,
      COUNT(*) FILTER (WHERE et.month_hours > v_monthly_cap)::integer AS over_monthly_cnt,
      COUNT(*) FILTER (WHERE et.year_hours >= v_annual_near AND et.year_hours <= v_annual_cap)::integer AS near_annual_cnt,
      COUNT(*) FILTER (WHERE et.year_hours > v_annual_cap)::integer AS over_annual_cnt,
      COUNT(*) FILTER (WHERE edo.emp_id IS NOT NULL)::integer AS over_daily_cnt
    FROM emp_totals et
    LEFT JOIN emp_daily_over edo
      ON edo.le_id = et.le_id
     AND edo.emp_id = et.emp_id
    GROUP BY et.le_id
  )
  SELECT
    ec.le_id,
    v_period_month,
    v_annual_cap_int,
    ec.near_monthly_cnt,
    ec.over_monthly_cnt,
    ec.near_annual_cnt,
    ec.over_annual_cnt,
    ec.over_daily_cnt,
    CASE
      WHEN ec.over_monthly_cnt > 0 OR ec.over_annual_cnt > 0 OR ec.over_daily_cnt > 0 THEN 'over'::text
      ELSE 'near'::text
    END
  FROM entity_counts ec
  WHERE ec.near_monthly_cnt > 0
     OR ec.over_monthly_cnt > 0
     OR ec.near_annual_cnt > 0
     OR ec.over_annual_cnt > 0
     OR ec.over_daily_cnt > 0
  ORDER BY ec.le_id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_overtime_cap_snapshot(date, uuid)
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
      'REVOKE ALL ON FUNCTION ludy_hr.flow_overtime_cap_snapshot(date, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_overtime_cap_snapshot(date, uuid)
  TO ludy_worker;
