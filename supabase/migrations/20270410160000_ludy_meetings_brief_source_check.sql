-- SPDX-License-Identifier: AGPL-3.0-only
-- Serialize morning_brief_lines erasure against source snapshot reads and line upserts (#5924):
--   1. morning_brief_lines_erase acquires an org-scoped exclusive advisory xact lock before deleting.
--   2. morning_brief_lines_upsert acquires the matching shared advisory xact lock and locks the target meeting row FOR SHARE.
--   3. morning_brief_source_snapshot reads published source decisions, action items, and linked party name under the shared
--      advisory xact lock and FOR SHARE meeting locks for worker-only staleness verification before storing lines.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_lines_erase(p_kind text, p_value text)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_deleted bigint;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.brief_lines:' || v_org::text, 0));
  DELETE FROM ludy_meetings.morning_brief_lines b
  WHERE b.org_id = v_org
    AND EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_array_elements(b.lines) e(v)
      WHERE pg_catalog.jsonb_typeof(e.v) = 'string'
        AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value)
    );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_erase(text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_erase(text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_lines_erase(text, text) TO ludy_tenant;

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

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('meetings.brief_lines:' || p_org_id::text, 0));

  SELECT mt.visibility, mt.recorder_user_id INTO v_vis, v_recorder
  FROM ludy_meetings.meeting mt WHERE mt.org_id = p_org_id AND mt.id = p_meeting_id FOR SHARE;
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
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_upsert(uuid, uuid, uuid, jsonb, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_upsert(uuid, uuid, uuid, jsonb, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_lines_upsert(uuid, uuid, uuid, jsonb, timestamptz) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_source_snapshot(
  p_org_id uuid,
  p_user_id uuid,
  p_meeting_id uuid,
  p_source_meeting_id uuid,
  p_party_id uuid
) RETURNS TABLE (decisions jsonb, items jsonb, party_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_expected integer := CASE WHEN p_source_meeting_id IS NOT NULL AND p_source_meeting_id IS DISTINCT FROM p_meeting_id THEN 2 ELSE 1 END;
  v_found integer := 0;
  v_whole_org boolean := false;
  v_unreadable boolean := false;
  v_mt record;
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

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended('meetings.brief_lines:' || p_org_id::text, 0));

  SELECT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member tm
    WHERE tm.org_id = p_org_id AND tm.user_id = p_user_id
      AND (
        tm.role IN ('owner', 'admin')
        OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org_id AND a.user_id = p_user_id AND a.legal_entity_id IS NOT NULL)
        OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org_id AND a.user_id = p_user_id AND a.legal_entity_id IS NULL)
      )
  ) INTO v_whole_org;

  FOR v_mt IN
    SELECT mt.id, mt.visibility, mt.recorder_user_id
    FROM ludy_meetings.meeting mt
    WHERE mt.org_id = p_org_id
      AND (mt.id = p_meeting_id OR (p_source_meeting_id IS NOT NULL AND mt.id = p_source_meeting_id))
    ORDER BY mt.id
    FOR SHARE
  LOOP
    v_found := v_found + 1;
    IF v_mt.recorder_user_id IS DISTINCT FROM p_user_id
       AND NOT EXISTS (
         SELECT 1 FROM ludy_meetings.meeting_reader r
         WHERE r.org_id = p_org_id AND r.meeting_id = v_mt.id AND r.user_id = p_user_id
       )
       AND NOT (v_mt.visibility = 'org' AND v_whole_org) THEN
      v_unreadable := true;
    END IF;
  END LOOP;

  IF v_found <> v_expected THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;
  IF v_unreadable THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_NOT_READABLE' USING ERRCODE = '42501';
  END IF;

  IF p_source_meeting_id IS NOT NULL THEN
    SELECT r.decisions INTO decisions
    FROM ludy_meetings.meeting_result r
    WHERE r.org_id = p_org_id
      AND r.meeting_id = p_source_meeting_id
      AND r.stage = 'published'
    ORDER BY r.created_at, r.id
    LIMIT 1;
    IF NOT FOUND THEN
      decisions := NULL;
    END IF;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_array(
          i.id::text,
          i.title,
          COALESCE(i.who_drafted, ''),
          COALESCE(i.when_drafted, ''),
          i.status
        )
        ORDER BY i.transcript_seconds NULLS LAST, i.created_at, i.id
      ),
      '[]'::jsonb
    ) INTO items
    FROM ludy_meetings.action_item i
    WHERE i.org_id = p_org_id
      AND i.meeting_id = p_source_meeting_id
      AND i.stage = 'published';
  ELSE
    decisions := NULL;
    items := '[]'::jsonb;
  END IF;

  IF p_party_id IS NOT NULL THEN
    SELECT p.name INTO party_name
    FROM ludy_kernel.party p
    WHERE p.org_id = p_org_id
      AND p.id = p_party_id;
    IF NOT FOUND THEN
      party_name := NULL;
    END IF;
  ELSE
    party_name := NULL;
  END IF;

  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_source_snapshot(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_source_snapshot(uuid, uuid, uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_source_snapshot(uuid, uuid, uuid, uuid, uuid) TO ludy_worker;
