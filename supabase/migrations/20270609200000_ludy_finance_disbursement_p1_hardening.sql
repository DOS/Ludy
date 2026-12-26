-- SPDX-License-Identifier: AGPL-3.0-only
-- Harden Tingee supplier disbursement in-flight polling fairness, voucher-proposal retry, and last_polled_at rotation (Refs #13071, #12946).
-- Idempotent forward migration; never edits previously applied migrations.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Track last_polled_at on disbursement_batch_item for fair polling rotation
-- ============================================================================
ALTER TABLE ludy_finance.disbursement_batch_item
  ADD COLUMN IF NOT EXISTS last_polled_at timestamptz;

CREATE INDEX IF NOT EXISTS disbursement_batch_item_in_flight_poll_idx
  ON ludy_finance.disbursement_batch_item (org_id, COALESCE(last_polled_at, updated_at) ASC)
  WHERE (status IN ('submitted', 'ambiguous') AND provider_code IS DISTINCT FROM 'AMOUNT_MISMATCH')
     OR (status = 'succeeded' AND voucher_proposal_id IS NULL);

-- ============================================================================
-- 2. Fair cross-org in-flight polling definer (excludes AMOUNT_MISMATCH,
--    includes succeeded items missing voucher_proposal_id, round-robin by org)
-- ============================================================================
-- ludy:contract adr=0039
DROP FUNCTION IF EXISTS ludy_finance.disbursement_in_flight_items(integer);
CREATE FUNCTION ludy_finance.disbursement_in_flight_items(p_limit integer)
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
      OR (i.status = 'succeeded' AND i.voucher_proposal_id IS NULL)
    )
  )
  SELECT e.org_id, e.batch_id, e.idempotency_key, e.provider, e.item_status
  FROM eligible e
  ORDER BY e.org_rank ASC, e.poll_ts ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

-- ============================================================================
-- 3. Worker-only definer to advance last_polled_at after polling
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_finance.disbursement_item_touch_polled(p_org_id uuid, p_idempotency_key text)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  UPDATE ludy_finance.disbursement_batch_item
  SET last_polled_at = pg_catalog.clock_timestamp()
  WHERE org_id = p_org_id
    AND idempotency_key = p_idempotency_key
$$;

REVOKE ALL ON FUNCTION
  ludy_finance.disbursement_in_flight_items(integer),
  ludy_finance.disbursement_item_touch_polled(uuid, text)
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
        ludy_finance.disbursement_item_touch_polled(uuid, text)
      FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION
  ludy_finance.disbursement_in_flight_items(integer),
  ludy_finance.disbursement_item_touch_polled(uuid, text)
TO ludy_worker;
