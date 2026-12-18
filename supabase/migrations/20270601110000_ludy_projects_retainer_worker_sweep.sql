-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 29D Slice 2 (#9792, Refs #9790): Worker-only scan definer for due opt-in retainer cycles.
--   - ludy_projects.retainer_cycles_due(p_limit integer DEFAULT 100):
--     STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;
--     enforces pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'), active tenant, org_app_on('projects'),
--     active non-template retainer project with retainer_auto_rollover = true and due next_cycle_on <= today_vn,
--     and excludes expired retainers whose target period starts after retainer_renewal_on to prevent head-of-line starvation.
--   - REVOKE ALL from PUBLIC and every ludy_* / crove_* role; GRANT EXECUTE TO ludy_worker ONLY (never ludy_app).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_projects.retainer_cycles_due(p_limit integer DEFAULT 100)
RETURNS TABLE (org_id uuid, project_id uuid, retainer_next_cycle_on date)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := pg_catalog.greatest(1, pg_catalog.least(COALESCE(p_limit, 100), 100));
  v_today_vn date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'PROJECTS_RETAINER_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT p.org_id, p.id AS project_id, p.retainer_next_cycle_on
    FROM ludy_projects.project p
    JOIN ludy_kernel.tenant tn
      ON tn.org_id = p.org_id
   WHERE tn.status = 'active'
     AND ludy_kernel.org_app_on(p.org_id, 'projects')
     AND NOT p.is_template
     AND p.status = 'active'
     AND p.billing_mode = 'retainer'
     AND p.retainer_cadence IS NOT NULL
     AND p.retainer_auto_rollover IS TRUE
     AND p.retainer_next_cycle_on IS NOT NULL
     AND p.retainer_next_cycle_on <= v_today_vn
     AND (
       p.retainer_renewal_on IS NULL
       OR (
         CASE
           WHEN p.retainer_cadence = 'quarterly'
             THEN pg_catalog.date_trunc('quarter', p.retainer_next_cycle_on::timestamp)::date
           ELSE pg_catalog.date_trunc('month', p.retainer_next_cycle_on::timestamp)::date
         END
       ) <= p.retainer_renewal_on
     )
     AND (
       SELECT pg_catalog.count(*)
         FROM ludy_projects.project_milestone pm
        WHERE pm.org_id = p.org_id
          AND pm.project_id = p.id
          AND pm.status <> 'archived'
     ) < 50
   ORDER BY p.retainer_next_cycle_on ASC, p.org_id ASC, p.id ASC
   LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.retainer_cycles_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.retainer_cycles_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.retainer_cycles_due(integer) TO ludy_worker;
