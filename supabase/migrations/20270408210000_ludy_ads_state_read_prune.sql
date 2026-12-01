-- SPDX-License-Identifier: AGPL-3.0-only
-- Retention pruning of ads object state-read rows in ludy_kernel.external_call (issue #3385, note #3419).
-- Each ads object state read (ads.object.sync_state) inserts a settled row keyed ads.state:<launch>:<ms>.
-- These definers let the nightly retention sweep prune settled state_read rows older than the retention window
-- through the system command ads.object.prune_state_reads, while:
--   1. Always keeping the newest settled state_read row of each launch (ordered by finished_at DESC, key DESC, id DESC)
--      so the Campaigns screen still knows when Ludy last asked the platform (#3419).
--   2. Never touching unsettled rows (started, ambiguous), recent rows, ads.launch:, ads.pause:, ads.manage:,
--      or any other module's external_call rows.
--   3. Keeping ludy_tenant without DELETE privilege on ludy_kernel.external_call: only ludy_worker runs these definers,
--      state_read_prune_due outside every context (ids only), and state_read_prune_org inside the org's system context.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #3385: partial index on settled ads state_read ledger rows for nightly pruning and launch state lookups
CREATE INDEX IF NOT EXISTS external_call_ads_state_read_idx
  ON ludy_kernel.external_call (org_id, finished_at DESC)
  WHERE module = 'ads' AND step = 'state_read' AND state IN ('succeeded', 'failed');

-- Active orgs with the Ads app on after p_after that have at least one prunable settled ads.state:<launch>:<ms> row
-- (more than one settled row for the same launch and the oldest older than p_before). Worker login only, outside every context.
CREATE OR REPLACE FUNCTION ludy_ads.state_read_prune_due(p_after uuid, p_before timestamptz, p_limit integer)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'ADS_STATE_READ_PRUNE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_before IS NULL OR p_before > pg_catalog.now() - interval '1 day' THEN
    RAISE EXCEPTION 'ADS_PRUNE_CUTOFF' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT d.org_id
  FROM (
    SELECT e.org_id
    FROM ludy_kernel.external_call e
    JOIN ludy_kernel.tenant t
      ON t.org_id = e.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'ads')
    WHERE e.module = 'ads'
      AND e.target = 'launch'
      AND e.step = 'state_read'
      AND e.state IN ('succeeded', 'failed')
      AND e.key ~ '^ads\.state:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
      AND e.org_id > COALESCE(p_after, '00000000-0000-0000-0000-000000000000'::uuid)
    GROUP BY e.org_id, pg_catalog.substr(e.key, 11, 36)
    HAVING pg_catalog.count(*) > 1 AND pg_catalog.min(e.finished_at) < p_before
  ) d
  GROUP BY d.org_id
  ORDER BY d.org_id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 1000);
END;
$$;
REVOKE ALL ON FUNCTION ludy_ads.state_read_prune_due(uuid, timestamptz, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.state_read_prune_due(uuid, timestamptz, integer) TO ludy_worker;

-- Deletes up to p_limit oldest settled ads.state:<launch>:<ms> rows of one org older than p_before,
-- always keeping the newest settled row of each launch. Runs only inside the system command ads.object.prune_state_reads
-- in the org's own system context.
CREATE OR REPLACE FUNCTION ludy_ads.state_read_prune_org(p_org_id uuid, p_before timestamptz, p_limit integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'ADS_STATE_READ_PRUNE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_before IS NULL OR p_before > pg_catalog.now() - interval '1 day' THEN
    RAISE EXCEPTION 'ADS_PRUNE_CUTOFF' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'ADS_PRUNE_LIMIT' USING ERRCODE = '22023';
  END IF;

  WITH ranked AS (
    SELECT
      e.id,
      e.finished_at,
      pg_catalog.row_number() OVER (
        PARTITION BY pg_catalog.substr(e.key, 11, 36)
        ORDER BY e.finished_at DESC, e.key DESC, e.id DESC
      ) AS rn
    FROM ludy_kernel.external_call e
    WHERE e.org_id = p_org_id
      AND e.module = 'ads'
      AND e.target = 'launch'
      AND e.step = 'state_read'
      AND e.state IN ('succeeded', 'failed')
      AND e.key ~ '^ads\.state:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:'
  ),
  doomed AS (
    SELECT r.id
    FROM ranked r
    WHERE r.rn > 1
      AND r.finished_at < p_before
    ORDER BY r.finished_at ASC, r.id ASC
    LIMIT p_limit
  )
  DELETE FROM ludy_kernel.external_call e
  USING doomed d
  WHERE e.org_id = p_org_id
    AND e.id = d.id
    AND e.module = 'ads'
    AND e.target = 'launch'
    AND e.step = 'state_read'
    AND e.state IN ('succeeded', 'failed')
    AND e.finished_at < p_before
    AND e.key ~ '^ads\.state:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:';

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;
REVOKE ALL ON FUNCTION ludy_ads.state_read_prune_org(uuid, timestamptz, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.state_read_prune_org(uuid, timestamptz, integer) TO ludy_worker;
