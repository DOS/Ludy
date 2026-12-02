-- SPDX-License-Identifier: AGPL-3.0-only
-- Morning briefing hardening (#5799, #5790, #5797; findings of the audit of #5080), Meetings functions. Each function is restated whole from its only previous body (20270330040000,
-- 20270330050000, 20270331040000), with one change:
--   1. morning_brief_lines_upsert refuses a meeting the member cannot read (BRIEF_LINES_MEETING_NOT_READABLE, #5799).
--   2. morning_briefing_window refuses a day outside yesterday .. tomorrow in the member's zone (BRIEFING_DAY_OUT_OF_RANGE, #5790).
--   3. is_briefing_meeting_reader and is_briefing_vy_lines_enabled require the member_briefing context kind, as the window and connection helpers do (#5797).
-- Signatures, owners, search_path, grants and revokes are unchanged (CREATE OR REPLACE keeps them). Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_lines_upsert(
  p_org_id uuid,
  p_user_id uuid,
  p_meeting_id uuid,
  p_lines jsonb,
  p_expires_at timestamptz
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_vis text;
  v_recorder uuid;
BEGIN
  IF (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_org_id IS NULL OR p_user_id IS NULL OR p_meeting_id IS NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_lines IS NULL
     OR pg_catalog.jsonb_typeof(p_lines) <> 'array'
     OR pg_catalog.jsonb_array_length(p_lines) > 20
     OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(p_lines) e(v)
       WHERE pg_catalog.jsonb_typeof(e.v) <> 'string'
          OR pg_catalog.char_length(e.v #>> '{}') > 300
     ) THEN
    RAISE EXCEPTION 'BRIEF_LINES_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL
     OR p_expires_at <= pg_catalog.now()
     OR p_expires_at > pg_catalog.now() + interval '48 hours' THEN
    RAISE EXCEPTION 'BRIEF_LINES_EXPIRY_INVALID' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    JOIN ludy_meetings.morning_notice mn ON mn.org_id = t.org_id AND mn.user_id = m.user_id
    WHERE t.org_id = p_org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'meetings')
      AND m.user_id = p_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
      AND mn.enabled = true
      AND mn.vy_lines = true
  ) THEN
    RAISE EXCEPTION 'BRIEF_LINES_NOT_ELIGIBLE' USING ERRCODE = '42501';
  END IF;
  SELECT mt.visibility, mt.recorder_user_id INTO v_vis, v_recorder
  FROM ludy_meetings.meeting mt WHERE mt.org_id = p_org_id AND mt.id = p_meeting_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;
  -- The member must be able to read the meeting the way their own context reads it (#5799): the recorder, a reader row, or an org-visible meeting for a member with the whole org in scope
  -- (an owner or admin, a member with an org-wide role assignment or with none; a member limited to some legal entities reads an org-visible meeting only through a reader row).
  IF v_recorder IS DISTINCT FROM p_user_id
     AND NOT EXISTS (
       SELECT 1 FROM ludy_meetings.meeting_reader r
       WHERE r.org_id = p_org_id AND r.meeting_id = p_meeting_id AND r.user_id = p_user_id
     )
     AND NOT (
       v_vis = 'org'
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = p_org_id AND tm.user_id = p_user_id
           AND (
             tm.role IN ('owner', 'admin')
             OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org_id AND a.user_id = p_user_id AND a.legal_entity_id IS NOT NULL)
             OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org_id AND a.user_id = p_user_id AND a.legal_entity_id IS NULL)
           )
       )
     ) THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_NOT_READABLE' USING ERRCODE = '42501';
  END IF;

  INSERT INTO ludy_meetings.morning_brief_lines (org_id, user_id, meeting_id, lines, expires_at)
  VALUES (p_org_id, p_user_id, p_meeting_id, p_lines, p_expires_at)
  ON CONFLICT (org_id, user_id, meeting_id) DO UPDATE
    SET lines = EXCLUDED.lines,
        expires_at = EXCLUDED.expires_at,
        created_at = pg_catalog.now();
END $$;

CREATE OR REPLACE FUNCTION ludy_meetings.morning_briefing_window(
  p_day date
) RETURNS TABLE (window_from timestamptz, window_to timestamptz, today date, vy_lines boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_briefing_user_id();
  v_tz text;
  v_vy boolean;
  v_today date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'agent'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS DISTINCT FROM 'member_briefing'
     OR v_org IS NULL
     OR v_user IS NULL
     OR p_day IS NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT mn.time_zone, mn.vy_lines INTO v_tz, v_vy
  FROM ludy_meetings.morning_notice mn
  WHERE mn.org_id = v_org
    AND mn.user_id = v_user
    AND mn.enabled = true
    AND mn.content = 'full'
    AND mn.time_zone IN (SELECT z.name FROM pg_catalog.pg_timezone_names z);
  IF NOT FOUND THEN
    RETURN;
  END IF;
  -- Only yesterday, today and tomorrow in the member's zone (#5790): a mail is queued for the member's day and rendered within hours, so a day further off is not a briefing this mail was written for.
  v_today := (pg_catalog.now() AT TIME ZONE v_tz)::date;
  IF p_day < v_today - 1 OR p_day > v_today + 1 THEN
    RAISE EXCEPTION 'BRIEFING_DAY_OUT_OF_RANGE' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT (p_day::timestamp AT TIME ZONE v_tz), ((p_day + 1)::timestamp AT TIME ZONE v_tz), v_today, v_vy;
END $$;

-- Narrow untainted helper for Meetings briefing RLS: verifies agent context without position/run, active org
-- and member, and checks recorder, org visibility + whole-org le_scope, or explicit meeting_reader grant.
-- migration-lint: cross-module ADR-0049 member_briefing read helper in ludy_meetings paired with kernel context migration
CREATE OR REPLACE FUNCTION ludy_meetings.is_briefing_meeting_reader(
  p_org_id uuid,
  p_meeting_id uuid,
  p_user_id uuid
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_vis text;
  v_recorder uuid;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RETURN false;
  END IF;
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_user_id IS NULL THEN
    RETURN false;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'agent'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS DISTINCT FROM 'member_briefing'
     OR ludy_kernel.ctx_position_id() IS NOT NULL
     OR ludy_kernel.ctx_run_id() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.mail_message msg
    WHERE msg.org_id = v_org
      AND msg.id = ludy_kernel.ctx_agent_id()
      AND msg.source = 'meetings.morning'
      AND msg.source_id = p_user_id
      AND msg.status IN ('queued', 'sending')
      AND msg.created_at >= pg_catalog.now() - interval '36 hours'
      AND msg.created_at <= pg_catalog.now() + interval '5 minutes'
  ) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE t.org_id = v_org
      AND t.status = 'active'
      AND m.user_id = p_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
  ) THEN
    RETURN false;
  END IF;
  SELECT m.visibility, m.recorder_user_id INTO v_vis, v_recorder
  FROM ludy_meetings.meeting m
  WHERE m.org_id = v_org AND m.id = p_meeting_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF v_recorder = p_user_id THEN
    RETURN true;
  END IF;
  IF v_vis = 'org' AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) THEN
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting_reader r
    WHERE r.org_id = v_org AND r.meeting_id = p_meeting_id AND r.user_id = p_user_id
  );
END $$;

-- Narrow untainted helper for morning_brief_lines_read: morning_notice enforces user-only RLS under invoker,
-- so this SECURITY DEFINER helper verifies the worker-bound morning mail and active morning_notice(enabled, vy_lines)
-- using only standard context accessors.
-- migration-lint: cross-module ADR-0049 read ludy_kernel.mail_message alongside morning_notice in briefing helper
CREATE OR REPLACE FUNCTION ludy_meetings.is_briefing_vy_lines_enabled(
  p_org_id uuid,
  p_user_id uuid
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    p_org_id IS NOT NULL
    AND p_user_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
    AND ludy_kernel.ctx_actor_type() = 'agent'
    AND (ludy_kernel.ctx_verified() ->> 'kind') = 'member_briefing'
    AND ludy_kernel.ctx_position_id() IS NULL
    AND ludy_kernel.ctx_run_id() IS NULL
    AND ludy_kernel.ctx_agent_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_message msg
      WHERE msg.org_id = p_org_id
        AND msg.id = ludy_kernel.ctx_agent_id()
        AND msg.source = 'meetings.morning'
        AND msg.source_id = p_user_id
        AND msg.status IN ('queued', 'sending')
        AND msg.created_at >= pg_catalog.now() - interval '36 hours'
        AND msg.created_at <= pg_catalog.now() + interval '5 minutes'
    )
    AND EXISTS (
      SELECT 1
      FROM ludy_meetings.morning_notice mn
      WHERE mn.org_id = p_org_id
        AND mn.user_id = p_user_id
        AND mn.enabled = true
        AND mn.vy_lines = true
    )
$$;
