-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 42-5 (#14048): worker-only, strictly non-PII SECURITY DEFINER snapshot for
-- Ludy Flows scheduled trigger hr.journey.overdue.
-- ludy_hr.employee_journey_item and ludy_hr.payroll_employee enforce RESTRICTIVE RLS
-- requiring ctx_actor_type() = 'user', so SystemActor flow sweeps and dispatch read
-- ONLY non-PII metadata (journey_item_id, legal_entity_id, journey_kind, milestone,
-- owner_role, due_on, days_overdue).
-- Strictly excludes is_sensitive = true, erased employees (erased_at IS NOT NULL),
-- and undisclosed exit journeys (journey_kind = 'exit' AND ended_on IS NULL, #13735).
-- Zero title, description, employee_id, assigned_user_id, names, salaries, CCCD, or BHXH.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.flow_overdue_journey_candidates_snapshot(
  p_as_of_date date,
  p_legal_entity_id uuid DEFAULT NULL,
  p_min_days_overdue integer DEFAULT 1,
  p_journey_kind text DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_journey_item_id uuid DEFAULT NULL,
  p_exclude_run_keys text[] DEFAULT NULL,
  p_after_due_on date DEFAULT NULL,
  p_after_item_id uuid DEFAULT NULL
)
RETURNS TABLE (
  journey_item_id uuid,
  legal_entity_id uuid,
  journey_kind text,
  milestone text,
  owner_role text,
  due_on date,
  days_overdue integer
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
  v_min_days integer := GREATEST(1, COALESCE(p_min_days_overdue, 1));
  v_limit integer := LEAST(100, GREATEST(1, COALESCE(p_limit, 25)));
BEGIN
  IF p_as_of_date IS NULL THEN
    RETURN;
  END IF;
  IF p_journey_kind IS NOT NULL AND p_journey_kind NOT IN ('onboarding', 'exit') THEN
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
  WITH eligible AS (
    SELECT
      j.id AS item_id,
      j.legal_entity_id AS le_id,
      j.journey_kind AS j_kind,
      j.milestone AS j_milestone,
      j.owner_role AS j_owner_role,
      j.due_on AS j_due_on,
      (p_as_of_date - j.due_on)::integer AS d_overdue,
      CASE
        WHEN (p_as_of_date - j.due_on)::integer >= 14 THEN 'd14'
        WHEN (p_as_of_date - j.due_on)::integer >= 7 THEN 'd7'
        ELSE 'd1'
      END AS bucket
    FROM ludy_hr.employee_journey_item j
    INNER JOIN ludy_hr.payroll_employee e
      ON e.org_id = j.org_id
     AND e.id = j.employee_id
     AND e.legal_entity_id = j.legal_entity_id
    WHERE j.org_id = v_org
      AND e.org_id = v_org
      AND j.status = 'pending'
      AND j.due_on IS NOT NULL
      AND j.due_on < p_as_of_date
      AND (p_as_of_date - j.due_on)::integer >= v_min_days
      AND (p_as_of_date - j.due_on)::integer <= 89
      AND j.is_sensitive = false
      AND e.erased_at IS NULL
      AND (j.journey_kind <> 'exit' OR e.ended_on IS NOT NULL)
      AND (p_legal_entity_id IS NULL OR j.legal_entity_id = p_legal_entity_id)
      AND (p_journey_kind IS NULL OR j.journey_kind = p_journey_kind)
      AND (p_journey_item_id IS NULL OR j.id = p_journey_item_id)
      AND (
        p_after_due_on IS NULL
        OR j.due_on > p_after_due_on
        OR (j.due_on = p_after_due_on AND (p_after_item_id IS NULL OR j.id > p_after_item_id))
      )
  )
  SELECT
    el.item_id,
    el.le_id,
    el.j_kind,
    el.j_milestone,
    el.j_owner_role,
    el.j_due_on,
    el.d_overdue
  FROM eligible el
  WHERE p_exclude_run_keys IS NULL
     OR NOT (
       (
         pg_catalog.lower(pg_catalog.replace(el.item_id::text, '-', ''))
         || ':' || pg_catalog.to_char(el.j_due_on, 'YYYYMMDD')
         || ':' || el.bucket
       ) = ANY (p_exclude_run_keys)
     )
  ORDER BY el.j_due_on ASC, el.item_id ASC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.flow_overdue_journey_candidates_snapshot(date, uuid, integer, text, integer, uuid, text[], date, uuid)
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
      'REVOKE ALL ON FUNCTION ludy_hr.flow_overdue_journey_candidates_snapshot(date, uuid, integer, text, integer, uuid, text[], date, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_hr.flow_overdue_journey_candidates_snapshot(date, uuid, integer, text, integer, uuid, text[], date, uuid)
  TO ludy_worker;
