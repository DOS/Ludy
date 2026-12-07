-- SPDX-License-Identifier: AGPL-3.0-only
-- Meetings side of Projects automations, step 2a of #7090: may a member read the published minutes of a meeting, asked by the worker for the owner of an automation rule. Idempotent; applied files stay untouched.
--   ludy_meetings.automation_meeting_reader(org, meeting, user)  true only when the user is an owner, admin or member of an active org, the meeting has published minutes, and the user is the meeting's recorder or has
--                                                                an explicit meeting_reader row. It is a strict subset of what the sealed context lets a member read (the org-visible branch and its legal-entity scope are left out),
--                                                                so it fails closed; it answers a boolean and returns no text. Worker login only (42501 for any other session), search_path pinned, no grant to the app or tenant logins.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.automation_meeting_reader(p_org uuid, p_meeting uuid, p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_AUTOMATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org IS NULL OR p_meeting IS NULL OR p_user IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant t
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = t.org_id AND m.user_id = p_user AND m.role IN ('owner', 'admin', 'member')
      JOIN ludy_meetings.meeting mt
        ON mt.org_id = t.org_id AND mt.id = p_meeting
     WHERE t.org_id = p_org
       AND t.status = 'active'
       AND EXISTS (
         SELECT 1 FROM ludy_meetings.meeting_result r
          WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.stage = 'published'
       )
       AND (
         mt.recorder_user_id = p_user
         OR EXISTS (
           SELECT 1 FROM ludy_meetings.meeting_reader rd
            WHERE rd.org_id = mt.org_id AND rd.meeting_id = mt.id AND rd.user_id = p_user
         )
       )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.automation_meeting_reader(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.automation_meeting_reader(uuid, uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.automation_meeting_reader(uuid, uuid, uuid) TO ludy_worker;
