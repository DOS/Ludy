-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5379, Stage 7B): RBAC-safe internal directory, visual org chart,
-- team absence calendar ("Who's Out"), and deterministic birthdays/anniversaries.
-- Zero new tenant tables; strict SECURITY DEFINER helpers with search_path = pg_catalog, pg_temp.
SET LOCAL lock_timeout = '2s';

-- 1. Shared Stage 7B access gate: owner, admin, or active linked / dept-managing member in caller le_scope.
CREATE OR REPLACE FUNCTION ludy_hr.has_team_visibility(p_org_id uuid, p_legal_entity_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  IF p_legal_entity_id IS NOT NULL AND NOT ('*' = ANY (v_le_scope) OR p_legal_entity_id::text = ANY (v_le_scope)) THEN
    RETURN false;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN false;
  END IF;
  IF v_role IN ('owner', 'admin') THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org
       AND e.user_id = v_user
       AND e.erased_at IS NULL
       AND e.status = 'active'
       AND ('*' = ANY (v_le_scope) OR e.legal_entity_id::text = ANY (v_le_scope))
       AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
  ) OR EXISTS (
    SELECT 1
      FROM ludy_hr.department d
     WHERE d.org_id = v_org
       AND d.manager_user_id = v_user
       AND d.archived_at IS NULL
       AND ('*' = ANY (v_le_scope) OR d.legal_entity_id::text = ANY (v_le_scope))
       AND (p_legal_entity_id IS NULL OR d.legal_entity_id = p_legal_entity_id)
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.has_team_visibility(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.has_team_visibility(uuid, uuid) TO ludy_tenant;

-- 2. RBAC-safe internal directory: returns ONLY non-sensitive active colleague fields.
-- NEVER exposes base_wage, bank_*, tax_code_sealed, national_id_sealed, address, or birth_date.
CREATE OR REPLACE FUNCTION ludy_hr.team_directory_list(p_org_id uuid, p_legal_entity_id uuid DEFAULT NULL)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  display_name text,
  job_title text,
  department_id uuid,
  department_name text,
  user_id uuid,
  started_on date
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
BEGIN
  IF NOT ludy_hr.has_team_visibility(p_org_id, p_legal_entity_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    e.id,
    e.legal_entity_id,
    e.display_name,
    e.job_title,
    e.department_id,
    d.name AS department_name,
    e.user_id,
    emp_start.started_on
  FROM ludy_hr.payroll_employee e
  LEFT JOIN ludy_hr.department d
    ON d.org_id = e.org_id
   AND d.id = e.department_id
  LEFT JOIN LATERAL (
    SELECT pg_catalog.min(pe.effective_from) AS started_on
      FROM ludy_hr.payroll_employment pe
     WHERE pe.org_id = e.org_id
       AND pe.employee_id = e.id
  ) emp_start ON true
  WHERE e.org_id = v_org
    AND e.erased_at IS NULL
    AND e.status = 'active'
    AND ('*' = ANY (v_le_scope) OR e.legal_entity_id::text = ANY (v_le_scope))
    AND (p_legal_entity_id IS NULL OR e.legal_entity_id = p_legal_entity_id)
  ORDER BY e.display_name ASC, e.id ASC;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.team_directory_list(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.team_directory_list(uuid, uuid) TO ludy_tenant;

-- 3. Visual org chart departments with L1 manager and active headcount (no wage totals).
CREATE OR REPLACE FUNCTION ludy_hr.team_org_chart_departments(p_org_id uuid, p_legal_entity_id uuid DEFAULT NULL)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  name text,
  code text,
  pay_function text,
  manager_user_id uuid,
  active_employees integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
BEGIN
  IF NOT ludy_hr.has_team_visibility(p_org_id, p_legal_entity_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    d.id,
    d.legal_entity_id,
    d.name,
    d.code,
    d.pay_function,
    d.manager_user_id,
    pg_catalog.count(e.id)::integer AS active_employees
  FROM ludy_hr.department d
  LEFT JOIN ludy_hr.payroll_employee e
    ON e.org_id = d.org_id
   AND e.department_id = d.id
   AND e.status = 'active'
   AND e.erased_at IS NULL
  WHERE d.org_id = v_org
    AND d.archived_at IS NULL
    AND ('*' = ANY (v_le_scope) OR d.legal_entity_id::text = ANY (v_le_scope))
    AND (p_legal_entity_id IS NULL OR d.legal_entity_id = p_legal_entity_id)
  GROUP BY d.id, d.legal_entity_id, d.name, d.code, d.pay_function, d.manager_user_id
  ORDER BY d.name ASC, d.id ASC;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.team_org_chart_departments(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.team_org_chart_departments(uuid, uuid) TO ludy_tenant;

-- 4. Team Absence Calendar ("Who's Out"): approved leaves + business trips without free-text reasons/allowances.
CREATE OR REPLACE FUNCTION ludy_hr.team_approved_absences(
  p_org_id uuid,
  p_start date,
  p_end date,
  p_legal_entity_id uuid DEFAULT NULL,
  p_department_id uuid DEFAULT NULL
)
RETURNS TABLE (
  request_id uuid,
  source text,
  legal_entity_id uuid,
  employee_id uuid,
  employee_name text,
  department_id uuid,
  department_name text,
  start_on date,
  end_on date,
  days text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
BEGIN
  IF p_start IS NULL OR p_end IS NULL OR p_end < p_start THEN
    RETURN;
  END IF;
  IF NOT ludy_hr.has_team_visibility(p_org_id, p_legal_entity_id) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    l.id AS request_id,
    'leave'::text AS source,
    l.legal_entity_id,
    l.employee_id,
    e.display_name AS employee_name,
    l.department_id,
    d.name AS department_name,
    l.start_on,
    l.end_on,
    l.days::text AS days
  FROM ludy_hr.leave_request l
  JOIN ludy_hr.payroll_employee e
    ON e.org_id = l.org_id
   AND e.id = l.employee_id
  LEFT JOIN ludy_hr.department d
    ON d.org_id = l.org_id
   AND d.id = l.department_id
  WHERE l.org_id = v_org
    AND l.status = 'approved'
    AND l.start_on <= p_end
    AND l.end_on >= p_start
    AND e.erased_at IS NULL
    AND e.status = 'active'
    AND ('*' = ANY (v_le_scope) OR l.legal_entity_id::text = ANY (v_le_scope))
    AND (p_legal_entity_id IS NULL OR l.legal_entity_id = p_legal_entity_id)
    AND (p_department_id IS NULL OR l.department_id = p_department_id)
  UNION ALL
  SELECT
    t.id AS request_id,
    'trip'::text AS source,
    t.legal_entity_id,
    t.employee_id,
    e.display_name AS employee_name,
    t.department_id,
    d.name AS department_name,
    t.start_on,
    t.end_on,
    (t.end_on - t.start_on + 1)::text AS days
  FROM ludy_hr.business_trip_request t
  JOIN ludy_hr.payroll_employee e
    ON e.org_id = t.org_id
   AND e.id = t.employee_id
  LEFT JOIN ludy_hr.department d
    ON d.org_id = t.org_id
   AND d.id = t.department_id
  WHERE t.org_id = v_org
    AND t.status = 'approved'
    AND t.start_on <= p_end
    AND t.end_on >= p_start
    AND e.erased_at IS NULL
    AND e.status = 'active'
    AND ('*' = ANY (v_le_scope) OR t.legal_entity_id::text = ANY (v_le_scope))
    AND (p_legal_entity_id IS NULL OR t.legal_entity_id = p_legal_entity_id)
    AND (p_department_id IS NULL OR t.department_id = p_department_id)
  ORDER BY start_on ASC, employee_name ASC, request_id ASC;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.team_approved_absences(uuid, date, date, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.team_approved_absences(uuid, date, date, uuid, uuid) TO ludy_tenant;

-- 5. Safe upcoming birthdays (day/month ONLY, never birth year/age) and 1+ year work anniversaries.
CREATE OR REPLACE FUNCTION ludy_hr.team_celebrations_upcoming(
  p_org_id uuid,
  p_today date,
  p_window_days integer DEFAULT 7
)
RETURNS TABLE (
  employee_id uuid,
  display_name text,
  department_id uuid,
  department_name text,
  kind text,
  day_month text,
  occurrence_date date,
  years_of_service integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
  v_base_year integer;
  v_window integer;
BEGIN
  IF p_today IS NULL OR p_window_days IS NULL OR p_window_days < 0 OR p_window_days > 60 THEN
    RETURN;
  END IF;
  IF NOT ludy_hr.has_team_visibility(p_org_id, NULL) THEN
    RETURN;
  END IF;

  v_base_year := EXTRACT(YEAR FROM p_today)::integer;
  v_window := p_window_days;

  RETURN QUERY
  WITH candidate_years AS (
    SELECT v_base_year AS target_year
    UNION ALL
    SELECT v_base_year + 1 AS target_year
  ),
  active_staff AS (
    SELECT
      e.id,
      e.display_name,
      e.department_id,
      d.name AS department_name,
      e.birth_date,
      emp_start.started_on
    FROM ludy_hr.payroll_employee e
    LEFT JOIN ludy_hr.department d
      ON d.org_id = e.org_id
     AND d.id = e.department_id
    LEFT JOIN LATERAL (
      SELECT pg_catalog.min(pe.effective_from) AS started_on
        FROM ludy_hr.payroll_employment pe
       WHERE pe.org_id = e.org_id
         AND pe.employee_id = e.id
    ) emp_start ON true
    WHERE e.org_id = v_org
      AND e.erased_at IS NULL
      AND e.status = 'active'
      AND ('*' = ANY (v_le_scope) OR e.legal_entity_id::text = ANY (v_le_scope))
  ),
  birthdays AS (
    SELECT
      s.id AS employee_id,
      s.display_name,
      s.department_id,
      s.department_name,
      'birthday'::text AS kind,
      pg_catalog.make_date(
        y.target_year,
        EXTRACT(MONTH FROM s.birth_date)::integer,
        CASE
          WHEN EXTRACT(MONTH FROM s.birth_date)::integer = 2
           AND EXTRACT(DAY FROM s.birth_date)::integer = 29
           AND NOT ((y.target_year % 4 = 0 AND y.target_year % 100 <> 0) OR (y.target_year % 400 = 0))
          THEN 28
          ELSE EXTRACT(DAY FROM s.birth_date)::integer
        END
      ) AS occurrence_date,
      NULL::integer AS years_of_service
    FROM active_staff s
    CROSS JOIN candidate_years y
    WHERE s.birth_date IS NOT NULL
  ),
  anniversaries AS (
    SELECT
      s.id AS employee_id,
      s.display_name,
      s.department_id,
      s.department_name,
      'anniversary'::text AS kind,
      pg_catalog.make_date(
        y.target_year,
        EXTRACT(MONTH FROM s.started_on)::integer,
        CASE
          WHEN EXTRACT(MONTH FROM s.started_on)::integer = 2
           AND EXTRACT(DAY FROM s.started_on)::integer = 29
           AND NOT ((y.target_year % 4 = 0 AND y.target_year % 100 <> 0) OR (y.target_year % 400 = 0))
          THEN 28
          ELSE EXTRACT(DAY FROM s.started_on)::integer
        END
      ) AS occurrence_date,
      (y.target_year - EXTRACT(YEAR FROM s.started_on)::integer)::integer AS years_of_service
    FROM active_staff s
    CROSS JOIN candidate_years y
    WHERE s.started_on IS NOT NULL
      AND (y.target_year - EXTRACT(YEAR FROM s.started_on)::integer) >= 1
  ),
  combined AS (
    SELECT b.employee_id, b.display_name, b.department_id, b.department_name, b.kind, b.occurrence_date, b.years_of_service
      FROM birthdays b
     WHERE b.occurrence_date >= p_today AND b.occurrence_date <= (p_today + v_window)
    UNION ALL
    SELECT a.employee_id, a.display_name, a.department_id, a.department_name, a.kind, a.occurrence_date, a.years_of_service
      FROM anniversaries a
     WHERE a.occurrence_date >= p_today AND a.occurrence_date <= (p_today + v_window)
  )
  SELECT
    c.employee_id,
    c.display_name,
    c.department_id,
    c.department_name,
    c.kind,
    pg_catalog.to_char(c.occurrence_date, 'DD/MM') AS day_month,
    c.occurrence_date,
    c.years_of_service
  FROM combined c
  ORDER BY c.occurrence_date ASC, c.kind ASC, c.display_name ASC, c.employee_id ASC;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.team_celebrations_upcoming(uuid, date, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.team_celebrations_upcoming(uuid, date, integer) TO ludy_tenant;
