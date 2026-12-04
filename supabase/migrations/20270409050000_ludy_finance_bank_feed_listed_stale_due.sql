-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #5364 item 5a / #2086): keyset-paged lookup of revoked or expired bank-feed connections of
-- active orgs (with finance enabled) that still hold residual rows in ludy_finance.bank_feed_listed_account, for the
-- worker's stale-listing sweep; the worker login's alone.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.bank_feed_listed_stale_due(p_after_org uuid, p_after_id uuid, p_limit int)
RETURNS TABLE (org_id uuid, connection_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.org_id, c.id
  FROM ludy_kernel.channel_connection c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  WHERE c.status IN ('revoked', 'expired')
    AND c.provider LIKE 'bank\_%' ESCAPE '\'
    AND NOT ('finance' = ANY (COALESCE(t.apps_off, '{}'::text[])))
    AND EXISTS (
      SELECT 1
      FROM ludy_finance.bank_feed_listed_account l
      WHERE l.org_id = c.org_id
        AND l.channel_connection_id = c.id
    )
    AND (p_after_org IS NULL OR (c.org_id, c.id) > (p_after_org, p_after_id))
  ORDER BY c.org_id, c.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
$$;

REVOKE ALL ON FUNCTION ludy_finance.bank_feed_listed_stale_due(uuid, uuid, int) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.bank_feed_listed_stale_due(uuid, uuid, int) TO ludy_worker;
