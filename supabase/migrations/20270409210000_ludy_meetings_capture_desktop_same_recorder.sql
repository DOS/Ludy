-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Desktop captures that name neither a call address nor a calendar event (issue #5825, ADR-0055 section 3.1 item 4). Idempotent; applied files stay untouched.
--
-- The unique indexes of ludy_meetings.capture_session only stop a second open capture of the same meeting key or calendar event. A desktop capture records the system audio of a native call and often has neither, so
-- nothing stopped it twice, or beside the same member's extension capture: two meetings, two consent records and two transcription bills for one conversation.
--
-- capture_open now also refuses a desktop capture that names neither a key nor an event while the SAME recorder has another capture that is open and live (heard from within 90 seconds), of any kind and
-- however long ago it began: one person is not in two calls at once. The recorder's starts and the heartbeats of their keyless desktop captures are serialized by one transaction-scoped advisory lock
-- (per org and recorder) taken before the check, so two starts racing in two transactions, or a heartbeat landing between the check and the sweep below, cannot leave two open (a read followed by an insert
-- would let them). Other recorders, and captures that are over, never conflict. The holder is returned as before ((kind, since)); here it is the caller's own capture, which the caller may be told of.
-- The extension's and the app's starts keep their slice 1 behavior (a start that names nothing conflicts with nothing). Taking a calendar event near the start as the call (ADR-0055 section 3.1 item 3) needs
-- a person to confirm and is not done here (#5830).
-- A keyless desktop capture of the recorder that was silent for 90 seconds and is still open is ended as 'lost' when a new one is admitted, and capture_beat (restated below, same signature and grants as in
-- 20270202130000) takes the lock for such a capture, and takes a lost one back only when the recorder has no other live capture, so a heartbeat that resumes after a sleep never leaves two open.
-- Same signature, return type, owner and grants as the version of 20270318220000; only the blocks marked #5825 are new.
SET LOCAL lock_timeout = '2s';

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
  IF p_kind IS NULL OR p_kind NOT IN ('extension', 'app', 'desktop') OR (p_key IS NOT NULL AND p_key !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'CAPTURE_INVALID' USING ERRCODE = '22023';
  END IF;
  -- #5825: a desktop capture of a call nothing is known of. One recorder is in one call at a time, so a live capture of theirs, however long ago it began, is taken to be this one.
  IF p_kind = 'desktop' AND p_key IS NULL AND p_agenda IS NULL THEN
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
    -- No live capture of theirs: the keyless desktop ones that went silent are over, so a late heartbeat of one is answered by capture_beat, not by a second open row.
    UPDATE ludy_meetings.capture_session s
       SET ended_at = pg_catalog.now(), ended_reason = 'lost'
     WHERE s.org_id = v_org AND s.recorder_user_id = v_user AND s.meeting_id <> p_meeting AND s.ended_at IS NULL
       AND s.kind = 'desktop' AND s.meeting_key IS NULL AND s.agenda_id IS NULL
       AND s.last_seen_at < pg_catalog.now() - interval '90 seconds';
  END IF;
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

-- ---------------------------------------------------------------------------
-- capture_beat: a keyless desktop capture takes the recorder's lock, and a lost one comes back only when the recorder has no other live capture (#5825)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.capture_beat(p_meeting uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RETURN false;
  END IF;
  -- #5825: a desktop capture that named nothing takes the recorder's lock before it is touched, as capture_open does before it looks, so a heartbeat cannot land between that check and its sweep.
  IF EXISTS (SELECT 1 FROM ludy_meetings.capture_session k
              WHERE k.org_id = v_org AND k.meeting_id = p_meeting AND k.kind = 'desktop' AND k.meeting_key IS NULL AND k.agenda_id IS NULL) THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || v_org::text || ':' || v_user::text, 0));
  END IF;
  UPDATE ludy_meetings.capture_session s
     SET last_seen_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.ended_at IS NULL;
  IF FOUND THEN
    RETURN true;
  END IF;
  -- Ended as lost (no beat for 90 seconds, for example a laptop that slept): take the call back unless another capture holds it now (the unique indexes say so), or the recording is over (the meeting has
  -- its end time once its media is recorded or it is reported stopped).
  BEGIN
  
    IF EXISTS (SELECT 1 FROM ludy_meetings.capture_session s
                WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.ended_reason = 'lost'
                  AND s.kind = 'desktop' AND s.meeting_key IS NULL AND s.agenda_id IS NULL) THEN
      IF EXISTS (SELECT 1 FROM ludy_meetings.capture_session h
                  WHERE h.org_id = v_org AND h.recorder_user_id = v_user AND h.meeting_id <> p_meeting AND h.ended_at IS NULL
                    AND h.last_seen_at >= pg_catalog.now() - interval '90 seconds') THEN
        RETURN false;
      END IF;
    END IF;
    UPDATE ludy_meetings.capture_session s
       SET ended_at = NULL, ended_reason = NULL, last_seen_at = pg_catalog.now()
     WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.ended_reason = 'lost'
       AND EXISTS (SELECT 1 FROM ludy_meetings.meeting m WHERE m.org_id = v_org AND m.id = p_meeting AND m.ended_at IS NULL);
    RETURN FOUND;
  EXCEPTION WHEN unique_violation THEN
    RETURN false;
  END;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.capture_beat(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.capture_beat(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.capture_beat(uuid) TO ludy_tenant, ludy_app;
