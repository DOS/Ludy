-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Ads and kernel (issue #4870, follow-up from #3409 / PR #4863):
--   1. Gate ludy_ads.manage_requeue(text[], integer) on ludy_kernel.org_app_on(t.org_id, 'ads') so orgs with Ads
--      switched off do not accumulate duplicate ads.manage.queued events in ludy_kernel.outbox_held every 10 minutes.
--   2. Gate ludy_ads.ads_due(uuid, uuid, int) on ludy_kernel.org_app_on(t.org_id, 'ads') so orgs with Ads switched
--      off are excluded from the hourly ads-sync sweep.
--   3. Explicitly leave ludy_ads.wind_down_requeue(integer) ungated on org_app_on so already-started external ads
--      continue pausing safely when Ads is switched off.
--   4. Add in-body ludy_worker membership checks to ludy_ads.launch_requeue(text[], integer) and
--      ludy_kernel.outbox_release(uuid, text, integer), and clamp outbox_oldest_age_seconds with GREATEST(..., 0)
--      in ludy_kernel.health(integer) (preserving 20270330020000 projects module handling).
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- Safety net of the manage job: re-queues queued changes older than 5 minutes for active orgs with Ads on.
CREATE OR REPLACE FUNCTION ludy_ads.manage_requeue(p_providers text[], p_limit integer) RETURNS integer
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
    SELECT c.org_id, c.id AS change_id, c.launch_id, c.ad_account_id
    FROM ludy_ads.ad_manage_change c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
    JOIN ludy_ads.ad_account a ON a.org_id = c.org_id AND a.id = c.ad_account_id
    JOIN ludy_kernel.channel_connection k ON k.org_id = a.org_id AND k.id = a.write_connection_id
    WHERE k.provider = ANY (COALESCE(p_providers, ARRAY[]::text[]))
      AND ludy_kernel.org_app_on(t.org_id, 'ads')
      AND c.state = 'queued'
      AND c.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 5)
    ORDER BY c.updated_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
  LOOP
    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (v_row.org_id, 'ads.manage.queued', pg_catalog.jsonb_build_object('changeId', v_row.change_id, 'launchId', v_row.launch_id, 'adAccountId', v_row.ad_account_id), 'system')
    RETURNING id INTO v_event;
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_row.org_id, v_event);
    v_n := v_n + 1;
  END LOOP;
  IF v_n > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.manage_requeue(text[], integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_ads.manage_requeue(text[], integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_ads.manage_requeue(text[], integer) TO ludy_worker;

-- Active ad accounts of active orgs with Ads on, in key order, for the worker's hourly sync sweep.
CREATE OR REPLACE FUNCTION ludy_ads.ads_due(p_after_org uuid, p_after_id uuid, p_limit int)
RETURNS TABLE (org_id uuid, connection_id uuid, provider text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT a.org_id, a.channel_connection_id, a.provider
  FROM ludy_ads.ad_account a
  JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.channel_connection_id AND c.status = 'active'
  JOIN ludy_kernel.tenant t ON t.org_id = a.org_id AND t.status = 'active'
  WHERE ludy_kernel.org_app_on(t.org_id, 'ads')
    AND (a.next_run_at IS NULL OR a.next_run_at <= pg_catalog.now())
    AND (p_after_org IS NULL OR (a.org_id, a.channel_connection_id) > (p_after_org, p_after_id))
  ORDER BY a.org_id, a.channel_connection_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000)
$$;
REVOKE ALL ON FUNCTION ludy_ads.ads_due(uuid, uuid, int) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_ads.ads_due(uuid, uuid, int) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_ads.ads_due(uuid, uuid, int) TO ludy_worker;

-- Safety net of the launch job: add in-body worker membership guard matching activate_requeue and manage_requeue.
CREATE OR REPLACE FUNCTION ludy_ads.launch_requeue(p_providers text[], p_limit integer)
RETURNS integer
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
    JOIN ludy_ads.ad_account a ON a.org_id = l.org_id AND a.id = l.ad_account_id
    JOIN ludy_kernel.channel_connection c ON c.org_id = a.org_id AND c.id = a.write_connection_id
    WHERE c.provider = ANY (COALESCE(p_providers, ARRAY[]::text[]))
      AND ludy_kernel.org_app_on(t.org_id, 'ads')
      AND (l.state = 'queued' OR (l.state = 'launching' AND l.step IS DISTINCT FROM 'paused'))
      AND l.updated_at < pg_catalog.now() - pg_catalog.make_interval(mins => 5)
    ORDER BY l.updated_at
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000)
  LOOP
    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (v_row.org_id, 'ads.launch.queued', pg_catalog.jsonb_build_object('launchId', v_row.launch_id, 'adAccountId', v_row.ad_account_id), 'system')
    RETURNING id INTO v_event;
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_row.org_id, v_event);
    v_n := v_n + 1;
  END LOOP;
  IF v_n > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.launch_requeue(text[], integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_ads.launch_requeue(text[], integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_ads.launch_requeue(text[], integer) TO ludy_worker;

-- Release parked outbox events for an active org and app: add in-body ludy_worker membership guard.
-- migration-lint: cross-module #4870: add in-body worker guard to ludy_kernel.outbox_release alongside ads requeue follow-up
CREATE OR REPLACE FUNCTION ludy_kernel.outbox_release(p_org uuid, p_module text, p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_released integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'OUTBOX_RELEASE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org IS NULL OR p_module IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'OUTBOX_RELEASE_INPUT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org AND t.status = 'active') THEN
    RETURN 0;
  END IF;
  -- One org's release and its day purge never run at once: the purge checks outbox_pending and deletes the day's events in several statements.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_kernel.outbox:' || p_org::text, 0));
  WITH taken AS (
    DELETE FROM ludy_kernel.outbox_held h
    WHERE h.org_id = p_org AND h.id IN (SELECT q.id FROM ludy_kernel.outbox_held q WHERE q.org_id = p_org AND q.module = p_module ORDER BY q.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
    RETURNING h.id, h.org_id, h.event_id
  ), moved AS (
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id, enqueued_at)
    SELECT t.org_id, t.event_id, pg_catalog.now() FROM taken t ORDER BY t.id
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO v_released FROM moved;
  RETURN v_released;
END $$;
-- migration-lint: cross-module #4870: keep worker-only execute privileges on ludy_kernel.outbox_release
REVOKE ALL ON FUNCTION ludy_kernel.outbox_release(uuid, text, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #4870: revoke ludy_kernel.outbox_release from non-worker roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.outbox_release(uuid, text, integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #4870: grant execute on ludy_kernel.outbox_release to ludy_worker
GRANT EXECUTE ON FUNCTION ludy_kernel.outbox_release(uuid, text, integer) TO ludy_worker;

-- Health probe: clamp outbox_oldest_age_seconds with GREATEST(..., 0), preserving 20270330020000 projects module list.
-- migration-lint: cross-module #4870: clamp outbox_oldest_age_seconds in ludy_kernel.health
CREATE OR REPLACE FUNCTION ludy_kernel.health(p_dead_letter_window_seconds integer DEFAULT 3600)
 RETURNS TABLE(checked_at timestamp with time zone, outbox_pending integer, outbox_oldest_age_seconds double precision, inbound_pending integer, inbound_oldest_age_seconds double precision, jobs_schema_present boolean, jobs_queued integer, job_oldest_queued_age_seconds double precision, dead_letter_count integer, worker_heartbeat_age_seconds double precision)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_window interval := pg_catalog.make_interval(secs => LEAST(GREATEST(COALESCE(p_dead_letter_window_seconds, 3600), 60), 604800));
  v_worked text[];
  v_expected text[] := pg_catalog.string_to_array(
    COALESCE(pg_catalog.current_setting('ludy.prober_modules', true), ''),
    ','
  );
BEGIN
  checked_at := pg_catalog.now();

  SELECT pg_catalog.count(*)::int INTO outbox_pending
  FROM (SELECT 1 FROM ludy_kernel.outbox_pending LIMIT 10000) s;
  SELECT GREATEST(EXTRACT(EPOCH FROM checked_at - p.enqueued_at)::double precision, 0) INTO outbox_oldest_age_seconds
  FROM ludy_kernel.outbox_pending p
  ORDER BY p.seq LIMIT 1;

  SELECT pg_catalog.count(*)::int INTO inbound_pending
  FROM (SELECT 1 FROM ludy_kernel.inbound_pending LIMIT 10000) s;
  SELECT EXTRACT(EPOCH FROM checked_at - i.received_at)::double precision INTO inbound_oldest_age_seconds
  FROM ludy_kernel.inbound_pending i ORDER BY i.seq LIMIT 1;

  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.worker_heartbeat h WHERE h.beat_at > checked_at - interval '1 hour' AND h.modules IS NULL) THEN
    SELECT pg_catalog.array_agg(DISTINCT m) INTO v_worked
    FROM ludy_kernel.worker_heartbeat h, pg_catalog.unnest(h.modules) m
    WHERE h.beat_at > checked_at - interval '7 days';
  END IF;

  jobs_schema_present := pg_catalog.to_regclass('ludy_jobs.job') IS NOT NULL;
  IF jobs_schema_present THEN
    SELECT pg_catalog.count(*)::int, EXTRACT(EPOCH FROM checked_at - pg_catalog.min(q.start_after))::double precision
    INTO jobs_queued, job_oldest_queued_age_seconds
    FROM (
      SELECT j.start_after FROM ludy_jobs.job j
      WHERE j.state IN ('created', 'retry') AND j.start_after <= checked_at
        AND (v_worked IS NULL OR pg_catalog.split_part(j.name, '-', 1) <> ALL (ARRAY['finance', 'social', 'ads', 'crm', 'notes', 'meetings', 'sign', 'hr', 'projects'])
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_worked)
             OR pg_catalog.split_part(j.name, '-', 1) = ANY (v_expected))
      ORDER BY j.start_after LIMIT 10000
    ) q;
    SELECT pg_catalog.count(*)::int INTO dead_letter_count
    FROM (
      SELECT 1 FROM ludy_jobs.job j
      WHERE j.state = 'failed' AND COALESCE(j.completed_on, j.created_on) > checked_at - v_window
      LIMIT 10000
    ) d;
  END IF;

  SELECT EXTRACT(EPOCH FROM checked_at - pg_catalog.max(h.beat_at))::double precision INTO worker_heartbeat_age_seconds
  FROM ludy_kernel.worker_heartbeat h;

  RETURN NEXT;
END $$;
-- migration-lint: cross-module #4870: keep prober-only execute privileges on ludy_kernel.health
REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #4870: revoke ludy_kernel.health from non-prober roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.health(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #4870: grant execute on ludy_kernel.health to ludy_prober
GRANT EXECUTE ON FUNCTION ludy_kernel.health(integer) TO ludy_prober;
