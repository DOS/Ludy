-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy meetings, issue #5850 (post-merge audit of the minutes link, refs #4822). Idempotent; applied files stay untouched.
--
-- ludy_meetings.minutes_link_view(p_token) read the link row without a lock, checked `revoked_at` on that copy, read the meeting and the published minutes, and only then counted the open with
-- `UPDATE ... WHERE revoked_at IS NULL`, never looking at whether that update matched a row. A revoke that committed between the first read and the update still got the page served once. Now the row is read
-- FOR NO KEY UPDATE (the lock the counting update and a revoke both need), so a revoke is either seen or waits for the reader, and the update's outcome is checked (no row: no page).
-- Same signature, return type (TABLE (page jsonb), the definer-return rule's exact shape), owner, search_path and grants as 20270326040000: EXECUTE goes to the API login alone.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.minutes_link_view(p_token text)
RETURNS TABLE (page jsonb) LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_meetings.minutes_link;
  v_result ludy_meetings.meeting_result;
  v_meeting ludy_meetings.meeting;
  v_org_name text;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN;
  END IF;
  -- #5850: the link row is read WITH A ROW LOCK (FOR NO KEY UPDATE, the lock the counting update below and a revoke both take), so a revoke that is still open waits for this reader or has already committed and is
  -- seen here, and a revoke cannot commit between this read and the update that counts the open. (FOR SHARE would deadlock two readers, each waiting to upgrade.)
  SELECT l.* INTO v_link FROM ludy_meetings.minutes_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex')
  FOR NO KEY UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN;
  END IF;
  -- The org is active, has chosen to share minutes outside, and has Meetings on (the SQL half of the app gate, ADR-0053).
  SELECT t.name INTO v_org_name FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id AND t.status = 'active' AND t.meeting_minutes_link AND ludy_kernel.org_app_on(t.org_id, 'meetings');
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT r.* INTO v_result FROM ludy_meetings.meeting_result r
  WHERE r.org_id = v_link.org_id AND r.meeting_id = v_link.meeting_id AND r.stage = 'published';
  IF v_result.id IS NULL THEN
    RETURN;
  END IF;
  -- A meeting past its text retention date (a NULL one is kept until deleted) is gone for the org's own members and so for the link; the nightly shred removes the rows later.
  SELECT m.* INTO v_meeting FROM ludy_meetings.meeting m
  WHERE m.org_id = v_link.org_id AND m.id = v_link.meeting_id
    AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
  IF v_meeting.id IS NULL THEN
    RETURN;
  END IF;
  -- The person who made the link must still be a member of the org: a link of someone who left goes with them.
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = v_link.org_id AND tm.user_id = v_link.created_by) THEN
    RETURN;
  END IF;
  UPDATE ludy_meetings.minutes_link SET views = views + 1, first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now())
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;
  -- The update is the last word: a link that is no longer live (it cannot be, under the lock above) serves nothing.
  IF NOT FOUND THEN
    RETURN;
  END IF;
  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'title', v_meeting.title,
    'startedAt', v_meeting.started_at,
    'publishedAt', v_result.updated_at,
    'summary', v_result.summary,
    'decisions', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(pg_catalog.left(d.value #>> '{}', 1000)) ORDER BY d.ord)
      FROM pg_catalog.jsonb_array_elements(v_result.decisions) WITH ORDINALITY AS d (value, ord)
      WHERE pg_catalog.jsonb_typeof(d.value) = 'string'), '[]'::jsonb),
    'actionItems', COALESCE((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'text', i.title,
        'owner', i.who_drafted,
        'due', COALESCE(i.when_parsed::text, NULLIF(i.when_drafted, ''))) ORDER BY i.transcript_seconds NULLS LAST, i.id)
      FROM (SELECT a.* FROM ludy_meetings.action_item a
            WHERE a.org_id = v_link.org_id AND a.meeting_id = v_link.meeting_id AND a.stage = 'published'
            ORDER BY a.transcript_seconds NULLS LAST, a.id LIMIT 100) i), '[]'::jsonb),
    'orgName', pg_catalog.left(v_org_name, 200));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.minutes_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.minutes_link_view(text) TO ludy_app;
