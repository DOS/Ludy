-- SPDX-License-Identifier: AGPL-3.0-only
-- Index and worker-only query for stale conversation comment hide requests (#2331 item 6) whose job retries ran out or
-- whose worker died after hide_begin, so the worker sweep settles hide_request instead of leaving it pending forever.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS conversation_message_hide_request_idx
  ON ludy_kernel.conversation_message (org_id, id)
  WHERE hide_request IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_stale_hides(p_limit integer)
RETURNS TABLE (org_id uuid, message_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT m.org_id, m.id
  FROM ludy_kernel.conversation_message m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
  WHERE m.hide_request IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.external_call c
      WHERE c.org_id = m.org_id
        AND c.key = 'conversation.hide:' || m.id::text || ':' || m.hide_attempt::text
        AND c.state IN ('started', 'ambiguous')
        AND c.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 10)
    )
  ORDER BY m.org_id, m.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
$$;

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
