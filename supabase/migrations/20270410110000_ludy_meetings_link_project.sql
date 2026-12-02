-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #5887, ADR-0024, ADR-0047, ADR-0048): a meeting may link to a project of the Projects module, next to a party, a deal and a calendar event.
-- Idempotent; applied files stay untouched.
--
-- ludy_meetings.meeting_link.project_id  the project a meeting belongs to; at most one project per meeting.
--   - No foreign key: a module names only its own schema and the kernel's (plan 5.4, ADR-0031), so the project is checked through the Projects module's query when
--     a link is added (a deployment without Projects cannot link one), as a deal is through the CRM module's. A project that is deleted later leaves its link
--     behind: the link names an id and no text, the project page never lists it, and the recorder can remove it.
--   - Nothing else about the table changes: the policies (the readers of the meeting read its links, its recorder inserts and deletes them), the revoked UPDATE,
--     the export function (SETOF the table, so the new column is carried with the shared meetings' links) and the cascade with the meeting stay as they are.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.meeting_link ADD COLUMN IF NOT EXISTS project_id uuid;

-- Exactly one target a link: the same rule, with the project among them.
ALTER TABLE ludy_meetings.meeting_link DROP CONSTRAINT IF EXISTS meeting_link_one_target;
ALTER TABLE ludy_meetings.meeting_link ADD CONSTRAINT meeting_link_one_target CHECK (
  ((party_id IS NOT NULL)::integer + (deal_id IS NOT NULL)::integer + (calendar_event_id IS NOT NULL)::integer + (project_id IS NOT NULL)::integer) = 1
);

-- One project per meeting, and the page of a project lists its meetings.
CREATE UNIQUE INDEX IF NOT EXISTS meeting_link_project_uq ON ludy_meetings.meeting_link (org_id, meeting_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS meeting_link_project_idx ON ludy_meetings.meeting_link (org_id, project_id) WHERE project_id IS NOT NULL;
