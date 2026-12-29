-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only scalar SECURITY DEFINER post-call meeting helpers (#13488, Refs #13450, #13392):
--   ludy_meetings.meeting_post_call_lock       acquires FOR SHARE on ludy_meetings.meeting (serializing with
--                                              meetings.transcript.redact, ludy_meetings.personal_erase, and
--                                              meetings.meeting.delete) and verifies the meeting still exists,
--                                              is within retention, has audio + key, and still belongs to the
--                                              expected active recorder. Returns boolean only (zero text).
--   ludy_meetings.meeting_post_call_mark_used  restated from 20270612030000 to atomically claim audio_used_at
--                                              only when audio_used_at IS NULL and no transcript_segment exists,
--                                              preventing duplicate billing when concurrent autoStart jobs race.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_post_call_lock(
  p_org_id uuid,
  p_meeting_id uuid,
  p_recorder_user_id uuid
)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_meeting_id IS NULL OR p_recorder_user_id IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org_id AND t.status = 'active') THEN
    RETURN false;
  END IF;
  -- Lock the meeting row FOR SHARE first so concurrent meetings.transcript.redact, personal_erase, or
  -- meetings.meeting.delete (which hold FOR NO KEY UPDATE / FOR UPDATE on meeting) finish and commit
  -- before we check the meeting state and the bound source transcript result row.
  PERFORM 1
  FROM ludy_meetings.meeting m
  WHERE m.org_id = p_org_id
    AND m.id = p_meeting_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting m
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = m.org_id
     AND tm.user_id = m.recorder_user_id
     AND tm.role IN ('owner', 'admin', 'member')
    WHERE m.org_id = p_org_id
      AND m.id = p_meeting_id
      AND m.recorder_user_id = p_recorder_user_id
      AND m.audio_retention_date > v_today
      AND (m.text_retention_date IS NULL OR m.text_retention_date > v_today)
      AND EXISTS (
        SELECT 1 FROM ludy_meetings.audio_segment s
        WHERE s.org_id = m.org_id AND s.meeting_id = m.id
      )
      AND EXISTS (
        SELECT 1 FROM ludy_meetings.media_key k
        WHERE k.org_id = m.org_id AND k.meeting_id = m.id AND k.kind = 'audio'
      )
  );
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_lock(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_lock(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_post_call_lock(uuid, uuid, uuid) TO ludy_worker;

-- Restated from 20270612030000_ludy_meetings_post_call_helpers.sql: atomic one-time claim on audio_used_at IS NULL
-- so two concurrent autoStart jobs (e.g., deferred busy job racing a late complete-upload event) never double-bill.
CREATE OR REPLACE FUNCTION ludy_meetings.meeting_post_call_mark_used(p_org_id uuid, p_meeting_id uuid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_updated integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('meetings.live:' || pg_catalog.lower(p_org_id::text) || ':' || pg_catalog.lower(p_meeting_id::text), 0)
  );
  UPDATE ludy_meetings.meeting
     SET audio_used_at = pg_catalog.now()
   WHERE org_id = p_org_id
     AND id = p_meeting_id
     AND audio_used_at IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM ludy_meetings.transcript_segment ts
       WHERE ts.org_id = p_org_id AND ts.meeting_id = p_meeting_id
     );
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_mark_used(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_mark_used(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_post_call_mark_used(uuid, uuid) TO ludy_worker;
