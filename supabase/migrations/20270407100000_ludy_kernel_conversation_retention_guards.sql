-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversation retention guards (#2355, nits of the security review of #2338; Refs #5553):
--   1. ludy_kernel.conversation_purge_due and ludy_kernel.conversation_deletion_claim refuse a call made inside an org context (NOT_ORGLESS, 42501),
--      as the other orgless definers do, instead of relying on the worker-only grant alone. Bodies are restated from their only earlier definitions
--      (20270315000000_crove_kernel_conversation_purge_due_orphans.sql and 20261118180000_crove_kernel_conversation_retention.sql, as the schema
--      rename restated them); the deletion claim becomes plpgsql for the check, with the same query and result.
--   2. A BEFORE UPDATE trigger on ludy_kernel.conversation_identity.erased_at: a change of the tombstone made in an org context is allowed only for the
--      system actor (the retention purge clears old tombstones) and for an owner or admin of the org (the erase command), whatever the column grant to
--      ludy_tenant says. A session with no context (migrations, the operator) is not restricted, as the other write guards do.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_purge_due(p_limit integer)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  -- The retention relay runs with no org context; a call inside one is refused even from the worker login (#2355).
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NOT_ORGLESS' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT d.org_id FROM (
    SELECT c.org_id, pg_catalog.min(COALESCE(c.last_message_at, c.opened_at)) AS oldest
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
    WHERE COALESCE(c.last_message_at, c.opened_at) < pg_catalog.now() - pg_catalog.make_interval(months => CASE WHEN s.id IS NULL THEN 24 ELSE s.retention_months::integer END)
    GROUP BY c.org_id
    UNION ALL
    -- An org with an erase tombstone older than 30 days, whatever its retention.
    SELECT i.org_id, pg_catalog.min(i.erased_at)
    FROM ludy_kernel.conversation_identity i
    JOIN ludy_kernel.tenant t ON t.org_id = i.org_id AND t.status = 'active'
    WHERE i.erased_at < pg_catalog.now() - interval '30 days'
    GROUP BY i.org_id
    UNION ALL
    -- An org with an identity that nothing names any more (no thread, no message author), untouched for a day, whatever its retention (#4381). It sorts after the orgs that are overdue.
    SELECT t.org_id, pg_catalog.now()
    FROM ludy_kernel.tenant t
    WHERE t.status = 'active'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.conversation_identity i
        WHERE i.org_id = t.org_id AND i.erased_at IS NULL AND i.updated_at < pg_catalog.now() - interval '1 day'
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = i.org_id AND c.identity_id = i.id)
          AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = i.org_id AND m.author_identity_id = i.id))
  ) d
  GROUP BY d.org_id
  ORDER BY pg_catalog.min(d.oldest), d.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_purge_due(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_purge_due(integer) TO ludy_worker;

-- The worker's claim of open Meta deletion requests (as defined in 20261118180000, with the org-context refusal).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_claim(p_limit integer)
RETURNS TABLE (code text, org_id uuid, connection_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL OR ludy_kernel.ctx_user_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NOT_ORGLESS' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT q.code, q.user_hash FROM ludy_kernel.conversation_deletion_request q
    WHERE q.completed_at IS NULL AND q.next_attempt_at <= pg_catalog.now()
    ORDER BY q.next_attempt_at, q.requested_at, q.code LIMIT LEAST(GREATEST(p_limit, 1), 1000)
  )
  SELECT d.code, c.org_id, c.id
  FROM due d
  JOIN ludy_kernel.channel_connection c ON c.granted_by_hash = d.user_hash
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding')
  UNION ALL
  SELECT d.code, NULL::uuid, NULL::uuid FROM due d
  WHERE NOT EXISTS (SELECT 1 FROM ludy_kernel.channel_connection c JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status IN ('active', 'offboarding') WHERE c.granted_by_hash = d.user_hash);
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_deletion_claim(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_deletion_claim(integer) TO ludy_worker;

-- The tombstone of an erased customer changes only by a system actor or an owner or admin of the org.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_erased_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  -- No sealed context at all (a migration, the operator) is not restricted, as the other write guards; a context without an actor is not that case.
  IF ludy_kernel.ctx_verified() IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;
  IF v_actor = 'user' AND EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = NEW.org_id AND NEW.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin')
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS conversation_identity_erased_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_erased_guard
  BEFORE UPDATE OF erased_at ON ludy_kernel.conversation_identity
  FOR EACH ROW WHEN (OLD.erased_at IS DISTINCT FROM NEW.erased_at)
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
