-- SPDX-License-Identifier: AGPL-3.0-only
-- Vy Routines Slice 2 (#13531, Refs #13366; docs/plan/vy-routines.md Section 5 & Section 8 Slice 2):
--   1. Worker/system-only wake auto-bind definer (ludy_kernel.coworker_provision_bind_wake) that binds sealed
--      gateway wake credentials for active company grants without overwriting owner-configured wake targets.
--   2. Narrow readiness definer (ludy_kernel.coworker_company_grant_readiness) returning active standing company
--      grant UUIDs and wake_bound booleans only (zero URLs, secrets, or PII).
--   3. Narrow read-only RLS helpers + split SELECT/write policies on vy_routine, vy_routine_run, and
--      vy_routine_run_proposal so org-wide finance.proposal.approve holders (chief_accountant) can view org-scoped
--      non-private runs containing ledger proposals while keeping all mutations restricted to owner/admin/owner_user_id.
--   4. Unified settlement hook definer (ludy_kernel.vy_routine_run_settle_proposal) invoked by kernel.proposal.approve,
--      kernel.proposal.reject, and kernel.proposal.expire to append human_decision/completed timeline steps on
--      routine_run and transition waiting_approval runs to completed once zero pending proposals remain.

SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Narrow company grant readiness helper (grant_id uuid + wake_bound boolean)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.coworker_company_grant_readiness()
RETURNS TABLE (grant_id uuid, wake_bound boolean)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT g.id AS grant_id,
           EXISTS (
             SELECT 1
               FROM ludy_kernel.agent_grant_wake w
              WHERE w.org_id = g.org_id
                AND w.grant_id = g.id
                AND w.enabled = true
                AND w.paused_reason IS NULL
           ) AS wake_bound
      FROM ludy_kernel.agent_grant g
     WHERE g.org_id = v_org
       AND g.kind = 'company'
       AND g.revoked_at IS NULL
       AND g.expires_at > pg_catalog.clock_timestamp()
       AND ludy_kernel.mcp_grant_standing(g.id, g.org_id, g.user_id)
     ORDER BY g.created_at ASC, g.id ASC;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.coworker_company_grant_readiness() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.coworker_company_grant_readiness() FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.coworker_company_grant_readiness() TO ludy_app, ludy_worker;

-- ============================================================================
-- 2. Worker/system-only sealed wake auto-bind definer (#7289 follow-through)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.coworker_provision_bind_wake(
  p_coworker_key text,
  p_grant_id uuid,
  p_url text,
  p_sealed jsonb,
  p_hint text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_grant_user uuid;
  v_bound boolean := false;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  IF p_coworker_key IS NULL OR p_coworker_key NOT IN ('gm', 'finance', 'sales', 'marketing') THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant t
     WHERE t.org_id = v_org
       AND t.status = 'active'
  ) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.org_coworker_entitlement e
     WHERE e.org_id = v_org
       AND e.coworker_key = p_coworker_key
       AND e.status = 'active'
       AND e.external_grant_id IS NOT NULL
       AND pg_catalog.lower(e.external_grant_id) = pg_catalog.lower(p_grant_id::text)
  ) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;

  SELECT g.user_id
    INTO v_grant_user
    FROM ludy_kernel.agent_grant g
   WHERE g.org_id = v_org
     AND g.id = p_grant_id
     AND g.kind = 'company'
     AND g.revoked_at IS NULL
     AND g.expires_at > pg_catalog.clock_timestamp();

  IF NOT FOUND OR NOT ludy_kernel.mcp_grant_standing(p_grant_id, v_org, v_grant_user) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;

  IF p_url IS NULL
     OR p_url !~ '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:443)?(/[^[:space:]#]*)?$'
     OR p_url ~ '^https://[0-9.]+(:|/|$)'
     OR pg_catalog.char_length(p_url) NOT BETWEEN 12 AND 2048
     OR p_sealed IS NULL
     OR pg_catalog.jsonb_typeof(p_sealed) <> 'object'
     OR COALESCE(pg_catalog.jsonb_typeof(p_sealed -> 'keyId'), '') <> 'string'
     OR COALESCE(pg_catalog.jsonb_typeof(p_sealed -> 'envelope'), '') <> 'string'
     OR p_hint IS NULL
     OR p_hint !~ '^whk_[0-9a-f]{8}$' THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;

  -- Never overwrite an existing owner-configured wake target.
  INSERT INTO ludy_kernel.agent_grant_wake (
    org_id,
    grant_id,
    url,
    enabled,
    secret_sealed,
    secret_hint,
    schedule,
    schedule_minute,
    schedule_weekday,
    next_due_at,
    created_by
  )
  VALUES (
    v_org,
    p_grant_id,
    p_url,
    true,
    p_sealed,
    p_hint,
    'off',
    NULL,
    NULL,
    NULL,
    v_grant_user
  )
  ON CONFLICT (org_id, grant_id) DO NOTHING
  RETURNING true INTO v_bound;

  RETURN COALESCE(v_bound, false);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_bind_wake(text, uuid, text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.coworker_provision_bind_wake(text, uuid, text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.coworker_provision_bind_wake(text, uuid, text, jsonb, text) TO ludy_worker;

-- ============================================================================
-- 3. Read-only chief accountant visibility on org-scoped runs with ledger proposals
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_has_ledger_proposal(p_org_id uuid, p_routine_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id = ludy_kernel.ctx_org_id()
     AND EXISTS (
       SELECT 1
         FROM ludy_kernel.vy_routine r
         JOIN ludy_kernel.vy_routine_run rr
           ON rr.org_id = r.org_id AND rr.routine_id = r.id
         JOIN ludy_kernel.vy_routine_run_proposal rrp
           ON rrp.org_id = rr.org_id AND rrp.routine_run_id = rr.id
         JOIN ludy_kernel.proposal p
           ON p.org_id = rrp.org_id AND p.id = rrp.proposal_id
        WHERE r.org_id = p_org_id
          AND r.id = p_routine_id
          AND r.legal_entity_id IS NULL
          AND rr.private_read = false
          AND COALESCE((ludy_kernel.approval_command_policy(p.command)).ledger, false)
     );
$$;

CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_run_has_ledger_proposal(p_org_id uuid, p_run_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_org_id = ludy_kernel.ctx_org_id()
     AND EXISTS (
       SELECT 1
         FROM ludy_kernel.vy_routine_run rr
         JOIN ludy_kernel.vy_routine r
           ON r.org_id = rr.org_id AND r.id = rr.routine_id
         JOIN ludy_kernel.vy_routine_run_proposal rrp
           ON rrp.org_id = rr.org_id AND rrp.routine_run_id = rr.id
         JOIN ludy_kernel.proposal p
           ON p.org_id = rrp.org_id AND p.id = rrp.proposal_id
        WHERE rr.org_id = p_org_id
          AND rr.id = p_run_id
          AND rr.private_read = false
          AND r.legal_entity_id IS NULL
          AND COALESCE((ludy_kernel.approval_command_policy(p.command)).ledger, false)
     );
$$;

REVOKE ALL ON FUNCTION
  ludy_kernel.vy_routine_has_ledger_proposal(uuid, uuid),
  ludy_kernel.vy_routine_run_has_ledger_proposal(uuid, uuid)
FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_has_ledger_proposal(uuid, uuid), ludy_kernel.vy_routine_run_has_ledger_proposal(uuid, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION
  ludy_kernel.vy_routine_has_ledger_proposal(uuid, uuid),
  ludy_kernel.vy_routine_run_has_ledger_proposal(uuid, uuid)
TO ludy_tenant;

-- Split vy_routine restrictive policies into SELECT (allowing org-wide finance.proposal.approve read-only visibility
-- on org-scoped routines that contain ledger proposals) and write policies (preserving owner/admin/owner_user_id only).
DROP POLICY IF EXISTS vy_routine_scope ON ludy_kernel.vy_routine;
CREATE POLICY vy_routine_scope ON ludy_kernel.vy_routine
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND (
        owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = vy_routine.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin')
        )
        OR (
          legal_entity_id IS NULL
          AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
          AND (SELECT ludy_kernel.ctx_has_permission('finance.proposal.approve'))
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.tenant_member m
            WHERE m.org_id = vy_routine.org_id
              AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
              AND m.role <> 'viewer'
          )
          AND ludy_kernel.vy_routine_has_ledger_proposal(vy_routine.org_id, vy_routine.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_insert_scope ON ludy_kernel.vy_routine;
CREATE POLICY vy_routine_insert_scope ON ludy_kernel.vy_routine
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
          )
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_update_scope ON ludy_kernel.vy_routine;
CREATE POLICY vy_routine_update_scope ON ludy_kernel.vy_routine
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
          )
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
          )
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_delete_scope ON ludy_kernel.vy_routine;
CREATE POLICY vy_routine_delete_scope ON ludy_kernel.vy_routine
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
          )
      )
    )
  );

-- Split vy_routine_run restrictive policies into SELECT (allowing chief accountant read-only visibility on runs
-- containing ledger proposals) and write policies (preserving owner/admin/owner_user_id only).
DROP POLICY IF EXISTS vy_routine_run_parent_visibility ON ludy_kernel.vy_routine_run;
CREATE POLICY vy_routine_run_parent_visibility ON ludy_kernel.vy_routine_run
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'agent'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NOT NULL
      AND execution_owner = 'external_mcp'
      AND private_read = false
      AND external_grant_id IS NOT NULL
      AND external_grant_id = (SELECT ludy_kernel.ctx_agent_id())
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.vy_routine r
        WHERE r.org_id = vy_routine_run.org_id
          AND r.id = vy_routine_run.routine_id
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
      AND (
        owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = vy_routine_run.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin')
        )
        OR (
          private_read = false
          AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
          AND (SELECT ludy_kernel.ctx_has_permission('finance.proposal.approve'))
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.tenant_member m
            WHERE m.org_id = vy_routine_run.org_id
              AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
              AND m.role <> 'viewer'
          )
          AND ludy_kernel.vy_routine_run_has_ledger_proposal(vy_routine_run.org_id, vy_routine_run.id)
        )
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_run_insert_scope ON ludy_kernel.vy_routine_run;
CREATE POLICY vy_routine_run_insert_scope ON ludy_kernel.vy_routine_run
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.vy_routine r
            ON r.org_id = vy_routine_run.org_id
           AND r.id = vy_routine_run.routine_id
         WHERE m.org_id = vy_routine_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND vy_routine_run.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
               AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
             )
           )
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_run_update_scope ON ludy_kernel.vy_routine_run;
CREATE POLICY vy_routine_run_update_scope ON ludy_kernel.vy_routine_run
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.vy_routine r
            ON r.org_id = vy_routine_run.org_id
           AND r.id = vy_routine_run.routine_id
         WHERE m.org_id = vy_routine_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND vy_routine_run.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
               AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
             )
           )
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.vy_routine r
            ON r.org_id = vy_routine_run.org_id
           AND r.id = vy_routine_run.routine_id
         WHERE m.org_id = vy_routine_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND vy_routine_run.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
               AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
             )
           )
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

DROP POLICY IF EXISTS vy_routine_run_delete_scope ON ludy_kernel.vy_routine_run;
CREATE POLICY vy_routine_run_delete_scope ON ludy_kernel.vy_routine_run
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.vy_routine r
            ON r.org_id = vy_routine_run.org_id
           AND r.id = vy_routine_run.routine_id
         WHERE m.org_id = vy_routine_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND vy_routine_run.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
               AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
             )
           )
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

-- Split vy_routine_run_proposal restrictive policies into SELECT (dual-parent) and INSERT/DELETE (no chief accountant writes).
DROP POLICY IF EXISTS vy_routine_run_proposal_parent_visibility ON ludy_kernel.vy_routine_run_proposal;
CREATE POLICY vy_routine_run_proposal_parent_visibility ON ludy_kernel.vy_routine_run_proposal
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_routine_run_proposal.org_id
        AND rr.id = vy_routine_run_proposal.routine_run_id
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_routine_run_proposal.org_id
        AND p.id = vy_routine_run_proposal.proposal_id
    )
  );

DROP POLICY IF EXISTS vy_routine_run_proposal_insert_scope ON ludy_kernel.vy_routine_run_proposal;
CREATE POLICY vy_routine_run_proposal_insert_scope ON ludy_kernel.vy_routine_run_proposal
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (
      (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.vy_routine_run rr
              ON rr.org_id = vy_routine_run_proposal.org_id
             AND rr.id = vy_routine_run_proposal.routine_run_id
           WHERE m.org_id = vy_routine_run_proposal.org_id
             AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND (
               m.role IN ('owner', 'admin')
               OR (m.role = 'member' AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
             )
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_routine_run_proposal.org_id
        AND rr.id = vy_routine_run_proposal.routine_run_id
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_routine_run_proposal.org_id
        AND p.id = vy_routine_run_proposal.proposal_id
    )
  );

DROP POLICY IF EXISTS vy_routine_run_proposal_delete_scope ON ludy_kernel.vy_routine_run_proposal;
CREATE POLICY vy_routine_run_proposal_delete_scope ON ludy_kernel.vy_routine_run_proposal
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.vy_routine_run rr
              ON rr.org_id = vy_routine_run_proposal.org_id
             AND rr.id = vy_routine_run_proposal.routine_run_id
           WHERE m.org_id = vy_routine_run_proposal.org_id
             AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
             AND (
               m.role IN ('owner', 'admin')
               OR (m.role = 'member' AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
             )
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_routine_run_proposal.org_id
        AND rr.id = vy_routine_run_proposal.routine_run_id
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_routine_run_proposal.org_id
        AND p.id = vy_routine_run_proposal.proposal_id
    )
  );

-- Split vy_activity_step restrictive policy into SELECT and write policies so chief_accountant's read-only
-- visibility on vy_routine_run never grants INSERT/UPDATE/DELETE on routine_run activity steps.
DROP POLICY IF EXISTS vy_activity_step_parent_visibility ON ludy_kernel.vy_activity_step;
CREATE POLICY vy_activity_step_parent_visibility ON ludy_kernel.vy_activity_step
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'routine_run' AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_activity_step.org_id
        AND rr.id = vy_activity_step.subject_id
    ))
  );

DROP POLICY IF EXISTS vy_activity_step_insert_scope ON ludy_kernel.vy_activity_step;
CREATE POLICY vy_activity_step_insert_scope ON ludy_kernel.vy_activity_step
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (
      subject_type = 'routine_run'
      AND (
        (
          (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.vy_routine_run rr
            WHERE rr.org_id = vy_activity_step.org_id
              AND rr.id = vy_activity_step.subject_id
          )
        )
        OR (
          (SELECT ludy_kernel.ctx_actor_type()) = 'user'
          AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
          AND EXISTS (
            SELECT 1
              FROM ludy_kernel.tenant_member m
              JOIN ludy_kernel.vy_routine_run rr
                ON rr.org_id = vy_activity_step.org_id
               AND rr.id = vy_activity_step.subject_id
              JOIN ludy_kernel.vy_routine r
                ON r.org_id = rr.org_id
               AND r.id = rr.routine_id
             WHERE m.org_id = vy_activity_step.org_id
               AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
               AND (
                 m.role IN ('owner', 'admin')
                 OR (
                   m.role = 'member'
                   AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                   AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 )
               )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS vy_activity_step_update_scope ON ludy_kernel.vy_activity_step;
CREATE POLICY vy_activity_step_update_scope ON ludy_kernel.vy_activity_step
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (
      subject_type = 'routine_run'
      AND (
        (
          (SELECT ludy_kernel.ctx_actor_type()) = 'system'
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.vy_routine_run rr
            WHERE rr.org_id = vy_activity_step.org_id
              AND rr.id = vy_activity_step.subject_id
          )
        )
        OR (
          (SELECT ludy_kernel.ctx_actor_type()) = 'user'
          AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
          AND EXISTS (
            SELECT 1
              FROM ludy_kernel.tenant_member m
              JOIN ludy_kernel.vy_routine_run rr
                ON rr.org_id = vy_activity_step.org_id
               AND rr.id = vy_activity_step.subject_id
              JOIN ludy_kernel.vy_routine r
                ON r.org_id = rr.org_id
               AND r.id = rr.routine_id
             WHERE m.org_id = vy_activity_step.org_id
               AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
               AND (
                 m.role IN ('owner', 'admin')
                 OR (
                   m.role = 'member'
                   AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                   AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 )
               )
          )
        )
      )
    )
  )
  WITH CHECK (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (
      subject_type = 'routine_run'
      AND (
        (
          (SELECT ludy_kernel.ctx_actor_type()) = 'system'
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.vy_routine_run rr
            WHERE rr.org_id = vy_activity_step.org_id
              AND rr.id = vy_activity_step.subject_id
          )
        )
        OR (
          (SELECT ludy_kernel.ctx_actor_type()) = 'user'
          AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
          AND EXISTS (
            SELECT 1
              FROM ludy_kernel.tenant_member m
              JOIN ludy_kernel.vy_routine_run rr
                ON rr.org_id = vy_activity_step.org_id
               AND rr.id = vy_activity_step.subject_id
              JOIN ludy_kernel.vy_routine r
                ON r.org_id = rr.org_id
               AND r.id = rr.routine_id
             WHERE m.org_id = vy_activity_step.org_id
               AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
               AND (
                 m.role IN ('owner', 'admin')
                 OR (
                   m.role = 'member'
                   AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                   AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 )
               )
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS vy_activity_step_delete_scope ON ludy_kernel.vy_activity_step;
CREATE POLICY vy_activity_step_delete_scope ON ludy_kernel.vy_activity_step
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (
      subject_type = 'routine_run'
      AND (
        (
          (SELECT ludy_kernel.ctx_actor_type()) = 'system'
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.vy_routine_run rr
            WHERE rr.org_id = vy_activity_step.org_id
              AND rr.id = vy_activity_step.subject_id
          )
        )
        OR (
          (SELECT ludy_kernel.ctx_actor_type()) = 'user'
          AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
          AND EXISTS (
            SELECT 1
              FROM ludy_kernel.tenant_member m
              JOIN ludy_kernel.vy_routine_run rr
                ON rr.org_id = vy_activity_step.org_id
               AND rr.id = vy_activity_step.subject_id
              JOIN ludy_kernel.vy_routine r
                ON r.org_id = rr.org_id
               AND r.id = rr.routine_id
             WHERE m.org_id = vy_activity_step.org_id
               AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
               AND (
                 m.role IN ('owner', 'admin')
                 OR (
                   m.role = 'member'
                   AND rr.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                   AND r.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 )
               )
          )
        )
      )
    )
  );

-- ============================================================================
-- 4. Unified settlement hook definer for approve, reject, and expire
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_run_settle_proposal(
  p_proposal_id uuid,
  p_outcome text,
  p_actor_type text,
  p_actor_id uuid
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_ctx_actor text := ludy_kernel.ctx_actor_type();
  v_ctx_user uuid := ludy_kernel.ctx_user_id();
  v_prop_status text;
  v_prop_decided_by uuid;
  v_rec record;
  v_run_status text;
  v_run_created_at timestamptz;
  v_next_order integer;
  v_has_pending boolean;
  v_completed integer := 0;
  v_step_kind text;
  v_step_actor_type text;
  v_step_actor_id uuid;
  v_step_summary text;
BEGIN
  IF v_org IS NULL OR v_ctx_actor IS NULL OR v_ctx_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  IF p_proposal_id IS NULL
     OR p_outcome IS NULL
     OR p_outcome NOT IN ('approved', 'rejected', 'expired')
     OR p_actor_type IS NULL
     OR p_actor_type NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'INVALID' USING ERRCODE = '22023';
  END IF;

  -- Bind caller identity strictly to the session context so no caller can spoof actor_type or actor_id.
  -- Expiry settlement is strictly system-only.
  IF v_ctx_actor = 'user' THEN
    IF p_outcome = 'expired' OR p_actor_type <> 'user' OR v_ctx_user IS NULL OR p_actor_id IS DISTINCT FROM v_ctx_user THEN
      RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
    END IF;
  ELSIF v_ctx_actor = 'system' THEN
    IF p_actor_type <> 'system' OR p_actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Verify the proposal is actually settled in this org with matching terminal status (fail closed).
  SELECT p.status, p.decided_by
    INTO v_prop_status, v_prop_decided_by
    FROM ludy_kernel.proposal p
   WHERE p.org_id = v_org
     AND p.id = p_proposal_id;

  IF NOT FOUND THEN
    RETURN 0;
  END IF;

  IF (p_outcome = 'approved' AND v_prop_status NOT IN ('approved', 'executed'))
     OR (p_outcome = 'rejected' AND v_prop_status <> 'rejected')
     OR (p_outcome = 'expired' AND v_prop_status <> 'expired') THEN
    RETURN 0;
  END IF;

  IF v_ctx_actor = 'user' AND v_prop_decided_by IS DISTINCT FROM v_ctx_user THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  v_step_kind := CASE
    WHEN p_outcome = 'expired' OR p_actor_type = 'system' THEN 'completed'
    ELSE 'human_decision'
  END;
  v_step_actor_type := CASE WHEN p_outcome = 'expired' THEN 'system' ELSE p_actor_type END;
  v_step_actor_id := CASE WHEN v_step_actor_type = 'system' THEN NULL ELSE p_actor_id END;
  v_step_summary := CASE
    WHEN p_outcome = 'approved' AND p_actor_type = 'system' THEN 'Hệ thống hoặc tác tử AI đã duyệt đề xuất trong lượt chạy định kỳ'
    WHEN p_outcome = 'approved' THEN 'Đã duyệt đề xuất trong lượt chạy định kỳ'
    WHEN p_outcome = 'rejected' THEN 'Đã từ chối đề xuất trong lượt chạy định kỳ'
    ELSE 'Đề xuất trong lượt chạy định kỳ đã hết hạn'
  END;

  FOR v_rec IN
    SELECT DISTINCT rr.routine_id, rr.id AS run_id
      FROM ludy_kernel.vy_routine_run_proposal rrp
      JOIN ludy_kernel.vy_routine_run rr
        ON rr.org_id = rrp.org_id AND rr.id = rrp.routine_run_id
     WHERE rrp.org_id = v_org
       AND rrp.proposal_id = p_proposal_id
     ORDER BY rr.routine_id ASC, rr.id ASC
  LOOP
    -- Acquire canonical per-run vy_activity advisory lock BEFORE locking vy_routine and vy_routine_run
    -- so lock order matches appendVyActivityStep() -> z_vy_routine_mcp_guard() and serializes step_order allocation.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy.vy_activity:' || pg_catalog.lower(v_org::text) || ':routine_run:' || pg_catalog.lower(v_rec.run_id::text),
        0
      )
    );

    -- Lock parent vy_routine before child vy_routine_run to preserve global lock ordering.
    PERFORM 1
      FROM ludy_kernel.vy_routine r
     WHERE r.org_id = v_org
       AND r.id = v_rec.routine_id
       FOR UPDATE;

    SELECT rr.status, rr.created_at
      INTO v_run_status, v_run_created_at
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = v_org
       AND rr.id = v_rec.run_id
       FOR UPDATE;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.vy_activity_step s
       WHERE s.org_id = v_org
         AND s.subject_type = 'routine_run'
         AND s.subject_id = v_rec.run_id
         AND s.kind IN ('human_decision', 'completed')
         AND s.detail ->> 'proposal_id' = p_proposal_id::text
    ) THEN
      SELECT COALESCE(MAX(s.step_order), 0) + 1
        INTO v_next_order
        FROM ludy_kernel.vy_activity_step s
       WHERE s.org_id = v_org
         AND s.subject_type = 'routine_run'
         AND s.subject_id = v_rec.run_id;

      INSERT INTO ludy_kernel.vy_activity_step (
        org_id,
        subject_type,
        subject_id,
        step_order,
        kind,
        status,
        coworker_key,
        actor_type,
        actor_id,
        summary,
        detail
      )
      VALUES (
        v_org,
        'routine_run',
        v_rec.run_id,
        v_next_order,
        v_step_kind,
        'done',
        'gm',
        v_step_actor_type,
        v_step_actor_id,
        v_step_summary,
        pg_catalog.jsonb_build_object('proposal_id', p_proposal_id::text, 'outcome', p_outcome)
      );
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.vy_routine_run_proposal rrp
        JOIN ludy_kernel.proposal p
          ON p.org_id = rrp.org_id AND p.id = rrp.proposal_id
       WHERE rrp.org_id = v_org
         AND rrp.routine_run_id = v_rec.run_id
         AND p.status = 'pending'
    ) INTO v_has_pending;

    IF NOT v_has_pending AND v_run_status = 'waiting_approval' THEN
      UPDATE ludy_kernel.vy_routine_run
         SET status = 'completed',
             finished_at = COALESCE(finished_at, pg_catalog.now()),
             updated_at = pg_catalog.now()
       WHERE org_id = v_org
         AND id = v_rec.run_id;

      UPDATE ludy_kernel.vy_routine
         SET last_run_status = 'completed',
             updated_at = pg_catalog.now()
       WHERE org_id = v_org
         AND id = v_rec.routine_id
         AND last_run_status = 'waiting_approval'
         AND NOT EXISTS (
           SELECT 1
             FROM ludy_kernel.vy_routine_run r2
            WHERE r2.org_id = v_org
              AND r2.routine_id = v_rec.routine_id
              AND (r2.created_at, r2.id) > (v_run_created_at, v_rec.run_id)
         );

      v_completed := v_completed + 1;
    END IF;
  END LOOP;

  RETURN v_completed;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_run_settle_proposal(uuid, text, text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_run_settle_proposal(uuid, text, text, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.vy_routine_run_settle_proposal(uuid, text, text, uuid) TO ludy_app, ludy_worker;

-- ============================================================================
-- 5. Mode B MCP terminal guard update: count only STILL-PENDING linked proposals
-- ============================================================================
-- Restate ludy_kernel.vy_routine_mcp_guard() from 20270612160000_ludy_kernel_vy_routines.sql so if humans
-- already decided every linked proposal while a Mode B run was still running, the terminal 'completed' MCP
-- step transitions the run straight to 'completed' instead of stranding it in 'waiting_approval'.
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_mcp_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_grant_id uuid;
  v_routine_id uuid;
  v_routine record;
  v_run record;
  v_step_count integer;
  v_link_count integer;
  v_final_status text;
  v_has_pending_proposals boolean;
BEGIN
  IF NOT ludy_kernel.ctx_mcp_engage_write() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP IS DISTINCT FROM 'INSERT' THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_grant_id := ludy_kernel.ctx_agent_id();
  IF v_grant_id IS NULL THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF TG_TABLE_NAME = 'vy_activity_step' THEN
    IF NEW.subject_type IS DISTINCT FROM 'routine_run'
       OR NEW.subject_id IS NULL
       OR NEW.actor_type IS DISTINCT FROM 'agent'
       OR NEW.actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- Lock parent routine before child run to avoid AB-BA deadlocks with halt/archive/claim.
    SELECT rr.routine_id
      INTO v_routine_id
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.subject_id;

    IF v_routine_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF NEW.kind IN ('completed', 'failed') THEN
      SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
        INTO v_routine
        FROM ludy_kernel.vy_routine r
       WHERE r.org_id = NEW.org_id
         AND r.id = v_routine_id
       FOR UPDATE;
    ELSE
      SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
        INTO v_routine
        FROM ludy_kernel.vy_routine r
       WHERE r.org_id = NEW.org_id
         AND r.id = v_routine_id
       FOR SHARE;
    END IF;

    IF NOT FOUND
       OR v_routine.status NOT IN ('active', 'paused')
       OR v_routine.legal_entity_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.id, rr.routine_id, rr.owner_user_id, rr.execution_owner, rr.external_grant_id, rr.status, rr.private_read, rr.wake_deadline_at
      INTO v_run
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.subject_id
     FOR UPDATE;

    IF NOT FOUND
       OR v_run.execution_owner IS DISTINCT FROM 'external_mcp'
       OR v_run.external_grant_id IS NULL
       OR v_run.external_grant_id IS DISTINCT FROM v_grant_id
       OR v_run.status IS DISTINCT FROM 'running'
       OR v_run.private_read IS DISTINCT FROM false
       OR v_run.wake_deadline_at IS NULL
       OR v_run.wake_deadline_at <= pg_catalog.now()
       OR v_run.owner_user_id IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
           JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = NEW.org_id
            AND m.user_id = v_run.owner_user_id
            AND m.role IN ('owner', 'admin')
            AND u.disabled_at IS NULL
       )
       OR NOT ludy_kernel.member_has_permission(NEW.org_id, v_run.owner_user_id, 'vy.use') THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT pg_catalog.count(*)::integer
      INTO v_step_count
      FROM ludy_kernel.vy_activity_step s
     WHERE s.org_id = NEW.org_id
       AND s.subject_type = 'routine_run'
       AND s.subject_id = NEW.subject_id
       AND s.actor_type = 'agent';

    IF v_step_count >= 12 THEN
      RAISE EXCEPTION 'VY_ROUTINE_STEP_CAP' USING ERRCODE = '54000';
    END IF;

    -- Terminal MCP step finalizes the run atomically so reclaim_stale never re-runs a completed Mode B run.
    IF NEW.kind IN ('completed', 'failed') THEN
      SELECT EXISTS (
        SELECT 1
          FROM ludy_kernel.vy_routine_run_proposal rp
          JOIN ludy_kernel.proposal p
            ON p.org_id = rp.org_id
           AND p.id = rp.proposal_id
         WHERE rp.org_id = NEW.org_id
           AND rp.routine_run_id = NEW.subject_id
           AND p.status = 'pending'
      ) INTO v_has_pending_proposals;

      v_final_status := CASE
        WHEN NEW.kind = 'failed' THEN 'failed'
        WHEN v_has_pending_proposals THEN 'waiting_approval'
        ELSE 'completed'
      END;

      UPDATE ludy_kernel.vy_routine_run
         SET status = v_final_status,
             tainted = true,
             summary = NEW.summary,
             wake_deadline_at = NULL,
             finished_at = pg_catalog.now(),
             updated_at = pg_catalog.now()
       WHERE org_id = NEW.org_id
         AND id = NEW.subject_id;

      UPDATE ludy_kernel.vy_routine
         SET last_run_at = pg_catalog.now(),
             last_run_status = v_final_status,
             updated_at = pg_catalog.now()
       WHERE org_id = NEW.org_id
         AND id = v_run.routine_id;
    END IF;

    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'vy_routine_run_proposal' THEN
    IF NEW.routine_run_id IS NULL OR NEW.proposal_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.routine_id
      INTO v_routine_id
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.routine_run_id;

    IF v_routine_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
      INTO v_routine
      FROM ludy_kernel.vy_routine r
     WHERE r.org_id = NEW.org_id
       AND r.id = v_routine_id
     FOR SHARE;

    IF NOT FOUND
       OR v_routine.status NOT IN ('active', 'paused')
       OR v_routine.legal_entity_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.id, rr.routine_id, rr.owner_user_id, rr.execution_owner, rr.external_grant_id, rr.status, rr.private_read, rr.wake_deadline_at
      INTO v_run
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.routine_run_id
     FOR UPDATE;

    IF NOT FOUND
       OR v_run.execution_owner IS DISTINCT FROM 'external_mcp'
       OR v_run.external_grant_id IS NULL
       OR v_run.external_grant_id IS DISTINCT FROM v_grant_id
       OR v_run.status IS DISTINCT FROM 'running'
       OR v_run.private_read IS DISTINCT FROM false
       OR v_run.wake_deadline_at IS NULL
       OR v_run.wake_deadline_at <= pg_catalog.now()
       OR v_run.owner_user_id IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
           JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = NEW.org_id
            AND m.user_id = v_run.owner_user_id
            AND m.role IN ('owner', 'admin')
            AND u.disabled_at IS NULL
       )
       OR NOT ludy_kernel.member_has_permission(NEW.org_id, v_run.owner_user_id, 'vy.use') THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF NEW.step_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.vy_activity_step s
       WHERE s.org_id = NEW.org_id
         AND s.id = NEW.step_id
         AND s.subject_type = 'routine_run'
         AND s.subject_id = NEW.routine_run_id
    ) THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT pg_catalog.count(*)::integer
      INTO v_link_count
      FROM ludy_kernel.vy_routine_run_proposal rp
     WHERE rp.org_id = NEW.org_id
       AND rp.routine_run_id = NEW.routine_run_id;

    IF v_link_count >= COALESCE(v_routine.max_proposals_per_run, 15) THEN
      RAISE EXCEPTION 'VY_ROUTINE_PROPOSAL_CAP' USING ERRCODE = '54000';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal p
      WHERE p.org_id = NEW.org_id
        AND p.id = NEW.proposal_id
        AND p.requested_by_grant = v_grant_id
        AND p.status = 'pending'
    ) THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_mcp_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_mcp_guard() FROM %I', v_role);
  END LOOP;
END $$;
