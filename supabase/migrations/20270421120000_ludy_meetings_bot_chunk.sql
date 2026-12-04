-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #6081 (L4b-3 of ADR-0052, step 2 of 3: step 1 pre-registered the bot facet and the two routes in the invariant suite). Idempotent; applied files stay untouched.
--
-- The meeting bot sends its audio pieces as the recorder's own user actor carrying a `bot` facet (Option A on the issue). The facet needs a credential of its own: the capture grant of #6089 is single use, so the bot
-- trades it once for a session token (bot_grant_exchange) and sends every piece with that token (bot_session_verify at the edge, bot_session_use in the transaction of each piece). New on bot_session:
--   * token_hash: the SHA-256 (hex) of the session token, set by the exchange and read by no one but the definers (the table stays definer-only, no login role grant). Unique where set.
--   * token_expires_at: the token is good for the longest run a meeting takes pieces for (LIVE_CHUNK_WINDOW_SECONDS, 4 h 15 min), counted from the exchange.
--   * notice_confirmed_at: set when the bot has told the participants in the call (#6083 builds that); a piece is refused (BOT_NOTICE_PENDING, by the command) until it is. Left unset by default here.
--   * last_chunk_at: the last piece stored, for the audit and for the restart rule below.
-- Definers (all SECURITY DEFINER, search_path = pg_catalog, pg_temp, never '' ):
--   * bot_grant_exchange(grant hash, meeting, token hash): the API login (ludy_app) with no member context. Spends the grant exactly once (the UPDATE that finds it row-locks it, so two exchanges of one grant cannot both
--     win) and stores the token hash, and writes one audit row (meetings.bot.session_claimed: the session, the meeting and the recorder, never a grant, token or hash). One row, or none for every refusal alike
--     (unknown, spent, expired, another meeting, the recorder gone or disabled, the capture no longer open).
--   * bot_session_verify(token hash): the API login with no member context. Turns the token's hash into its session while the session is claimed, the token unexpired, the capture of the meeting open and the recorder
--     still an owner, admin or member of an active org. One row, or none for every refusal alike. Read only.
--   * bot_session_use(session, meeting): the recorder's own context, in the transaction of a piece. Locks the session row (FOR UPDATE), re-reads every fact of bot_session_verify, then renews the heartbeat of the
--     capture (capture_session.last_seen_at) and stamps last_chunk_at, so a bot that streams keeps its capture and a bot that never arrives lets it lapse. Returns whether the notice is confirmed; no row when any fact fails.
--   * bot_capture_restart(meeting): the recorder's own context. A meeting whose bot capture went silent (or was stopped) before ANY piece was stored may start a bot again: the lost bot capture row and its sessions are
--     removed/ended so meetings.bot.start can open a fresh one (it was LIVE_CLOSED for the rest of the meeting). A capture with a stored piece is never restarted.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS token_hash text;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS token_expires_at timestamptz;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS notice_confirmed_at timestamptz;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS last_chunk_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'ludy_meetings.bot_session'::pg_catalog.regclass AND conname = 'bot_session_token_ck') THEN
    ALTER TABLE ludy_meetings.bot_session
      ADD CONSTRAINT bot_session_token_ck CHECK ((token_hash IS NULL) = (token_expires_at IS NULL) AND (token_hash IS NULL OR token_hash ~ '^[0-9a-f]{64}$'));
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS bot_session_token_uq ON ludy_meetings.bot_session (token_hash) WHERE token_hash IS NOT NULL;

-- ---------------------------------------------------------------------------
-- bot_grant_exchange
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_grant_exchange(p_grant_hash text, p_meeting uuid, p_token_hash text)
RETURNS TABLE (org_id uuid, session_id uuid, meeting_id uuid, recorder_user_id uuid, token_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid;
  v_id uuid;
  v_meeting uuid;
  v_user uuid;
  v_expires timestamptz;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_grant_hash IS NULL OR p_grant_hash !~ '^[0-9a-f]{64}$' OR p_meeting IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  -- The UPDATE that finds the grant row-locks it and spends it, so two exchanges of one grant cannot both win.
  UPDATE ludy_meetings.bot_session s
     SET status = 'claimed', claimed_at = pg_catalog.now(), token_hash = p_token_hash,
         token_expires_at = pg_catalog.now() + interval '15300 seconds'
   WHERE s.grant_hash = p_grant_hash AND s.meeting_id = p_meeting AND s.status = 'waiting' AND s.expires_at > pg_catalog.now()
     AND s.token_hash IS NULL
     AND ludy_kernel.org_app_on(s.org_id, 'meetings')
     AND EXISTS (
       SELECT 1
         FROM ludy_kernel.tenant_member tm
         JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
         JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
        WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
     AND EXISTS (
       SELECT 1 FROM ludy_meetings.capture_session c
        WHERE c.org_id = s.org_id AND c.meeting_id = s.meeting_id AND c.kind = 'bot' AND c.ended_at IS NULL)
  RETURNING s.org_id, s.id, s.meeting_id, s.recorder_user_id, s.token_expires_at INTO v_org, v_id, v_meeting, v_user, v_expires;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Claiming a capture grant is security-relevant, so it leaves an audit row (the system's, as the exchange has no member context): ids and names only, never the grant, the token or a hash of either.
  INSERT INTO ludy_kernel.audit_event (org_id, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
  VALUES (v_org, 'system', NULL, 'meetings.bot.session_claimed', ludy_kernel.uuid_v7(), 'ok', 'meetings.meeting', v_meeting,
          pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_id::text, 'UTF8')), 'hex'),
          pg_catalog.jsonb_build_object('actorVia', 'bot', 'botSession', v_id, 'meetingId', v_meeting, 'recorder', v_user));
  RETURN QUERY SELECT v_org, v_id, v_meeting, v_user, v_expires;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_exchange(text, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_exchange(text, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_grant_exchange(text, uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- bot_session_verify
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_verify(p_token_hash text)
RETURNS TABLE (org_id uuid, session_id uuid, meeting_id uuid, recorder_user_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT s.org_id, s.id, s.meeting_id, s.recorder_user_id
      FROM ludy_meetings.bot_session s
     WHERE s.token_hash = p_token_hash AND s.status = 'claimed' AND s.token_expires_at > pg_catalog.clock_timestamp()
       AND ludy_kernel.org_app_on(s.org_id, 'meetings')
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member tm
           JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
           JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
          WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
       AND EXISTS (
         SELECT 1 FROM ludy_meetings.capture_session c
          WHERE c.org_id = s.org_id AND c.meeting_id = s.meeting_id AND c.kind = 'bot' AND c.ended_at IS NULL);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_verify(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_verify(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_verify(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- bot_session_use
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_use(p_session uuid, p_meeting uuid)
RETURNS TABLE (notice_confirmed boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_notice timestamptz;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'BOT_NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- The row lock: a stop, an end or a second exchange of this session waits for this piece and the other way round.
  SELECT s.notice_confirmed_at INTO v_notice
    FROM ludy_meetings.bot_session s
   WHERE s.org_id = v_org AND s.id = p_session AND s.meeting_id = p_meeting AND s.recorder_user_id = v_user
     AND s.status = 'claimed' AND s.token_hash IS NOT NULL AND s.token_expires_at > pg_catalog.clock_timestamp()
     AND ludy_kernel.org_app_on(s.org_id, 'meetings')
     AND EXISTS (
       SELECT 1
         FROM ludy_kernel.tenant_member tm
         JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
         JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
        WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
     AND EXISTS (
       SELECT 1 FROM ludy_meetings.capture_session c
        WHERE c.org_id = s.org_id AND c.meeting_id = s.meeting_id AND c.kind = 'bot' AND c.ended_at IS NULL)
     FOR UPDATE OF s;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- The heartbeat: a piece is a sign of life, so the capture is live for another 90 seconds.
  UPDATE ludy_meetings.capture_session c
     SET last_seen_at = pg_catalog.now()
   WHERE c.org_id = v_org AND c.meeting_id = p_meeting AND c.kind = 'bot' AND c.ended_at IS NULL;
  UPDATE ludy_meetings.bot_session s
     SET last_chunk_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.id = p_session;
  RETURN QUERY SELECT v_notice IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_use(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_use(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_use(uuid, uuid) TO ludy_tenant, ludy_app;

-- ---------------------------------------------------------------------------
-- bot_capture_restart
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_capture_restart(p_meeting uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_gone integer;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_user_id() IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'BOT_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  -- Final media or an ended meeting is never restarted, even when live_chunk was discarded or started_at was unset.
  IF EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = v_org AND m.id = p_meeting AND m.ended_at IS NOT NULL) THEN
    RETURN false;
  END IF;
  -- A piece or final recording was stored for this meeting: the capture is not "never started", so it stays as it is.
  IF EXISTS (SELECT 1 FROM ludy_meetings.live_chunk k WHERE k.org_id = v_org AND k.meeting_id = p_meeting)
     OR EXISTS (SELECT 1 FROM ludy_meetings.audio_segment a WHERE a.org_id = v_org AND a.meeting_id = p_meeting)
     OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_video mv WHERE mv.org_id = v_org AND mv.meeting_id = p_meeting) THEN
    RETURN false;
  END IF;
  DELETE FROM ludy_meetings.capture_session c
   WHERE c.org_id = v_org AND c.meeting_id = p_meeting AND c.kind = 'bot'
     AND (c.ended_reason IN ('stopped', 'lost') OR (c.ended_at IS NULL AND c.last_seen_at < pg_catalog.now() - interval '90 seconds'));
  GET DIAGNOSTICS v_gone = ROW_COUNT;
  IF v_gone = 0 THEN
    RETURN false;
  END IF;
  UPDATE ludy_meetings.bot_session s
     SET status = 'ended', ended_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.status IN ('waiting', 'claimed');
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_capture_restart(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_capture_restart(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_capture_restart(uuid) TO ludy_tenant, ludy_app;
