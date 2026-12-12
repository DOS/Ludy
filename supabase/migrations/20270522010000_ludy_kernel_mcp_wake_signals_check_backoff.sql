-- SPDX-License-Identifier: AGPL-3.0-only
-- A quiet grant is looked at every fifteen minutes, not five (#8201, P5/F16): every signal look writes audit rows (the runtime audits every command, the system ones included), and a company grant with nothing
-- new rewrote the same ones every five minutes for ever. The gate stays the database's own: mcp_wake_due and enter_mcp_wake_company_context both let a grant be entered only once signals_checked_at is five
-- minutes old, and only this function moves it. So when the look finds nothing new for the grant, and no wake was stored for it in the last thirty minutes, it stamps the check ten minutes AHEAD: the grant is next
-- due fifteen minutes after this look. A grant with news, one woken lately, or one whose org holds an unanswered conversation with a reply window still open (a customer's new message must not wait behind the
-- backoff) keeps the five-minute cadence. Only this function decides the stamp, from what it found itself (the caller passes none), and it is never more than ten minutes ahead. A decided proposal wakes its grant directly
-- (the kernel.proposal.decided event), not through this look. Nothing here lets a context be entered sooner; it only waits longer. Same signature, grants and body as before otherwise. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_signals_check(p_grant_id uuid, p_keys text[], p_complete text[])
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.mcp_wake_system();
  v_new text[];
  v_now timestamptz := pg_catalog.clock_timestamp();
  -- Bound before the query, so the planner sees a value and uses agent_wake_delivery_grant_idx (as mcp_wake_since_bind does).
  v_since timestamptz := pg_catalog.clock_timestamp() - interval '30 minutes';
  v_week timestamptz := pg_catalog.clock_timestamp() - interval '7 days';
  v_quiet boolean;
BEGIN
  IF p_keys IS NULL OR p_complete IS NULL OR pg_catalog.cardinality(p_keys) > 200 OR pg_catalog.cardinality(p_complete) > 10 THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  DELETE FROM ludy_kernel.agent_wake_signal_seen s
  WHERE s.org_id = v_org AND s.grant_id = p_grant_id AND NOT (s.key = ANY (p_keys)) AND pg_catalog.split_part(s.key, ':', 1) = ANY (p_complete);
  UPDATE ludy_kernel.agent_wake_signal_seen s SET last_seen_at = v_now WHERE s.org_id = v_org AND s.grant_id = p_grant_id AND s.key = ANY (p_keys);
  SELECT COALESCE(pg_catalog.array_agg(k ORDER BY k), ARRAY[]::text[]) INTO v_new
  FROM pg_catalog.unnest(p_keys) AS k
  WHERE NOT EXISTS (SELECT 1 FROM ludy_kernel.agent_wake_signal_seen s WHERE s.org_id = v_org AND s.grant_id = p_grant_id AND s.key = k);
  v_quiet := pg_catalog.cardinality(v_new) = 0
    AND NOT EXISTS (SELECT 1 FROM ludy_kernel.agent_wake_delivery d WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.created_at >= v_since)
    -- Bound by last_message_at so conversation_list_idx (org_id, status, last_message_at DESC) serves it: a reply window is at most seven days.
    AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = v_org AND c.status = 'new' AND c.last_message_at >= v_week AND c.reply_window_until > v_now);
  UPDATE ludy_kernel.agent_grant_wake w
  SET signals_checked_at = CASE WHEN v_quiet THEN v_now + interval '10 minutes' ELSE v_now END
  WHERE w.org_id = v_org AND w.grant_id = p_grant_id;
  RETURN v_new;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_signals_check(uuid, text[], text[]) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_signals_check(uuid, text[], text[]) TO ludy_worker;
