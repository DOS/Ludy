-- SPDX-License-Identifier: AGPL-3.0-only
-- TikTok Shop buyer chat in Hộp thư (#8186, plan docs/plan/conversations-channels.md section 4.6):
--   1. Adds nullable `marketplace_order_no` (read-only platform order reference, 1..64 chars, no cross-schema FK)
--      to `ludy_kernel.conversation` so buyer chat threads can reference the TikTok Shop order they concern
--      without duplicating or exposing buyer PII.
--   2. Updates `ludy_kernel.conversation_purge_due(integer)` to also select active orgs holding any `tiktok_shop`
--      thread whose last activity (`COALESCE(last_message_at, opened_at)`) is older than 90 days OR any individual
--      `tiktok_shop` message with `sent_at` older than 90 days inside a still-active thread, enforcing the
--      platform's 90-day buyer-data ceiling regardless of the org's inbox retention default (24 months or NULL).
--      Signature, SECURITY DEFINER, search_path, worker-only and orgless guards, and REVOKE/GRANT matrix are
--      preserved verbatim from 20270513030000_ludy_kernel_conversation_purge_exemption.sql.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS marketplace_order_no text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_kernel'
      AND r.relname = 'conversation'
      AND c.conname = 'conversation_marketplace_order_no_ck'
  ) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_marketplace_order_no_ck
      CHECK (marketplace_order_no IS NULL OR (pg_catalog.char_length(marketplace_order_no) BETWEEN 1 AND 64 AND marketplace_order_no ~ '^[A-Za-z0-9._-]+$'));
  END IF;
END $$;

GRANT UPDATE (marketplace_order_no) ON ludy_kernel.conversation TO ludy_tenant;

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
    -- Standard inbox threads: only resolved threads past org retention_months (default 24; NULL keeps everything) are due (#6019).
    SELECT c.org_id, pg_catalog.min(COALESCE(c.last_message_at, c.opened_at)) AS oldest
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
    WHERE c.status = 'resolved'
      AND COALESCE(c.last_message_at, c.opened_at) < pg_catalog.now() - pg_catalog.make_interval(months => CASE WHEN s.id IS NULL THEN 24 ELSE s.retention_months::integer END)
    GROUP BY c.org_id
    UNION ALL
    -- TikTok Shop buyer chat threads (#8186): 90-day buyer-data ceiling applies regardless of org retention_months or thread status.
    SELECT c.org_id, pg_catalog.min(COALESCE(c.last_message_at, c.opened_at)) AS oldest
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    JOIN ludy_kernel.channel_connection cc ON cc.org_id = c.org_id AND cc.id = c.channel_connection_id
    WHERE cc.provider = 'tiktok_shop'
      AND COALESCE(c.last_message_at, c.opened_at) < pg_catalog.now() - interval '90 days'
    GROUP BY c.org_id
    UNION ALL
    -- Individual messages older than 90 days inside a still-active TikTok Shop thread (#8186): keeps active threads under the 90-day buyer-data cap.
    SELECT m.org_id, pg_catalog.min(m.sent_at) AS oldest
    FROM ludy_kernel.conversation_message m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.channel_connection cc ON cc.org_id = m.org_id AND cc.id = m.channel_connection_id
    WHERE cc.provider = 'tiktok_shop'
      AND m.sent_at < pg_catalog.now() - interval '90 days'
    GROUP BY m.org_id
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
