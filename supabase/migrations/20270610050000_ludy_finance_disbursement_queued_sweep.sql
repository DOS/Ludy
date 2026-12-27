-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only fair cross-org selector for ready queued supplier disbursement batches (Refs #13093, #12946).
-- Idempotent forward migration; zero new tables, zero ludy_app definers, zero new queues.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_finance.disbursement_due_queued_batches(p_limit integer)
RETURNS TABLE (org_id uuid, batch_id uuid, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT b.org_id,
           b.id AS batch_id,
           b.provider,
           b.created_at,
           ROW_NUMBER() OVER (
             PARTITION BY b.org_id
             ORDER BY b.created_at ASC, b.id ASC
           ) AS org_rank
    FROM ludy_finance.disbursement_batch b
    JOIN ludy_kernel.tenant t
      ON t.org_id = b.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE b.status = 'queued'
      AND (b.hold_until IS NULL OR b.hold_until <= pg_catalog.now())
      AND EXISTS (
        SELECT 1
        FROM ludy_finance.disbursement_batch_item i
        WHERE i.org_id = b.org_id
          AND i.batch_id = b.id
          AND i.status = 'queued'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.disbursement_batch_item i
        JOIN ludy_finance.supplier_payment p
          ON p.org_id = i.org_id
         AND p.id = i.supplier_payment_id
        WHERE i.org_id = b.org_id
          AND i.batch_id = b.id
          AND i.status = 'queued'
          AND p.payable_after > pg_catalog.now()
      )
  )
  SELECT e.org_id, e.batch_id, e.provider
  FROM eligible e
  ORDER BY e.org_rank ASC, e.created_at ASC, e.batch_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

REVOKE ALL ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer) TO ludy_worker;
