-- SPDX-License-Identifier: AGPL-3.0-only
-- A Zalo ZNS send that stays `queued` forever (#8201, C3): the delivery job never retries (retryLimit 0), so a thrown send, a failed settle or a lost job left the row queued, where it counts
-- against the monthly VND cap and the per-phone ceiling and blocks the automatic reminder of its booking.
-- 1. Partial index ludy_crm.booking_zns_send_stale_queued_idx on (created_at) for the rows still queued, so the sweep reads only those (a small set) on a table that grows every month.
-- 2. Worker-only definer ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer): the active orgs with a send queued since before the cutoff, in org id order after a cursor, so a sweep walks batches and an org whose settling keeps failing cannot hold the others back.
-- 3. pg-boss queue crm-zns-stale for the half-hourly sweep. The settling itself is the crm.booking.zns_stale_settle command (system), which marks such a row `unknown` (it still counts toward the cap,
--    as an unclear provider answer does) and never sends anything.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS booking_zns_send_stale_queued_idx
  ON ludy_crm.booking_zns_send (created_at)
  WHERE status = 'queued';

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
  WHERE s.status = 'queued' AND s.created_at < p_before AND (p_after IS NULL OR s.org_id > p_after)
  ORDER BY s.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 500);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.zns_stale_queued_orgs(timestamptz, uuid, integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('crm-zns-stale', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
