-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #7112 (meeting bot, L4b-6, slice 2 of the design note docs/plan/meetings-bot-rtms-wiring.md, step 1 of the two-step rule: the definers were pre-registered in PENDING_EXEMPT of
-- org-app-public-definers.db.test.ts by step 0, #7114). Idempotent; applied files stay untouched. Nothing calls these yet (the doorbell, the launch route and the agent are later slices, behind the bot flags,
-- which are off by default), so nothing changes for anyone with the bot off.
--
-- The doorbell-to-bot-session path: a signed Zoom RTMS notice is matched to ONE bot session without trusting the webhook body, bound exactly once per stream, launched with a fresh grant, and ended by Zoom's
-- own end notices.
--   * Columns on ludy_meetings.bot_session (definer-only, no grant to any login role, as the table is):
--       rtms_requested_at   when Ludy's own REST start of the stream was taken by Zoom (stamped by the start job of a later slice); a session without it can never be matched.
--       rtms_stream_key     SHA-256 (hex) of 'uuid|stream id', unique where set: the notice binds to one session once, whatever the retries, kernels or restarts.
--       rtms_meeting_uuid, rtms_stream_id   Zoom's own ids, kept for the handshake and for the end notice that names a meeting and no stream.
--       rtms_server_urls    the notice's stream addresses, kept until the launch and cleared by it (never logged, never audited).
--       rtms_bound_at, rtms_launched_at
--   * bot_rtms_ring(operator, meeting uuid, stream id, addresses, event time in ms): the API login (ludy_app) with no org or user in the context, called by the doorbell. Binds the notice to the one waiting
--     bot session that Ludy asked Zoom to stream in the last ten minutes, whose recorder holds an active Zoom connection of the notice's operator, in an active org with Meetings on, the recorder still an owner,
--     admin or member and not disabled, the capture still open. Exactly one such session binds; none, or more than one, binds nothing (failing closed). The org, the meeting and the recorder come only from the
--     matched row. A stream already bound, an address that is not wss on a zoom.us host, an event time more than 30 minutes from now, or any malformed argument binds nothing. Returns 1 for a new bind, else 0.
--   * bot_rtms_end(meeting uuid, stream id, event): ends the session bound to that stream, or (an end notice that names a meeting and no stream: an empty stream id) bound to that meeting uuid, and its capture,
--     as meetings.bot.stream_ended does ('stopped' for a stop, 'lost' for an interruption or Zoom's concurrency limit), kills its token and clears its addresses. Only a BOUND session can be ended by Zoom's notices (a
--     concurrency-limit notice arrives instead of rtms_started, so it usually finds no bound session: the start job of a later slice owns that path, and the session otherwise lapses at its expiry). Not gated on org_app_on, on purpose: a stream that ended must end its
--     capture even if the app was switched off meanwhile (a keeping duty). Returns the number of sessions ended.
--   * bot_rtms_launch_claim(new grant hash): the API login, called by the launch route (a later slice, behind a deployment secret). Claims the oldest bound, unlaunched, still waiting and unexpired session in one
--     statement (FOR UPDATE SKIP LOCKED, so two agents cannot get one), replaces its grant hash with the hash of the fresh grant the kernel just made (the raw grant is never stored), stamps rtms_launched_at, gives
--     the container at least two minutes to exchange, clears the addresses, and returns what the grant needs (org, session, meeting, Zoom uuid and stream id, addresses). The same org, tenant, recorder and
--     capture checks as the ring.
-- At most once on purpose: if the API dies after a claim commits and before it hands the grant to the agent, the session stays launched with a grant nobody holds and lapses at its expiry (the recorder starts again).
-- All three are SECURITY DEFINER with search_path = pg_catalog, pg_temp; each refuses a caller that is not the API login or that has an org in its context (BOT_API_ONLY, 42501).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_requested_at timestamptz;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_stream_key text;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_meeting_uuid text;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_stream_id text;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_server_urls text[];
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_bound_at timestamptz;
ALTER TABLE ludy_meetings.bot_session ADD COLUMN IF NOT EXISTS rtms_launched_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'ludy_meetings.bot_session'::pg_catalog.regclass AND conname = 'bot_session_rtms_ck') THEN
    ALTER TABLE ludy_meetings.bot_session
      ADD CONSTRAINT bot_session_rtms_ck CHECK (
        (rtms_stream_key IS NULL) = (rtms_bound_at IS NULL)
        AND (rtms_stream_key IS NULL) = (rtms_meeting_uuid IS NULL)
        AND (rtms_stream_key IS NULL) = (rtms_stream_id IS NULL)
        AND (rtms_stream_key IS NOT NULL OR (rtms_server_urls IS NULL AND rtms_launched_at IS NULL))
        AND (rtms_launched_at IS NULL OR rtms_server_urls IS NULL)
        AND (rtms_stream_key IS NULL OR rtms_stream_key ~ '^[0-9a-f]{64}$')
        AND (rtms_meeting_uuid IS NULL OR rtms_meeting_uuid ~ '^[A-Za-z0-9_=+/.-]{1,200}$')
        AND (rtms_stream_id IS NULL OR rtms_stream_id ~ '^[A-Za-z0-9_=+/.-]{1,200}$')
        AND (rtms_server_urls IS NULL OR pg_catalog.cardinality(rtms_server_urls) BETWEEN 1 AND 8)
      );
  END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS bot_session_rtms_stream_uq ON ludy_meetings.bot_session (rtms_stream_key) WHERE rtms_stream_key IS NOT NULL;
-- The end notice that names a meeting and no stream (Zoom's concurrency limit) looks a session up by Zoom's meeting uuid. Not a hot table: a plain build is allowed.
CREATE INDEX IF NOT EXISTS bot_session_rtms_uuid_idx ON ludy_meetings.bot_session (rtms_meeting_uuid) WHERE rtms_meeting_uuid IS NOT NULL;

-- ---------------------------------------------------------------------------
-- bot_rtms_ring
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_rtms_ring(p_operator text, p_uuid text, p_stream text, p_urls text[], p_event_ts text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_key text;
  v_ids uuid[];
  v_org uuid;
  v_event timestamptz;
  v_url text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_operator IS NULL OR p_operator !~ '^[A-Za-z0-9_-]{1,200}$'
     OR p_uuid IS NULL OR p_uuid !~ '^[A-Za-z0-9_=+/.-]{1,200}$'
     OR p_stream IS NULL OR p_stream !~ '^[A-Za-z0-9_=+/.-]{1,200}$'
     OR p_urls IS NULL OR pg_catalog.array_ndims(p_urls) IS DISTINCT FROM 1 OR pg_catalog.cardinality(p_urls) NOT BETWEEN 1 AND 8
     OR p_event_ts IS NULL OR p_event_ts !~ '^[0-9]{10,16}$' THEN
    RETURN 0;
  END IF;
  -- Zoom's event time is in milliseconds. A notice that is not from about now is not one to launch a bot for.
  v_event := pg_catalog.to_timestamp(p_event_ts::numeric / 1000);
  IF v_event < pg_catalog.clock_timestamp() - interval '30 minutes' OR v_event > pg_catalog.clock_timestamp() + interval '30 minutes' THEN
    RETURN 0;
  END IF;
  -- The kernel checks the addresses against its fixed Zoom list and the container checks them again; this is the third, coarse check: wss, a host under zoom.us, port 443 or none, no credentials.
  FOREACH v_url IN ARRAY p_urls LOOP
    IF v_url IS NULL OR pg_catalog.length(v_url) > 2048 OR v_url !~* '^wss://([a-z0-9-]+\.)+zoom\.us(:443)?([/?#][!-?A-~]*)?$' THEN
      RETURN 0;
    END IF;
  END LOOP;
  v_key := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_uuid || '|' || p_stream, 'UTF8')), 'hex');
  IF EXISTS (SELECT 1 FROM ludy_meetings.bot_session s WHERE s.rtms_stream_key = v_key) THEN
    RETURN 0;
  END IF;
  -- The candidates are locked as they are read, so two rings cannot each count a session that the other is about to take.
  SELECT pg_catalog.array_agg(c.id), pg_catalog.min(c.org_id::text)::uuid INTO v_ids, v_org
    FROM (
      SELECT s.id, s.org_id
        FROM ludy_meetings.bot_session s
       WHERE s.status = 'waiting' AND s.expires_at > pg_catalog.clock_timestamp()
         AND s.rtms_requested_at IS NOT NULL AND s.rtms_requested_at > pg_catalog.clock_timestamp() - interval '10 minutes'
         AND s.rtms_stream_key IS NULL
         AND ludy_kernel.org_app_on(s.org_id, 'meetings')
         AND EXISTS (
           SELECT 1
             FROM ludy_kernel.tenant_member tm
             JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
             JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
            WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
         AND EXISTS (
           SELECT 1 FROM ludy_kernel.meeting_platform_connection mc
            WHERE mc.org_id = s.org_id AND mc.user_id = s.recorder_user_id AND mc.provider = 'zoom' AND mc.status = 'active'
              AND mc.external_account = pg_catalog.lower(p_operator))
         AND EXISTS (
           SELECT 1 FROM ludy_meetings.capture_session cs
            WHERE cs.org_id = s.org_id AND cs.meeting_id = s.meeting_id AND cs.kind = 'bot' AND cs.ended_at IS NULL)
       -- A fixed order, so two rings that both match the same sessions lock them in the same order and one waits instead of deadlocking.
       ORDER BY s.org_id, s.id
       FOR UPDATE OF s
    ) c;
  IF v_ids IS NULL OR pg_catalog.cardinality(v_ids) <> 1 THEN
    RETURN 0;
  END IF;
  BEGIN
    UPDATE ludy_meetings.bot_session s
       SET rtms_stream_key = v_key, rtms_meeting_uuid = p_uuid, rtms_stream_id = p_stream, rtms_server_urls = p_urls, rtms_bound_at = pg_catalog.now()
     WHERE s.org_id = v_org AND s.id = v_ids[1] AND s.rtms_stream_key IS NULL;
  EXCEPTION WHEN unique_violation THEN
    -- The same stream was bound by another ring between the check and the update: it stays bound once.
    RETURN 0;
  END;
  RETURN 1;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_ring(text, text, text, text[], text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_ring(text, text, text, text[], text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_rtms_ring(text, text, text, text[], text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- bot_rtms_end
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_rtms_end(p_uuid text, p_stream text, p_event text)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_key text;
  v_reason text;
  v_ended integer := 0;
  r record;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_uuid IS NULL OR p_uuid !~ '^[A-Za-z0-9_=+/.-]{1,200}$'
     OR p_stream IS NULL OR (p_stream <> '' AND p_stream !~ '^[A-Za-z0-9_=+/.-]{1,200}$')
     OR p_event IS NULL OR p_event NOT IN ('stopped', 'interrupted', 'limited') THEN
    RETURN 0;
  END IF;
  v_reason := CASE p_event WHEN 'stopped' THEN 'stopped' ELSE 'lost' END;
  v_key := CASE WHEN p_stream = '' THEN NULL ELSE pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_uuid || '|' || p_stream, 'UTF8')), 'hex') END;
  FOR r IN
    UPDATE ludy_meetings.bot_session s
       SET status = 'ended', ended_at = COALESCE(s.ended_at, pg_catalog.now()), token_hash = NULL, token_expires_at = NULL, rtms_server_urls = NULL
     WHERE s.status IN ('waiting', 'claimed')
       AND s.rtms_stream_key IS NOT NULL
       AND ((v_key IS NOT NULL AND s.rtms_stream_key = v_key) OR (v_key IS NULL AND s.rtms_meeting_uuid = p_uuid))
    RETURNING s.org_id, s.meeting_id
  LOOP
    v_ended := v_ended + 1;
    UPDATE ludy_meetings.capture_session c
       SET ended_at = COALESCE(c.ended_at, pg_catalog.now()), ended_reason = v_reason
     WHERE c.org_id = r.org_id AND c.meeting_id = r.meeting_id AND c.kind = 'bot' AND (c.ended_at IS NULL OR c.ended_reason = 'lost');
  END LOOP;
  RETURN v_ended;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_end(text, text, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_end(text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_rtms_end(text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- bot_rtms_launch_claim
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.bot_rtms_launch_claim(p_new_grant_hash text)
RETURNS TABLE (org_id uuid, session_id uuid, meeting_id uuid, zoom_uuid text, stream_id text, server_urls text[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_new_grant_hash IS NULL OR p_new_grant_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    WITH picked AS (
      SELECT s.org_id, s.id, s.meeting_id, s.rtms_meeting_uuid, s.rtms_stream_id, s.rtms_server_urls
        FROM ludy_meetings.bot_session s
       WHERE s.status = 'waiting' AND s.expires_at > pg_catalog.clock_timestamp()
         AND s.rtms_stream_key IS NOT NULL AND s.rtms_launched_at IS NULL AND s.rtms_server_urls IS NOT NULL
         AND ludy_kernel.org_app_on(s.org_id, 'meetings')
         AND EXISTS (
           SELECT 1
             FROM ludy_kernel.tenant_member tm
             JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
             JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
            WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
         AND EXISTS (
           SELECT 1 FROM ludy_meetings.capture_session cs
            WHERE cs.org_id = s.org_id AND cs.meeting_id = s.meeting_id AND cs.kind = 'bot' AND cs.ended_at IS NULL)
       ORDER BY s.rtms_bound_at, s.id
       LIMIT 1
       FOR UPDATE OF s SKIP LOCKED
    ), launched AS (
      UPDATE ludy_meetings.bot_session u
         SET grant_hash = p_new_grant_hash,
             rtms_launched_at = pg_catalog.now(),
             rtms_server_urls = NULL,
             expires_at = GREATEST(u.expires_at, pg_catalog.clock_timestamp() + interval '120 seconds')
        FROM picked
       WHERE u.org_id = picked.org_id AND u.id = picked.id AND u.status = 'waiting' AND u.rtms_launched_at IS NULL
      RETURNING u.org_id, u.id, u.meeting_id, picked.rtms_meeting_uuid, picked.rtms_stream_id, picked.rtms_server_urls
    )
    SELECT l.org_id, l.id, l.meeting_id, l.rtms_meeting_uuid, l.rtms_stream_id, l.rtms_server_urls FROM launched l;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_launch_claim(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_rtms_launch_claim(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_rtms_launch_claim(text) TO ludy_app;
