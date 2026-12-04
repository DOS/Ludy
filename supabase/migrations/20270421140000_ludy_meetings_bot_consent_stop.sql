-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #6083 (L4b-5 of ADR-0052, step 2 of 3: step 1 pre-registered the app-executable definers in org-app-public-definers). Idempotent; applied files stay untouched.
--
-- Consent in the call, one-click stop and delete, and dropped-stream capture end:
--   * bot_session_confirm_notice(meeting): the recorder's own context. Stamps notice_confirmed_at once on an open waiting/claimed session with an open bot capture, unblocking meetings.bot.chunk.
--   * bot_session_end(meeting): the recorder's own context. Ends any open waiting/claimed bot_session for the meeting and clears token_hash/token_expires_at so any in-flight bot token is dead at once.
--   * bot_session_status(meeting): the recorder's own context (STABLE). Returns non-secret scalar status fields and live capture/chunk counts for meetings.bot.status (no text columns).
--   * bot_session_end_system(org, session, meeting): the worker login alone (ludy_worker, system context). Ends a specific open bot_session when the bot stream drops or stops.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- bot_session_confirm_notice
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_confirm_notice(p_meeting uuid)
RETURNS TABLE (session_id uuid, notice_confirmed_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'BOT_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    UPDATE ludy_meetings.bot_session s
       SET notice_confirmed_at = COALESCE(s.notice_confirmed_at, pg_catalog.now())
     WHERE s.org_id = v_org
       AND s.meeting_id = p_meeting
       AND s.recorder_user_id = v_user
       AND s.status IN ('waiting', 'claimed')
       AND (
         (s.status = 'waiting' AND s.expires_at > pg_catalog.clock_timestamp())
         OR (s.status = 'claimed' AND s.token_hash IS NOT NULL AND s.token_expires_at > pg_catalog.clock_timestamp())
       )
       AND ludy_kernel.org_app_on(s.org_id, 'meetings')
       AND EXISTS (
         SELECT 1
           FROM ludy_meetings.capture_session c
          WHERE c.org_id = s.org_id
            AND c.meeting_id = s.meeting_id
            AND c.kind = 'bot'
            AND c.ended_at IS NULL
       )
    RETURNING s.id, s.notice_confirmed_at;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_confirm_notice(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_confirm_notice(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_confirm_notice(uuid) TO ludy_tenant, ludy_app;

-- ---------------------------------------------------------------------------
-- bot_session_end
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_end(p_meeting uuid)
RETURNS TABLE (session_id uuid, ended_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'BOT_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    UPDATE ludy_meetings.bot_session s
       SET status = 'ended',
           ended_at = COALESCE(s.ended_at, pg_catalog.now()),
           token_hash = NULL,
           token_expires_at = NULL
     WHERE s.org_id = v_org
       AND s.meeting_id = p_meeting
       AND s.recorder_user_id = v_user
       AND s.status IN ('waiting', 'claimed')
    RETURNING s.id, s.ended_at;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_end(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_end(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_end(uuid) TO ludy_tenant, ludy_app;

-- ---------------------------------------------------------------------------
-- bot_session_status
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_status(p_meeting uuid)
RETURNS TABLE (
  session_id uuid,
  status_code smallint,
  created_at timestamptz,
  expires_at timestamptz,
  claimed_at timestamptz,
  notice_confirmed_at timestamptz,
  ended_at timestamptz,
  capture_open boolean,
  capture_lost boolean,
  chunk_count integer
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'BOT_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT s.id,
           CASE s.status WHEN 'waiting' THEN 1::smallint WHEN 'claimed' THEN 2::smallint ELSE 3::smallint END,
           s.created_at,
           s.expires_at,
           s.claimed_at,
           s.notice_confirmed_at,
           s.ended_at,
           EXISTS (
             SELECT 1
               FROM ludy_meetings.capture_session c
              WHERE c.org_id = v_org
                AND c.meeting_id = p_meeting
                AND c.kind = 'bot'
                AND c.ended_at IS NULL
                AND c.last_seen_at >= pg_catalog.now() - interval '90 seconds'
           ),
           EXISTS (
             SELECT 1
               FROM ludy_meetings.capture_session c
              WHERE c.org_id = v_org
                AND c.meeting_id = p_meeting
                AND c.kind = 'bot'
                AND (c.ended_reason = 'lost' OR (c.ended_at IS NULL AND c.last_seen_at < pg_catalog.now() - interval '90 seconds' AND s.status <> 'waiting'))
           ),
           (SELECT pg_catalog.count(*)::integer FROM ludy_meetings.live_chunk k WHERE k.org_id = v_org AND k.meeting_id = p_meeting)
      FROM ludy_meetings.bot_session s
     WHERE s.org_id = v_org
       AND s.meeting_id = p_meeting
       AND s.recorder_user_id = v_user
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_status(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_status(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_status(uuid) TO ludy_tenant, ludy_app;

-- ---------------------------------------------------------------------------
-- bot_session_end_system
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_end_system(p_org uuid, p_session uuid, p_meeting uuid, p_ended_reason text DEFAULT 'lost')
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_ended integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR v_org IS NULL
     OR p_org IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'BOT_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_session IS NULL OR p_meeting IS NULL OR p_ended_reason IS NULL OR p_ended_reason NOT IN ('lost', 'stopped') THEN
    RETURN false;
  END IF;
  UPDATE ludy_meetings.bot_session s
     SET status = 'ended',
         ended_at = COALESCE(s.ended_at, pg_catalog.now()),
         token_hash = NULL,
         token_expires_at = NULL
   WHERE s.org_id = v_org
     AND s.id = p_session
     AND s.meeting_id = p_meeting
     AND s.status IN ('waiting', 'claimed');
  GET DIAGNOSTICS v_ended = ROW_COUNT;
  IF v_ended > 0 THEN
    UPDATE ludy_meetings.capture_session c
       SET ended_at = COALESCE(c.ended_at, pg_catalog.now()),
           ended_reason = p_ended_reason
     WHERE c.org_id = v_org
       AND c.meeting_id = p_meeting
       AND c.kind = 'bot'
       AND (c.ended_at IS NULL OR c.ended_reason = 'lost');
  END IF;
  RETURN v_ended > 0;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_end_system(uuid, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_worker') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_end_system(uuid, uuid, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_end_system(uuid, uuid, uuid, text) TO ludy_worker;
