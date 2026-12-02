-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Ads W2-4a follow-ups (issue #2622, ADR-0043 points 4 and 7a, plan docs/plan/ads-write.md):
--   1. ludy_ads.launch_day_at and ludy_ads.launch_commitments_pick: keep a stopped launch's commitment up to the day its
--      wind-down finishes (never past its held end date), so a delayed pause never drops days the ad was still delivering.
--   2. ludy_ads.wind_down_requeue: also queue started launches (launching, needs_attention, live) whose write connection
--      is no longer active and has no pending write revoke obligation (platform deletion via forget_write or expired token),
--      so ads.pause.begin stops them and settles their wind-down. Stays ungated on org_app_on (#4870).
--   3. ludy_ads.token_pause_shared: boolean-only worker definer checking whether another active or offboarding org holds
--      an un-wound-down launch for the same grantor_hash, so one org's revoke never cuts another org's pending pause.
--   4. ludy_ads.token_seal_get: also return the updated attempt count and obligation created_at so the revoke sweep knows
--      when a try is the last chance even if ads.pause.pending throws.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- Date of a timestamp in an ad account's time zone, or the day after UTC when the zone is absent or unknown
-- (matches ludy_ads.launch_today).
CREATE OR REPLACE FUNCTION ludy_ads.launch_day_at(p_zone text, p_at timestamptz) RETURNS date
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_day date := (p_at AT TIME ZONE 'UTC')::date + 1;
BEGIN
  IF p_zone IS NOT NULL THEN
    BEGIN
      v_day := (p_at AT TIME ZONE p_zone)::date;
    EXCEPTION WHEN OTHERS THEN
      v_day := (p_at AT TIME ZONE 'UTC')::date + 1;
    END;
  END IF;
  RETURN v_day;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_day_at(text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_ads.launch_day_at(text, timestamptz) TO ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Keep a stopped launch's commitment up to the day its wind-down completed (never past its held end date).
CREATE OR REPLACE FUNCTION ludy_ads.launch_commitments_pick(p_currency text, p_from date, p_to date, p_except uuid, p_only uuid)
RETURNS TABLE (ad_account_id uuid, currency text, daily_budget text, start_on date, commit_until date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_role text;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    SELECT m.role INTO v_role FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id();
  END IF;
  IF v_actor IS DISTINCT FROM 'system' AND v_role IS DISTINCT FROM 'owner' AND v_role IS DISTINCT FROM 'admin' THEN
    RAISE EXCEPTION 'ADS_LAUNCH_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH launches AS (
    SELECT l.id, l.ad_account_id, l.currency, l.start_on, l.daily_budget AS ledger_budget, h.daily_budget AS hold_budget,
           LEAST(c.until, a.ended) AS until
    FROM ludy_ads.ad_launch l
    JOIN ludy_ads.ad_account acc ON acc.org_id = l.org_id AND acc.id = l.ad_account_id
    CROSS JOIN LATERAL ludy_ads.launch_hold(l.org_id, l.id) h
    CROSS JOIN LATERAL (
      SELECT CASE WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL THEN GREATEST(l.commit_until, h.end_on)
                  WHEN l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NOT NULL THEN GREATEST(
                    l.commit_until,
                    LEAST(h.end_on, ludy_ads.launch_day_at(acc.time_zone, l.wound_down_at)),
                    CASE WHEN EXISTS (SELECT 1 FROM ludy_ads.ad_manage_change x WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'schedule_extend' AND x.state IN ('applied', 'unclear', 'queued'))
                      THEN LEAST(h.end_on, (l.finished_at AT TIME ZONE 'UTC')::date + 1)
                      ELSE l.commit_until END
                  )
                  WHEN l.state = 'stopped' AND EXISTS (SELECT 1 FROM ludy_ads.ad_manage_change x WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'schedule_extend' AND x.state IN ('applied', 'unclear', 'queued'))
                    THEN GREATEST(l.commit_until, LEAST(h.end_on, (l.finished_at AT TIME ZONE 'UTC')::date + 1))
                  WHEN l.state IN ('stopped', 'failed', 'cancelled') THEN l.commit_until
                  ELSE h.end_on END AS until
    ) c
    CROSS JOIN LATERAL (
      SELECT COALESCE((SELECT pg_catalog.max(x.settled_on) FROM ludy_ads.ad_manage_change x
                       WHERE x.org_id = l.org_id AND x.launch_id = l.id AND x.kind = 'archive' AND x.state = 'applied' AND x.slot IN ('campaign', 'ad_set')), 'infinity'::date) AS ended
    ) a
    WHERE l.org_id = v_org AND l.currency = p_currency AND l.commit_until IS NOT NULL AND LEAST(c.until, a.ended) >= p_from AND l.start_on <= p_to
      AND (p_except IS NULL OR l.id <> p_except) AND (p_only IS NULL OR l.id = p_only)
  ), ch AS (
    SELECT c.launch_id, c.seq, c.kind, c.state, c.to_budget, c.settled_on,
           (c.created_at AT TIME ZONE 'UTC')::date - 1 AS asked_from
    FROM ludy_ads.ad_manage_change c
    WHERE c.org_id = v_org AND c.family = 'budget' AND c.state IN ('applied', 'unclear', 'queued')
      AND c.launch_id IN (SELECT x.id FROM launches x)
  ), moving AS (
    SELECT DISTINCT launch_id FROM ch WHERE kind = 'budget_raise' OR state = 'applied'
  ), days AS (
    SELECT x.id AS launch_id, d::date AS day
    FROM launches x
    JOIN moving m ON m.launch_id = x.id
    CROSS JOIN LATERAL pg_catalog.generate_series(GREATEST(x.start_on, p_from)::timestamp, LEAST(x.until, p_to)::timestamp, interval '1 day') d
  ), cand AS (
    SELECT d.launch_id, d.day, x.ledger_budget AS budget
    FROM days d JOIN launches x ON x.id = d.launch_id
    WHERE NOT EXISTS (SELECT 1 FROM ch j WHERE j.launch_id = d.launch_id AND j.state = 'applied' AND j.settled_on + 1 <= d.day)
    UNION ALL
    SELECT d.launch_id, d.day, i.to_budget
    FROM days d JOIN ch i ON i.launch_id = d.launch_id
    WHERE ((i.kind = 'budget_raise' AND d.day >= i.asked_from) OR (i.kind = 'budget_lower' AND i.state = 'applied' AND d.day >= i.settled_on + 1))
      AND NOT EXISTS (SELECT 1 FROM ch j WHERE j.launch_id = d.launch_id AND j.state = 'applied' AND j.seq > i.seq AND j.settled_on + 1 <= d.day)
  )
  SELECT x.ad_account_id, x.currency, p.budget::text, p.day, p.day
  FROM (SELECT c.launch_id, c.day, pg_catalog.max(c.budget) AS budget FROM cand c GROUP BY c.launch_id, c.day) p
  JOIN launches x ON x.id = p.launch_id
  UNION ALL
  SELECT x.ad_account_id, x.currency, x.hold_budget::text, x.start_on, x.until
  FROM launches x
  WHERE NOT EXISTS (SELECT 1 FROM moving m WHERE m.launch_id = x.id)
  ORDER BY 1, 4, 5;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_commitments_pick(text, date, date, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Safety net of the pause job: also pick up started launches whose write connection is closed or expired
-- without a pending write revoke (forget_write / mark_expired), staying ungated on org_app_on (#4870).
CREATE OR REPLACE FUNCTION ludy_ads.wind_down_requeue(p_limit integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_row record;
  v_event uuid;
  v_n integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  FOR v_row IN
    SELECT l.org_id, l.id AS launch_id, l.ad_account_id
    FROM ludy_ads.ad_launch l
    JOIN ludy_kernel.tenant t ON t.org_id = l.org_id AND t.status = 'active'
    WHERE l.updated_at < pg_catalog.now() - pg_catalog.make_interval(secs => 60)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_ads.ad_token_revoke r
        WHERE r.org_id = l.org_id AND r.ad_account_id = l.ad_account_id AND r.kind = 'write' AND r.state = 'pending'
      )
      AND (
        (
          l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL AND l.wind_down_code IS NULL
          AND (l.wind_down_next_at IS NULL OR l.wind_down_next_at <= pg_catalog.clock_timestamp())
        )
        OR (
          l.state IN ('launching', 'needs_attention', 'live')
          AND NOT EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.write_connection_id AND c.status = 'active'
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id
          )
          AND EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c
              ON c.org_id = a.org_id
             AND (
               c.id = a.write_connection_id
               OR (c.external_account_id = a.external_account_id AND c.provider = CASE a.provider WHEN 'meta_ads' THEN 'metawrite_ads' WHEN 'sandbox_ads' THEN 'sandboxwrite_ads' END)
             )
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND c.status <> 'active'
          )
        )
      )
    ORDER BY l.updated_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
  LOOP
    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (v_row.org_id, 'ads.pause.queued', pg_catalog.jsonb_build_object('launchId', v_row.launch_id, 'adAccountId', v_row.ad_account_id), 'system')
    RETURNING id INTO v_event;
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_row.org_id, v_event);
    v_n := v_n + 1;
  END LOOP;
  IF v_n > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.wind_down_requeue(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.wind_down_requeue(integer) TO ludy_worker;

-- Boolean-only worker definer: whether another org holds an un-wound-down launch for the same grantor_hash,
-- so one org's revoke does not cut the grant another org still needs to pause its launched objects (#2622 item 4).
CREATE OR REPLACE FUNCTION ludy_ads.token_pause_shared(p_org uuid, p_revoke uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_hash text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT r.grantor_hash INTO v_hash FROM ludy_ads.ad_token_revoke r WHERE r.org_id = p_org AND r.id = p_revoke AND r.state = 'pending';
  IF NOT FOUND OR v_hash IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_ads.ad_launch l
    JOIN ludy_kernel.tenant t ON t.org_id = l.org_id AND t.status IN ('active', 'offboarding')
    WHERE l.org_id <> p_org
      AND (
        (
          l.state = 'stopped' AND l.started_at IS NOT NULL AND l.wound_down_at IS NULL AND l.wind_down_code IS NULL
          AND (
            EXISTS (SELECT 1 FROM ludy_ads.ad_account a WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND a.write_granted_by_hash = v_hash)
            OR EXISTS (SELECT 1 FROM ludy_ads.ad_token_revoke o WHERE o.org_id = l.org_id AND o.ad_account_id = l.ad_account_id AND o.kind = 'write' AND o.state = 'pending' AND o.grantor_hash = v_hash)
          )
        )
        OR (
          l.state IN ('launching', 'needs_attention', 'live')
          AND EXISTS (SELECT 1 FROM ludy_ads.ad_token_revoke o WHERE o.org_id = l.org_id AND o.ad_account_id = l.ad_account_id AND o.kind = 'write' AND o.state = 'pending' AND o.grantor_hash = v_hash)
          AND NOT EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.write_connection_id AND c.status = 'active'
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id
          )
          AND EXISTS (
            SELECT 1 FROM ludy_ads.ad_account a
            JOIN ludy_kernel.channel_connection c
              ON c.org_id = a.org_id
             AND (
               c.id = a.write_connection_id
               OR (c.external_account_id = a.external_account_id AND c.provider = CASE a.provider WHEN 'meta_ads' THEN 'metawrite_ads' WHEN 'sandbox_ads' THEN 'sandboxwrite_ads' END)
             )
            WHERE a.org_id = l.org_id AND a.id = l.ad_account_id AND c.status <> 'active'
          )
        )
      )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_ads.token_pause_shared(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.token_pause_shared(uuid, uuid) TO ludy_worker;

-- Return the incremented attempt count and created_at from token_seal_get so the revoke sweep knows whether
-- this try is the last chance without an extra query that might throw (#2622 item 6).
-- ludy:contract adr=0043
DROP FUNCTION IF EXISTS ludy_ads.token_seal_get(uuid, uuid, uuid);
CREATE FUNCTION ludy_ads.token_seal_get(p_org uuid, p_revoke uuid, p_token uuid)
RETURNS TABLE (key_id text, envelope bytea, provider text, external_account_id text, attempts integer, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_revoke ludy_ads.ad_token_revoke%ROWTYPE;
  v_seal ludy_ads.ad_token_seal%ROWTYPE;
  v_attempts integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_revoke FROM ludy_ads.ad_token_revoke x WHERE x.org_id = p_org AND x.id = p_revoke FOR UPDATE;
  IF NOT FOUND OR v_revoke.state <> 'pending' OR v_revoke.attempts >= 10 THEN
    RAISE EXCEPTION 'ADS_SEAL_GONE' USING ERRCODE = 'P0002';
  END IF;
  SELECT * INTO v_seal FROM ludy_ads.ad_token_seal x WHERE x.org_id = p_org AND x.revoke_id = p_revoke FOR UPDATE;
  IF NOT FOUND OR v_revoke.created_at <= pg_catalog.now() - pg_catalog.make_interval(days => 7) OR v_seal.sealed_at <= pg_catalog.now() - pg_catalog.make_interval(days => 7) THEN
    RAISE EXCEPTION 'ADS_SEAL_GONE' USING ERRCODE = 'P0002';
  END IF;
  IF p_token IS NULL OR v_seal.lease_token IS DISTINCT FROM p_token OR v_seal.lease_until IS NULL OR v_seal.lease_until <= pg_catalog.now() THEN
    RAISE EXCEPTION 'ADS_SEAL_NOT_CLAIMED' USING ERRCODE = '55000';
  END IF;
  v_attempts := v_revoke.attempts + 1;
  UPDATE ludy_ads.ad_token_seal x SET lease_until = NULL WHERE x.org_id = p_org AND x.revoke_id = p_revoke;
  UPDATE ludy_ads.ad_token_revoke x SET attempts = v_attempts, next_attempt_at = pg_catalog.now() + pg_catalog.make_interval(mins => 10)
  WHERE x.org_id = p_org AND x.id = p_revoke;
  RETURN QUERY SELECT v_seal.key_id, v_seal.envelope, v_revoke.provider, v_revoke.external_account_id, v_attempts, v_revoke.created_at;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.token_seal_get(uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.token_seal_get(uuid, uuid, uuid) TO ludy_worker;
