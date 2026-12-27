-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrow SECURITY DEFINER helper for Unified Calendar (#13257):
-- ludy_hr.candidate is gated by owner/admin + legal-entity RLS, while a plain member can be the
-- interviewer who owns the linked ludy_kernel.calendar_event row. Returning only event IDs owned by
-- the caller lets kernel.calendar.unified_range mark HR interview events read-only (editable=false)
-- and lets kernel.calendar.event.update refuse direct edits without exposing any candidate data.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.managed_interview_event_ids(p_event_ids uuid[])
RETURNS TABLE (event_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL
     OR v_user IS NULL
     OR v_actor IS DISTINCT FROM 'user'
     OR p_event_ids IS NULL
     OR pg_catalog.cardinality(p_event_ids) = 0 THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org
       AND m.user_id = v_user
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT DISTINCT c.interview_event_id AS event_id
    FROM ludy_hr.candidate c
    INNER JOIN ludy_kernel.calendar_event e
      ON e.org_id = c.org_id
     AND e.id = c.interview_event_id
   WHERE c.org_id = v_org
     AND c.erased_at IS NULL
     AND c.interview_event_id = ANY (p_event_ids)
     AND e.user_id = v_user;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.managed_interview_event_ids(uuid[]) TO ludy_tenant;
