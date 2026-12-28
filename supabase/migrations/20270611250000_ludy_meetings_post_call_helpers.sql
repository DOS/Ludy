-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only scalar SECURITY DEFINER helpers for post-call private Vy transcription (#13450, Epic #13392):
--   ludy_meetings.meeting_post_call_owner      resolves recorder_user_id (uuid only) authoritatively from
--                                              ludy_meetings.meeting so the worker never trusts event payloads.
--   ludy_meetings.meeting_post_call_mark_used  stamps audio_used_at under the meeting's live advisory lock
--                                              once automated post-call transcription starts.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_post_call_owner(p_org_id uuid, p_meeting_id uuid, p_require_unused boolean DEFAULT true)
RETURNS TABLE (recorder_user_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org_id AND t.status = 'active') THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT m.recorder_user_id
  FROM ludy_meetings.meeting m
  JOIN ludy_kernel.tenant_member tm
    ON tm.org_id = m.org_id
   AND tm.user_id = m.recorder_user_id
   AND tm.role IN ('owner', 'admin', 'member')
  WHERE m.org_id = p_org_id
    AND m.id = p_meeting_id
    AND (NOT p_require_unused OR m.audio_used_at IS NULL)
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
    AND (
      NOT p_require_unused
      OR NOT EXISTS (
        SELECT 1 FROM ludy_meetings.transcript_segment ts
        WHERE ts.org_id = m.org_id AND ts.meeting_id = m.id
      )
    )
  LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_owner(uuid, uuid, boolean) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_post_call_owner(uuid, uuid, boolean) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_post_call_owner(uuid, uuid, boolean) TO ludy_worker;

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
     SET audio_used_at = COALESCE(audio_used_at, pg_catalog.now())
   WHERE org_id = p_org_id
     AND id = p_meeting_id;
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
