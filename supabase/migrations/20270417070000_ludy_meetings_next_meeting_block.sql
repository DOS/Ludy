-- SPDX-License-Identifier: AGPL-3.0-only
-- Next-meeting calendar block links (#6239, follow-up of #6186): tracks which manual calendar blocks came from which published meeting so two meetings on the same day never collide (L1) and stale org meeting titles on those blocks reset when the meeting is deleted, renamed, erased, or switched to attendees-only (L2). Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_meetings.next_meeting_block (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  meeting_id uuid NOT NULL,
  calendar_event_id uuid NOT NULL,
  user_id uuid NOT NULL,
  language text NOT NULL CHECK (language IN ('vi', 'en')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT next_meeting_block_meeting_fk FOREIGN KEY (org_id, meeting_id) REFERENCES ludy_meetings.meeting (org_id, id) ON DELETE CASCADE,
  CONSTRAINT next_meeting_block_event_fk FOREIGN KEY (org_id, calendar_event_id) REFERENCES ludy_kernel.calendar_event (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS next_meeting_block_event_uq ON ludy_meetings.next_meeting_block (org_id, calendar_event_id);
CREATE INDEX IF NOT EXISTS next_meeting_block_meeting_idx ON ludy_meetings.next_meeting_block (org_id, meeting_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_meetings.next_meeting_block');
REVOKE UPDATE ON ludy_meetings.next_meeting_block FROM ludy_tenant;

DROP POLICY IF EXISTS next_meeting_block_read ON ludy_meetings.next_meeting_block;
CREATE POLICY next_meeting_block_read ON ludy_meetings.next_meeting_block AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND ludy_meetings.is_meeting_recorder(org_id, meeting_id)
  );

DROP POLICY IF EXISTS next_meeting_block_insert ON ludy_meetings.next_meeting_block;
CREATE POLICY next_meeting_block_insert ON ludy_meetings.next_meeting_block AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND ludy_meetings.is_meeting_recorder(org_id, meeting_id)
  );

DROP POLICY IF EXISTS next_meeting_block_delete ON ludy_meetings.next_meeting_block;
CREATE POLICY next_meeting_block_delete ON ludy_meetings.next_meeting_block AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND ludy_meetings.is_meeting_recorder(org_id, meeting_id)
  );

-- Resets stale org meeting titles on manual calendar blocks linked to a meeting when the meeting is deleted, renamed, erased, or switched to attendees-only (#6239 L2). Zero runtime EXECUTE grants; invokes only BEFORE DELETE / AFTER UPDATE on ludy_meetings.meeting.
-- migration-lint: cross-module resets stale org title on ludy_kernel.calendar_event blocks linked via ludy_meetings.next_meeting_block when a meeting changes or is deleted (#6239).
CREATE OR REPLACE FUNCTION ludy_meetings.reset_next_meeting_block_titles()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_catalog.current_setting('ludy.org_purge', true) = OLD.org_id::text THEN
    RETURN OLD;
  END IF;

  UPDATE ludy_kernel.calendar_event e
     SET title = CASE WHEN b.language = 'en' THEN 'Next meeting' ELSE 'Họp tiếp' END
    FROM ludy_meetings.next_meeting_block b
   WHERE b.org_id = OLD.org_id
     AND b.meeting_id = OLD.id
     AND e.org_id = b.org_id
     AND e.id = b.calendar_event_id
     AND e.kind = 'manual'
     AND e.title IS DISTINCT FROM (CASE WHEN b.language = 'en' THEN 'Next meeting' ELSE 'Họp tiếp' END);

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.reset_next_meeting_block_titles() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.reset_next_meeting_block_titles() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS reset_next_meeting_block_titles_on_delete ON ludy_meetings.meeting;
CREATE TRIGGER reset_next_meeting_block_titles_on_delete
  BEFORE DELETE ON ludy_meetings.meeting
  FOR EACH ROW
  EXECUTE FUNCTION ludy_meetings.reset_next_meeting_block_titles();

DROP TRIGGER IF EXISTS reset_next_meeting_block_titles_on_update ON ludy_meetings.meeting;
CREATE TRIGGER reset_next_meeting_block_titles_on_update
  AFTER UPDATE OF title, visibility ON ludy_meetings.meeting
  FOR EACH ROW
  WHEN (OLD.title IS DISTINCT FROM NEW.title OR OLD.visibility IS DISTINCT FROM NEW.visibility)
  EXECUTE FUNCTION ludy_meetings.reset_next_meeting_block_titles();
