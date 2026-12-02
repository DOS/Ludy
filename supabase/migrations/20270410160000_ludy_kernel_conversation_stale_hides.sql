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
  WITH hide_jobs AS (
    SELECT
      j.data->>'orgId' AS org_id_text,
      j.data->>'messageId' AS message_id_text,
      j.data->>'hideAttempt' AS hide_attempt_text,
      (j.state IN ('created', 'retry', 'active')) AS is_live,
      (
        j.state = 'failed'
        AND j.singleton_key LIKE ((j.data->>'orgId') || ':kernel-conversation-reply:hide:' || (j.data->>'messageId') || ':%')
        AND (j.group_id IS NULL OR j.group_id = (j.data->>'orgId') || ':kernel-conversation-reply:org')
        AND COALESCE(j.completed_on, j.created_on) < pg_catalog.now() - pg_catalog.make_interval(mins => 1)
      ) AS is_failed
    FROM ludy_jobs.job j
    WHERE v_jobs
      AND j.name = 'kernel-conversation-reply'
      AND j.state IN ('created', 'retry', 'active', 'failed')
      AND j.data->>'action' = 'hide'
  ),
  job_flags AS (
    SELECT
      hj.org_id_text,
      hj.message_id_text,
      BOOL_OR(hj.is_live AND hj.hide_attempt_text IS NULL) AS any_legacy_live,
      ARRAY_AGG(hj.hide_attempt_text) FILTER (WHERE hj.is_live AND hj.hide_attempt_text IS NOT NULL) AS live_attempts,
      ARRAY_AGG(hj.hide_attempt_text) FILTER (WHERE hj.is_failed AND hj.hide_attempt_text IS NOT NULL) AS failed_attempts
    FROM hide_jobs hj
    GROUP BY hj.org_id_text, hj.message_id_text
  )
  SELECT
    m.org_id,
    m.id,
    m.hide_attempt,
    COALESCE(m.hide_attempt::text = ANY(jf.failed_attempts), false) AS dead_lettered
  FROM ludy_kernel.conversation_message m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
  LEFT JOIN job_flags jf
    ON jf.org_id_text = m.org_id::text
   AND jf.message_id_text = m.id::text
  WHERE m.hide_request IS NOT NULL
    AND NOT COALESCE(jf.any_legacy_live, false)
    AND NOT COALESCE(m.hide_attempt::text = ANY(jf.live_attempts), false)
    AND (
      EXISTS (
        SELECT 1
        FROM ludy_kernel.external_call c
        WHERE c.org_id = m.org_id
          AND c.key = 'conversation.hide:' || m.id::text || ':' || m.hide_attempt::text
          AND c.state IN ('started', 'ambiguous')
          AND c.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 10)
      )
      OR COALESCE(m.hide_attempt::text = ANY(jf.failed_attempts), false)
    )
  ORDER BY m.org_id, m.id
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
