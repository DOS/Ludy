-- SPDX-License-Identifier: AGPL-3.0-only
-- A member-bound MCP grant no longer reads a meeting whose text retention has passed (#8884, hardening; ADR-0051, #3790 "the database should hold the line itself").
-- ludy_meetings.is_mcp_member_meeting_reader (20270516070000_ludy_meetings_mcp_member_private_read.sql) says true for the recorder or an attendee of a meeting, and the member branches of the read policies on
-- meeting, meeting_result and action_item rely on it; unlike the company branch (ludy_meetings.is_org_minutes_meeting), it never looked at text_retention_date. Only the query (meetings.mcp.my_meetings) filtered an
-- expired meeting out, so nothing leaked, but a later member-grant query, or a change to this one, would have read expired minutes through row security. Restated with the company branch's condition on the
-- meeting itself (NULL, or a day after today in Asia/Ho_Chi_Minh), so a meeting whose retention day is today is no longer read either: the day it expires, as the nightly purge counts it, and as the person and the
-- company branches already read it. The function is a stable boolean definer asking the sealed member, as before: true only for the recorder or an attendee (a meeting_reader row) of an unexpired meeting, an
-- active owner, admin or member of the org of the context. Its signature, its language, its search_path and its grants (execute to ludy_tenant alone) are as they were. The three policies call it unchanged.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.is_mcp_member_meeting_reader(p_org_id uuid, p_meeting_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE((
    SELECT true
    FROM ludy_kernel.tenant_member m
    WHERE p_org_id = ludy_kernel.ctx_org_id()
      AND m.org_id = p_org_id
      AND m.user_id = ludy_kernel.ctx_mcp_member_id()
      AND m.role IN ('owner', 'admin', 'member')
      AND EXISTS (
        SELECT 1 FROM ludy_meetings.meeting t
        WHERE t.org_id = p_org_id
          AND t.id = p_meeting_id
          AND (t.text_retention_date IS NULL OR t.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
          AND (
            t.recorder_user_id = m.user_id
            OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = p_org_id AND r.meeting_id = p_meeting_id AND r.user_id = m.user_id)
          )
      )
  ), false)
$$;
REVOKE ALL ON FUNCTION ludy_meetings.is_mcp_member_meeting_reader(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.is_mcp_member_meeting_reader(uuid, uuid) TO ludy_tenant;
