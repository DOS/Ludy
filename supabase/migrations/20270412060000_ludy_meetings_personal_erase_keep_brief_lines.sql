-- SPDX-License-Identifier: AGPL-3.0-only
-- Stop ludy_meetings.personal_erase from deleting morning_brief_lines unconditionally (#6124):
--   Restate ludy_meetings.personal_erase(text, text) from 20270411120000_ludy_meetings_live_line_personal_erase.sql
--   without its unconditional DELETE FROM ludy_meetings.morning_brief_lines so morning_brief_lines_erase_for
--   (invoked by kernel.personal_data.erase with changedMeetings) is the sole meeting-based deleter under the
--   meetings.brief_lines advisory lock, keeping brief lines for unchanged kept meetings intact and counting deletions accurately.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.personal_erase(p_kind text, p_value text)
RETURNS TABLE (meeting_id uuid, recorder_user_id uuid, lines bigint, results bigint, items bigint, titles bigint, kept bigint, audio_until date, video_until date)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_key bytea;
  v_hex text;
  v_mark constant text := '[đã xóa]';
  v_notices jsonb;
  m record;
  v_rec boolean;
  v_read boolean;
  v_stamp bigint;
  v_named boolean;
  v_seg uuid[];
  v_res uuid[];
  v_itm uuid[];
  v_chp uuid[];
  v_lbl uuid[];
  v_liv uuid[];
  v_n bigint;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member t
    WHERE t.org_id = v_org AND t.user_id = ludy_kernel.ctx_user_id() AND t.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
  v_key := ludy_meetings.notice_key_of(v_org, p_kind, p_value);
  v_hex := pg_catalog.encode(v_key, 'hex');
  SELECT COALESCE(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('entry', e.v, 'sender', a.actor_id, 'event', a.detail ->> 'event')), '[]'::jsonb) INTO v_notices
    FROM ludy_kernel.audit_event a, pg_catalog.jsonb_array_elements_text(a.detail -> 'meetings') e(v)
   WHERE a.org_id = v_org AND a.command = 'kernel.personal_data.notify' AND a.outcome = 'ok'
     AND a.occurred_at <= pg_catalog.now() - interval '24 hours'
     AND pg_catalog.jsonb_typeof(a.detail) = 'object' AND a.detail ->> 'meeting_key' = v_hex
     AND pg_catalog.jsonb_typeof(a.detail -> 'meetings') = 'array';
  FOR m IN
    WITH hits AS MATERIALIZED (
      SELECT s.meeting_id, true AS non_live FROM ludy_meetings.transcript_segment s
       WHERE s.org_id = v_org AND (ludy_kernel.text_mentions(s.text, p_kind, p_value) OR ludy_kernel.text_mentions(s.speaker_label, p_kind, p_value))
      UNION ALL
      SELECT r.meeting_id, true FROM ludy_meetings.meeting_result r
       WHERE r.org_id = v_org AND (ludy_kernel.text_mentions(r.summary, p_kind, p_value)
                                   OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) e(v) WHERE pg_catalog.jsonb_typeof(e.v) = 'string' AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value)))
      UNION ALL
      SELECT i.meeting_id, true FROM ludy_meetings.action_item i
       WHERE i.org_id = v_org AND (ludy_kernel.text_mentions(i.title, p_kind, p_value) OR ludy_kernel.text_mentions(i.who_drafted, p_kind, p_value) OR ludy_kernel.text_mentions(i.when_drafted, p_kind, p_value))
      UNION ALL
      SELECT x.id, true FROM ludy_meetings.meeting x WHERE x.org_id = v_org AND (ludy_kernel.text_mentions(x.title, p_kind, p_value) OR ludy_kernel.text_mentions(x.place, p_kind, p_value))
      UNION ALL
      SELECT c.meeting_id, true FROM ludy_meetings.meeting_chapter c WHERE c.org_id = v_org AND ludy_kernel.text_mentions(c.title, p_kind, p_value)
      UNION ALL
      SELECT l.meeting_id, true FROM ludy_meetings.meeting_label l WHERE l.org_id = v_org AND ludy_kernel.text_mentions(l.label, p_kind, p_value)
      UNION ALL
      SELECT lv.meeting_id, false FROM ludy_meetings.live_line lv WHERE lv.org_id = v_org AND ludy_kernel.text_mentions(lv.text, p_kind, p_value)
    )
    SELECT h.meeting_id, pg_catalog.bool_or(h.non_live) AS has_non_live
      FROM hits h
     GROUP BY h.meeting_id
     ORDER BY h.meeting_id
  LOOP
    SELECT x.recorder_user_id INTO recorder_user_id FROM ludy_meetings.meeting x WHERE x.org_id = v_org AND x.id = m.meeting_id FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_seg FROM (SELECT s.id FROM ludy_meetings.transcript_segment s WHERE s.org_id = v_org AND s.meeting_id = m.meeting_id FOR NO KEY UPDATE) l;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_res FROM (SELECT r.id FROM ludy_meetings.meeting_result r WHERE r.org_id = v_org AND r.meeting_id = m.meeting_id FOR NO KEY UPDATE) l;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_itm FROM (SELECT i.id FROM ludy_meetings.action_item i WHERE i.org_id = v_org AND i.meeting_id = m.meeting_id FOR NO KEY UPDATE) l;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_chp FROM (SELECT c.id FROM ludy_meetings.meeting_chapter c WHERE c.org_id = v_org AND c.meeting_id = m.meeting_id FOR NO KEY UPDATE) l;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_lbl FROM (SELECT b.id FROM ludy_meetings.meeting_label b WHERE b.org_id = v_org AND b.meeting_id = m.meeting_id FOR NO KEY UPDATE) l;
    SELECT COALESCE(pg_catalog.array_agg(l.id), '{}'::uuid[]) INTO v_liv FROM (SELECT lv.id FROM ludy_meetings.live_line lv WHERE lv.org_id = v_org AND lv.meeting_id = m.meeting_id ORDER BY lv.id FOR NO KEY UPDATE) l;
    meeting_id := m.meeting_id;
    v_rec := ludy_meetings.is_meeting_recorder(v_org, m.meeting_id);
    v_read := ludy_meetings.is_meeting_reader(v_org, m.meeting_id);
    v_named := false;
    IF NOT v_rec THEN
      v_stamp := ludy_meetings.text_stamp(v_org, m.meeting_id, v_rec, v_read);
      v_named := EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_array_elements(v_notices) n(j)
         WHERE n.j ->> 'entry' = m.meeting_id::text || ':' || v_stamp::text
           AND ludy_meetings.notice_told(v_org, recorder_user_id, (n.j ->> 'sender')::uuid, n.j ->> 'event'));
    END IF;
    -- When a meeting matches only in unreadable live_line before a valid 24h notice, keep its derived artifacts untouched until live_line is actually erased (morning_brief_lines is cleaned by morning_brief_lines_erase_for on changedMeetings only; #6124).
    IF m.has_non_live OR v_named OR v_rec THEN
      DELETE FROM ludy_meetings.translation x WHERE x.org_id = v_org AND x.meeting_id = m.meeting_id;
      DELETE FROM ludy_meetings.minutes_version x WHERE x.org_id = v_org AND x.meeting_id = m.meeting_id;
      -- The procedure Vy drafted from this meeting and the recorder saved as a note is text copied from these lines (#5888): it goes with them.
      PERFORM ludy_meetings.procedure_notes_drop(v_org, m.meeting_id);
    END IF;
    WITH done AS (
      UPDATE ludy_meetings.transcript_segment s
         SET text = pg_catalog.left(ludy_kernel.text_redact(s.text, p_kind, p_value, v_mark), 4000),
             speaker_label = pg_catalog.left(ludy_kernel.text_redact(s.speaker_label, p_kind, p_value, v_mark), 80),
             updated_at = pg_catalog.now()
       WHERE s.org_id = v_org AND s.id = ANY (v_seg)
         AND (ludy_kernel.text_mentions(s.text, p_kind, p_value) OR ludy_kernel.text_mentions(s.speaker_label, p_kind, p_value))
         AND (v_named OR v_rec OR (v_read AND s.stage <> 'draft'))
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO lines FROM done;
    WITH done AS (
      UPDATE ludy_meetings.live_line lv
         SET text = pg_catalog.left(ludy_kernel.text_redact(lv.text, p_kind, p_value, v_mark), 4000)
       WHERE lv.org_id = v_org AND lv.id = ANY (v_liv)
         AND ludy_kernel.text_mentions(lv.text, p_kind, p_value)
         AND (v_named OR v_rec)
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO v_n FROM done;
    lines := lines + v_n;
    WITH done AS (
      UPDATE ludy_meetings.meeting_result r
         SET summary = pg_catalog.left(ludy_kernel.text_redact(r.summary, p_kind, p_value, v_mark), 8000),
             decisions = COALESCE((SELECT pg_catalog.jsonb_agg(CASE WHEN pg_catalog.jsonb_typeof(e.v) = 'string'
                                                                       THEN pg_catalog.to_jsonb(pg_catalog.left(ludy_kernel.text_redact(e.v #>> '{}', p_kind, p_value, v_mark), 500))
                                                                       ELSE e.v END ORDER BY e.i)
                                     FROM pg_catalog.jsonb_array_elements(r.decisions) WITH ORDINALITY AS e(v, i)), '[]'::jsonb),
             updated_at = pg_catalog.now()
       WHERE r.org_id = v_org AND r.id = ANY (v_res)
         AND (ludy_kernel.text_mentions(r.summary, p_kind, p_value)
              OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) e(v) WHERE pg_catalog.jsonb_typeof(e.v) = 'string' AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value)))
         AND (v_named OR v_rec OR (v_read AND r.stage <> 'draft'))
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO results FROM done;
    WITH done AS (
      UPDATE ludy_meetings.action_item i
         SET title = pg_catalog.left(ludy_kernel.text_redact(i.title, p_kind, p_value, v_mark), 300),
             who_drafted = pg_catalog.left(ludy_kernel.text_redact(i.who_drafted, p_kind, p_value, v_mark), 200),
             when_drafted = pg_catalog.left(ludy_kernel.text_redact(i.when_drafted, p_kind, p_value, v_mark), 200),
             updated_at = pg_catalog.now()
       WHERE i.org_id = v_org AND i.id = ANY (v_itm)
         AND (ludy_kernel.text_mentions(i.title, p_kind, p_value) OR ludy_kernel.text_mentions(i.who_drafted, p_kind, p_value) OR ludy_kernel.text_mentions(i.when_drafted, p_kind, p_value))
         AND (v_named OR v_rec OR (v_read AND i.stage <> 'draft'))
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO items FROM done;
    WITH done AS (
      UPDATE ludy_meetings.meeting x
         SET title = pg_catalog.left(ludy_kernel.text_redact(x.title, p_kind, p_value, v_mark), 200), updated_at = pg_catalog.now()
       WHERE x.org_id = v_org AND x.id = m.meeting_id AND ludy_kernel.text_mentions(x.title, p_kind, p_value)
         AND (v_named OR v_read)
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO titles FROM done;
    WITH done AS (
      UPDATE ludy_meetings.meeting x
         SET place = pg_catalog.left(ludy_kernel.text_redact(x.place, p_kind, p_value, v_mark), 200), updated_at = pg_catalog.now()
       WHERE x.org_id = v_org AND x.id = m.meeting_id AND ludy_kernel.text_mentions(x.place, p_kind, p_value)
         AND (v_named OR v_read)
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO v_n FROM done;
    titles := titles + v_n;
    WITH done AS (
      UPDATE ludy_meetings.meeting_chapter c
         SET title = pg_catalog.left(ludy_kernel.text_redact(c.title, p_kind, p_value, v_mark), 80), updated_at = pg_catalog.now()
       WHERE c.org_id = v_org AND c.id = ANY (v_chp) AND ludy_kernel.text_mentions(c.title, p_kind, p_value)
         AND (v_named OR v_rec OR (v_read AND c.stage <> 'draft'))
      RETURNING 1)
    SELECT pg_catalog.count(*) INTO v_n FROM done;
    titles := titles + v_n;
    WITH cand AS (
      SELECT b.id, b.created_at,
             (ludy_kernel.text_mentions(b.label, p_kind, p_value) AND (v_named OR v_rec OR v_read)) AS chg,
             CASE WHEN ludy_kernel.text_mentions(b.label, p_kind, p_value) AND (v_named OR v_rec OR v_read)
                  THEN pg_catalog.btrim(pg_catalog.left(ludy_kernel.text_redact(b.label, p_kind, p_value, v_mark), 40))
                  ELSE b.label END AS nl
        FROM ludy_meetings.meeting_label b
       WHERE b.org_id = v_org AND b.id = ANY (v_lbl)
    ), ranked AS (
      SELECT c.id, c.chg, c.nl,
             pg_catalog.row_number() OVER (PARTITION BY pg_catalog.lower(c.nl) ORDER BY c.chg, c.created_at, c.id) AS rn
        FROM cand c
    ), gone AS (
      DELETE FROM ludy_meetings.meeting_label b USING ranked r
       WHERE b.org_id = v_org AND b.id = r.id AND r.chg AND r.rn > 1
      RETURNING 1
    ), upd AS (
      UPDATE ludy_meetings.meeting_label b SET label = r.nl FROM ranked r
       WHERE b.org_id = v_org AND b.id = r.id AND r.chg AND r.rn = 1
      RETURNING 1
    )
    SELECT (SELECT pg_catalog.count(*) FROM gone) + (SELECT pg_catalog.count(*) FROM upd) INTO v_n;
    titles := titles + v_n;
    SELECT (SELECT pg_catalog.count(*) FROM ludy_meetings.transcript_segment s WHERE s.org_id = v_org AND s.meeting_id = m.meeting_id
                AND (ludy_kernel.text_mentions(s.text, p_kind, p_value) OR ludy_kernel.text_mentions(s.speaker_label, p_kind, p_value)))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.live_line lv WHERE lv.org_id = v_org AND lv.meeting_id = m.meeting_id
                AND ludy_kernel.text_mentions(lv.text, p_kind, p_value))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.meeting_result r WHERE r.org_id = v_org AND r.meeting_id = m.meeting_id
                AND (ludy_kernel.text_mentions(r.summary, p_kind, p_value)
                     OR EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements(r.decisions) e(v) WHERE pg_catalog.jsonb_typeof(e.v) = 'string' AND ludy_kernel.text_mentions(e.v #>> '{}', p_kind, p_value))))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.action_item i WHERE i.org_id = v_org AND i.meeting_id = m.meeting_id
                AND (ludy_kernel.text_mentions(i.title, p_kind, p_value) OR ludy_kernel.text_mentions(i.who_drafted, p_kind, p_value) OR ludy_kernel.text_mentions(i.when_drafted, p_kind, p_value)))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.meeting x WHERE x.org_id = v_org AND x.id = m.meeting_id AND ludy_kernel.text_mentions(x.title, p_kind, p_value))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.meeting x WHERE x.org_id = v_org AND x.id = m.meeting_id AND ludy_kernel.text_mentions(x.place, p_kind, p_value))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.meeting_chapter c WHERE c.org_id = v_org AND c.meeting_id = m.meeting_id AND ludy_kernel.text_mentions(c.title, p_kind, p_value))
         + (SELECT pg_catalog.count(*) FROM ludy_meetings.meeting_label b WHERE b.org_id = v_org AND b.meeting_id = m.meeting_id AND ludy_kernel.text_mentions(b.label, p_kind, p_value))
      INTO kept;
    SELECT CASE WHEN EXISTS (SELECT 1 FROM ludy_meetings.audio_segment a WHERE a.org_id = v_org AND a.meeting_id = m.meeting_id) THEN x.audio_retention_date END
      INTO audio_until FROM ludy_meetings.meeting x WHERE x.org_id = v_org AND x.id = m.meeting_id;
    SELECT v.video_retention_date INTO video_until FROM ludy_meetings.meeting_video v WHERE v.org_id = v_org AND v.meeting_id = m.meeting_id;
    RETURN NEXT;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.personal_erase(text, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.personal_erase(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.personal_erase(text, text) TO ludy_tenant;
