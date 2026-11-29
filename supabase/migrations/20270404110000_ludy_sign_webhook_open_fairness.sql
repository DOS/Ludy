-- SPDX-License-Identifier: AGPL-3.0-only
-- Exclude non-enterable orgs (only active and offboarding match enter_system_context) and check
-- NOT ('sign' = ANY (t.apps_off)) directly on ludy_kernel.tenant in ludy_sign.webhook_open (#4588).
-- Orgs with sign switched off no longer pin the LIMIT 200 sweep with < 8h queued rows, while >= 8h stale
-- rows of active/offboarding orgs still drain as 'expire' via sign.hook.record (runsWhenOff).

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_sign.webhook_open(p_limit integer)
RETURNS TABLE (org_id uuid, id uuid, kind text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH now_ts AS MATERIALIZED (
    SELECT pg_catalog.clock_timestamp() AS ts
  )
  SELECT d.org_id, d.id,
         CASE WHEN d.created_at <= now_ts.ts - interval '8 hours' THEN 'expire' ELSE 'send' END
  FROM now_ts
  CROSS JOIN ludy_sign.webhook_delivery d
  JOIN ludy_kernel.tenant t
    ON t.org_id = d.org_id
   AND t.status IN ('active', 'offboarding')
  LEFT JOIN ludy_sign.envelope e
    ON e.org_id = d.org_id AND e.id = d.envelope_id
  WHERE d.status = 'queued'
    AND (
      d.created_at <= now_ts.ts - interval '8 hours'
      OR (
        NOT ('sign' = ANY (t.apps_off))
        AND (
          d.handed_at IS NULL
          OR (d.attempts = 0 AND d.handed_at <= now_ts.ts - interval '3 minutes')
        )
      )
    )
    AND (
      d.created_at <= now_ts.ts - interval '8 hours'
      OR e.id IS NULL
      OR e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    )
  ORDER BY d.created_at, d.id
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500))
$$;

REVOKE ALL ON FUNCTION
  ludy_sign.webhook_open(integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_sign.webhook_open(integer) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.webhook_open(integer)
TO ludy_worker;
