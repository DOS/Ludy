-- SPDX-License-Identifier: AGPL-3.0-only
-- Harden Tingee supplier disbursement in-flight polling fairness, voucher-proposal retry, webhook retry isolation, worker-scoped subject key opening, and last_polled_at rotation (Refs #13071, #12946).
-- Idempotent forward migration; preserves earlier function return signatures so re-applying 20270609100000 stays 100% idempotent.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Track last_polled_at on disbursement_batch_item for fair polling rotation
--    (updated via Runtime.execute('finance.disbursement.touch_polled'))
-- ============================================================================
ALTER TABLE ludy_finance.disbursement_batch_item
  ADD COLUMN IF NOT EXISTS last_polled_at timestamptz;

CREATE INDEX IF NOT EXISTS disbursement_batch_item_in_flight_poll_idx
  ON ludy_finance.disbursement_batch_item (org_id, COALESCE(last_polled_at, updated_at) ASC)
  WHERE (status IN ('submitted', 'ambiguous') AND provider_code IS DISTINCT FROM 'AMOUNT_MISMATCH')
     OR (status = 'succeeded' AND voucher_proposal_id IS NULL AND provider_code IS DISTINCT FROM 'MANUAL_RECONCILE_REQUIRED');

-- ============================================================================
-- 2. Fair cross-org in-flight polling definers:
--    - Keep disbursement_in_flight_items(integer) with its original 4-column
--      return signature (upgraded with fairness & AMOUNT_MISMATCH exclusion)
--      so re-applying 20270609100000 never hits 42P13.
--    - Add disbursement_in_flight_items_v2(integer) returning item_status for
--      the worker to skip provider HTTP polling on already-succeeded items
--      missing voucher_proposal_id.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_finance.disbursement_in_flight_items(p_limit integer)
RETURNS TABLE (org_id uuid, batch_id uuid, idempotency_key text, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT i.org_id,
           i.batch_id,
           i.idempotency_key,
           b.provider,
           COALESCE(i.last_polled_at, i.updated_at) AS poll_ts,
           ROW_NUMBER() OVER (
             PARTITION BY i.org_id
             ORDER BY COALESCE(i.last_polled_at, i.updated_at) ASC, i.id ASC
           ) AS org_rank
    FROM ludy_finance.disbursement_batch_item i
    JOIN ludy_finance.disbursement_batch b ON b.org_id = i.org_id AND b.id = i.batch_id
    JOIN ludy_kernel.tenant t ON t.org_id = i.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE (
      (i.status IN ('submitted', 'ambiguous') AND i.provider_code IS DISTINCT FROM 'AMOUNT_MISMATCH')
      OR (i.status = 'succeeded' AND i.voucher_proposal_id IS NULL AND i.provider_code IS DISTINCT FROM 'MANUAL_RECONCILE_REQUIRED')
    )
  )
  SELECT e.org_id, e.batch_id, e.idempotency_key, e.provider
  FROM eligible e
  ORDER BY e.org_rank ASC, e.poll_ts ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

CREATE OR REPLACE FUNCTION ludy_finance.disbursement_in_flight_items_v2(p_limit integer)
RETURNS TABLE (org_id uuid, batch_id uuid, idempotency_key text, provider text, item_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT i.org_id,
           i.batch_id,
           i.idempotency_key,
           b.provider,
           i.status AS item_status,
           COALESCE(i.last_polled_at, i.updated_at) AS poll_ts,
           ROW_NUMBER() OVER (
             PARTITION BY i.org_id
             ORDER BY COALESCE(i.last_polled_at, i.updated_at) ASC, i.id ASC
           ) AS org_rank
    FROM ludy_finance.disbursement_batch_item i
    JOIN ludy_finance.disbursement_batch b ON b.org_id = i.org_id AND b.id = i.batch_id
    JOIN ludy_kernel.tenant t ON t.org_id = i.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE (
      (i.status IN ('submitted', 'ambiguous') AND i.provider_code IS DISTINCT FROM 'AMOUNT_MISMATCH')
      OR (i.status = 'succeeded' AND i.voucher_proposal_id IS NULL AND i.provider_code IS DISTINCT FROM 'MANUAL_RECONCILE_REQUIRED')
    )
  )
  SELECT e.org_id, e.batch_id, e.idempotency_key, e.provider, e.item_status
  FROM eligible e
  ORDER BY e.org_rank ASC, e.poll_ts ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

-- ============================================================================
-- 3. Tightly scoped worker-only definer to fetch wrapped subject keys ONLY
--    for suppliers in an R3-approved, queued disbursement batch (never weakens
--    sensitive_user_only / open_sensitive_only / subject_key_wrapped).
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_finance.disbursement_batch_subject_keys(p_org_id uuid, p_batch_id uuid)
RETURNS TABLE (id uuid, key_id text, wrapped_key bytea, ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT DISTINCT k.id, k.key_id, k.wrapped_key, k.ref
  FROM ludy_finance.disbursement_batch b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
  JOIN ludy_finance.disbursement_batch_item i
    ON i.org_id = b.org_id AND i.batch_id = b.id AND i.status = 'queued'
  JOIN ludy_finance.supplier_payment p
    ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
  JOIN ludy_kernel.subject_key k
    ON k.org_id = p.org_id AND k.ref = 'supplier:' || p.party_id::text
  WHERE b.org_id = p_org_id
    AND b.id = p_batch_id
    AND b.status = 'queued'
    AND b.proposal_id IS NOT NULL
$$;

-- ============================================================================
-- 4. Webhook notice retry isolation (next_attempt_at / attempt_count) and
--    eligible-only claim_v2 returning received_at (preserving v1 signature
--    for idempotency of 20270609100000)
-- ============================================================================
ALTER TABLE ludy_finance.disbursement_webhook_notice
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0);

CREATE OR REPLACE FUNCTION ludy_finance.disbursement_hook_claim_v2(p_limit integer)
RETURNS TABLE (
  org_id uuid,
  hook_id uuid,
  generation integer,
  connection_id uuid,
  provider text,
  request_id text,
  notice_timestamp text,
  signature text,
  body text,
  received_at timestamptz
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  PERFORM ludy_finance.disbursement_hook_sweep();

  -- Purge orphaned notices (stopped hook, inactive connection, or inactive/finance-off tenant)
  -- before claiming so dead notices never terminate or stall a single-notice drain loop.
  DELETE FROM ludy_finance.disbursement_webhook_notice n
  WHERE NOT EXISTS (
    SELECT 1
    FROM ludy_finance.disbursement_webhook_hook h
    JOIN ludy_kernel.channel_connection c
      ON c.org_id = h.org_id AND c.id = h.channel_connection_id AND c.status = 'active'
    JOIN ludy_kernel.tenant t
      ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE h.org_id = n.org_id AND h.id = n.hook_id AND h.stopped_at IS NULL
  );

  RETURN QUERY
  WITH claimed AS (
    DELETE FROM ludy_finance.disbursement_webhook_notice n
    WHERE (n.org_id, n.id) IN (
      SELECT q.org_id, q.id
      FROM ludy_finance.disbursement_webhook_notice q
      JOIN ludy_finance.disbursement_webhook_hook h
        ON h.org_id = q.org_id AND h.id = q.hook_id AND h.stopped_at IS NULL
      JOIN ludy_kernel.channel_connection c
        ON c.org_id = h.org_id AND c.id = h.channel_connection_id AND c.status = 'active'
      JOIN ludy_kernel.tenant t
        ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
      WHERE q.next_attempt_at IS NULL OR q.next_attempt_at <= pg_catalog.clock_timestamp()
      ORDER BY COALESCE(q.next_attempt_at, q.received_at) ASC, q.id ASC
      LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
      FOR UPDATE OF q SKIP LOCKED
    )
    RETURNING n.org_id AS c_org, n.hook_id AS c_hook, n.request_id AS c_request,
              n.notice_timestamp AS c_timestamp, n.signature AS c_signature, n.body AS c_body,
              n.received_at AS c_received_at
  )
  SELECT cl.c_org, cl.c_hook, h.generation, h.channel_connection_id, c.provider,
         cl.c_request, cl.c_timestamp, cl.c_signature, cl.c_body, cl.c_received_at
  FROM claimed cl
  JOIN ludy_finance.disbursement_webhook_hook h
    ON h.org_id = cl.c_org AND h.id = cl.c_hook AND h.stopped_at IS NULL
  JOIN ludy_kernel.channel_connection c
    ON c.org_id = h.org_id AND c.id = h.channel_connection_id AND c.status = 'active'
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance');
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.disbursement_hook_defer(
  p_org_id uuid,
  p_hook_id uuid,
  p_request_id text
)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE ludy_finance.disbursement_webhook_notice
  SET attempt_count = attempt_count + 1,
      next_attempt_at = pg_catalog.clock_timestamp() + interval '30 seconds'
  WHERE org_id = p_org_id
    AND hook_id = p_hook_id
    AND request_id = p_request_id
$$;

REVOKE ALL ON FUNCTION
  ludy_finance.disbursement_in_flight_items(integer),
  ludy_finance.disbursement_in_flight_items_v2(integer),
  ludy_finance.disbursement_batch_subject_keys(uuid, uuid),
  ludy_finance.disbursement_hook_claim_v2(integer),
  ludy_finance.disbursement_hook_defer(uuid, uuid, text)
FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION
        ludy_finance.disbursement_in_flight_items(integer),
        ludy_finance.disbursement_in_flight_items_v2(integer),
        ludy_finance.disbursement_batch_subject_keys(uuid, uuid),
        ludy_finance.disbursement_hook_claim_v2(integer),
        ludy_finance.disbursement_hook_defer(uuid, uuid, text)
      FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION
  ludy_finance.disbursement_in_flight_items(integer),
  ludy_finance.disbursement_in_flight_items_v2(integer),
  ludy_finance.disbursement_batch_subject_keys(uuid, uuid),
  ludy_finance.disbursement_hook_claim_v2(integer),
  ludy_finance.disbursement_hook_defer(uuid, uuid, text)
TO ludy_worker;
