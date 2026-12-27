-- SPDX-License-Identifier: AGPL-3.0-only
-- Unified Calendar Slice 1 (#13243):
--   1. Extend ludy_meetings.calendar_agenda with all_day (boolean) and rsvp_status
--      ('accepted' | 'tentative' | 'needs_action' | 'declined') for external calendar rendering.
--   2. Update ludy_meetings.agenda_replace to raise the per-connection event cap from 300 to 500
--      for the extended [-7d, +45d] sync window and persist all_day and rsvp_status.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.calendar_agenda
  ADD COLUMN IF NOT EXISTS all_day boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rsvp_status text NOT NULL DEFAULT 'accepted';

ALTER TABLE ludy_meetings.calendar_agenda
  DROP CONSTRAINT IF EXISTS calendar_agenda_rsvp_status_check;
ALTER TABLE ludy_meetings.calendar_agenda
  ADD CONSTRAINT calendar_agenda_rsvp_status_check
  CHECK (rsvp_status IN ('accepted', 'tentative', 'needs_action', 'declined'));

CREATE OR REPLACE FUNCTION ludy_meetings.agenda_replace(p_connection uuid, p_from timestamptz, p_rows jsonb)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid;
  v_provider text;
  v_ids text[];
  v_n integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'MEETINGS_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_from IS NULL OR p_rows IS NULL OR pg_catalog.jsonb_typeof(p_rows) IS DISTINCT FROM 'array' OR pg_catalog.jsonb_array_length(p_rows) > 500 THEN
    RAISE EXCEPTION 'AGENDA_INVALID' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.jsonb_array_elements(p_rows) AS e(value)
    WHERE COALESCE(pg_catalog.jsonb_typeof(e.value -> 'id'), '') <> 'string' OR COALESCE(e.value ->> 'id', '') = ''
  ) THEN
    RAISE EXCEPTION 'AGENDA_INVALID' USING ERRCODE = '22023';
  END IF;
  SELECT c.user_id, c.provider INTO v_user, v_provider
  FROM ludy_kernel.calendar_connection c
  WHERE c.org_id = v_org AND c.id = p_connection AND c.status = 'active' AND c.read_events
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN 0;
  END IF;
  SELECT pg_catalog.array_agg(e.value ->> 'id') INTO v_ids
  FROM pg_catalog.jsonb_array_elements(p_rows) AS e(value);

  DELETE FROM ludy_meetings.calendar_agenda a
  WHERE a.org_id = v_org AND a.connection_id = p_connection AND a.meeting_id IS NULL
    AND (a.ends_at < p_from OR a.external_id <> ALL (COALESCE(v_ids, ARRAY[]::text[])));

  INSERT INTO ludy_meetings.calendar_agenda AS a (
    org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, join_url, invitee_count, series_id, attendee_email_hashes, all_day, rsvp_status
  )
  SELECT DISTINCT ON (e.value ->> 'id')
         v_org,
         p_connection,
         v_user,
         e.value ->> 'id',
         pg_catalog.left(COALESCE(e.value ->> 'title', ''), 200),
         (e.value ->> 'startsAt')::timestamptz,
         (e.value ->> 'endsAt')::timestamptz,
         COALESCE(NULLIF(e.value ->> 'timeZone', ''), 'UTC'),
         CASE
           WHEN pg_catalog.left(COALESCE(e.value ->> 'joinUrl', ''), 8) = 'https://'
                AND pg_catalog.char_length(e.value ->> 'joinUrl') <= 500
             THEN e.value ->> 'joinUrl'
         END,
         LEAST(GREATEST(COALESCE((e.value ->> 'invitees')::integer, 0), 0), 1000),
         CASE
           WHEN pg_catalog.char_length(COALESCE(e.value ->> 'series', '')) BETWEEN 1 AND 1024
             THEN pg_catalog.md5(v_provider || ':' || (e.value ->> 'series'))::uuid
         END,
         COALESCE(
           ARRAY(
             SELECT s.h
             FROM (
               SELECT DISTINCT ludy_kernel.email_exact_hash(x.email) AS h
               FROM pg_catalog.jsonb_array_elements_text(
                 CASE
                   WHEN pg_catalog.jsonb_typeof(e.value -> 'attendeeEmails') = 'array' THEN e.value -> 'attendeeEmails'
                   ELSE '[]'::jsonb
                 END
               ) AS x(email)
               WHERE pg_catalog.btrim(x.email) <> ''
                 AND ludy_kernel.email_exact_hash(x.email) IS NOT NULL
               ORDER BY 1
               LIMIT 50
             ) s
           ),
           ARRAY[]::text[]
         ),
         CASE
           WHEN pg_catalog.jsonb_typeof(e.value -> 'allDay') = 'boolean' THEN (e.value -> 'allDay')::boolean
           ELSE false
         END,
         CASE
           WHEN e.value ->> 'rsvpStatus' IN ('accepted', 'tentative', 'needs_action', 'declined')
             THEN e.value ->> 'rsvpStatus'
           ELSE 'accepted'
         END
  FROM pg_catalog.jsonb_array_elements(p_rows) AS e(value)
  ORDER BY e.value ->> 'id'
  ON CONFLICT ON CONSTRAINT calendar_agenda_event_uq DO UPDATE
    SET title = EXCLUDED.title,
        starts_at = EXCLUDED.starts_at,
        ends_at = EXCLUDED.ends_at,
        time_zone = EXCLUDED.time_zone,
        join_url = EXCLUDED.join_url,
        invitee_count = EXCLUDED.invitee_count,
        series_id = EXCLUDED.series_id,
        attendee_email_hashes = EXCLUDED.attendee_email_hashes,
        all_day = EXCLUDED.all_day,
        rsvp_status = EXCLUDED.rsvp_status,
        updated_at = pg_catalog.now();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.agenda_replace(uuid, timestamptz, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.agenda_replace(uuid, timestamptz, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.agenda_replace(uuid, timestamptz, jsonb) TO ludy_worker;
