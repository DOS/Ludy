-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Desktop and the confirmed calendar event of a capture (issue #5830, ADR-0055 section 3.1 items 3 and 4). Idempotent; applied files stay untouched.
--
-- 20270409210000 refused a desktop start that names neither a key nor an event while the same recorder has another live capture. A start that NAMES an event (the person confirmed it in Ludy Desktop's start window) or an
-- address skipped that rule, so a keyless capture followed by a named one left two open. Now:
--   * capture_open applies the recorder rule to EVERY desktop start, named or not (a live capture of any kind of the same recorder, heard from within 90 seconds). The unique indexes still decide the same-call
--     conflict of two members; the recorder rule only adds the same-recorder one. A desktop capture of the recorder that went silent is ended as 'lost' when another is admitted.
--   * capture_beat takes the recorder's advisory lock for ANY desktop capture (not only a keyless one) and takes a lost desktop capture back only when the recorder has no other live capture.
--   * capture_detach(meeting): "Không phải cuộc họp này": the recorder takes the event and the address off the open desktop capture of their own meeting, so the call is unknown again and another member's capture of
--     that event is no longer refused because of it. The capture keeps recording. SECURITY DEFINER because the tenant role may update only the heartbeat and the end of a capture_session row.
-- Same signatures, return types, owner and grants as 20270409210000 (capture_open, capture_beat); capture_detach is new.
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
  -- #5825, #5830: a desktop start, named or not. One recorder is in one call at a time, so a live capture of theirs, however long ago it began, is taken to be this one.
  IF p_kind = 'desktop' THEN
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
    -- No live capture of theirs: the desktop ones that went silent are over, so a late heartbeat of one is answered by capture_beat, not by a second open row.
    UPDATE ludy_meetings.capture_session s
       SET ended_at = pg_catalog.now(), ended_reason = 'lost'
     WHERE s.org_id = v_org AND s.recorder_user_id = v_user AND s.meeting_id <> p_meeting AND s.ended_at IS NULL
       AND s.kind = 'desktop'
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
-- capture_beat: a desktop capture takes the recorder's lock, and a lost one comes back only when the recorder has no other live capture (#5825, #5830)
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
  -- #5825, #5830: a desktop capture takes the recorder's lock before it is touched, as capture_open does before it looks, so a heartbeat cannot land between that check and its sweep.
  IF EXISTS (SELECT 1 FROM ludy_meetings.capture_session k
              WHERE k.org_id = v_org AND k.meeting_id = p_meeting AND k.kind = 'desktop') THEN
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
                  AND s.kind = 'desktop') THEN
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

-- ---------------------------------------------------------------------------
-- capture_detach: the recorder takes the event and the address off their own open desktop capture (#5830)
-- ---------------------------------------------------------------------------
-- True when something was taken off. Only the recorder of the meeting, in a user context (is_meeting_recorder), and only an open desktop capture. The recorder's lock is taken first, as capture_open and capture_beat
-- do, so a start of the same recorder cannot read the key while it is being taken off.
CREATE OR REPLACE FUNCTION ludy_meetings.capture_detach(p_meeting uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR NOT ludy_meetings.is_meeting_recorder(v_org, p_meeting) THEN
    RETURN false;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.capture_open:' || v_org::text || ':' || v_user::text, 0));
  UPDATE ludy_meetings.capture_session s
     SET agenda_id = NULL, meeting_key = NULL
   WHERE s.org_id = v_org AND s.meeting_id = p_meeting AND s.recorder_user_id = v_user AND s.ended_at IS NULL AND s.kind = 'desktop'
     AND (s.agenda_id IS NOT NULL OR s.meeting_key IS NOT NULL);
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.capture_detach(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.capture_detach(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.capture_detach(uuid) TO ludy_tenant, ludy_app;
