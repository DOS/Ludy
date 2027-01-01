-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 46-5 (#14248): worker-only, strictly non-PII aggregate SECURITY DEFINER snapshot for
-- Ludy Flows scheduled trigger hr.leave.carryover_expiring.
-- ludy_hr.leave_carryover_entry and ludy_hr.payroll_leave_entry enforce RESTRICTIVE RLS requiring
-- ctx_actor_type() = 'user', so SystemActor flow sweeps and dispatch read ONLY per-(legal_entity_id, to_year)
-- aggregate counts, earliest expiry date, and urgency bucket:
-- zero employee names, zero employee UUIDs, zero salaries, and zero raw individual day balances.
-- Pre-expiry Q1 consumption mirrors loadTakenDaysBeforeExpiryByEntry (modules/hr/src/leave-carryover.ts:64)
-- and excludes erased or inactive employees (erased_at IS NULL AND status = 'active').
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_leave_carryover_expiring_snapshot(
  p_as_of_date date,
  p_horizon_days integer DEFAULT 30,
  p_legal_entity_id uuid DEFAULT NULL,
  p_to_year integer DEFAULT NULL
)
RETURNS TABLE (
  legal_entity_id uuid,
  to_year integer,
  expiring_soon_count integer,
  expired_unprocessed_count integer,
  total_at_risk_count integer,
  earliest_expiry_on date,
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
  v_horizon_end date;
BEGIN
  IF p_as_of_date IS NULL
     OR p_horizon_days IS NULL
     OR p_horizon_days < 1
     OR p_horizon_days > 30
     OR (p_to_year IS NOT NULL AND (p_to_year < 2000 OR p_to_year > 2101)) THEN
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

  v_horizon_end := p_as_of_date + p_horizon_days;

  RETURN QUERY
  WITH committed_entries AS (
    SELECT
      lce.id,
      lce.legal_entity_id AS le_id,
      lce.employee_id,
      lce.to_year AS target_year,
      lce.carried_days::numeric AS carried_days,
      lce.expires_on,
      (pg_catalog.lpad(lce.to_year::text, 4, '0') || '-01') AS start_month,
      pg_catalog.to_char(lce.expires_on, 'YYYY-MM') AS end_month
    FROM ludy_hr.leave_carryover_entry lce
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = lce.org_id
     AND e.id = lce.employee_id
     AND e.legal_entity_id = lce.legal_entity_id
    WHERE lce.org_id = v_org
      AND e.org_id = v_org
      AND e.erased_at IS NULL
      AND e.status = 'active'
      AND lce.status = 'committed'
      AND lce.carried_days > 0
      AND lce.expires_on <= v_horizon_end
      AND (p_legal_entity_id IS NULL OR lce.legal_entity_id = p_legal_entity_id)
      AND (p_to_year IS NULL OR lce.to_year = p_to_year)
  ),
  taken_q1 AS (
    SELECT
      ce.id,
      COALESCE(SUM(ple.days::numeric), 0::numeric) AS taken_days
    FROM committed_entries ce
    LEFT JOIN ludy_hr.payroll_leave_entry ple
      ON ple.org_id = v_org
     AND ple.legal_entity_id = ce.le_id
     AND ple.employee_id = ce.employee_id
     AND ple.kind = 'annual_leave'
     AND ple.approved = true
     AND ple.month >= ce.start_month
     AND ple.month <= ce.end_month
    GROUP BY ce.id
  ),
  at_risk AS (
    SELECT
      ce.le_id,
      ce.target_year,
      ce.expires_on
    FROM committed_entries ce
    INNER JOIN taken_q1 tq
      ON tq.id = ce.id
    WHERE (
      pg_catalog.round(GREATEST(ce.carried_days, 0::numeric), 2)
      - pg_catalog.round(GREATEST(tq.taken_days, 0::numeric), 2)
    ) > 0::numeric
  ),
  grouped AS (
    SELECT
      ar.le_id,
      ar.target_year,
      (ar.expires_on < p_as_of_date) AS is_overdue,
      COUNT(*) FILTER (WHERE ar.expires_on >= p_as_of_date)::integer AS expiring_soon_cnt,
      COUNT(*) FILTER (WHERE ar.expires_on < p_as_of_date)::integer AS expired_unprocessed_cnt,
      MIN(ar.expires_on) AS earliest_exp
    FROM at_risk ar
    GROUP BY ar.le_id, ar.target_year, (ar.expires_on < p_as_of_date)
  )
  SELECT
    g.le_id,
    g.target_year,
    g.expiring_soon_cnt,
    g.expired_unprocessed_cnt,
    (g.expiring_soon_cnt + g.expired_unprocessed_cnt)::integer,
    g.earliest_exp,
    CASE
      WHEN g.is_overdue THEN 'overdue'::text
      WHEN (g.earliest_exp - p_as_of_date) <= 7 THEN 'd7'::text
      WHEN (g.earliest_exp - p_as_of_date) <= 14 THEN 'd14'::text
      ELSE 'd30'::text
    END
  FROM grouped g
  WHERE (g.expiring_soon_cnt + g.expired_unprocessed_cnt) > 0
  ORDER BY g.le_id ASC, g.target_year ASC, g.is_overdue DESC;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)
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
      'REVOKE ALL ON FUNCTION ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_leave_carryover_expiring_snapshot(date, integer, uuid, integer)
  TO ludy_worker;
