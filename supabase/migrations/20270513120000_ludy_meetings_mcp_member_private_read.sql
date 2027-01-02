-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy meetings: step 1 of #7647 (the first private MCP tools of a member), the database part. The invariants of step 0 (#7653) accept it unchanged.
-- A member-bound grant reads its member's OWN tasks and meetings, through rows of ludy_kernel.mcp_member_table and the read policies that go with them (ADR-0049, ADR-0051 decision 2; owner decision 2026-12-09):
--   ludy_meetings.is_mcp_member_meeting_reader(org, meeting)  a stable boolean definer asking the sealed member: true only for the recorder or an attendee (a meeting_reader row) of the meeting, an active
--                                                       owner, admin or member of the org of the context. It returns a boolean, never a row.
--   meeting, meeting_result, action_item                a read branch for the sealed member (a result and an item only once published); the person, company, Vy and briefing branches are restated unchanged.
--   ludy_kernel.task                                    a restrictive read policy: a sealed member reads only the tasks assigned to a seat they hold, never their reports' (every other context is untouched).
--   mcp_member_table                                    the four rows. Read only. Nothing else is listed; the notes metadata table follows in its own change.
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
      AND (
        EXISTS (SELECT 1 FROM ludy_meetings.meeting t WHERE t.org_id = p_org_id AND t.id = p_meeting_id AND t.recorder_user_id = m.user_id)
        OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = p_org_id AND r.meeting_id = p_meeting_id AND r.user_id = m.user_id)
      )
  ), false)
$$;
REVOKE ALL ON FUNCTION ludy_meetings.is_mcp_member_meeting_reader(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.is_mcp_member_meeting_reader(uuid, uuid) TO ludy_tenant;

-- migration-lint: cross-module #7647 add the sealed member's own-meeting read branch to ludy_meetings.meeting
DROP POLICY IF EXISTS meeting_read ON ludy_meetings.meeting;
CREATE POLICY meeting_read ON ludy_meetings.meeting AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      ludy_kernel.ctx_actor_type() = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = meeting.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')
      )
      AND (
        recorder_user_id = (SELECT ludy_kernel.ctx_user_id())
        OR (
          visibility = 'org'
          AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
        OR EXISTS (
          SELECT 1 FROM ludy_meetings.meeting_reader r
          WHERE r.org_id = meeting.org_id AND r.meeting_id = meeting.id AND r.user_id = (SELECT ludy_kernel.ctx_user_id())
        )
      )
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_verified() ->> 'kind') = 'mcp_company'
      AND visibility = 'org'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND ludy_meetings.is_org_minutes_meeting(org_id, id)
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_acting_user_id()) IS NOT NULL
      AND ludy_meetings.is_agent_meeting_reader(org_id, id)
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_briefing_user_id()) IS NOT NULL
      AND ludy_meetings.is_briefing_meeting_reader(org_id, id, (SELECT ludy_kernel.ctx_briefing_user_id()))
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_mcp_member_id()) IS NOT NULL
      AND ludy_meetings.is_mcp_member_meeting_reader(org_id, id)
    )
  );

-- migration-lint: cross-module #7647 add the sealed member's published-only own-meeting read branch to ludy_meetings.meeting_result
DROP POLICY IF EXISTS meeting_result_read ON ludy_meetings.meeting_result;
CREATE POLICY meeting_result_read ON ludy_meetings.meeting_result AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      ludy_meetings.is_meeting_recorder(org_id, meeting_id)
      OR (stage = 'published' AND ludy_meetings.is_meeting_reader(org_id, meeting_id))
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_verified() ->> 'kind') = 'mcp_company'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND ludy_meetings.is_org_minutes_meeting(org_id, meeting_id)
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_acting_user_id()) IS NOT NULL
      AND ludy_meetings.is_agent_meeting_reader(org_id, meeting_id)
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_briefing_user_id()) IS NOT NULL
      AND ludy_meetings.is_briefing_meeting_reader(org_id, meeting_id, (SELECT ludy_kernel.ctx_briefing_user_id()))
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_mcp_member_id()) IS NOT NULL
      AND ludy_meetings.is_mcp_member_meeting_reader(org_id, meeting_id)
    )
  );

-- migration-lint: cross-module #7647 add the sealed member's published-only own-meeting read branch to ludy_meetings.action_item
DROP POLICY IF EXISTS action_item_read ON ludy_meetings.action_item;
CREATE POLICY action_item_read ON ludy_meetings.action_item AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      ludy_meetings.is_meeting_recorder(org_id, meeting_id)
      OR (stage = 'published' AND ludy_meetings.is_meeting_reader(org_id, meeting_id))
    )
    OR (
      stage = 'published'
      AND flags = '[]'::jsonb
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_verified() ->> 'kind') = 'mcp_company'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND ludy_meetings.is_org_minutes_meeting(org_id, meeting_id)
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_acting_user_id()) IS NOT NULL
      AND ludy_meetings.is_agent_meeting_reader(org_id, meeting_id)
    )
    OR (
      stage = 'published'
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_briefing_user_id()) IS NOT NULL
      AND ludy_meetings.is_briefing_meeting_reader(org_id, meeting_id, (SELECT ludy_kernel.ctx_briefing_user_id()))
    )
    OR (
      stage = 'published'
      AND flags = '[]'::jsonb
      AND ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_mcp_member_id()) IS NOT NULL
      AND ludy_meetings.is_mcp_member_meeting_reader(org_id, meeting_id)
    )
  );

-- A sealed member reads only the tasks of a seat they hold. Another context reads as before (the first term is false for it).
-- migration-lint: cross-module #7647 a sealed member reads only the tasks of a seat they hold
DROP POLICY IF EXISTS mcp_member_own_task ON ludy_kernel.task;
-- migration-lint: cross-module #7647 a sealed member reads only the tasks of a seat they hold
CREATE POLICY mcp_member_own_task ON ludy_kernel.task AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_mcp_member_id()) IS NULL
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.position p
      WHERE p.org_id = task.org_id AND p.id = task.assignee_position_id AND p.holder_user_id = (SELECT ludy_kernel.ctx_mcp_member_id())
    )
  );

-- migration-lint: cross-module #7647 the member catalog lists the tables of a member's own tasks and meetings
INSERT INTO ludy_kernel.mcp_member_table (table_name, mode, adr) VALUES
  ('ludy_kernel.task', 'read', 'ADR-0049 decision 2'),
  ('ludy_meetings.meeting', 'read', 'ADR-0049 decision 2'),
  ('ludy_meetings.meeting_result', 'read', 'ADR-0049 decision 2'),
  ('ludy_meetings.action_item', 'read', 'ADR-0049 decision 2')
ON CONFLICT (table_name) DO NOTHING;
