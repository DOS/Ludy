-- SPDX-License-Identifier: AGPL-3.0-only
-- ADR-0063 (#5914, Slice B, M6): id-only marker on an attendees-only meeting indicating its
-- published minutes were attached to HR. Holds no HR identifier, cascades on meeting delete,
-- and is visible strictly to the meeting's recorder, owners, and admins in a user context.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_meetings.minutes_hr_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  meeting_id uuid NOT NULL,
  -- Opaque HR copy id without a cross-module FK; the HR copy survives meeting deletion.
  copy_id uuid NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT minutes_hr_link_meeting_fk FOREIGN KEY (org_id, meeting_id)
    REFERENCES ludy_meetings.meeting (org_id, id) ON DELETE CASCADE,
  CONSTRAINT minutes_hr_link_copy_uq UNIQUE (org_id, copy_id)
);

CREATE INDEX IF NOT EXISTS minutes_hr_link_meeting_idx
  ON ludy_meetings.minutes_hr_link (org_id, meeting_id, created_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_meetings.minutes_hr_link');
SELECT ludy_kernel.agent_write_guard_install('ludy_meetings.minutes_hr_link');
REVOKE ALL ON TABLE ludy_meetings.minutes_hr_link FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_meetings.minutes_hr_link TO ludy_tenant;

DROP POLICY IF EXISTS minutes_hr_link_read ON ludy_meetings.minutes_hr_link;
CREATE POLICY minutes_hr_link_read ON ludy_meetings.minutes_hr_link AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_hr_link.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND (
          m.role IN ('owner', 'admin')
          OR (m.role = 'member' AND ludy_meetings.is_meeting_recorder(minutes_hr_link.org_id, minutes_hr_link.meeting_id))
        )
    )
  );

DROP POLICY IF EXISTS minutes_hr_link_insert ON ludy_meetings.minutes_hr_link;
CREATE POLICY minutes_hr_link_insert ON ludy_meetings.minutes_hr_link AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_hr_link.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin')
    )
    AND minutes_hr_link.created_by = (SELECT ludy_kernel.ctx_user_id())
    AND ludy_meetings.is_meeting_recorder(minutes_hr_link.org_id, minutes_hr_link.meeting_id)
    AND EXISTS (
      SELECT 1
      FROM ludy_meetings.meeting mtg
      WHERE mtg.org_id = minutes_hr_link.org_id
        AND mtg.id = minutes_hr_link.meeting_id
        AND mtg.visibility = 'attendees'
    )
    AND minutes_hr_link.created_at BETWEEN pg_catalog.now() - pg_catalog.make_interval(mins => 1) AND pg_catalog.now() + pg_catalog.make_interval(mins => 1)
  );

DROP POLICY IF EXISTS minutes_hr_link_delete ON ludy_meetings.minutes_hr_link;
CREATE POLICY minutes_hr_link_delete ON ludy_meetings.minutes_hr_link AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = minutes_hr_link.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND (
          m.role IN ('owner', 'admin')
          OR (m.role = 'member' AND ludy_meetings.is_meeting_recorder(minutes_hr_link.org_id, minutes_hr_link.meeting_id))
        )
    )
  );
