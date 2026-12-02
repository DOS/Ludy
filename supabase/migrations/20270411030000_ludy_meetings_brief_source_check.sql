-- SPDX-License-Identifier: AGPL-3.0-only
-- Serialize morning_brief_lines erasure against source verification and line storage (#5924):
--   1. Add nullable source_meeting_id and party_id foreign keys + partial indexes on ludy_meetings.morning_brief_lines,
--      and clear any pre-upgrade rows that lack provenance.
--   2. Add pure SECURITY INVOKER IMMUTABLE helper ludy_meetings.morning_brief_digest_of(...) returning sha256 bytea.
--   3. Restate morning_brief_lines_upsert with org advisory shared lock, FOR SHARE meeting lock, and text_retention_date check.
--   4. Add worker-only morning_brief_lines_store(...) returning boolean: verifies eligibility, readability, retention, task/LE scope,
--      customer resolution, open CRM deals, party version, and digest under shared org advisory lock + FOR SHARE meeting locks,
--      then atomically inserts/updates or returns false.
--   5. Add tenant-owner morning_brief_lines_erase_for(...) acquiring the exclusive org advisory lock before deleting by party_id,
--      meeting_id/source_meeting_id, or text mentions, and restate morning_brief_lines_erase(text, text) to delegate to it.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_meetings.morning_brief_lines
  ADD COLUMN IF NOT EXISTS source_meeting_id uuid,
  ADD COLUMN IF NOT EXISTS party_id uuid;

DELETE FROM ludy_meetings.morning_brief_lines
WHERE source_meeting_id IS NULL AND party_id IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_meetings' AND r.relname = 'morning_brief_lines' AND c.conname = 'morning_brief_lines_source_meeting_fk'
  ) THEN
    ALTER TABLE ludy_meetings.morning_brief_lines
      ADD CONSTRAINT morning_brief_lines_source_meeting_fk
      FOREIGN KEY (org_id, source_meeting_id) REFERENCES ludy_meetings.meeting (org_id, id) ON DELETE CASCADE;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_meetings' AND r.relname = 'morning_brief_lines' AND c.conname = 'morning_brief_lines_party_fk'
  ) THEN
    ALTER TABLE ludy_meetings.morning_brief_lines
      ADD CONSTRAINT morning_brief_lines_party_fk
      FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS morning_brief_lines_source_meeting_idx
  ON ludy_meetings.morning_brief_lines (org_id, source_meeting_id)
  WHERE source_meeting_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS morning_brief_lines_party_idx
  ON ludy_meetings.morning_brief_lines (org_id, party_id)
  WHERE party_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_digest_of(
  p_source_meeting_id uuid,
  p_party_id uuid,
  p_party_version integer,
  p_check_crm boolean,
  p_decisions jsonb,
  p_items jsonb,
  p_party_name text,
  p_deals jsonb
) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT pg_catalog.sha256(
    pg_catalog.convert_to(
      pg_catalog.jsonb_build_array(
        p_source_meeting_id,
        p_party_id,
        p_party_version,
        COALESCE(p_check_crm, false),
        COALESCE(p_decisions, '[]'::jsonb),
        COALESCE(p_items, '[]'::jsonb),
        p_party_name,
        COALESCE(p_deals, '[]'::jsonb)
      )::text,
      'UTF8'
    )
  );
$$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_digest_of(uuid, uuid, integer, boolean, jsonb, jsonb, text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_digest_of(uuid, uuid, integer, boolean, jsonb, jsonb, text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_digest_of(uuid, uuid, integer, boolean, jsonb, jsonb, text, jsonb) TO ludy_tenant, ludy_worker;

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_lines_erase_for(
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
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('meetings.brief_lines:' || v_org::text, 0));
  DELETE FROM ludy_meetings.morning_brief_lines b
  WHERE b.org_id = v_org
    AND (
      (pg_catalog.cardinality(v_parties) > 0 AND b.party_id = ANY (v_parties))
      OR (pg_catalog.cardinality(v_meetings) > 0 AND (b.meeting_id = ANY (v_meetings) OR b.source_meeting_id = ANY (v_meetings)))
      OR (
        v_match
        AND EXISTS (
          SELECT 1 FROM pg_catalog.jsonb_array_elements(b.lines) e(v)
          WHERE pg_catalog.jsonb_typeof(e.v) = 'string'
            AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value)
        )
      )
    );
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_erase_for(text, text, uuid[], boolean, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_erase_for(text, text, uuid[], boolean, uuid[]) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_lines_erase_for(text, text, uuid[], boolean, uuid[]) TO ludy_tenant;

-- Owner PDPL erasure for morning_brief_lines mentioning the target value (#5924: delegates to morning_brief_lines_erase_for).
CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_lines_erase(p_kind text, p_value text)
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
  RETURN ludy_meetings.morning_brief_lines_erase_for(p_kind, p_value, ARRAY[]::uuid[], true, ARRAY[]::uuid[]);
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
  v_text_retention date;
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

  SELECT mt.visibility, mt.recorder_user_id, mt.text_retention_date INTO v_vis, v_recorder, v_text_retention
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
  IF v_text_retention IS NOT NULL AND v_text_retention <= (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_meetings.morning_brief_lines (org_id, user_id, meeting_id, lines, expires_at)
  VALUES (p_org_id, p_user_id, p_meeting_id, p_lines, p_expires_at)
  ON CONFLICT (org_id, user_id, meeting_id) DO UPDATE
    SET source_meeting_id = NULL,
        party_id = NULL,
        lines = EXCLUDED.lines,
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

CREATE OR REPLACE FUNCTION ludy_meetings.morning_brief_lines_store(
  p_org_id uuid,
  p_user_id uuid,
  p_meeting_id uuid,
  p_source_meeting_id uuid,
  p_party_id uuid,
  p_item_ids uuid[],
  p_check_crm boolean,
  p_expected_digest bytea,
  p_lines jsonb,
  p_expires_at timestamptz
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_expected integer := CASE WHEN p_source_meeting_id IS NOT NULL AND p_source_meeting_id IS DISTINCT FROM p_meeting_id THEN 2 ELSE 1 END;
  v_found integer := 0;
  v_whole boolean := false;
  v_entities uuid[] := ARRAY[]::uuid[];
  v_unreadable boolean := false;
  v_expired boolean := false;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_curr_series_id uuid := NULL;
  v_curr_at timestamptz := NULL;
  v_prev_series_id uuid := NULL;
  v_prev_at timestamptz := NULL;
  v_item_ids uuid[] := COALESCE(p_item_ids, ARRAY[]::uuid[]);
  v_crm_on boolean := false;
  v_decisions jsonb := '[]'::jsonb;
  v_items jsonb := '[]'::jsonb;
  v_cand_meeting uuid;
  v_cand_party_id uuid;
  v_cand_deal_id uuid;
  v_resolved_party_id uuid := NULL;
  v_party_name text := NULL;
  v_party_version integer := NULL;
  v_deals jsonb := '[]'::jsonb;
  v_actual bytea;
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
  IF p_expected_digest IS NULL
     OR pg_catalog.octet_length(p_expected_digest) <> 32
     OR pg_catalog.cardinality(v_item_ids) > 10 THEN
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

  v_whole := EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = p_org_id AND tm.user_id = p_user_id AND tm.role IN ('owner', 'admin'))
    OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment ra WHERE ra.org_id = p_org_id AND ra.user_id = p_user_id AND ra.legal_entity_id IS NULL)
    OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment ra WHERE ra.org_id = p_org_id AND ra.user_id = p_user_id);
  IF NOT v_whole THEN
    SELECT COALESCE(pg_catalog.array_agg(DISTINCT ra.legal_entity_id), ARRAY[]::uuid[]) INTO v_entities
    FROM ludy_kernel.role_assignment ra
    WHERE ra.org_id = p_org_id AND ra.user_id = p_user_id AND ra.legal_entity_id IS NOT NULL;
  END IF;

  FOR v_mt IN
    SELECT mt.id, mt.visibility, mt.recorder_user_id, mt.text_retention_date, mt.series_id,
           COALESCE(mt.started_at, mt.created_at) AS mt_at
    FROM ludy_meetings.meeting mt
    WHERE mt.org_id = p_org_id
      AND (mt.id = p_meeting_id OR (p_source_meeting_id IS NOT NULL AND mt.id = p_source_meeting_id))
    ORDER BY mt.id
    FOR SHARE
  LOOP
    v_found := v_found + 1;
    IF v_mt.id = p_meeting_id THEN
      v_curr_series_id := v_mt.series_id;
      v_curr_at := v_mt.mt_at;
    END IF;
    IF p_source_meeting_id IS NOT NULL AND v_mt.id = p_source_meeting_id THEN
      v_prev_series_id := v_mt.series_id;
      v_prev_at := v_mt.mt_at;
    END IF;
    IF v_mt.recorder_user_id IS DISTINCT FROM p_user_id
       AND NOT EXISTS (
         SELECT 1 FROM ludy_meetings.meeting_reader r
         WHERE r.org_id = p_org_id AND r.meeting_id = v_mt.id AND r.user_id = p_user_id
       )
       AND NOT (v_mt.visibility = 'org' AND v_whole) THEN
      v_unreadable := true;
    END IF;
    IF v_mt.text_retention_date IS NOT NULL AND v_mt.text_retention_date <= v_today THEN
      v_expired := true;
    END IF;
  END LOOP;

  IF v_unreadable THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_NOT_READABLE' USING ERRCODE = '42501';
  END IF;
  IF v_found <> v_expected OR v_expired THEN
    RAISE EXCEPTION 'BRIEF_LINES_MEETING_MISSING' USING ERRCODE = '22023';
  END IF;

  -- Verify p_source_meeting_id is the immediately preceding readable non-expired meeting of p_meeting_id's series
  -- (matches previousMeetingOf; when p_source_meeting_id = p_meeting_id the target was an unrecorded agenda event).
  IF p_source_meeting_id IS NOT NULL AND p_source_meeting_id IS DISTINCT FROM p_meeting_id THEN
    IF v_curr_series_id IS NULL
       OR v_prev_series_id IS DISTINCT FROM v_curr_series_id
       OR v_prev_at >= v_curr_at
       OR EXISTS (
         SELECT 1
         FROM ludy_meetings.meeting m2
         WHERE m2.org_id = p_org_id
           AND m2.series_id = v_curr_series_id
           AND m2.id <> p_meeting_id
           AND m2.id <> p_source_meeting_id
           AND COALESCE(m2.started_at, m2.created_at) < v_curr_at
           AND (
             COALESCE(m2.started_at, m2.created_at) > v_prev_at
             OR (COALESCE(m2.started_at, m2.created_at) = v_prev_at AND m2.id > p_source_meeting_id)
           )
           AND (m2.text_retention_date IS NULL OR m2.text_retention_date > v_today)
           AND (
             m2.recorder_user_id = p_user_id
             OR (m2.visibility = 'org' AND v_whole)
             OR EXISTS (
               SELECT 1 FROM ludy_meetings.meeting_reader r2
               WHERE r2.org_id = p_org_id AND r2.meeting_id = m2.id AND r2.user_id = p_user_id
             )
           )
       ) THEN
      RETURN false;
    END IF;
  END IF;

  IF p_source_meeting_id IS NOT NULL THEN
    SELECT COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(f.v ORDER BY f.ord)
        FROM (
          SELECT e.v, e.ord
          FROM ludy_meetings.meeting_result r,
               LATERAL pg_catalog.jsonb_array_elements(
                 CASE WHEN pg_catalog.jsonb_typeof(r.decisions) = 'array' THEN r.decisions ELSE '[]'::jsonb END
               ) WITH ORDINALITY AS e(v, ord)
          WHERE r.org_id = p_org_id
            AND r.meeting_id = p_source_meeting_id
            AND r.stage = 'published'
            AND r.id = (
              SELECT r2.id
              FROM ludy_meetings.meeting_result r2
              WHERE r2.org_id = p_org_id
                AND r2.meeting_id = p_source_meeting_id
                AND r2.stage = 'published'
              ORDER BY r2.created_at, r2.id
              LIMIT 1
            )
            AND pg_catalog.jsonb_typeof(e.v) = 'string'
            AND pg_catalog.btrim(e.v #>> '{}', E' \t\r\n\f\u000B\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF') <> ''
          ORDER BY e.ord
          LIMIT 8
        ) f
      ),
      '[]'::jsonb
    ) INTO v_decisions;

    IF pg_catalog.cardinality(v_item_ids) > 0 THEN
      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_array(
            i.id::text,
            i.title,
            COALESCE(i.who_drafted, ''),
            COALESCE(i.when_drafted, ''),
            i.status,
            COALESCE(t.status, ''),
            COALESCE(pg_catalog.to_char(t.due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), '')
          )
          ORDER BY i.transcript_seconds NULLS LAST, i.created_at, i.id
        ),
        '[]'::jsonb
      ) INTO v_items
      FROM ludy_meetings.action_item i
      LEFT JOIN ludy_kernel.task t
        ON t.org_id = i.org_id
       AND t.id = i.task_id
       AND (t.legal_entity_id IS NULL OR v_whole OR t.legal_entity_id = ANY (v_entities))
       AND NOT EXISTS (
         SELECT 1 FROM ludy_projects.project_task pt
         JOIN ludy_projects.project pr ON pr.org_id = pt.org_id AND pr.id = pt.project_id
         WHERE pt.org_id = t.org_id AND pt.task_id = t.id AND pr.visibility <> 'org'
       )
      WHERE i.org_id = p_org_id
        AND i.meeting_id = p_source_meeting_id
        AND i.stage = 'published'
        AND i.id = ANY (v_item_ids);
    END IF;
  END IF;

  v_crm_on := COALESCE(p_check_crm, false) AND ludy_kernel.org_app_on(p_org_id, 'crm');
  FOREACH v_cand_meeting IN ARRAY ARRAY[
    p_meeting_id,
    CASE WHEN p_source_meeting_id IS DISTINCT FROM p_meeting_id THEN p_source_meeting_id ELSE NULL END
  ]
  LOOP
    IF v_cand_meeting IS NULL THEN
      CONTINUE;
    END IF;
    v_cand_party_id := NULL;
    v_cand_deal_id := NULL;
    SELECT l.party_id INTO v_cand_party_id
    FROM ludy_meetings.meeting_link l
    WHERE l.org_id = p_org_id
      AND l.meeting_id = v_cand_meeting
      AND l.party_id IS NOT NULL
    ORDER BY l.created_at, l.id
    LIMIT 1;
    IF v_cand_party_id IS NULL AND v_crm_on THEN
      SELECT l.deal_id INTO v_cand_deal_id
      FROM ludy_meetings.meeting_link l
      WHERE l.org_id = p_org_id
        AND l.meeting_id = v_cand_meeting
        AND l.deal_id IS NOT NULL
      ORDER BY l.created_at, l.id
      LIMIT 1;
      IF v_cand_deal_id IS NOT NULL THEN
        SELECT d.party_id INTO v_cand_party_id
        FROM ludy_crm.deal d
        WHERE d.org_id = p_org_id
          AND d.id = v_cand_deal_id;
      END IF;
    END IF;
    IF v_cand_party_id IS NOT NULL THEN
      SELECT p.id, p.name, p.version INTO v_resolved_party_id, v_party_name, v_party_version
      FROM ludy_kernel.party p
      WHERE p.org_id = p_org_id
        AND p.id = v_cand_party_id
        AND (
          v_whole
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.record_le rl
            WHERE rl.org_id = p_org_id
              AND rl.record_type = 'kernel.party'
              AND rl.record_id = p.id
              AND rl.legal_entity_id = ANY (v_entities)
          )
        );
      IF FOUND THEN
        EXIT;
      END IF;
      v_resolved_party_id := NULL;
      v_party_name := NULL;
      v_party_version := NULL;
    END IF;
  END LOOP;

  IF v_resolved_party_id IS DISTINCT FROM p_party_id THEN
    RETURN false;
  END IF;

  IF v_resolved_party_id IS NOT NULL AND v_crm_on THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_array(
          d.id::text,
          d.title,
          d.stage_name,
          CASE WHEN d.amount = 0 THEN NULL ELSE d.amount::text END,
          COALESCE(pg_catalog.to_char(d.expected_close, 'YYYY-MM-DD'), '')
        )
        ORDER BY d.created_at DESC, d.id DESC
      ),
      '[]'::jsonb
    ) INTO v_deals
    FROM (
      SELECT dl.id, dl.title, st.name AS stage_name, dl.amount, dl.expected_close, dl.created_at
      FROM ludy_crm.deal dl
      JOIN ludy_crm.pipeline_stage st ON st.org_id = dl.org_id AND st.id = dl.stage_id
      WHERE dl.org_id = p_org_id
        AND dl.party_id = v_resolved_party_id
        AND st.kind = 'open'
      ORDER BY dl.created_at DESC, dl.id DESC
      LIMIT 5
    ) d;
  END IF;

  v_actual := ludy_meetings.morning_brief_digest_of(
    p_source_meeting_id,
    p_party_id,
    v_party_version,
    COALESCE(p_check_crm, false),
    v_decisions,
    v_items,
    v_party_name,
    v_deals
  );
  IF v_actual IS DISTINCT FROM p_expected_digest THEN
    RETURN false;
  END IF;

  INSERT INTO ludy_meetings.morning_brief_lines (org_id, user_id, meeting_id, source_meeting_id, party_id, lines, expires_at)
  VALUES (p_org_id, p_user_id, p_meeting_id, p_source_meeting_id, p_party_id, p_lines, p_expires_at)
  ON CONFLICT (org_id, user_id, meeting_id) DO UPDATE
    SET source_meeting_id = EXCLUDED.source_meeting_id,
        party_id = EXCLUDED.party_id,
        lines = EXCLUDED.lines,
        expires_at = EXCLUDED.expires_at,
        created_at = pg_catalog.now();

  RETURN true;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_store(uuid, uuid, uuid, uuid, uuid, uuid[], boolean, bytea, jsonb, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.morning_brief_lines_store(uuid, uuid, uuid, uuid, uuid, uuid[], boolean, bytea, jsonb, timestamptz) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.morning_brief_lines_store(uuid, uuid, uuid, uuid, uuid, uuid[], boolean, bytea, jsonb, timestamptz) TO ludy_worker;
