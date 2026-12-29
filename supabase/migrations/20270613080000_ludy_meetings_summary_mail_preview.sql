-- SPDX-License-Identifier: AGPL-3.0-only
-- Rich post-meeting summary email preview and internal attendee opt-in schema (#13619, Refs #13392 Slice 3, ADR-0049):
--   1. Create ludy_meetings.summary_mail_preview (36h short-lived post-meeting summary preview, SELECT-only for ludy_tenant,
--      FORCE RLS, agent_write_guard protected, cascaded on meeting deletion) and ludy_meetings.summary_mail_setting
--      (per-recorder opt-in to auto-email internal org attendees, default false, AUTHOR_ONLY user RLS).
--   2. Add untainted briefing RLS helpers is_briefing_morning_mail and is_briefing_summary_preview_reader, restate
--      is_briefing_meeting_reader for single-meeting isolation during meetings.summary_ready renders, add
--      summary_mail_preview_read policy, and restrict calendar_agenda_read member_briefing branch to meetings.morning.
--   3. Add sealed-context definers summary_mail_preview_upsert, summary_mail_preview_clear, summary_mail_preview_counts,
--      summary_mail_preview_erase, and summary_mail_preview_erase_for, plus worker-only definers summary_mail_preview_purge,
--      summary_mail_internal_opt_in, and meeting_internal_attendees.
--   4. Extend ludy_meetings.morning_notice_member_removed() to also delete summary_mail_preview and summary_mail_setting on removal.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- ----------------------------------------------------------------------------
-- 1. Tables, indexes, RLS, and privileges
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_meetings.summary_mail_preview (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  meeting_id uuid NOT NULL,
  run_id uuid NOT NULL,
  recorder_user_id uuid NOT NULL,
  language text NOT NULL DEFAULT 'vi' CHECK (language IN ('vi', 'en')),
  include_internal_attendees boolean NOT NULL DEFAULT false,
  summary text NOT NULL DEFAULT '' CHECK (pg_catalog.char_length(summary) <= 8000),
  decisions jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(decisions) = 'array' AND pg_catalog.jsonb_array_length(decisions) <= 30),
  action_items jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (pg_catalog.jsonb_typeof(action_items) = 'array' AND pg_catalog.jsonb_array_length(action_items) <= 50),
  expires_at timestamptz NOT NULL DEFAULT (pg_catalog.now() + interval '36 hours'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, meeting_id) REFERENCES ludy_meetings.meeting (org_id, id) ON DELETE CASCADE,
  CONSTRAINT summary_mail_preview_meeting_run_uq UNIQUE (org_id, meeting_id, run_id)
);

CREATE INDEX IF NOT EXISTS summary_mail_preview_expires_idx
  ON ludy_meetings.summary_mail_preview (expires_at);
CREATE INDEX IF NOT EXISTS summary_mail_preview_recorder_idx
  ON ludy_meetings.summary_mail_preview (org_id, recorder_user_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_meetings.summary_mail_preview');
ALTER TABLE ludy_meetings.summary_mail_preview FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE ludy_meetings.summary_mail_preview FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_meetings.summary_mail_preview FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT ON TABLE ludy_meetings.summary_mail_preview TO ludy_tenant;
SELECT ludy_kernel.agent_write_guard_install('ludy_meetings.summary_mail_preview');

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_meetings.summary_mail_preview;
CREATE POLICY mcp_sealed_closed ON ludy_meetings.summary_mail_preview AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_meetings.summary_mail_preview;
CREATE POLICY member_vy_sealed_closed ON ludy_meetings.summary_mail_preview AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

CREATE TABLE IF NOT EXISTS ludy_meetings.summary_mail_setting (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  user_id uuid NOT NULL,
  send_to_internal_attendees boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT summary_mail_setting_user_uq UNIQUE (org_id, user_id)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_meetings.summary_mail_setting');
ALTER TABLE ludy_meetings.summary_mail_setting FORCE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_meetings.summary_mail_setting');

DROP POLICY IF EXISTS summary_mail_setting_own ON ludy_meetings.summary_mail_setting;
CREATE POLICY summary_mail_setting_own ON ludy_meetings.summary_mail_setting AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
  )
  WITH CHECK (
    ludy_kernel.ctx_actor_type() = 'user'
    AND user_id = (SELECT ludy_kernel.ctx_user_id())
  );

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_meetings.summary_mail_setting;
CREATE POLICY mcp_sealed_closed ON ludy_meetings.summary_mail_setting AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_meetings.summary_mail_setting;
CREATE POLICY member_vy_sealed_closed ON ludy_meetings.summary_mail_setting AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

-- ----------------------------------------------------------------------------
-- 2. Untainted briefing RLS helpers and policies
-- ----------------------------------------------------------------------------
-- Uses only standard context accessors (never ctx_briefing_user_id / ctx_verified) so scanPolicyContextReads keeps it untainted.
CREATE OR REPLACE FUNCTION ludy_meetings.is_briefing_morning_mail(
  p_org_id uuid,
  p_user_id uuid
) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    p_org_id IS NOT NULL
    AND p_user_id IS NOT NULL
    AND p_org_id = ludy_kernel.ctx_org_id()
    AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
    AND ludy_kernel.ctx_actor_type() = 'agent'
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
$$;
REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_morning_mail(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_morning_mail(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.is_briefing_morning_mail(uuid, uuid) TO ludy_tenant;

-- Untainted briefing RLS helper for summary_mail_preview: binds strictly to the live meetings.summary_ready mail_message
-- (meeting_id, runId, recipientUserId), active org/meetings app/member, unexpired meeting, and either the recorder or an
-- active internal meeting_reader while the recorder's opt-in setting remains enabled.
CREATE OR REPLACE FUNCTION ludy_meetings.is_briefing_summary_preview_reader(
  p_org_id uuid,
  p_meeting_id uuid,
  p_run_id uuid,
  p_recorder_user_id uuid,
  p_include_internal_attendees boolean,
  p_user_id uuid
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RETURN false;
  END IF;
  IF v_org IS NULL
     OR p_org_id IS DISTINCT FROM v_org
     OR p_meeting_id IS NULL
     OR p_run_id IS NULL
     OR p_recorder_user_id IS NULL
     OR p_user_id IS NULL THEN
    RETURN false;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'agent'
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
      AND msg.source = 'meetings.summary_ready'
      AND msg.source_id = p_meeting_id
      AND (msg.payload ->> 'runId') = p_run_id::text
      AND (msg.payload ->> 'recipientUserId') = p_user_id::text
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
      AND ludy_kernel.org_app_on(v_org, 'meetings')
      AND m.user_id = p_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
  ) THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting mt
    WHERE mt.org_id = v_org
      AND mt.id = p_meeting_id
      AND mt.recorder_user_id = p_recorder_user_id
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > v_today)
  ) THEN
    RETURN false;
  END IF;
  IF p_user_id = p_recorder_user_id THEN
    RETURN true;
  END IF;
  IF COALESCE(p_include_internal_attendees, false) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_meetings.summary_mail_setting s
    WHERE s.org_id = v_org
      AND s.user_id = p_recorder_user_id
      AND s.send_to_internal_attendees = true
  ) THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting_reader r
    WHERE r.org_id = v_org
      AND r.meeting_id = p_meeting_id
      AND r.user_id = p_user_id
  );
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_summary_preview_reader(uuid, uuid, uuid, uuid, boolean, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_summary_preview_reader(uuid, uuid, uuid, uuid, boolean, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.is_briefing_summary_preview_reader(uuid, uuid, uuid, uuid, boolean, uuid) TO ludy_tenant;

-- Restate is_briefing_meeting_reader to admit both meetings.morning and single-meeting-bound meetings.summary_ready mails.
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
      AND msg.status IN ('queued', 'sending')
      AND msg.created_at >= pg_catalog.now() - interval '36 hours'
      AND msg.created_at <= pg_catalog.now() + interval '5 minutes'
      AND (
        (msg.source = 'meetings.morning' AND msg.source_id = p_user_id)
        OR (
          msg.source = 'meetings.summary_ready'
          AND msg.source_id = p_meeting_id
          AND (msg.payload ->> 'recipientUserId') = p_user_id::text
        )
      )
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
REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_meeting_reader(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.is_briefing_meeting_reader(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.is_briefing_meeting_reader(uuid, uuid, uuid) TO ludy_tenant;

DROP POLICY IF EXISTS summary_mail_preview_read ON ludy_meetings.summary_mail_preview;
CREATE POLICY summary_mail_preview_read ON ludy_meetings.summary_mail_preview AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      ludy_kernel.ctx_actor_type() = 'user'
      AND recorder_user_id = (SELECT ludy_kernel.ctx_user_id())
      AND expires_at > pg_catalog.now()
      AND ludy_meetings.is_meeting_recorder(org_id, meeting_id)
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND (SELECT ludy_kernel.ctx_briefing_user_id()) IS NOT NULL
      AND expires_at > pg_catalog.now()
      AND ludy_meetings.is_briefing_summary_preview_reader(
        org_id,
        meeting_id,
        run_id,
        recorder_user_id,
        include_internal_attendees,
        (SELECT ludy_kernel.ctx_briefing_user_id())
      )
    )
  );

-- Restrict calendar_agenda member_briefing reads strictly to meetings.morning mails so meetings.summary_ready renders read zero calendar_agenda rows.
DROP POLICY IF EXISTS calendar_agenda_read ON ludy_meetings.calendar_agenda;
CREATE POLICY calendar_agenda_read ON ludy_meetings.calendar_agenda AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      ludy_kernel.ctx_actor_type() = 'user'
      AND user_id = ludy_kernel.ctx_user_id()
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND user_id = (SELECT ludy_kernel.ctx_acting_user_id())
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = calendar_agenda.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_acting_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
    OR (
      ludy_kernel.ctx_actor_type() = 'agent'
      AND user_id = (SELECT ludy_kernel.ctx_briefing_user_id())
      AND ludy_meetings.is_briefing_morning_mail(org_id, (SELECT ludy_kernel.ctx_briefing_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = calendar_agenda.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_briefing_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ----------------------------------------------------------------------------
-- 3. Sealed-context preview write, clear, and PDPL definers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_upsert(
  p_org_id uuid,
  p_meeting_id uuid,
  p_run_id uuid,
  p_recorder_user_id uuid,
  p_language text,
  p_include_internal_attendees boolean,
  p_summary text,
  p_decisions jsonb,
  p_action_items jsonb,
  p_expires_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_org uuid := ludy_kernel.ctx_org_id();
  v_recorder uuid;
  v_text_retention date;
  v_run_started_at timestamptz;
  v_expires_at timestamptz;
BEGIN
  IF v_actor = 'agent' OR (v_ctx ->> 'kind') IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL
     OR p_org_id IS NULL
     OR p_meeting_id IS NULL
     OR p_run_id IS NULL
     OR p_recorder_user_id IS NULL
     OR p_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (v_actor = 'system' AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
    OR (v_actor = 'user' AND ludy_kernel.ctx_user_id() = p_recorder_user_id)
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_language IS NULL OR p_language NOT IN ('vi', 'en') OR p_include_internal_attendees IS NULL THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_summary IS NULL OR pg_catalog.char_length(p_summary) > 8000 THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_decisions IS NULL
     OR pg_catalog.jsonb_typeof(p_decisions) <> 'array'
     OR pg_catalog.jsonb_array_length(p_decisions) > 30
     OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(p_decisions) e(v)
       WHERE pg_catalog.jsonb_typeof(e.v) <> 'string'
          OR pg_catalog.char_length(e.v #>> '{}') > 500
     ) THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_action_items IS NULL
     OR pg_catalog.jsonb_typeof(p_action_items) <> 'array'
     OR pg_catalog.jsonb_array_length(p_action_items) > 50
     OR EXISTS (
       SELECT 1 FROM pg_catalog.jsonb_array_elements(p_action_items) e(v)
       WHERE pg_catalog.jsonb_typeof(e.v) <> 'object'
          OR (e.v - ARRAY['title', 'who', 'when']) <> '{}'::jsonb
          OR pg_catalog.jsonb_typeof(e.v -> 'title') IS DISTINCT FROM 'string'
          OR pg_catalog.char_length(e.v ->> 'title') > 300
          OR (e.v ? 'who' AND (pg_catalog.jsonb_typeof(e.v -> 'who') <> 'string' OR pg_catalog.char_length(e.v ->> 'who') > 200))
          OR (e.v ? 'when' AND (pg_catalog.jsonb_typeof(e.v -> 'when') <> 'string' OR pg_catalog.char_length(e.v ->> 'when') > 200))
     ) THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL
     OR p_expires_at <= pg_catalog.now()
     OR p_expires_at > pg_catalog.now() + interval '36 hours 5 minutes' THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_EXPIRY_INVALID' USING ERRCODE = '22023';
  END IF;
  v_expires_at := LEAST(p_expires_at, pg_catalog.now() + interval '36 hours');

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE t.org_id = p_org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'meetings')
      AND m.user_id = p_recorder_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_NOT_ELIGIBLE' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('meetings.summary_preview:' || p_org_id::text, 0)
  );

  SELECT mt.recorder_user_id, mt.text_retention_date
    INTO v_recorder, v_text_retention
    FROM ludy_meetings.meeting mt
   WHERE mt.org_id = p_org_id AND mt.id = p_meeting_id
     FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;
  IF v_recorder IS DISTINCT FROM p_recorder_user_id THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_text_retention IS NOT NULL AND v_text_retention <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;

  SELECT r.started_at
    INTO v_run_started_at
    FROM ludy_kernel.ai_run r
    JOIN ludy_kernel.agent a ON a.org_id = r.org_id AND a.id = r.agent_id
   WHERE r.org_id = p_org_id
     AND r.id = p_run_id
     AND r.feature = 'meetings.summary'
     AND r.status IN ('running', 'succeeded')
     AND a.kind = 'member_vy'
     AND a.member_user_id = p_recorder_user_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SUMMARY_PREVIEW_RUN_MISSING' USING ERRCODE = '22023';
  END IF;

  -- Under the shared summary_preview advisory lock and meeting FOR SHARE lock, refuse to resurrect preview
  -- text if a redaction on this meeting or an org-wide PDPL erasure committed at or after the summary run started.
  -- audit_event_stamp stamps successful meetings.transcript.redact and kernel.personal_data.erase rows with
  -- GREATEST(now(), clock_timestamp()) so their audit timestamp is at or after any concurrent run start.
  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.audit_event ev
     WHERE ev.org_id = p_org_id
       AND ev.target_type = 'meetings.meeting'
       AND ev.target_id = p_meeting_id
       AND ev.command = 'meetings.transcript.redact'
       AND ev.outcome = 'ok'
       AND ev.occurred_at >= v_run_started_at
  ) THEN
    RETURN false;
  END IF;
  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.audit_event ev
     WHERE ev.org_id = p_org_id
       AND ev.command = 'kernel.personal_data.erase'
       AND ev.outcome = 'ok'
       AND ev.occurred_at >= v_run_started_at
  ) THEN
    RETURN false;
  END IF;

  INSERT INTO ludy_meetings.summary_mail_preview (
    org_id, meeting_id, run_id, recorder_user_id, language,
    include_internal_attendees, summary, decisions, action_items, expires_at
  )
  VALUES (
    p_org_id, p_meeting_id, p_run_id, p_recorder_user_id, p_language,
    p_include_internal_attendees, p_summary, p_decisions, p_action_items, v_expires_at
  )
  ON CONFLICT (org_id, meeting_id, run_id) DO UPDATE
    SET recorder_user_id = EXCLUDED.recorder_user_id,
        language = EXCLUDED.language,
        include_internal_attendees = EXCLUDED.include_internal_attendees,
        summary = EXCLUDED.summary,
        decisions = EXCLUDED.decisions,
        action_items = EXCLUDED.action_items,
        expires_at = EXCLUDED.expires_at,
        created_at = pg_catalog.now();
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_upsert(uuid, uuid, uuid, uuid, text, boolean, text, jsonb, jsonb, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_upsert(uuid, uuid, uuid, uuid, text, boolean, text, jsonb, jsonb, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_upsert(uuid, uuid, uuid, uuid, text, boolean, text, jsonb, jsonb, timestamptz) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_clear(p_meeting_id uuid)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_deleted integer;
BEGIN
  IF v_actor = 'agent' OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR p_meeting_id IS NULL THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    (v_actor = 'system' AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
    OR (v_actor = 'user' AND ludy_meetings.is_meeting_recorder(v_org, p_meeting_id))
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_meetings.summary_mail_preview p
   WHERE p.org_id = v_org AND p.meeting_id = p_meeting_id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_clear(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_clear(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_clear(uuid) TO ludy_tenant;

-- Counts only (never text) per recorder for owner/admin PDPL reporting.
CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_counts()
RETURNS TABLE (org_id uuid, member_user_id uuid, preview_rows bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT p.org_id, p.recorder_user_id AS member_user_id, pg_catalog.count(*)::bigint AS preview_rows
  FROM ludy_meetings.summary_mail_preview p
  WHERE p.org_id = v_org
  GROUP BY p.org_id, p.recorder_user_id
  ORDER BY p.recorder_user_id;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_counts() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_counts() FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_counts() TO ludy_tenant;

-- Owner PDPL scoped erasure for summary_mail_preview matching parties, meetings, or text mentions.
CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_erase_for(
  p_kind text,
  p_value text,
  p_party_ids uuid[] DEFAULT ARRAY[]::uuid[],
  p_match_text boolean DEFAULT true,
  p_source_meeting_ids uuid[] DEFAULT ARRAY[]::uuid[]
) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_parties uuid[] := COALESCE(p_party_ids, ARRAY[]::uuid[]);
  v_meetings uuid[] := COALESCE(p_source_meeting_ids, ARRAY[]::uuid[]);
  v_match boolean := COALESCE(p_match_text, true);
  v_deleted bigint;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_match THEN
    PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('meetings.summary_preview:' || v_org::text, 0)
  );
  DELETE FROM ludy_meetings.summary_mail_preview p
  WHERE p.org_id = v_org
    AND (
      (pg_catalog.cardinality(v_meetings) > 0 AND p.meeting_id = ANY (v_meetings))
      OR (
        pg_catalog.cardinality(v_parties) > 0
        AND EXISTS (
          SELECT 1 FROM ludy_meetings.meeting_link ml
          WHERE ml.org_id = v_org AND ml.meeting_id = p.meeting_id AND ml.party_id = ANY (v_parties)
        )
      )
      OR (
        v_match
        AND (
          ludy_kernel.text_mentions(p.summary, p_kind, p_value)
          OR EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(p.decisions) e(v)
            WHERE pg_catalog.jsonb_typeof(e.v) = 'string'
              AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value)
          )
          OR EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(p.action_items) e(v)
            WHERE pg_catalog.jsonb_typeof(e.v) = 'object'
              AND (
                ludy_kernel.text_mentions(COALESCE(e.v ->> 'title', ''), p_kind, p_value)
                OR ludy_kernel.text_mentions(COALESCE(e.v ->> 'who', ''), p_kind, p_value)
                OR ludy_kernel.text_mentions(COALESCE(e.v ->> 'when', ''), p_kind, p_value)
              )
          )
        )
      )
    );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_erase_for(text, text, uuid[], boolean, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_erase_for(text, text, uuid[], boolean, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_erase_for(text, text, uuid[], boolean, uuid[]) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_erase(p_kind text, p_value text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN ludy_meetings.summary_mail_preview_erase_for(p_kind, p_value, ARRAY[]::uuid[], true, ARRAY[]::uuid[]);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_erase(text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_erase(text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_erase(text, text) TO ludy_tenant;

-- ----------------------------------------------------------------------------
-- 4. Worker-only helpers (expiry purge, internal opt-in lookup, active internal attendees)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_preview_purge(p_limit integer DEFAULT 500)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF ludy_kernel.ctx_actor_type() = 'agent' OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  WITH target AS (
    SELECT p.org_id, p.id
    FROM ludy_meetings.summary_mail_preview p
    WHERE p.expires_at <= pg_catalog.now()
    ORDER BY p.expires_at, p.org_id, p.id
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 5000))
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ludy_meetings.summary_mail_preview s
  USING target t
  WHERE s.org_id = t.org_id AND s.id = t.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_purge(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_preview_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_preview_purge(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_meetings.summary_mail_internal_opt_in(
  p_org_id uuid,
  p_recorder_user_id uuid
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ludy_kernel.ctx_actor_type() = 'agent' OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_org_id IS NULL
     OR p_recorder_user_id IS NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    JOIN ludy_meetings.summary_mail_setting s ON s.org_id = t.org_id AND s.user_id = m.user_id
    WHERE t.org_id = p_org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'meetings')
      AND m.user_id = p_recorder_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
      AND s.send_to_internal_attendees = true
  );
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_internal_opt_in(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.summary_mail_internal_opt_in(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.summary_mail_internal_opt_in(uuid, uuid) TO ludy_worker;

-- Returns active non-viewer internal org attendees (meeting_reader rows, excluding recorder) for an unexpired meeting.
CREATE OR REPLACE FUNCTION ludy_meetings.meeting_internal_attendees(
  p_org_id uuid,
  p_meeting_id uuid
) RETURNS TABLE (user_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF ludy_kernel.ctx_actor_type() = 'agent' OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT NULL THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id
     OR p_org_id IS NULL
     OR p_meeting_id IS NULL THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = p_org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'meetings')
  ) THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT DISTINCT r.user_id
  FROM ludy_meetings.meeting mt
  JOIN ludy_meetings.meeting_reader r ON r.org_id = mt.org_id AND r.meeting_id = mt.id
  JOIN ludy_kernel.tenant_member m ON m.org_id = r.org_id AND m.user_id = r.user_id
  JOIN ludy_kernel.user_account u ON u.id = m.user_id
  WHERE mt.org_id = p_org_id
    AND mt.id = p_meeting_id
    AND (mt.text_retention_date IS NULL OR mt.text_retention_date > v_today)
    AND r.user_id <> mt.recorder_user_id
    AND m.role IN ('owner', 'admin', 'member')
    AND u.disabled_at IS NULL
    AND u.email IS NOT NULL
    AND pg_catalog.btrim(u.email) <> ''
  ORDER BY r.user_id
  LIMIT 200;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.meeting_internal_attendees(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_internal_attendees(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_internal_attendees(uuid, uuid) TO ludy_worker;

-- ----------------------------------------------------------------------------
-- 5. Member-removal cleanup trigger function
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_meetings.morning_notice_member_removed()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  DELETE FROM ludy_meetings.morning_notice n WHERE n.org_id = OLD.org_id AND n.user_id = OLD.user_id;
  DELETE FROM ludy_meetings.morning_brief_lines l WHERE l.org_id = OLD.org_id AND l.user_id = OLD.user_id;
  DELETE FROM ludy_meetings.summary_mail_preview p WHERE p.org_id = OLD.org_id AND p.recorder_user_id = OLD.user_id;
  DELETE FROM ludy_meetings.summary_mail_setting s WHERE s.org_id = OLD.org_id AND s.user_id = OLD.user_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_notice_member_removed() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_notice_member_removed() FROM %I', v_role);
  END LOOP;
END $$;
