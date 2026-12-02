-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5451, Stage 7B follow-up): align non-admin ludy_hr.has_team_visibility
-- when caller ctx_le_scope() includes wildcard '*' and an explicit p_legal_entity_id is passed.
-- Narrowed le_scope callers remain strictly fail-closed on both ctx_le_scope() and p_legal_entity_id.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_hr.has_team_visibility(p_org_id uuid, p_legal_entity_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]);
  v_has_wildcard boolean := COALESCE('*' = ANY (v_le_scope), false);
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  IF p_legal_entity_id IS NOT NULL AND NOT (v_has_wildcard OR COALESCE(p_legal_entity_id::text = ANY (v_le_scope), false)) THEN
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
       AND (v_has_wildcard OR e.legal_entity_id::text = ANY (v_le_scope))
       AND (p_legal_entity_id IS NULL OR v_has_wildcard OR e.legal_entity_id = p_legal_entity_id)
  ) OR EXISTS (
    SELECT 1
      FROM ludy_hr.department d
     WHERE d.org_id = v_org
       AND d.manager_user_id = v_user
       AND d.archived_at IS NULL
       AND (v_has_wildcard OR d.legal_entity_id::text = ANY (v_le_scope))
       AND (p_legal_entity_id IS NULL OR v_has_wildcard OR d.legal_entity_id = p_legal_entity_id)
  );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.has_team_visibility(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant, ludy_definer_einvoice, ludy_auth_reader, ludy_prober, ludy_reporter;
GRANT EXECUTE ON FUNCTION ludy_hr.has_team_visibility(uuid, uuid) TO ludy_tenant;
