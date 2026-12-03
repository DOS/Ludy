-- SPDX-License-Identifier: AGPL-3.0-only
-- Clamp p_limit to 1..1000 in ludy_kernel.conversation_inbound_claim (#2331 item 1) so NULL cannot return unbounded rows
-- and negative values cannot raise at runtime. Preserves the exact signature and return columns from 20270328060000.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_inbound_claim(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (seq bigint, provider text, body bytea, attempts integer, dropped boolean, reason text, received_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH due AS (
    SELECT p.seq, (p.received_at < pg_catalog.now() - pg_catalog.make_interval(days => 7)) AS stale
    FROM ludy_kernel.conversation_inbound_pending p
    WHERE p.claimed_until IS NULL OR p.claimed_until < pg_catalog.now() OR p.received_at < pg_catalog.now() - pg_catalog.make_interval(days => 7)
    ORDER BY p.seq LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) FOR UPDATE SKIP LOCKED
  ), expired AS (
    DELETE FROM ludy_kernel.conversation_inbound_pending p USING due WHERE p.seq = due.seq AND due.stale
    RETURNING p.seq, p.provider, p.attempts, p.received_at
  ), poison AS (
    DELETE FROM ludy_kernel.conversation_inbound_pending p USING due WHERE p.seq = due.seq AND NOT due.stale AND p.attempts >= 5
    RETURNING p.seq, p.provider, p.attempts, p.received_at
  ), taken AS (
    UPDATE ludy_kernel.conversation_inbound_pending p
    SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds), attempts = p.attempts + 1
    FROM due WHERE p.seq = due.seq AND NOT due.stale AND p.attempts < 5
    RETURNING p.seq, p.provider, p.body, p.attempts, p.received_at
  )
  SELECT t.seq, t.provider, t.body, t.attempts, false, NULL::text, t.received_at FROM taken t
  UNION ALL
  SELECT d.seq, d.provider, NULL::bytea, d.attempts, true, 'poison'::text, d.received_at FROM poison d
  UNION ALL
  SELECT e.seq, e.provider, NULL::bytea, e.attempts, true, 'expired'::text, e.received_at FROM expired e
  ORDER BY 1
$$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) TO ludy_worker;
