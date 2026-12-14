-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up to #8201 / #8366 (#8428): GHN shipment stale-settlement twin and ZNS unknown-send wake index.
-- 1. Add nullable queued_at and claimed_at timestamptz columns to ludy_crm.sales_order_shipment:
--    - queued_at records when a quoted shipment entered the 'queued' state for GHN creation.
--    - claimed_at is stamped atomically right before the worker starts the outbound GHN HTTP call, so staleness of
--      'queued' rows is measured from claim time (never starving unclaimed rows across a worker outage).
-- 2. Partial indexes on ludy_crm.sales_order_shipment for stale 'queued' (claimed_at) and stale 'quoting' (created_at),
--    plus a partial index on ludy_crm.booking_zns_send for recent 'unknown' sends powering crm.wake.zns_unknown.
-- 3. Worker-only definer ludy_crm.shipment_stale_orgs(timestamptz, uuid, integer) filtering active CRM-enabled orgs
--    (ludy_kernel.org_app_on(s.org_id, 'crm')) with stale claimed 'queued' or stale 'quoting' GHN shipments.
-- 4. pg-boss queue crm-order-shipment-stale for the half-hourly stale-settlement sweep (egress: 'none').
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.sales_order_shipment
  ADD COLUMN IF NOT EXISTS queued_at timestamptz,
  ADD COLUMN IF NOT EXISTS claimed_at timestamptz;

CREATE INDEX IF NOT EXISTS sales_order_shipment_stale_queued_idx
  ON ludy_crm.sales_order_shipment (claimed_at)
  WHERE status = 'queued' AND claimed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS sales_order_shipment_stale_quoting_idx
  ON ludy_crm.sales_order_shipment (created_at)
  WHERE status = 'quoting';

CREATE INDEX IF NOT EXISTS booking_zns_send_unknown_settled_idx
  ON ludy_crm.booking_zns_send (org_id, settled_at DESC, id)
  WHERE status = 'unknown' AND settled_at IS NOT NULL;

-- Default batch size (200) matches SHIPMENT_STALE_ORGS_BATCH in modules/crm/src/shipping.ts.
CREATE OR REPLACE FUNCTION ludy_crm.shipment_stale_orgs(p_before timestamptz, p_after uuid DEFAULT NULL, p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT s.org_id
  FROM ludy_crm.sales_order_shipment s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE (
    (s.status = 'queued' AND s.claimed_at IS NOT NULL AND s.claimed_at < p_before)
    OR (s.status = 'quoting' AND s.created_at < p_before AND COALESCE(s.claimed_at, s.created_at) < p_before)
  )
    AND (p_after IS NULL OR s.org_id > p_after)
    AND ludy_kernel.org_app_on(s.org_id, 'crm')
  ORDER BY s.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_stale_orgs(timestamptz, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_stale_orgs(timestamptz, uuid, integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('crm-order-shipment-stale', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
