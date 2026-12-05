-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Engage / CRM (issue #6556, review follow-up of #6512): Dy's words before a booking are cleared once the booking has ended or is no longer confirmed (data minimization).
-- - booking_prep_words_idx: the bookings that still hold words, so the sweep's lookup of those that have ended reads only them.
-- - ludy_crm.booking_prep_ended_orgs: the active orgs with a booking that holds words and has ended or was cancelled (worker login only), in org id order, whatever the
--   org's switch says now (what was prepared stays after the switch is turned off, until the booking ends).
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS booking_prep_words_idx ON ludy_crm.booking (org_id, ends_at)
  WHERE prep_summary IS NOT NULL OR prep_points IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_crm.booking_prep_ended_orgs(p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT b.org_id
  FROM ludy_crm.booking b
  JOIN ludy_kernel.tenant t ON t.org_id = b.org_id AND t.status = 'active'
  WHERE (b.prep_summary IS NOT NULL OR b.prep_points IS NOT NULL)
    AND (b.ends_at <= pg_catalog.now() OR b.status <> 'confirmed')
    AND (p_after IS NULL OR b.org_id > p_after)
  ORDER BY b.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_prep_ended_orgs(uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_prep_ended_orgs(uuid, integer) TO ludy_worker;
