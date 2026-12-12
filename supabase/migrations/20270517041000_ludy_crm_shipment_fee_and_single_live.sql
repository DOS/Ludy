-- SPDX-License-Identifier: AGPL-3.0-only
-- GHN shipment fee integrity, single live shipment per order, and S6 recipient PII redaction (#8195, Engage security audit S3, S4, S6):
-- 1. Add quoted_at (server timestamp of GHN quote freshness) and pii_redacted_at (S6 redaction timestamp) to ludy_crm.sales_order_shipment.
-- 2. Allow recipient_name/phone/address to be NULL strictly when pii_redacted_at IS NOT NULL on non-fulfillment rows (quoted, failed, cancelled),
--    while keeping NOT NULL enforcement on all unredacted and created/live fulfillment rows via CHECK.
-- 3. Partial unique index sales_order_shipment_one_live_uq enforcing at most one live shipment per (org_id, order_id),
--    forward-compatible with #8176 tracking statuses (picking, in_transit, delivering, delivery_failed, returning).
-- 4. Partial indexes and ludy_worker-only definers for sweeping pending 'quoting' rows and S6 recipient PII redaction.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.sales_order_shipment
  ADD COLUMN IF NOT EXISTS quoted_at timestamptz,
  ADD COLUMN IF NOT EXISTS pii_redacted_at timestamptz;

ALTER TABLE ludy_crm.sales_order_shipment
  ALTER COLUMN recipient_name DROP NOT NULL,
  ALTER COLUMN recipient_phone DROP NOT NULL,
  ALTER COLUMN recipient_address DROP NOT NULL;

ALTER TABLE ludy_crm.sales_order_shipment
  DROP CONSTRAINT IF EXISTS sales_order_shipment_recipient_redaction_ck;

ALTER TABLE ludy_crm.sales_order_shipment
  ADD CONSTRAINT sales_order_shipment_recipient_redaction_ck CHECK (
    (pii_redacted_at IS NULL AND recipient_name IS NOT NULL AND recipient_phone IS NOT NULL AND recipient_address IS NOT NULL)
    OR (pii_redacted_at IS NOT NULL AND status IN ('quoted', 'failed', 'cancelled') AND recipient_name IS NULL AND recipient_phone IS NULL AND recipient_address IS NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS sales_order_shipment_one_live_uq
  ON ludy_crm.sales_order_shipment (org_id, order_id)
  WHERE status NOT IN ('quoting', 'quoted', 'delivered', 'returned', 'cancelled', 'failed', 'lost');

CREATE INDEX IF NOT EXISTS sales_order_shipment_quoting_idx
  ON ludy_crm.sales_order_shipment (created_at, org_id, id)
  WHERE status = 'quoting';

CREATE INDEX IF NOT EXISTS sales_order_shipment_pii_redact_due_idx
  ON ludy_crm.sales_order_shipment (org_id, created_at)
  WHERE pii_redacted_at IS NULL AND status IN ('quoting', 'quoted', 'failed', 'cancelled');

-- Worker-only definer listing pending 'quoting' shipments for active CRM orgs so relay can enqueue GHN fee quotes
-- created by crm.mcp.order_shipment_quote (R1 internal) without granting mcp_engage_write access to ludy_kernel.outbox_event.
CREATE OR REPLACE FUNCTION ludy_crm.shipment_quote_pending_list(p_limit integer DEFAULT 50)
RETURNS TABLE(org_id uuid, shipment_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.org_id, s.id
  FROM ludy_crm.sales_order_shipment s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE s.status = 'quoting'
    AND ludy_kernel.org_app_on(s.org_id, 'crm')
  ORDER BY s.created_at ASC, s.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 100);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_quote_pending_list(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_quote_pending_list(integer) TO ludy_worker;

-- Worker-only definer listing active orgs with unredacted recipient PII on failed, cancelled, abandoned quoted, or stuck quoting shipments (S6 keeping duty; runs even when CRM is off).
CREATE OR REPLACE FUNCTION ludy_crm.shipment_pii_redact_orgs(p_quote_before timestamptz, p_limit integer DEFAULT 500)
RETURNS TABLE(org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT s.org_id
  FROM ludy_crm.sales_order_shipment s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE s.pii_redacted_at IS NULL
    AND (
      s.status IN ('failed', 'cancelled')
      OR (s.status = 'quoted' AND COALESCE(s.quoted_at, s.created_at) < p_quote_before)
      OR (s.status = 'quoting' AND s.created_at < p_quote_before)
    )
  ORDER BY s.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.shipment_pii_redact_orgs(timestamptz, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.shipment_pii_redact_orgs(timestamptz, integer) TO ludy_worker;
