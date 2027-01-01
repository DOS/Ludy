-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 45-4 (#14191): worker-only, strictly non-PII aggregate SECURITY DEFINER snapshot for
-- Ludy Flows scheduled trigger hr.shift.staffing_gap.
-- ludy_hr.shift_staffing_target, ludy_hr.shift_template, ludy_hr.shift_assignment,
-- ludy_hr.work_location, and ludy_hr.department enforce RESTRICTIVE RLS requiring
-- ctx_actor_type() = 'user', so SystemActor flow sweeps and dispatch read ONLY per-legal_entity_id
-- aggregate counts: zero employee IDs, zero candidate names, zero branch/department names, zero PII.
-- Classification mirrors loadBranchStaffingGaps (modules/hr/src/branch-gaps.ts) with includeCandidates=false,
-- and excludes erased employees (erased_at IS NULL) when joining ludy_hr.payroll_employee.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_shift_staffing_gap_snapshot(
  p_date_from date,
  p_date_to date,
  p_legal_entity_id uuid DEFAULT NULL
)
RETURNS TABLE (
  legal_entity_id uuid,
  critical_count integer,
  warn_count integer,
  total_gaps integer,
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
BEGIN
  IF p_date_from IS NULL
     OR p_date_to IS NULL
     OR p_date_to < p_date_from
     OR (p_date_to - p_date_from) > 30 THEN
    RETURN;
  END IF;

  SELECT t.status, t.apps_off
    INTO v_status, v_apps_off
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org;

  IF NOT FOUND
     OR v_status IS DISTINCT FROM 'active'
     OR ('hr' = ANY (COALESCE(v_apps_off, ARRAY[]::text[]))) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH days AS (
    SELECT
      g.work_date::date AS work_date,
      EXTRACT(DOW FROM g.work_date)::smallint AS dow
    FROM pg_catalog.generate_series(p_date_from::timestamp, p_date_to::timestamp, INTERVAL '1 day') AS g(work_date)
  ),
  effective_targets AS (
    SELECT DISTINCT ON (
      d.work_date,
      t.legal_entity_id,
      t.work_location_id,
      t.department_id,
      t.shift_template_id
    )
      d.work_date,
      t.legal_entity_id AS le_id,
      t.work_location_id,
      t.department_id,
      t.shift_template_id,
      t.min_headcount,
      t.target_headcount
    FROM days d
    INNER JOIN ludy_hr.shift_staffing_target t
      ON t.org_id = v_org
     AND t.archived_at IS NULL
     AND (t.day_of_week = d.dow OR t.day_of_week IS NULL)
     AND (p_legal_entity_id IS NULL OR t.legal_entity_id = p_legal_entity_id)
    INNER JOIN ludy_hr.shift_template st
      ON st.org_id = t.org_id
     AND st.legal_entity_id = t.legal_entity_id
     AND st.id = t.shift_template_id
     AND st.archived_at IS NULL
    ORDER BY
      d.work_date ASC,
      t.legal_entity_id ASC,
      t.work_location_id ASC NULLS FIRST,
      t.department_id ASC NULLS FIRST,
      t.shift_template_id ASC,
      (t.day_of_week IS NULL) ASC
  ),
  active_assign AS (
    SELECT
      sa.legal_entity_id AS le_id,
      sa.work_date,
      sa.shift_template_id,
      sa.work_location_id,
      sa.department_id
    FROM ludy_hr.shift_assignment sa
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = sa.org_id
     AND e.id = sa.employee_id
     AND e.legal_entity_id = sa.legal_entity_id
    WHERE sa.org_id = v_org
      AND e.org_id = v_org
      AND e.erased_at IS NULL
      AND sa.work_date >= p_date_from
      AND sa.work_date <= p_date_to
      AND (p_legal_entity_id IS NULL OR sa.legal_entity_id = p_legal_entity_id)
  ),
  gap_rows AS (
    SELECT
      et.le_id,
      et.min_headcount,
      et.target_headcount,
      COUNT(aa.shift_template_id)::integer AS assigned_count
    FROM effective_targets et
    LEFT JOIN active_assign aa
      ON aa.le_id = et.le_id
     AND aa.work_date = et.work_date
     AND aa.shift_template_id = et.shift_template_id
     AND (et.work_location_id IS NULL OR aa.work_location_id = et.work_location_id)
     AND (et.department_id IS NULL OR aa.department_id = et.department_id)
    WHERE et.target_headcount > 0 OR et.min_headcount > 0
    GROUP BY
      et.work_date,
      et.le_id,
      et.work_location_id,
      et.department_id,
      et.shift_template_id,
      et.min_headcount,
      et.target_headcount
  ),
  entity_counts AS (
    SELECT
      gr.le_id,
      COUNT(*) FILTER (WHERE gr.assigned_count < gr.min_headcount)::integer AS critical_cnt,
      COUNT(*) FILTER (
        WHERE gr.assigned_count >= gr.min_headcount
          AND gr.assigned_count < gr.target_headcount
      )::integer AS warn_cnt
    FROM gap_rows gr
    WHERE gr.assigned_count < gr.target_headcount
    GROUP BY gr.le_id
  )
  SELECT
    ec.le_id,
    ec.critical_cnt,
    ec.warn_cnt,
    (ec.critical_cnt + ec.warn_cnt)::integer,
    CASE
      WHEN ec.critical_cnt > 0 THEN 'critical'::text
      ELSE 'warn'::text
    END
  FROM entity_counts ec
  WHERE (ec.critical_cnt + ec.warn_cnt) > 0
  ORDER BY ec.le_id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)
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
      'REVOKE ALL ON FUNCTION ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_shift_staffing_gap_snapshot(date, date, uuid)
  TO ludy_worker;
