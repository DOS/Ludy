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

-- Restate morning_notices_due from 20270330040000: exclude all-day and declined calendar_agenda rows (#13243).
CREATE OR REPLACE FUNCTION ludy_meetings.morning_notices_due(
  p_limit integer,
  p_org_id uuid DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_day date DEFAULT NULL
)
RETURNS TABLE (org_id uuid, user_id uuid, day date, events integer, english boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH known AS MATERIALIZED (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language
    FROM ludy_meetings.morning_notice n
    WHERE n.enabled = true
      AND (p_org_id IS NULL OR n.org_id = p_org_id)
      AND (p_user_id IS NULL OR n.user_id = p_user_id)
      AND n.time_zone IN (SELECT z.name FROM pg_catalog.pg_timezone_names z)
  ),
  local AS (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language, pg_catalog.now() AT TIME ZONE n.time_zone AS local_now
    FROM known n
    WHERE EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = n.org_id AND m.user_id = n.user_id AND m.role IN ('owner', 'admin', 'member')
      )
      AND ludy_kernel.org_app_on(n.org_id, 'meetings')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.notification_mute x
        WHERE x.org_id = n.org_id AND x.user_id = n.user_id AND x.kind = 'meetings.morning'
      )
  ),
  due AS (
    SELECT l.org_id, l.user_id, l.time_zone, l.language, l.local_now::date AS day
    FROM local l
    WHERE (pg_catalog.date_part('hour', l.local_now) * 60 + pg_catalog.date_part('minute', l.local_now))::integer >= l.send_minute
      AND (pg_catalog.date_part('hour', l.local_now) * 60 + pg_catalog.date_part('minute', l.local_now))::integer < l.send_minute + 360
      AND (p_day IS NULL OR l.local_now::date = p_day)
  )
  SELECT d.org_id, d.user_id, d.day, LEAST(pg_catalog.count(DISTINCT (a.external_id, a.starts_at)), 1000)::integer, (d.language OPERATOR(pg_catalog.=) 'en')
  FROM due d
  JOIN ludy_meetings.calendar_agenda a
    ON a.org_id = d.org_id AND a.user_id = d.user_id
   AND a.all_day = false
   AND a.rsvp_status <> 'declined'
   AND a.starts_at >= (d.day::timestamp AT TIME ZONE d.time_zone)
   AND a.starts_at < ((d.day + 1)::timestamp AT TIME ZONE d.time_zone)
  JOIN ludy_kernel.calendar_connection c
    ON c.org_id = a.org_id AND c.id = a.connection_id AND c.status = 'active' AND c.read_events
  WHERE NOT EXISTS (
    SELECT 1 FROM ludy_kernel.notification x
    WHERE x.org_id = d.org_id AND x.user_id = d.user_id AND x.dedupe_key = 'morning:' || d.day::text
  )
  GROUP BY d.org_id, d.user_id, d.day, d.language
  ORDER BY pg_catalog.random()
  LIMIT GREATEST(1, LEAST(p_limit, 500));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_notices_due(integer, uuid, uuid, date) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_notices_due(integer, uuid, uuid, date) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_notices_due(integer, uuid, uuid, date) TO ludy_worker;

-- Restate series_nudges_due from 20270330040000: exclude all-day and declined calendar_agenda rows (#13243).
CREATE OR REPLACE FUNCTION ludy_meetings.series_nudges_due(
  p_limit integer,
  p_org_id uuid DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_series_id uuid DEFAULT NULL,
  p_starts_at timestamptz DEFAULT NULL
)
RETURNS TABLE (org_id uuid, user_id uuid, series_id uuid, previous_meeting_id uuid, starts_at timestamptz, open_count integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH upcoming AS (
    SELECT a.org_id, a.user_id, a.series_id, pg_catalog.min(a.starts_at) AS starts_at
    FROM ludy_meetings.calendar_agenda a
    WHERE a.series_id IS NOT NULL
      AND a.all_day = false
      AND a.rsvp_status <> 'declined'
      AND a.starts_at > pg_catalog.now()
      AND a.starts_at <= pg_catalog.now() + interval '30 minutes'
      AND (p_org_id IS NULL OR a.org_id = p_org_id)
      AND (p_user_id IS NULL OR a.user_id = p_user_id)
      AND (p_series_id IS NULL OR a.series_id = p_series_id)
      AND (p_starts_at IS NULL OR a.starts_at = p_starts_at)
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = a.org_id AND m.user_id = a.user_id AND m.role IN ('owner', 'admin', 'member')
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.calendar_connection c
        WHERE c.org_id = a.org_id AND c.id = a.connection_id AND c.status = 'active' AND c.read_events
      )
      AND ludy_kernel.org_app_on(a.org_id, 'meetings')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.notification_mute x
        WHERE x.org_id = a.org_id AND x.user_id = a.user_id AND x.kind = 'meetings.series_open_items'
      )
    GROUP BY a.org_id, a.user_id, a.series_id, pg_catalog.to_char(a.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
  ),
  previous AS (
    SELECT u.org_id, u.user_id, u.series_id, u.starts_at, p.id AS meeting_id
    FROM upcoming u
    CROSS JOIN LATERAL (
      SELECT m.id
      FROM ludy_meetings.meeting m
      WHERE m.org_id = u.org_id
        AND m.series_id = u.series_id
        AND coalesce(m.started_at, m.created_at) < u.starts_at
        AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
        AND (
          m.recorder_user_id = u.user_id
          OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = m.org_id AND r.meeting_id = m.id AND r.user_id = u.user_id)
        )
      ORDER BY coalesce(m.started_at, m.created_at) DESC, m.id DESC
      LIMIT 1
    ) p
  )
  SELECT v.org_id, v.user_id, v.series_id, v.meeting_id, v.starts_at, pg_catalog.count(*)::integer
  FROM previous v
  JOIN ludy_meetings.action_item i
    ON i.org_id = v.org_id AND i.meeting_id = v.meeting_id AND i.stage = 'published' AND i.status = 'accepted'
  JOIN ludy_kernel.task t
    ON t.org_id = i.org_id AND t.id = i.task_id AND t.status IN ('todo', 'in_progress', 'waiting', 'in_review')
  LEFT JOIN ludy_kernel.position s
    ON s.org_id = t.org_id AND s.id = t.assignee_position_id AND s.status = 'active'
  WHERE coalesce(s.holder_user_id, i.who_parsed) = v.user_id
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.notification n
      WHERE n.org_id = v.org_id AND n.user_id = v.user_id
        AND n.dedupe_key = 'series:' || v.series_id::text || ':' || pg_catalog.to_char(v.starts_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')
    )
  GROUP BY v.org_id, v.user_id, v.series_id, v.meeting_id, v.starts_at
  ORDER BY v.starts_at, v.org_id, v.user_id
  LIMIT GREATEST(1, LEAST(p_limit, 500));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.series_nudges_due(integer, uuid, uuid, uuid, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.series_nudges_due(integer, uuid, uuid, uuid, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.series_nudges_due(integer, uuid, uuid, uuid, timestamptz) TO ludy_worker;

-- Restate morning_brief_daily_due from 20270331050000: exclude all-day and declined calendar_agenda rows (#13243).
CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_daily_due(
  p_limit integer DEFAULT 200,
  p_org_id uuid DEFAULT NULL,
  p_user_id uuid DEFAULT NULL,
  p_day date DEFAULT NULL
)
RETURNS TABLE (org_id uuid, user_id uuid, day date, window_from timestamptz, window_to timestamptz, english boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' OR ludy_kernel.ctx_actor_type() = 'agent' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH known AS MATERIALIZED (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language
    FROM ludy_meetings.morning_notice n
    WHERE n.enabled = true
      AND n.content = 'full'
      AND n.vy_lines = true
      AND (p_org_id IS NULL OR n.org_id = p_org_id)
      AND (p_user_id IS NULL OR n.user_id = p_user_id)
      AND n.time_zone IN (SELECT z.name FROM pg_catalog.pg_timezone_names z)
  ),
  local AS (
    SELECT n.org_id, n.user_id, n.send_minute, n.time_zone, n.language,
           (pg_catalog.now() AT TIME ZONE n.time_zone) AS local_now
    FROM known n
    JOIN ludy_kernel.tenant t
      ON t.org_id = n.org_id AND t.status = 'active'
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = n.org_id AND m.user_id = n.user_id AND m.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account u
      ON u.id = n.user_id AND u.disabled_at IS NULL
    LEFT JOIN LATERAL (
      SELECT a.id, a.status
      FROM ludy_kernel.agent a
      WHERE a.org_id = n.org_id
        AND a.kind = 'member_vy'
        AND a.member_user_id = n.user_id
      LIMIT 1
    ) ag ON true
    WHERE ludy_kernel.org_app_on(n.org_id, 'meetings')
      AND ludy_kernel.member_vy_member_active(n.org_id, n.user_id)
      AND (ag.id IS NULL OR ag.status = 'active')
      AND NOT ludy_kernel.global_kill_switch_on('ai')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
        WHERE k.org_id = n.org_id
          AND k.released_at IS NULL
          AND (
            k.scope = 'org'
            OR (k.scope = 'module' AND k.target = 'meetings')
            OR (ag.id IS NOT NULL AND k.scope = 'agent' AND k.target = ag.id::text)
          )
      )
      AND NOT ludy_kernel.ai_budget_exhausted(n.org_id, 'meetings', ag.id)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.notification_mute x
        WHERE x.org_id = n.org_id AND x.user_id = n.user_id AND x.kind = 'meetings.morning'
      )
  ),
  windows AS (
    SELECT l.org_id,
           l.user_id,
           l.language,
           d.cand_day AS day,
           (d.cand_day::timestamp AT TIME ZONE l.time_zone) AS window_from,
           ((d.cand_day + 1)::timestamp AT TIME ZONE l.time_zone) AS window_to,
           ((d.cand_day::timestamp + pg_catalog.make_interval(mins => l.send_minute)) AT TIME ZONE l.time_zone) AS send_at
    FROM local l
    CROSS JOIN LATERAL (VALUES (l.local_now::date), ((l.local_now::date + 1)::date)) AS d(cand_day)
  )
  SELECT w.org_id,
         w.user_id,
         w.day,
         w.window_from,
         w.window_to,
         (w.language OPERATOR(pg_catalog.=) 'en')
  FROM windows w
  WHERE pg_catalog.now() >= w.send_at - interval '60 minutes'
    AND pg_catalog.now() < w.send_at + interval '360 minutes'
    AND (p_day IS NULL OR w.day = p_day)
    AND EXISTS (
      SELECT 1
      FROM ludy_meetings.calendar_agenda a
      JOIN ludy_kernel.calendar_connection c
        ON c.org_id = a.org_id AND c.id = a.connection_id
      WHERE a.org_id = w.org_id
        AND a.user_id = w.user_id
        AND a.all_day = false
        AND a.rsvp_status <> 'declined'
        AND a.starts_at >= w.window_from
        AND a.starts_at < w.window_to
        AND c.status = 'active'
        AND c.read_events = true
    )
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.notification x
      WHERE x.org_id = w.org_id AND x.user_id = w.user_id AND x.dedupe_key = 'morning:' || w.day::text
    )
    AND NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.ai_run r
      JOIN ludy_kernel.agent ag
        ON ag.org_id = r.org_id AND ag.id = r.agent_id
      WHERE r.org_id = w.org_id
        AND ag.kind = 'member_vy'
        AND ag.member_user_id = w.user_id
        AND r.feature = 'meetings.brief_daily'
        AND r.started_at >= w.window_from - interval '2 hours'
        AND (
          r.status IN ('running', 'succeeded')
          OR (r.status = 'failed' AND r.started_at >= pg_catalog.now() - interval '60 minutes')
        )
    )
  ORDER BY pg_catalog.random()
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_daily_due(integer, uuid, uuid, date) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_daily_due(integer, uuid, uuid, date) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_daily_due(integer, uuid, uuid, date) TO ludy_worker;
