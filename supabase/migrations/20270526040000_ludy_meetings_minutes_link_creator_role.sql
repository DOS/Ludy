-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (#8883, plan rows L25 and #6591; Meetings PO decision on the issue): a public minutes link answers only while its creator can still make one, checked at every
-- request in the two definers that serve it (ludy_meetings.public_page_org and ludy_meetings.minutes_link_view): the creator must still be a member of the org, not disabled, and hold
-- the role owner, admin or member. A creator stepped down to viewer (short of removal) used to leave the link serving, with their own screen unable to list or revoke it; now it answers
-- the same nothing as a removed creator, and answers again if they are made a member again. An owner or admin can already list and revoke every link of the meeting (list, revoke and org_list).
-- Restates the two functions from 20270503150000_ludy_meetings_minutes_link_disabled_users.sql and 20270512130000_ludy_meetings_minutes_link_view_contact_items.sql with the one extra
-- condition; every other line, their SET search_path, REVOKE and GRANT are as there. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.public_page_org(p_kind text, p_key text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_kind = 'minutes_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_meetings.minutes_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND t.meeting_minutes_link
     AND ludy_kernel.org_app_on(t.org_id, 'meetings')
    JOIN ludy_meetings.meeting m
      ON m.org_id = l.org_id
     AND m.id = l.meeting_id
     AND (m.text_retention_date IS NULL OR m.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND EXISTS (
        SELECT 1
        FROM ludy_meetings.meeting_result r
        WHERE r.org_id = l.org_id
          AND r.meeting_id = l.meeting_id
          AND r.stage = 'published'
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u
          ON u.id = tm.user_id
         AND u.disabled_at IS NULL
        WHERE tm.org_id = l.org_id
          AND tm.user_id = l.created_by
          AND tm.role IN ('owner', 'admin', 'member')
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown meetings public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.public_page_org(text, text) TO ludy_app;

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
  -- The person who made the link must still be an active (not disabled) member of the org, with the role that may make one (owner, admin or member): a link of someone who left, was disabled or was stepped down to viewer goes with them (#6591, #8883).
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member tm
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE tm.org_id = v_link.org_id
      AND tm.user_id = v_link.created_by
      AND tm.role IN ('owner', 'admin', 'member')
  ) THEN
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
        'due', COALESCE(i.when_parsed::text, NULLIF(i.when_drafted, ''))) ORDER BY i.transcript_seconds NULLS LAST, i.id)
      FROM (SELECT a.* FROM ludy_meetings.action_item a
            WHERE a.org_id = v_link.org_id AND a.meeting_id = v_link.meeting_id AND a.stage = 'published'
              AND NOT pg_catalog.jsonb_exists(a.flags, 'contact_in_title')
            ORDER BY a.transcript_seconds NULLS LAST, a.id LIMIT 100) i), '[]'::jsonb),
    -- How many published items were left out because their title holds a phone number, an email or a link (flag contact_in_title): a count and never their text (#7589).
    'leftOut', (
      SELECT LEAST(pg_catalog.count(*), 100)::integer
      FROM ludy_meetings.action_item a
      WHERE a.org_id = v_link.org_id AND a.meeting_id = v_link.meeting_id AND a.stage = 'published'
        AND pg_catalog.jsonb_exists(a.flags, 'contact_in_title')),
    'orgName', pg_catalog.left(v_org_name, 200));
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.minutes_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_meetings.minutes_link_view(text) TO ludy_app;
