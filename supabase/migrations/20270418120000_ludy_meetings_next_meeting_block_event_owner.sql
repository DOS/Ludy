-- SPDX-License-Identifier: AGPL-3.0-only
-- Tightens ludy_meetings.next_meeting_block INSERT RLS and reset_next_meeting_block_titles() (#6307, follow-up to #6239):
-- verifies the linked ludy_kernel.calendar_event belongs to the inserting user and is a manual block, and scopes trigger title resets to e.user_id = b.user_id. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS next_meeting_block_insert ON ludy_meetings.next_meeting_block;
-- migration-lint: cross-module verifies the linked ludy_kernel.calendar_event belongs to the inserting user and is a manual block (#6307).
CREATE POLICY next_meeting_block_insert ON ludy_meetings.next_meeting_block AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
    AND ludy_meetings.is_meeting_recorder(org_id, meeting_id)
    AND EXISTS (
      SELECT 1
        FROM ludy_kernel.calendar_event e
       WHERE e.org_id = next_meeting_block.org_id
         AND e.id = next_meeting_block.calendar_event_id
         AND e.user_id = next_meeting_block.user_id
         AND e.kind = 'manual'
    )
  );

-- Resets stale org meeting titles on manual calendar blocks linked to a meeting when the meeting is deleted, renamed, erased, or switched to attendees-only (#6239, #6307). Zero runtime EXECUTE grants; invokes only BEFORE DELETE / AFTER UPDATE on ludy_meetings.meeting.
-- migration-lint: cross-module resets stale org title on ludy_kernel.calendar_event blocks owned by the link user when a meeting changes or is deleted (#6239, #6307).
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
     AND e.user_id = b.user_id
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
