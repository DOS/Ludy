-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #6080 (L4b-2 of ADR-0052, step 2 of 3: step 1 pre-registered the table and the definer in the invariant suite). Idempotent; applied files stay untouched.
--
-- The meeting bot's session and its capture grant. The bot is recorder-only, one meeting at a time, Zoom only, and behind the deployment's bot switch (MEETINGS_BOT, off by default); this file builds
-- the ground for it and calls nothing outside the database:
--   * capture_session.kind accepts 'bot', and capture_open (restated whole, same signature, owner, search_path and grants as 20270410230000) accepts it, so a bot capture is one capture of its call like
--     any other: the unique indexes and the recorder's one-call-at-a-time rule refuse a second capture (CAPTURE_ALREADY_RUNNING in the command).
--   * ludy_meetings.bot_session: one row per bot a recorder started for one meeting of their own: the recorder, the platform, the SHA-256 of the capture grant (hex; the grant itself is never stored, never
--     passed to SQL and never logged), its expiry and its status (waiting, claimed, ended). Definer-only machinery: RLS on, no grant to any login role, so the hash is read by no one but the two definers.
--   * bot_session_open(meeting, grant hash, ttl seconds): the recorder in context records a session for a meeting of their own that has not ended, with a grant good for 60 to 900 seconds. A recorder has
--     at most one live session a meeting (a partial unique index says so); an expired one that was never claimed is ended first.
--   * bot_grant_claim(grant hash, meeting): the worker's login alone, with no member context (the bot holds no session): trades a grant for its session ONCE. One row, or none for every refusal alike: the
--     grant is unknown, spent, expired, for another meeting, or its recorder has left the org or is disabled or the meeting is gone. The grant is spent in the statement that reads it, so two claims of one
--     grant cannot both win.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  v_con record;
  v_def text;
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(oid) INTO v_def
  FROM pg_catalog.pg_constraint
  WHERE conrelid = 'ludy_meetings.capture_session'::pg_catalog.regclass
    AND conname = 'capture_session_kind_check';
  IF v_def IS NULL OR v_def NOT LIKE '%bot%' THEN
    FOR v_con IN
      SELECT conname
      FROM pg_catalog.pg_constraint
      WHERE conrelid = 'ludy_meetings.capture_session'::pg_catalog.regclass
        AND contype = 'c'
        AND pg_catalog.pg_get_constraintdef(oid) LIKE '%extension%'
        AND pg_catalog.pg_get_constraintdef(oid) LIKE '%app%'
    LOOP
      EXECUTE pg_catalog.format('ALTER TABLE ludy_meetings.capture_session DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;
    ALTER TABLE ludy_meetings.capture_session
      ADD CONSTRAINT capture_session_kind_check CHECK (kind IN ('extension', 'app', 'desktop', 'bot'));
  END IF;
END $$;

-- capture_open, restated whole with the one change: p_kind may be 'bot'. Everything else is the body of 20270410230000.
CREATE OR REPLACE FUNCTION ludy_meetings.capture_open(p_meeting uuid, p_kind text, p_agenda uuid, p_key text)
RETURNS TABLE (kind text, since timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'CAPTURE_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('extension', 'app', 'desktop', 'bot') OR (p_key IS NOT NULL AND p_key !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'CAPTURE_INVALID' USING ERRCODE = '22023';
  END IF;
  -- #5825, #5830, #5917: a start of any kind (extension, app or desktop), named or not. One recorder is in one call at a time, so a live capture of theirs, however long ago it began, is taken to be this one.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || v_org::text || ':' || v_user::text, 0));
  RETURN QUERY
    SELECT h.kind, h.started_at
      FROM ludy_meetings.capture_session h
     WHERE h.org_id = v_org AND h.recorder_user_id = v_user AND h.meeting_id <> p_meeting
       AND h.ended_at IS NULL
       AND h.last_seen_at >= pg_catalog.now() - interval '90 seconds'
     ORDER BY h.started_at, h.id
     LIMIT 1;
  IF FOUND THEN
    RETURN;
  END IF;
  -- No live capture of theirs: the ones that went silent are over (of any kind), so a late heartbeat of one is answered by capture_beat, not by a second open row.
  UPDATE ludy_meetings.capture_session s
     SET ended_at = pg_catalog.now(), ended_reason = 'lost'
   WHERE s.org_id = v_org AND s.recorder_user_id = v_user AND s.meeting_id <> p_meeting AND s.ended_at IS NULL
     AND s.last_seen_at < pg_catalog.now() - interval '90 seconds';
  UPDATE ludy_meetings.capture_session s
     SET ended_at = pg_catalog.now(), ended_reason = 'lost'
   WHERE s.org_id = v_org AND s.ended_at IS NULL
     AND s.last_seen_at < pg_catalog.now() - interval '90 seconds'
     AND ((p_key IS NOT NULL AND s.meeting_key = p_key) OR (p_agenda IS NOT NULL AND s.agenda_id = p_agenda));
  BEGIN
    INSERT INTO ludy_meetings.capture_session (org_id, meeting_id, recorder_user_id, kind, agenda_id, meeting_key)
    VALUES (v_org, p_meeting, v_user, p_kind, p_agenda, p_key);
  EXCEPTION WHEN unique_violation THEN
    RETURN QUERY
      SELECT h.kind, h.started_at
        FROM ludy_meetings.capture_session h
       WHERE h.org_id = v_org AND h.ended_at IS NULL
         AND ((p_key IS NOT NULL AND h.meeting_key = p_key) OR (p_agenda IS NOT NULL AND h.agenda_id = p_agenda))
       ORDER BY h.started_at, h.id
       LIMIT 1;
    IF NOT FOUND THEN
      -- The conflict was on something else (this meeting already has its capture): never report an opened capture that was not.
      RAISE EXCEPTION 'CAPTURE_CONFLICT' USING ERRCODE = '23505';
    END IF;
  END;
  RETURN;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.capture_open(uuid, text, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.capture_open(uuid, text, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.capture_open(uuid, text, uuid, text) TO ludy_tenant, ludy_app;



CREATE TABLE IF NOT EXISTS ludy_meetings.bot_session (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  meeting_id uuid NOT NULL,
  -- The member who started the bot, and the only one who may. Not tied to tenant_member: removing a member must not be blocked, and bot_grant_claim reads the membership live.
  recorder_user_id uuid NOT NULL,
  -- Zoom only (ADR-0052's recommendation). A new platform is a migration that widens this list.
  platform text NOT NULL CHECK (platform IN ('zoom')),
  -- The SHA-256 (hex) of the capture grant. The grant is 32 random bytes shown once to the recorder and held nowhere.
  grant_hash text NOT NULL CHECK (grant_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'claimed', 'ended')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at timestamptz NOT NULL,
  claimed_at timestamptz,
  ended_at timestamptz,
  PRIMARY KEY (org_id, id),
  CONSTRAINT bot_session_meeting_fk FOREIGN KEY (org_id, meeting_id) REFERENCES ludy_meetings.meeting (org_id, id) ON DELETE CASCADE,
  CONSTRAINT bot_session_expiry_ck CHECK (expires_at > created_at),
  -- A claimed session was claimed, and an ended one has an end.
  CONSTRAINT bot_session_claim_ck CHECK (status <> 'claimed' OR claimed_at IS NOT NULL),
  CONSTRAINT bot_session_end_ck CHECK ((status = 'ended') = (ended_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS bot_session_grant_uq ON ludy_meetings.bot_session (grant_hash);
-- One live bot a meeting.
CREATE UNIQUE INDEX IF NOT EXISTS bot_session_live_uq ON ludy_meetings.bot_session (org_id, meeting_id) WHERE status IN ('waiting', 'claimed');
CREATE INDEX IF NOT EXISTS bot_session_meeting_idx ON ludy_meetings.bot_session (org_id, meeting_id);
ALTER TABLE ludy_meetings.bot_session ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  r record;
BEGIN
  REVOKE ALL ON ludy_meetings.bot_session FROM PUBLIC;
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON ludy_meetings.bot_session FROM %I', r.rolname);
  END LOOP;
END $$;
-- Definer-only tables skip apply_tenant_rls, which installs the agent write guard on tenant tables; an agent context never starts a bot.
SELECT ludy_kernel.agent_write_guard_install('ludy_meetings.bot_session');

-- ---------------------------------------------------------------------------
-- bot_session_open
-- ---------------------------------------------------------------------------
-- The recorder in context records a session for a meeting of their own that has not ended, with the SHA-256 of the grant the command just made and a life of p_ttl_seconds (60 to 900). Returns the session id and
-- its expiry. Raises BOT_NOT_RECORDER (42501) for anyone but the recorder, BOT_INVALID (22023) for a malformed hash or a life out of range, BOT_MEETING_ENDED (22023) for a meeting whose recording has ended,
-- and BOT_SESSION_EXISTS (23505) when the meeting already has a live bot. An expired grant that was never claimed is ended first, so it does not hold the meeting.
CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_open(p_meeting uuid, p_grant_hash text, p_ttl_seconds integer)
RETURNS TABLE (id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_id uuid;
  v_expires timestamptz;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RAISE EXCEPTION 'BOT_NOT_RECORDER' USING ERRCODE = '42501';
  END IF;
  IF p_grant_hash IS NULL OR p_grant_hash !~ '^[0-9a-f]{64}$' OR p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 60 AND 900 THEN
    RAISE EXCEPTION 'BOT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = v_org AND m.id = p_meeting AND m.ended_at IS NOT NULL) THEN
    RAISE EXCEPTION 'BOT_MEETING_ENDED' USING ERRCODE = '22023';
  END IF;
  UPDATE ludy_meetings.bot_session s
     SET status = 'ended', ended_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.status = 'waiting' AND s.expires_at <= pg_catalog.now();
  v_expires := pg_catalog.now() + pg_catalog.make_interval(secs => p_ttl_seconds);
  BEGIN
    INSERT INTO ludy_meetings.bot_session (org_id, meeting_id, recorder_user_id, platform, grant_hash, expires_at)
    VALUES (v_org, p_meeting, v_user, 'zoom', p_grant_hash, v_expires)
    RETURNING ludy_meetings.bot_session.id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'BOT_SESSION_EXISTS' USING ERRCODE = '23505';
  END;
  RETURN QUERY SELECT v_id, v_expires;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_open(uuid, text, integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_open(uuid, text, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_open(uuid, text, integer) TO ludy_tenant, ludy_app;

-- ---------------------------------------------------------------------------
-- bot_grant_claim
-- ---------------------------------------------------------------------------
-- The worker's login alone (BOT_WORKER_ONLY, 42501, for any other), with no member context: trades the SHA-256 of a grant and the meeting it was issued for into its session, once. One row, or none for
-- every refusal alike, so nothing tells an unknown grant from a spent, expired or misdirected one: the grant is unknown, already claimed, past its expiry, issued for another meeting, or its recorder is no
-- longer an owner, admin or member of an active org (or is disabled), or the capture of the meeting is no longer open. The row is updated in the same statement that finds it, so two claims of one grant
-- cannot both win.
CREATE OR REPLACE FUNCTION ludy_meetings.bot_grant_claim(p_grant_hash text, p_meeting uuid)
RETURNS TABLE (org_id uuid, session_id uuid, meeting_id uuid, recorder_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'BOT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_grant_hash IS NULL OR p_grant_hash !~ '^[0-9a-f]{64}$' OR p_meeting IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    WITH claimed AS (
      UPDATE ludy_meetings.bot_session s
         SET status = 'claimed', claimed_at = pg_catalog.now()
       WHERE s.grant_hash = p_grant_hash AND s.meeting_id = p_meeting AND s.status = 'waiting' AND s.expires_at > pg_catalog.now()
         AND EXISTS (
           SELECT 1
             FROM ludy_kernel.tenant_member tm
             JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
             JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
            WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
         AND EXISTS (
           SELECT 1 FROM ludy_meetings.capture_session c
            WHERE c.org_id = s.org_id AND c.meeting_id = s.meeting_id AND c.kind = 'bot' AND c.ended_at IS NULL)
      RETURNING s.org_id, s.id, s.meeting_id, s.recorder_user_id
    )
    SELECT k.org_id, k.id, k.meeting_id, k.recorder_user_id FROM claimed k;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_claim(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname <> 'ludy_worker' LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_claim(text, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_grant_claim(text, uuid) TO ludy_worker;
