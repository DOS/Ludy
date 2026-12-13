-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up to #8354 (#8366):
-- 1. Add nullable claimed_at timestamptz to ludy_crm.booking_zns_send, stamped right before the worker starts the outbound
--    Zalo ZNS HTTP call, so staleness is measured from claim time rather than queue time (created_at). Unclaimed queued
--    rows waiting through a worker outage are never settled as unknown by the sweep.
-- 2. Replace the stale-queued partial index with booking_zns_send_stale_claimed_idx on (claimed_at) WHERE status = 'queued'
--    AND claimed_at IS NOT NULL.
-- 3. Restate worker-only definer ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer) to measure staleness from
--    claimed_at and skip orgs whose CRM app is off (ludy_kernel.org_app_on(s.org_id, 'crm')).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking_zns_send
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

DROP INDEX IF EXISTS ludy_crm.booking_zns_send_stale_queued_idx;

CREATE INDEX IF NOT EXISTS booking_zns_send_stale_claimed_idx
  ON ludy_crm.booking_zns_send (claimed_at)
  WHERE status = 'queued' AND claimed_at IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_crm.zns_stale_queued_orgs(p_before timestamptz, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT s.org_id
  FROM ludy_crm.booking_zns_send s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE s.status = 'queued'
    AND s.claimed_at IS NOT NULL
    AND s.claimed_at < p_before
    AND (p_after IS NULL OR s.org_id > p_after)
    AND ludy_kernel.org_app_on(s.org_id, 'crm')
  ORDER BY s.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer) TO ludy_worker;
