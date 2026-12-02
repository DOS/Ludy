-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversation retention guards (#2355, nits of the security review of #2338):
--   1. ludy_kernel.conversation_purge_due and ludy_kernel.conversation_deletion_claim refuse a call made inside any
--      sealed context or any transaction that has entered a context (NOT_ORGLESS, 42501: checks ctx_verified(),
--      legacy ludy.org_id / ludy.user_id, and the active context_reentry_guard() advisory lock 1280656473 in pg_locks),
--      and both check SESSION_USER membership in ludy_worker (CONVERSATION_WORKER_ONLY, 42501), instead of relying on
--      the worker-only grant alone. Bodies are restated from their latest definitions
--      (20270315000000_crove_kernel_conversation_purge_due_orphans.sql and 20261118180000_crove_kernel_conversation_retention.sql,
--      with ludy_* schema and role names); conversation_deletion_claim becomes plpgsql for the checks, with the same query and result.
--   2. BEFORE UPDATE OF erased_at and BEFORE INSERT (when erased_at IS NOT NULL) triggers on ludy_kernel.conversation_identity:
--      a change of the tombstone made in a sealed context (or a transaction holding a context lock / legacy GUC) is allowed
--      only for the system actor of the row's org (the retention purge clears old tombstones) and for an active
--      (user_account.disabled_at IS NULL) owner or admin of the row's org (the erase command), whatever the column grant to
--      ludy_tenant says. On UPDATE, both OLD.org_id and NEW.org_id must match the sealed context's org. A genuine
--      unsealed maintenance session (no context, no legacy GUC, no context advisory lock) is not restricted, as the other
--      write guards do.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_purge_due(p_limit integer)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_pid int := pg_catalog.pg_backend_pid();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  -- The retention relay runs outside any org context; refuse any sealed context, legacy org/user GUC, or active context lock (#2355).
  IF ludy_kernel.ctx_verified() IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.classid = 1280656473::oid
         AND l.objid = v_pid::oid
         AND l.objsubid = 2
         AND l.pid = v_pid
         AND l.granted
     ) THEN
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

-- The worker's claim of open Meta deletion requests (as defined in 20261118180000, with worker and org-context checks).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_claim(p_limit integer)
RETURNS TABLE (code text, org_id uuid, connection_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_pid int := pg_catalog.pg_backend_pid();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_verified() IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.classid = 1280656473::oid
         AND l.objid = v_pid::oid
         AND l.objsubid = 2
         AND l.pid = v_pid
         AND l.granted
     ) THEN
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

REVOKE ALL ON FUNCTION ludy_kernel.conversation_purge_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_deletion_claim(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_purge_due(integer) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_deletion_claim(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_purge_due(integer) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_deletion_claim(integer) TO ludy_worker;

-- The tombstone of an erased customer changes only by the system actor or an active owner or admin of the row's org.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_identity_erased_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_pid int := pg_catalog.pg_backend_pid();
  v_actor text;
  v_org uuid;
  v_user uuid;
BEGIN
  -- Genuine unsealed maintenance sessions (no sealed context, no legacy org/user GUC, no context advisory lock) are not restricted;
  -- a transaction that entered a context and cleared its GUCs still holds the advisory lock and is refused.
  IF v_ctx IS NULL THEN
    IF nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
       OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
       OR EXISTS (
         SELECT 1 FROM pg_catalog.pg_locks l
         WHERE l.locktype = 'advisory'
           AND l.classid = 1280656473::oid
           AND l.objid = v_pid::oid
           AND l.objsubid = 2
           AND l.pid = v_pid
           AND l.granted
       ) THEN
      RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  v_actor := v_ctx ->> 'actor';
  v_org := (v_ctx ->> 'org')::uuid;
  IF v_org IS NULL OR NEW.org_id IS DISTINCT FROM v_org OR (TG_OP = 'UPDATE' AND OLD.org_id IS DISTINCT FROM v_org) THEN
    RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'system' THEN
    RETURN NEW;
  END IF;
  IF v_actor = 'user' THEN
    v_user := (v_ctx ->> 'user')::uuid;
    IF EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin') AND u.disabled_at IS NULL
    ) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'CONVERSATION_ERASE_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_identity_erased_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS conversation_identity_erased_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_erased_guard
  BEFORE UPDATE OF erased_at ON ludy_kernel.conversation_identity
  FOR EACH ROW WHEN (OLD.erased_at IS DISTINCT FROM NEW.erased_at)
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_erased_guard;

DROP TRIGGER IF EXISTS conversation_identity_erased_insert_guard ON ludy_kernel.conversation_identity;
CREATE TRIGGER conversation_identity_erased_insert_guard
  BEFORE INSERT ON ludy_kernel.conversation_identity
  FOR EACH ROW WHEN (NEW.erased_at IS NOT NULL)
  EXECUTE FUNCTION ludy_kernel.conversation_identity_erased_guard();
ALTER TABLE ludy_kernel.conversation_identity ENABLE ALWAYS TRIGGER conversation_identity_erased_insert_guard;
