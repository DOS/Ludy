-- SPDX-License-Identifier: AGPL-3.0-only
-- Index and worker-only query for stale conversation comment hide requests (#2331 item 6) whose job retries ran out or
-- whose worker died after hide_begin, excluding messages that still have a queued, retrying, or active pg-boss job.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS conversation_message_hide_request_idx
  ON ludy_kernel.conversation_message (org_id, id)
  WHERE hide_request IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stale_hides(p_limit integer)
RETURNS TABLE (org_id uuid, message_id uuid, hide_attempt integer, dead_lettered boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000);
  v_jobs boolean := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.hide_request IS NOT NULL) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT m.org_id, m.id, m.hide_attempt
    FROM ludy_kernel.conversation_message m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    WHERE m.hide_request IS NOT NULL
    ORDER BY m.org_id, m.id
    LIMIT v_limit * 10
  )
  SELECT
    cnd.org_id,
    cnd.id,
    cnd.hide_attempt,
    COALESCE(jf.has_failed, false) AS dead_lettered
  FROM candidates cnd
  LEFT JOIN LATERAL (
    SELECT
      BOOL_OR(
        j.state IN ('created', 'retry', 'active')
        AND (j.data->>'hideAttempt' IS NULL OR j.data->>'hideAttempt' = cnd.hide_attempt::text)
      ) AS has_live,
      BOOL_OR(
        j.state = 'failed'
        AND j.data->>'hideAttempt' = cnd.hide_attempt::text
        AND COALESCE(j.completed_on, j.created_on) < pg_catalog.now() - pg_catalog.make_interval(mins => 1)
      ) AS has_failed
    FROM ludy_jobs.job j
    WHERE v_jobs
      AND j.name = 'kernel-conversation-reply'
      AND j.state IN ('created', 'retry', 'active', 'failed')
      AND j.singleton_key LIKE (cnd.org_id::text || ':kernel-conversation-reply:hide:' || cnd.id::text || ':%')
      AND (j.group_id IS NULL OR j.group_id = cnd.org_id::text || ':kernel-conversation-reply:org')
      AND j.data->>'orgId' = cnd.org_id::text
      AND j.data->>'action' = 'hide'
      AND j.data->>'messageId' = cnd.id::text
  ) jf ON true
  WHERE NOT COALESCE(jf.has_live, false)
    AND (
      EXISTS (
        SELECT 1
        FROM ludy_kernel.external_call c
        WHERE c.org_id = cnd.org_id
          AND c.key = 'conversation.hide:' || cnd.id::text || ':' || cnd.hide_attempt::text
          AND c.state IN ('started', 'ambiguous')
          AND c.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 10)
      )
      OR COALESCE(jf.has_failed, false)
    )
  ORDER BY cnd.org_id, cnd.id
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_stale_hides(integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_stale_hides(integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_stale_hides(integer) TO ludy_worker;
