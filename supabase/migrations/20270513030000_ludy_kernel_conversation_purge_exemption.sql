-- SPDX-License-Identifier: AGPL-3.0-only
-- Open-case exemption for conversation retention purge (#6019):
--   ludy_kernel.conversation_purge_due now lists an org for aged-thread retention purge only when it holds a
--   resolved conversation (status = 'resolved') past its retention_months (default 24; NULL keeps everything).
--   Open/unresolved conversations (status IN ('new', 'pending')) are exempt from age-based retention purge with
--   zero setup. Erase tombstones (> 30 days) and orphan identities (> 1 day) are unchanged.
--   Signature, SECURITY DEFINER, search_path, worker-only and orgless guards, and REVOKE/GRANT matrix are
--   preserved verbatim from 20270411080000_ludy_kernel_conversation_retention_guards.sql.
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
    -- Only resolved threads past retention are due; open/unresolved threads ('new', 'pending') stay exempt (#6019).
    SELECT c.org_id, pg_catalog.min(COALESCE(c.last_message_at, c.opened_at)) AS oldest
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
    WHERE c.status = 'resolved'
      AND COALESCE(c.last_message_at, c.opened_at) < pg_catalog.now() - pg_catalog.make_interval(months => CASE WHEN s.id IS NULL THEN 24 ELSE s.retention_months::integer END)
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

REVOKE ALL ON FUNCTION ludy_kernel.conversation_purge_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_purge_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_purge_due(integer) TO ludy_worker;
