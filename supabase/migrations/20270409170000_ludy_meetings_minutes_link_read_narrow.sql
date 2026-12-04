-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy meetings, #5782 (a finding of the post-merge audit of #5228): the read and the update policies of ludy_meetings.minutes_link admitted every member of the org (owner, admin and member) to every
-- link row, whatever the meeting. Only the handlers decided who may see a link (the recorder, an owner or an admin: meetings.minutes_link.list, .org_list and .revoke), so a later query that
-- selected from the table would have shown a member the id, the meeting id and the view counts of every live link of the org, attendees-only meetings of other recorders included.
-- The two policies now say what the handlers already do: a link row is read and revoked by an owner or an admin of the org, and by a member who is the recorder of its meeting (is_meeting_recorder:
-- the org, the user and the acting role are checked inside it, as the insert policy's own use of it), in a user context. A viewer, an attendee who is not the recorder, an agent context (a member Vy
-- run included) and the system context read none, as before for the last two. The insert policy is not touched (the recorder alone, as it was). The public page reads a link through the definer
-- ludy_meetings.minutes_link_view, which no policy applies to; the guard trigger, the grants and the table are unchanged.
-- One visible change: a member who is not the recorder and asks to revoke a link of someone else's meeting now meets MINUTES_LINK_NOT_FOUND (404), as for a link that is not there, instead of
-- FORBIDDEN (403) that told them the link existed.
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS minutes_link_read ON ludy_meetings.minutes_link;
CREATE POLICY minutes_link_read ON ludy_meetings.minutes_link AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND (m.role IN ('owner', 'admin') OR (m.role = 'member' AND ludy_meetings.is_meeting_recorder(minutes_link.org_id, minutes_link.meeting_id)))));

DROP POLICY IF EXISTS minutes_link_update ON ludy_meetings.minutes_link;
CREATE POLICY minutes_link_update ON ludy_meetings.minutes_link AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND (m.role IN ('owner', 'admin') OR (m.role = 'member' AND ludy_meetings.is_meeting_recorder(minutes_link.org_id, minutes_link.meeting_id)))))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND (m.role IN ('owner', 'admin') OR (m.role = 'member' AND ludy_meetings.is_meeting_recorder(minutes_link.org_id, minutes_link.meeting_id)))));
