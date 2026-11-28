-- SPDX-License-Identifier: AGPL-3.0-only
-- The draft cap reads its UTC day after the org's lock, and the day never moves back (#3253, follow-up of the shared-core review of #5261).
--
-- `mcp_drafts_charge` (20270403000000) read the clock before it took the per-org advisory lock. A call that read its time just before midnight UTC and got the lock after a call of the new day had
-- charged would find the grant's `drafts_day` ahead of its own day, treat the counter as a stale one, and write the old day back with a count of 1: a few extra drafts passed that day. Here the clock is
-- read once the lock is held, and the day is never earlier than the latest day any grant of the org recorded, so a charge cannot roll the counter back: it counts against the recorded day instead.
-- Everything else is as before: same signature, error codes (MCP_INVALID, 22023), SECURITY DEFINER, search_path, FOR NO KEY UPDATE, and EXECUTE for ludy_app alone. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_drafts_charge(p_grant_id uuid, p_org_id uuid, p_grant_cap integer, p_org_cap integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz;
  v_today date;
  v_latest date;
  v_grant_used integer;
  v_org_used bigint;
  v_wait integer;
BEGIN
  IF p_grant_id IS NULL OR p_org_id IS NULL OR p_grant_cap IS NULL OR p_grant_cap NOT BETWEEN 1 AND 100000
     OR p_org_cap IS NULL OR p_org_cap NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('mcp.drafts:' || p_org_id::text, 0));
  -- The clock is read with the lock held, so a call that waited for it sees the day a charge before it recorded. The day never goes back below the latest one recorded for the org.
  v_now := pg_catalog.clock_timestamp();
  v_today := (v_now AT TIME ZONE 'UTC')::date;
  SELECT pg_catalog.max(g.drafts_day) INTO v_latest FROM ludy_kernel.agent_grant g WHERE g.org_id = p_org_id;
  IF v_latest IS NOT NULL AND v_latest > v_today THEN
    v_today := v_latest;
  END IF;
  SELECT CASE WHEN g.drafts_day = v_today THEN g.drafts_used ELSE 0 END INTO v_grant_used
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = p_org_id AND g.id = p_grant_id AND g.revoked_at IS NULL
  FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MCP_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(pg_catalog.sum(CASE WHEN g.drafts_day = v_today THEN g.drafts_used ELSE 0 END), 0) INTO v_org_used
  FROM ludy_kernel.agent_grant g
  WHERE g.org_id = p_org_id;
  IF v_grant_used >= p_grant_cap OR v_org_used >= p_org_cap THEN
    -- The seconds to the next midnight UTC, at least one.
    v_wait := GREATEST(1, pg_catalog.ceil(pg_catalog.date_part('epoch', (((v_today + 1)::timestamp AT TIME ZONE 'UTC') - v_now)))::integer);
    RETURN v_wait;
  END IF;
  UPDATE ludy_kernel.agent_grant g
  SET drafts_used = CASE WHEN g.drafts_day = v_today THEN g.drafts_used + 1 ELSE 1 END,
      drafts_day = v_today
  WHERE g.org_id = p_org_id AND g.id = p_grant_id
    AND (g.drafts_day IS NULL OR g.drafts_day <= v_today);
  RETURN 0;
END
$$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_drafts_charge(uuid, uuid, integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_drafts_charge(uuid, uuid, integer, integer) FROM %I', v_role);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_drafts_charge(uuid, uuid, integer, integer) TO ludy_app;
