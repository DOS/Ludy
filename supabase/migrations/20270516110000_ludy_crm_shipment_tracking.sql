-- SPDX-License-Identifier: AGPL-3.0-only
-- GHN shipment tracking status progression, history, COD collected, and bounded worker polling (#8176, owner decision 2026-12-12):
-- 1. Widens ludy_crm.sales_order_shipment.status to the closed tracking enum (picking, in_transit, delivering, delivery_failed,
--    delivered, returning, returned, cancelled, lost) alongside creation lifecycle states.
-- 2. Adds status_at, status_history jsonb (append-only array of status instants), cod_collected_vnd numeric(18, 2),
--    last_polled_at, next_poll_after, and poll_backoff_count for bounded 429 backoff.
-- 3. Adds worker-only definer ludy_crm.shipment_track_orgs(uuid, integer) to list active orgs with open due GHN shipments.
-- 4. Creates pg-boss queue crm-order-shipment-track for the 2-hourly 07:00-21:00 Vietnam time tracking sweep.
-- Zero stock moves and zero COD accounting postings (ADR-0050 point 4, #61). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.sales_order_shipment
  DROP CONSTRAINT IF EXISTS sales_order_shipment_status_check;

ALTER TABLE ludy_crm.sales_order_shipment
  ADD CONSTRAINT sales_order_shipment_status_check
  CHECK (status IN (
    'quoting', 'quoted', 'queued', 'created',
    'picking', 'in_transit', 'delivering', 'delivery_failed', 'delivered', 'returning', 'returned', 'cancelled', 'lost',
    'failed', 'unknown'
  ));

ALTER TABLE ludy_crm.sales_order_shipment
  ADD COLUMN IF NOT EXISTS status_at timestamptz,
  ADD COLUMN IF NOT EXISTS status_history jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS cod_collected_vnd numeric(18, 2),
  ADD COLUMN IF NOT EXISTS last_polled_at timestamptz,
  ADD COLUMN IF NOT EXISTS next_poll_after timestamptz,
  ADD COLUMN IF NOT EXISTS poll_backoff_count integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_status_history_array_ck
    CHECK (pg_catalog.jsonb_typeof(status_history) = 'array');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_cod_collected_nonneg_ck
    CHECK (cod_collected_vnd IS NULL OR cod_collected_vnd >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_crm.sales_order_shipment
    ADD CONSTRAINT sales_order_shipment_poll_backoff_nonneg_ck
    CHECK (poll_backoff_count >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS sales_order_shipment_poll_idx
  ON ludy_crm.sales_order_shipment (org_id, next_poll_after NULLS FIRST, last_polled_at NULLS FIRST)
  WHERE status IN ('created', 'picking', 'in_transit', 'delivering', 'delivery_failed', 'returning')
    AND tracking_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS sales_order_shipment_status_at_idx
  ON ludy_crm.sales_order_shipment (org_id, status, status_at DESC)
  WHERE status IN ('picking', 'in_transit', 'delivering', 'delivery_failed', 'delivered', 'returning', 'returned', 'cancelled', 'lost');

CREATE OR REPLACE FUNCTION ludy_crm.shipment_track_orgs(p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id
  FROM ludy_crm.shipping_carrier_config c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  WHERE c.carrier = 'ghn'
    AND c.enabled
    AND (p_after IS NULL OR c.org_id > p_after)
    AND EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_shipment s
      JOIN ludy_crm.sales_order o ON o.org_id = s.org_id AND o.id = s.order_id
      WHERE s.org_id = c.org_id
        AND s.carrier = 'ghn'
        AND s.tracking_code IS NOT NULL
        AND s.status IN ('created', 'picking', 'in_transit', 'delivering', 'delivery_failed', 'returning')
        AND (s.next_poll_after IS NULL OR s.next_poll_after <= pg_catalog.now())
        AND o.status = 'confirmed'
    )
  ORDER BY c.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_track_orgs(uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_track_orgs(uuid, integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('crm-order-shipment-track', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
