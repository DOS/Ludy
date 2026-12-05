-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Engage / CRM (issue #6512, from #4995, owner decision 2026-12-04): Dy prepares a brief before a customer booking.
-- - ludy_crm.deal_setting.booking_prep_on: the org's opt-in (off by default; the owner or an admin turns it on or off).
-- - ludy_crm.booking.prep_*: the brief of one booking, written once per start time by the worker's sweep. It holds Dy's words only (a summary and
--   2 to 3 points, or none when AI is off or refused); every fact is read live when the host opens the booking, under the reader's own rules.
--   `prep_state` is 'ai' (Dy's words), 'plain' (the facts stand alone) or 'none' (a contact nobody knows yet: nothing to prepare, nothing shown).
--   `prep_starts_at` is the start time the brief was made for: a moved booking is prepared again, an unmoved one never twice.
-- - ludy_crm.booking_prep_orgs: the active orgs with the switch on that have a confirmed booking with a known contact starting soon and not
--   prepared yet (worker login only), in org id order, so the sweep walks every org in batches.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal_setting ADD COLUMN IF NOT EXISTS booking_prep_on boolean NOT NULL DEFAULT false;
GRANT UPDATE (booking_prep_on) ON ludy_crm.deal_setting TO ludy_tenant;

ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS prep_starts_at timestamptz;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS prep_at timestamptz;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS prep_state text;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS prep_summary text;
ALTER TABLE ludy_crm.booking ADD COLUMN IF NOT EXISTS prep_points jsonb;

-- The brief is whole or absent: a state with its time, words only for an AI brief (an erasure of the contact clears the words and keeps the state),
-- at most 3 points (the agent's own limits are tighter; this is the table's net).
ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_prep_check;
ALTER TABLE ludy_crm.booking ADD CONSTRAINT booking_prep_check CHECK (
  (prep_state IS NULL) = (prep_at IS NULL)
  AND (prep_state IS NULL) = (prep_starts_at IS NULL)
  AND (prep_state IS NULL OR prep_state IN ('plain', 'ai', 'none'))
  AND (prep_state IS NOT DISTINCT FROM 'ai' OR (prep_summary IS NULL AND prep_points IS NULL))
  AND (prep_summary IS NULL OR pg_catalog.length(prep_summary) BETWEEN 1 AND 600)
  AND (prep_points IS NULL OR (pg_catalog.jsonb_typeof(prep_points) = 'array' AND pg_catalog.jsonb_array_length(prep_points) BETWEEN 1 AND 3))
);

-- The sweep's lookup of the bookings still to prepare in one org reads only these.
CREATE INDEX IF NOT EXISTS booking_prep_due_idx ON ludy_crm.booking (org_id, starts_at)
  WHERE status = 'confirmed' AND party_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_crm.booking_prep_orgs(p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.org_id
  FROM ludy_crm.deal_setting s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status = 'active'
  WHERE s.booking_prep_on
    AND (p_after IS NULL OR s.org_id > p_after)
    AND EXISTS (SELECT 1 FROM ludy_crm.booking b
                WHERE b.org_id = s.org_id AND b.status = 'confirmed' AND b.party_id IS NOT NULL
                  AND b.starts_at > pg_catalog.now() + pg_catalog.make_interval(mins => 15)
                  AND b.starts_at <= pg_catalog.now() + pg_catalog.make_interval(hours => 18)
                  AND b.prep_starts_at IS DISTINCT FROM b.starts_at)
  ORDER BY s.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_prep_orgs(uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_prep_orgs(uuid, integer) TO ludy_worker;

-- The worker's queue (apps/kernel/src/crm-worker.ts): the sweep every 15 minutes, scheduled when the crm module is installed.
SELECT ludy_jobs.create_queue('crm-booking-prep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
