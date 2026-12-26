-- SPDX-License-Identifier: AGPL-3.0-only
-- Tingee supplier disbursement live-enablement gates (Refs #13037, #12946):
-- 1. Worker-only definer disbursement_due_queued_batches(integer, text[]) with per-org fairness and enabled-provider filtering
--    plus partial index to re-dispatch due HELD / daily-cap carry-over batches without cross-tenant starvation.
-- 2. Raise per-hook parked webhook notice backlog limit from 20 to 120 (supporting 100-item batches).
-- 3. Tighten disbursement_limit_policy UPDATE RLS policy to strictly owner-only for user actors (spec section 3.2).
-- Idempotent forward migration.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Worker-only definer & partial index for due queued carry-over batches
-- ============================================================================
CREATE INDEX IF NOT EXISTS disbursement_batch_queued_due_idx
  ON ludy_finance.disbursement_batch (created_at ASC, id ASC)
  WHERE status = 'queued';

CREATE OR REPLACE FUNCTION ludy_finance.disbursement_due_queued_batches(p_limit integer, p_providers text[])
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
      ON t.org_id = b.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE b.status = 'queued'
      AND b.provider = ANY(COALESCE(p_providers, ARRAY[]::text[]))
      AND (b.hold_until IS NULL OR b.hold_until <= pg_catalog.now())
      AND EXISTS (
        SELECT 1
        FROM ludy_finance.disbursement_batch_item i
        WHERE i.org_id = b.org_id AND i.batch_id = b.id AND i.status = 'queued'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.disbursement_batch_item i
        JOIN ludy_finance.supplier_payment p
          ON p.org_id = i.org_id AND p.id = i.supplier_payment_id
        WHERE i.org_id = b.org_id
          AND i.batch_id = b.id
          AND i.status = 'queued'
          AND p.payable_after IS NOT NULL
          AND p.payable_after > pg_catalog.now()
      )
  )
  SELECT e.org_id, e.batch_id, e.provider
  FROM eligible e
  ORDER BY e.org_rank ASC, e.created_at ASC, e.batch_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

REVOKE ALL ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer, text[]) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer, text[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.disbursement_due_queued_batches(integer, text[]) TO ludy_worker;

-- ============================================================================
-- 2. Raise per-hook parked webhook notice limit from 20 to 120 (>= 100 items)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_finance.disbursement_hook_put_notice(
  p_hook uuid,
  p_key_sha256 text,
  p_request_id text,
  p_timestamp text,
  p_signature text,
  p_body text
)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid;
  v_rows integer;
BEGIN
  IF p_hook IS NULL OR p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$'
     OR p_request_id IS NULL OR pg_catalog.char_length(p_request_id) NOT BETWEEN 1 AND 100
     OR p_timestamp IS NULL OR pg_catalog.char_length(p_timestamp) NOT BETWEEN 1 AND 40
     OR p_signature IS NULL OR pg_catalog.char_length(p_signature) NOT BETWEEN 1 AND 256
     OR p_body IS NULL OR pg_catalog.octet_length(p_body) NOT BETWEEN 1 AND 16384 THEN
    RAISE EXCEPTION 'DISBURSEMENT_HOOK_INVALID' USING ERRCODE = '22P02';
  END IF;

  SELECT h.org_id INTO v_org
  FROM ludy_finance.disbursement_webhook_hook h
  JOIN ludy_kernel.channel_connection c ON c.org_id = h.org_id AND c.id = h.channel_connection_id AND c.status = 'active'
  JOIN ludy_kernel.tenant t ON t.org_id = h.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE h.id = p_hook AND h.hook_key_sha256 = p_key_sha256 AND h.stopped_at IS NULL
  FOR UPDATE OF h;

  IF v_org IS NULL THEN
    RETURN 'gone';
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_finance.disbursement_webhook_notice n
    WHERE n.org_id = v_org AND n.hook_id = p_hook AND n.request_id = p_request_id
  ) THEN
    RETURN 'duplicate';
  END IF;

  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.disbursement_webhook_notice n WHERE n.org_id = v_org AND n.hook_id = p_hook LIMIT 120) s) >= 120
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.disbursement_webhook_notice LIMIT 10001) s) > 10000 THEN
    RETURN 'busy';
  END IF;

  INSERT INTO ludy_finance.disbursement_webhook_notice (org_id, hook_id, request_id, notice_timestamp, signature, body)
  VALUES (v_org, p_hook, p_request_id, p_timestamp, p_signature, p_body)
  ON CONFLICT ON CONSTRAINT disbursement_webhook_notice_request_uq DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows = 0 THEN
    RETURN 'duplicate';
  END IF;

  UPDATE ludy_finance.disbursement_webhook_hook h SET last_seen_at = pg_catalog.clock_timestamp()
  WHERE h.org_id = v_org AND h.id = p_hook;
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN 'accepted';
END $$;

REVOKE ALL ON FUNCTION ludy_finance.disbursement_hook_put_notice(uuid, text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role text;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.disbursement_hook_put_notice(uuid, text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.disbursement_hook_put_notice(uuid, text, text, text, text, text) TO ludy_app;

-- ============================================================================
-- 3. Tighten disbursement_limit_policy UPDATE RLS to strictly owner-only
--    for user actors (spec section 3.2; preserves unattributed system context
--    required by base RLS matrix update control)
-- ============================================================================
DROP POLICY IF EXISTS disbursement_limit_policy_owner_update ON ludy_finance.disbursement_limit_policy;
CREATE POLICY disbursement_limit_policy_owner_update ON ludy_finance.disbursement_limit_policy
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NULL
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = disbursement_limit_policy.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  )
  WITH CHECK (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NULL
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = disbursement_limit_policy.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  );
