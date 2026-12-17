-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only definer for system Dy Action Bundle source reads of org-visible published meetings (#9313),
-- and restatement of ludy_meetings.meeting_copies_clear(uuid) (from 20270512120000_ludy_meetings_copies_clear_lower_id.sql)
-- to also scrub meeting_published rows of ludy_crm.dy_action_bundle when a meeting is deleted, redacted, or text-shredded.
-- Preserves ADR-0047 point 7: ludy_meetings.meeting_read RLS continues to block system actors from direct
-- table selects; this narrow definer admits only visibility = 'org', published stage, unexpired
-- text_retention_date, linked deals, and outward-safe action item titles for the context org.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.dy_bundle_meeting_source(p_org_id uuid, p_meeting_id uuid)
RETURNS TABLE (minutes jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_can_lock boolean := pg_catalog.current_setting('transaction_read_only', true) IS DISTINCT FROM 'on';
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR p_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- Acquire FOR SHARE on meeting before meeting_result when writable so staging serializes with redact/delete/shred
  -- in lock order (m -> r -> dy_action_bundle), while read-only query transactions (dy_bundle.eval) skip locking cleanly.
  IF v_can_lock THEN
    PERFORM 1
    FROM ludy_meetings.meeting m
    WHERE m.org_id = v_org
      AND m.id = p_meeting_id
      AND m.visibility = 'org'
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date)
    FOR SHARE;
    IF NOT FOUND THEN
      RETURN;
    END IF;
    PERFORM 1
    FROM ludy_meetings.meeting_result r
    WHERE r.org_id = v_org
      AND r.meeting_id = p_meeting_id
      AND r.stage = 'published'
    FOR SHARE;
    IF NOT FOUND THEN
      RETURN;
    END IF;
  END IF;
  RETURN QUERY
  SELECT pg_catalog.jsonb_build_object(
    'meetingId', m.id,
    'title', m.title,
    'startedAt', m.started_at,
    'createdAt', m.created_at,
    'resultId', r.id,
    'resultUpdatedAt', pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'summary', r.summary,
    'decisions', r.decisions,
    'dealIds', COALESCE((
      SELECT pg_catalog.jsonb_agg(sub.deal_id ORDER BY sub.deal_id)
      FROM (
        SELECT DISTINCT ml.deal_id
        FROM ludy_meetings.meeting_link ml
        WHERE ml.org_id = m.org_id
          AND ml.meeting_id = m.id
          AND ml.deal_id IS NOT NULL
      ) sub
    ), '[]'::jsonb),
    'actionItemTitles', COALESCE((
      SELECT pg_catalog.jsonb_agg(sub.title ORDER BY sub.transcript_seconds, sub.created_at, sub.id)
      FROM (
        SELECT a.title, a.transcript_seconds, a.created_at, a.id
        FROM ludy_meetings.action_item a
        WHERE a.org_id = m.org_id
          AND a.meeting_id = m.id
          AND a.stage = 'published'
          AND NOT pg_catalog.jsonb_exists(a.flags, 'contact_in_title')
        ORDER BY a.transcript_seconds, a.created_at, a.id
        LIMIT 12
      ) sub
    ), '[]'::jsonb),
    'publishedActionKeys', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(a.id, a.title) ORDER BY a.id::text COLLATE "C")
      FROM ludy_meetings.action_item a
      WHERE a.org_id = m.org_id
        AND a.meeting_id = m.id
        AND a.stage = 'published'
        AND a.flags = '[]'::jsonb
    ), '[]'::jsonb),
    'snapshotStamp', pg_catalog.jsonb_build_object(
      'meetingUpdatedAt', pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'resultUpdatedAt', r.updated_at,
      'latestActionUpdatedAt', (
        SELECT pg_catalog.max(a.updated_at)
        FROM ludy_meetings.action_item a
        WHERE a.org_id = m.org_id
          AND a.meeting_id = m.id
          AND a.stage = 'published'
      ),
      'latestPublishOrRedact', (
        SELECT pg_catalog.jsonb_build_object('at', ae.occurred_at, 'id', ae.id)
        FROM ludy_kernel.audit_event ae
        WHERE ae.org_id = m.org_id
          AND ae.target_type = 'meetings.meeting'
          AND ae.target_id = m.id
          AND ae.command IN ('meetings.transcript.redact', 'meetings.result.publish')
          AND ae.outcome = 'ok'
        ORDER BY ae.occurred_at DESC, ae.id DESC
        LIMIT 1
      )
    )
  ) AS minutes
  FROM ludy_meetings.meeting m
  JOIN ludy_meetings.meeting_result r
    ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
  WHERE m.org_id = v_org
    AND m.id = p_meeting_id
    AND m.visibility = 'org'
    AND (m.text_retention_date IS NULL OR m.text_retention_date > ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date)
    AND EXISTS (
      SELECT 1
      FROM ludy_meetings.meeting_link ml
      WHERE ml.org_id = m.org_id
        AND ml.meeting_id = m.id
        AND ml.deal_id IS NOT NULL
    )
  LIMIT 1;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.dy_bundle_meeting_source(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.dy_bundle_meeting_source(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.dy_bundle_meeting_source(uuid, uuid) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_meetings.meeting_copies_clear(p_meeting uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_signals integer;
  v_items integer;
  v_tasks integer;
  v_portal integer;
  v_dy_bundles integer;
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
BEGIN
  -- A context in an org and a meeting named: a signed-in member or the system, nothing else.
  IF v_org IS NULL OR p_meeting IS NULL OR v_actor IS NULL OR v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    -- The recorder of THIS meeting (while still a member who is not a viewer), or an owner or admin of the org; a meeting that is not there or is another's is refused the same way.
    IF v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_meetings.meeting m
        JOIN ludy_kernel.tenant_member tm ON tm.org_id = m.org_id AND tm.user_id = v_user
       WHERE m.org_id = v_org AND m.id = p_meeting
         AND (
           (m.recorder_user_id = v_user AND tm.role <> 'viewer')
           OR tm.role IN ('owner', 'admin')
         )
    ) THEN
      RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSIF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    -- The system context is the worker's: the retention job and the replay of a shred run on that login only.
    RAISE EXCEPTION 'MEETINGS_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- migration-lint: cross-module the quote copied from a meeting into a roadmap signal goes with the meeting (#6037); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.roadmap_signal s
     SET quote_excerpt = NULL, updated_at = pg_catalog.now()
   WHERE s.org_id = v_org AND s.source_type = 'meetings.meeting' AND s.source_id = p_meeting AND s.quote_excerpt IS NOT NULL;
  GET DIAGNOSTICS v_signals = ROW_COUNT;

  -- migration-lint: cross-module the title and description copied from a meeting into a triage item go with the meeting (#6037); the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.project_triage_item t
     SET title = '[đã xóa]', description = NULL, updated_at = pg_catalog.now()
   WHERE t.org_id = v_org AND t.source_type = 'meetings.meeting' AND t.source_id = p_meeting AND (t.title <> '[đã xóa]' OR t.description IS NOT NULL);
  GET DIAGNOSTICS v_items = ROW_COUNT;

  -- migration-lint: cross-module clear the deal-update note kept as a task description and any unedited source-derived task title (#6245, #6037, #9313); the kernel schema has no hook of its own for a meeting
  UPDATE ludy_kernel.task t
     SET title = CASE
           WHEN (t.source_ref -> 'titleFromSource') = 'true'::jsonb AND t.title <> '[đã xóa]'
             THEN '[đã xóa]'
           ELSE t.title
         END,
         description = CASE
           WHEN t.description IS NOT NULL
             AND (
               (t.source_ref -> 'noteFromSource') = 'true'::jsonb
               OR (
                 NOT (t.source_ref ? 'noteFromSource')
                 AND NOT (t.source_ref ? 'titleFromSource')
                 AND t.revision = 1
                 AND t.assignee_position_id IS NULL
                 AND t.parent_task_id IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM ludy_projects.project_task pt
                    WHERE pt.org_id = t.org_id AND pt.task_id = t.id
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM ludy_projects.project_triage_item ti
                    WHERE ti.org_id = t.org_id AND ti.accepted_task_id = t.id
                 )
               )
             )
             THEN NULL
           ELSE t.description
         END,
         source_ref = t.source_ref - 'noteFromSource' - 'titleFromSource'
   WHERE t.org_id = v_org
     AND pg_catalog.jsonb_typeof(t.source_ref) = 'object'
     AND t.source_ref ->> 'type' = 'meetings.meeting'
     AND pg_catalog.lower(t.source_ref ->> 'id') = p_meeting::text
     AND (
       (
         t.description IS NOT NULL
         AND (
           (t.source_ref -> 'noteFromSource') = 'true'::jsonb
           OR (
             NOT (t.source_ref ? 'noteFromSource')
             AND NOT (t.source_ref ? 'titleFromSource')
             AND t.revision = 1
             AND t.assignee_position_id IS NULL
             AND t.parent_task_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM ludy_projects.project_task pt
                WHERE pt.org_id = t.org_id AND pt.task_id = t.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM ludy_projects.project_triage_item ti
                WHERE ti.org_id = t.org_id AND ti.accepted_task_id = t.id
             )
           )
         )
       )
       OR (
         (t.source_ref -> 'titleFromSource') = 'true'::jsonb
         AND t.title <> '[đã xóa]'
       )
     );
  GET DIAGNOSTICS v_tasks = ROW_COUNT;

  -- migration-lint: cross-module a client-portal update still in draft that was made from this meeting (source_meeting_id, #7196) loses its text with the meeting; the Projects schema has no hook of its own for a meeting
  UPDATE ludy_projects.portal_update u
     SET title = '[đã xóa]', body_md = '[đã xóa]', updated_at = pg_catalog.now()
   WHERE u.org_id = v_org AND u.source_meeting_id = p_meeting AND u.status = 'draft'
     AND (u.title <> '[đã xóa]' OR u.body_md <> '[đã xóa]');
  GET DIAGNOSTICS v_portal = ROW_COUNT;

  -- ludy_crm.dy_action_bundle_guard() checks PG_CONTEXT single-line UPDATE frame for non-admin member-recorder callers: keep the UPDATE statement single-line.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  -- migration-lint: cross-module #9313 Dy action bundles made from a published meeting lose their copied text and pending state when the meeting is deleted, redacted, or text-shredded; ludy_crm has no hook of its own for a meeting
  UPDATE ludy_crm.dy_action_bundle b SET items = '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}'::jsonb, status = CASE WHEN b.status = 'pending' THEN 'dismissed' ELSE b.status END, decided_at = CASE WHEN b.status = 'pending' THEN pg_catalog.now() ELSE b.decided_at END, updated_at = pg_catalog.now() WHERE b.org_id = v_org AND b.source_kind = 'meeting_published' AND b.source_id = p_meeting AND (b.status = 'pending' OR b.items IS DISTINCT FROM '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}'::jsonb);
  GET DIAGNOSTICS v_dy_bundles = ROW_COUNT;
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;

  RETURN v_signals + v_items + v_tasks + v_portal + v_dy_bundles;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app', 'ludy_worker') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.meeting_copies_clear(uuid) TO ludy_tenant, ludy_app, ludy_worker;

-- Zero-text canonical minutesVersion SHA-256 scalar definer for org-visible published meetings (#9313).
-- Enables write-context re-verification under meetings.dy_bundle locks without exposing meeting rows
-- outside read-context RLS. Never emits text, PII, or non-org/draft/expired meeting existence.
CREATE OR REPLACE FUNCTION ludy_meetings.org_minutes_version_sha256(p_org_id uuid, p_meeting_id uuid)
RETURNS bytea
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_verified jsonb := ludy_kernel.ctx_verified();
  v_hash bytea;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RETURN NULL;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'agent' THEN
    RETURN NULL;
  END IF;
  IF NOT pg_catalog.coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) THEN
    RETURN NULL;
  END IF;
  IF NULLIF(v_verified ->> 'grantor', '') IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.sha256(
    pg_catalog.convert_to(
      'v2|' ||
      m.id::text || '|' ||
      pg_catalog.encode(pg_catalog.convert_to(m.title, 'UTF8'), 'hex') || '|' ||
      pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' ||
      r.id::text || '|' ||
      pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' ||
      COALESCE((
        SELECT pg_catalog.string_agg(
          a.id::text || ':' || pg_catalog.encode(pg_catalog.convert_to(a.title, 'UTF8'), 'hex'),
          ',' ORDER BY a.id::text COLLATE "C"
        )
        FROM ludy_meetings.action_item a
        WHERE a.org_id = m.org_id
          AND a.meeting_id = m.id
          AND a.stage = 'published'
          AND a.flags = '[]'::jsonb
      ), ''),
      'UTF8'
    )
  )
  INTO v_hash
  FROM ludy_meetings.meeting m
  JOIN ludy_meetings.meeting_result r
    ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
  WHERE m.org_id = v_org
    AND m.id = p_meeting_id
    AND ludy_kernel.org_app_on(m.org_id, 'meetings')
    AND m.visibility = 'org'
    AND (m.text_retention_date IS NULL OR m.text_retention_date > ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date);
  RETURN v_hash;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.org_minutes_version_sha256(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user AND rolname NOT IN ('ludy_tenant', 'ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.org_minutes_version_sha256(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.org_minutes_version_sha256(uuid, uuid) TO ludy_tenant;
