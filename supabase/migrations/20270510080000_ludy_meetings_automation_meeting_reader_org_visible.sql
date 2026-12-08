-- SPDX-License-Identifier: AGPL-3.0-only
-- Meetings side of Projects automations, #7134 (of #7090): ludy_meetings.automation_meeting_reader now answers what the sealed context answers for the published minutes of a meeting, org-visible meetings
-- included. Same signature, result, grants and shape as 20270510070100 (which it replaces, with that file's guards kept: the Meetings app on for the org, an account that is not disabled, a meeting whose text is not past its retention date); CREATE OR REPLACE. Idempotent; applied files stay untouched.
-- What the app path lets a member read (policies meeting_read and meeting_result_read, helpers is_meeting_recorder and is_meeting_reader): an owner, admin or member of the org (not a viewer) who is
--   * the meeting's recorder, or
--   * a reader of it by a meeting_reader row, or
--   * a reader of an org-visible meeting (visibility = 'org') while the whole org is in their legal-entity scope ('*').
-- The scope is not stored: enter_context derives it from the member's role assignments, and this function has no context, so it states the same rule over the same tables, in the words the morning briefing already
-- uses (#5799): an owner or admin; a member with an org-wide role assignment, or with none; a member limited to some legal entities reads an org-visible meeting only through a reader row.
-- Stricter than the sealed context where it matters, so it fails closed: the minutes must be published (the recorder's own draft is not a reason to start a rule), the org must be active (enter_context also lets
-- an owner into an org that is offboarding), and it answers a boolean and no text. Worker login only (42501 for any other session), search_path pinned, no grant to the app or tenant logins.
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
  -- The Meetings app switched off for the org: a minutes event queued or retried before it was switched off finds nothing (kept from 20270510070100).
  IF NOT ludy_kernel.org_app_on(p_org, 'meetings') THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant t
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = t.org_id AND m.user_id = p_user AND m.role IN ('owner', 'admin', 'member')
      JOIN ludy_kernel.user_account ua
        ON ua.id = m.user_id AND ua.disabled_at IS NULL
      JOIN ludy_meetings.meeting mt
        ON mt.org_id = t.org_id AND mt.id = p_meeting
     WHERE t.org_id = p_org
       AND t.status = 'active'
       AND (mt.text_retention_date IS NULL OR mt.text_retention_date > ((pg_catalog.now() AT TIME ZONE 'UTC') + interval '7 hours')::date)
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
         OR (
           mt.visibility = 'org'
           AND (
             m.role IN ('owner', 'admin')
             OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org AND a.user_id = p_user AND a.legal_entity_id IS NOT NULL)
             OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = p_org AND a.user_id = p_user AND a.legal_entity_id IS NULL)
           )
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
