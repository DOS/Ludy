-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #5917 (split from #5830 item 4; ADR-0055 section 3.1 item 4). Idempotent; applied files stay untouched.
--
-- One recorder is in one call at a time, on every capture path. 20270410030000 built that for Ludy Desktop only. This restates two definers whole so that the same-recorder rule covers a start from the browser extension and
-- from the in-app recorder too:
--   * capture_open applies the recorder rule to every kind: a live capture of any kind of the same recorder (heard from within 90 seconds) refuses the start, under the recorder's advisory lock; the captures of the recorder
--     that went silent are ended as 'lost' whatever their kind. The unique indexes still decide the same-call conflict of two members.
--   * capture_beat takes the recorder's lock for any capture, and takes a lost capture back only when the recorder has no other live capture, whatever its kind.
-- Same signatures, return types, owner, search_path and grants as 20270410030000 (EXECUTE to the API logins alone). The definers are already reachable by an extension token (the meetings scope), so no name enters the
-- extension-scope invariant. The statements are the bodies of 20270410030000 with those changes only.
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
  -- #5825, #5830, #5917: a capture of any kind takes the recorder's lock before it is touched, as capture_open does before it looks, so a heartbeat cannot land between that check and its sweep.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || v_org::text || ':' || v_user::text, 0));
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
                WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.ended_reason = 'lost') THEN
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

-- The recorder rule now reads the member's open captures on every start and beat, not on the desktop's only: a small partial index (open rows only) keeps that lookup off a scan of the org's whole history.
CREATE INDEX IF NOT EXISTS capture_session_open_recorder_idx ON ludy_meetings.capture_session (org_id, recorder_user_id) WHERE ended_at IS NULL;
