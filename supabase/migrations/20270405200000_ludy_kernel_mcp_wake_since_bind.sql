-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #4629, follow-up from Platform PO review of #4549): bind PL/pgSQL timestamp variables
-- instead of calling VOLATILE pg_catalog.clock_timestamp() directly in indexed agent_wake_delivery predicates
-- so PostgreSQL 17 uses agent_wake_delivery_grant_idx (org_id, grant_id, created_at DESC) as an Index Cond
-- instead of scanning the grant's full 30-day delivery history with a heap Filter.
--
-- Also tightens the FOR UPDATE row lock on agent_grant_wake in mcp_wake_enqueue (minutes cap) and mcp_wake_test
-- with AND w.enabled and an IF NOT FOUND guard raising MCP_WAKE_GRANT (22023) against concurrent mcp_wake_clear
-- or disable.
--
-- Restates whole:
--   1. ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) from 20270318060000_ludy_kernel_mcp_wake_minutes_cap.sql
--   2. ludy_kernel.mcp_wake_test(uuid) from 20261225030000_crove_kernel_mcp_wake_member.sql (rebranded in 20270315090000)
--   3. ludy_kernel.mcp_wake_record(uuid, text, integer) from 20261224000000_crove_kernel_mcp_wake_delivery.sql (rebranded in 20270315090000)
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_enqueue(p_id uuid, p_grant_id uuid, p_type text, p_body jsonb, p_keys text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.mcp_wake_system();
  v_user uuid;
  v_kind text;
  v_scopes text[];
  v_scope text;
  v_row ludy_kernel.agent_grant_wake%ROWTYPE;
  v_count integer;
  v_hour integer;
  v_same integer;
  v_meeting text;
  v_since timestamptz;
BEGIN
  SELECT g.user_id, g.kind, g.scopes INTO v_user, v_kind, v_scopes
  FROM ludy_kernel.agent_grant_wake w JOIN ludy_kernel.agent_grant g ON g.org_id = w.org_id AND g.id = w.grant_id
  WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled;
  IF NOT FOUND OR NOT ludy_kernel.mcp_grant_standing(p_grant_id, v_org, v_user) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  -- A member-bound grant gets no signal and no minutes event: no id of business data leaves for a receiver that only reads what a member reads (the hold of 2026-11-13).
  IF p_type IN ('signal.fired', 'meetings.minutes_published') AND v_kind = 'member' THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  -- An event of a line's own type goes only to a company grant that holds the line's write scope (with the read scope, as every write scope comes): a member-bound grant, a grant of another line and a read-only
  -- grant are refused, so no id of the line's data leaves for a receiver that may not read it.
  IF p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published') THEN
    SELECT t.scope INTO v_scope FROM ludy_kernel.mcp_wake_event_type t WHERE t.type = p_type;
    IF NOT FOUND OR v_kind <> 'company' OR NOT (v_scope = ANY (v_scopes)) OR NOT ('ludy.read' = ANY (v_scopes)) THEN
      RAISE EXCEPTION 'MCP_WAKE_SCOPE' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_keys IS NOT NULL AND pg_catalog.cardinality(p_keys) > 20 THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_keys IS NOT NULL AND p_type IN ('schedule.due', 'ping', 'meetings.minutes_published') THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  -- A line event carries exactly one key, the type's own name (dots as underscores), an item and the day of its window: the item's "seen" rule, kept with the event.
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published')
     AND (pg_catalog.cardinality(p_keys) <> 1 OR p_keys[1] IS NULL
          OR p_keys[1] !~ ('^' || pg_catalog.replace(p_type, '.', '_') || '(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}:[0-9]{4}-[0-9]{2}-[0-9]{2}$')) THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'schedule.due' THEN
    SELECT w.* INTO v_row FROM ludy_kernel.agent_grant_wake w
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.schedule <> 'off' AND w.next_due_at IS NOT NULL AND w.next_due_at <= pg_catalog.clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;
  -- The line's key first: a key already seen stores nothing, whatever two sweeps did at the same time.
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published') THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) VALUES (v_org, p_grant_id, p_keys[1])
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
      RETURN false;
    END IF;
  END IF;
  -- The minutes event is capped, so a member who publishes the minutes of a meeting again and again (a draft saved and published in a loop costs nothing) cannot make every company grant's agent
  -- run, and the owner pay for it, once per publish (#4535). Per grant, over the last hour: at most 3 wakes for one meeting (its first publish and two corrections) and at most 60 for all meetings.
  -- A wake over the cap stores nothing and answers false, as a retry of a stored one does: it is a nudge, and the agent reads the current minutes through the tool when it acts. One enqueue at a time per
  -- grant (the grant's wake row, as the test ping takes it) so two at once cannot both pass the count.
  IF p_type = 'meetings.minutes_published' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_meeting := p_body #>> '{data,meeting_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,meeting_id}' IS NOT DISTINCT FROM v_meeting))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'meetings.minutes_published' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_meeting IS NOT NULL AND v_same >= 3) THEN
      RETURN false;
    END IF;
  END IF;
  INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body) VALUES (v_org, p_id, p_grant_id, p_type, p_body)
  ON CONFLICT (org_id, id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RETURN false;
  END IF;
  IF p_type = 'schedule.due' THEN
    UPDATE ludy_kernel.agent_grant_wake w SET
      next_due_at = ludy_kernel.mcp_wake_next_due(v_row.schedule, v_row.schedule_minute, v_row.schedule_weekday, pg_catalog.clock_timestamp()),
      updated_at = pg_catalog.clock_timestamp()
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id;
  ELSIF p_keys IS NOT NULL AND p_type = 'signal.fired' THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) SELECT v_org, p_grant_id, k FROM pg_catalog.unnest(p_keys) AS k
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- test: the gate, and at most ten pings an hour per grant besides the one a minute.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_test(p_grant_id uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_grant_user uuid;
  v_id uuid := ludy_kernel.uuid_v7();
  v_now timestamptz;
  v_since_minute timestamptz;
  v_since_hour timestamptz;
BEGIN
  PERFORM ludy_kernel.mcp_wake_gate(p_grant_id);
  SELECT g.user_id INTO v_grant_user
  FROM ludy_kernel.agent_grant_wake w JOIN ludy_kernel.agent_grant g ON g.org_id = w.org_id AND g.id = w.grant_id
  WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled;
  IF NOT FOUND OR NOT ludy_kernel.mcp_grant_standing(p_grant_id, v_org, v_grant_user) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  v_now := pg_catalog.clock_timestamp();
  v_since_minute := v_now - interval '1 minute';
  v_since_hour := v_now - interval '1 hour';
  IF EXISTS (
    SELECT 1 FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'ping' AND d.created_at > v_since_minute
  ) OR (
    SELECT pg_catalog.count(*) FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'ping' AND d.created_at > v_since_hour
  ) >= 10 THEN
    RAISE EXCEPTION 'MCP_WAKE_TOO_SOON' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body, queued_at)
  VALUES (
    v_org, v_id, p_grant_id, 'ping',
    pg_catalog.jsonb_build_object(
      'id', v_id, 'type', 'ping',
      'created_at', pg_catalog.to_char(pg_catalog.clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'org', v_org, 'grant', p_grant_id, 'data', '{}'::jsonb),
    pg_catalog.clock_timestamp() - interval '3 minutes'
  );
  RETURN v_id;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_test(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_test(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_test(uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- record: settle an attempt and prune settled deliveries older than 30 days.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_record(p_id uuid, p_outcome text, p_code integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.mcp_wake_system();
  v_grant uuid;
  v_retention_cutoff timestamptz;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('sent', 'retry', 'failed', 'dropped', 'expired') OR (p_code IS NOT NULL AND p_code NOT BETWEEN 100 AND 599) THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  UPDATE ludy_kernel.agent_wake_delivery d SET
    status = CASE p_outcome WHEN 'sent' THEN 'sent' WHEN 'failed' THEN 'failed' WHEN 'expired' THEN 'failed' WHEN 'dropped' THEN 'dropped' ELSE d.status END,
    attempts = d.attempts + CASE WHEN p_outcome IN ('dropped', 'expired') THEN 0 ELSE 1 END,
    last_code = p_code,
    sent_at = CASE WHEN p_outcome = 'sent' THEN pg_catalog.clock_timestamp() ELSE d.sent_at END
  WHERE d.org_id = v_org AND d.id = p_id AND d.status = 'queued'
  RETURNING d.grant_id INTO v_grant;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF p_outcome = 'sent' THEN
    UPDATE ludy_kernel.agent_grant_wake w SET last_delivery_at = pg_catalog.clock_timestamp(), last_status = 'sent', consecutive_failures = 0, failing_since = NULL
    WHERE w.org_id = v_org AND w.grant_id = v_grant;
  ELSIF p_outcome IN ('retry', 'failed') THEN
    UPDATE ludy_kernel.agent_grant_wake w SET
      last_status = 'failed',
      consecutive_failures = w.consecutive_failures + 1,
      failing_since = COALESCE(w.failing_since, pg_catalog.clock_timestamp())
    WHERE w.org_id = v_org AND w.grant_id = v_grant;
    UPDATE ludy_kernel.agent_grant_wake w SET enabled = false, paused_reason = 'failing'
    WHERE w.org_id = v_org AND w.grant_id = v_grant AND w.enabled AND w.failing_since <= pg_catalog.clock_timestamp() - interval '7 days';
  END IF;
  -- The log of a grant's deliveries is kept for 30 days once settled.
  v_retention_cutoff := pg_catalog.clock_timestamp() - interval '30 days';
  DELETE FROM ludy_kernel.agent_wake_delivery d
  WHERE d.org_id = v_org AND d.grant_id = v_grant AND d.status <> 'queued' AND d.created_at < v_retention_cutoff;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_record(uuid, text, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_record(uuid, text, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_record(uuid, text, integer) TO ludy_worker;
