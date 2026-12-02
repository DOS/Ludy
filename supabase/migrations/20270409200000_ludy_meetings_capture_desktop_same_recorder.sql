-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Desktop captures that name neither a call address nor a calendar event (issue #5825, ADR-0055 section 3.1 item 4). Idempotent; applied files stay untouched.
--
-- The unique indexes of ludy_meetings.capture_session only stop a second open capture of the same meeting key or calendar event. A desktop capture records the system audio of a native call and often has neither, so
-- nothing stopped it twice, or beside the same member's extension capture: two meetings, two consent records and two transcription bills for one conversation.
--
-- capture_open now also refuses a desktop capture that names neither a key nor an event while the SAME recorder has another capture that is open, heard from within 90 seconds, and started within 15 minutes. The
-- recorder's starts are serialized by a transaction-scoped advisory lock taken before the check, so two starts racing in two transactions cannot both pass (a read followed by an insert would let them). Other
-- recorders, and captures that are over, never conflict. The holder is returned as before ((kind, since)); here it is the caller's own capture, which the caller may be told of.
-- The extension's and the app's starts keep their slice 1 behavior (a start that names nothing conflicts with nothing); the calendar-event half of the rule (item 3) is read by the command, not here.
-- Same signature, return type, owner and grants as the version of 20270318220000; only the block marked #5825 is new.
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
  -- #5825: a desktop capture of a call nothing is known of. One recorder is in one call at a time, so a live capture of theirs that began in the last 15 minutes is taken to be this one.
  IF p_kind = 'desktop' AND p_key IS NULL AND p_agenda IS NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || v_org::text || ':' || v_user::text, 0));
    RETURN QUERY
      SELECT h.kind, h.started_at
        FROM ludy_meetings.capture_session h
       WHERE h.org_id = v_org AND h.recorder_user_id = v_user AND h.meeting_id <> p_meeting
         AND h.ended_at IS NULL
         AND h.last_seen_at >= pg_catalog.now() - interval '90 seconds'
         AND h.started_at >= pg_catalog.now() - interval '15 minutes'
       ORDER BY h.started_at, h.id
       LIMIT 1;
    IF FOUND THEN
      RETURN;
    END IF;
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
