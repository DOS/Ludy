-- SPDX-License-Identifier: AGPL-3.0-only
-- The tracked-word number of the weekly notice reads the same meetings as the notice's other numbers (#7376, follow-up of #7371 and #7313): ludy_meetings.weekly_tracked_hits is restated from
-- 20270327220000 with the same signature, the same context gate, the same Meetings-on / active-tenant / enabled-account checks, the same reader rule, the same 50 newest meetings and 999 cap, and the same grants (worker-only),
-- and with the meeting set the card and weekly_notices_due (20270511080000) now read:
--   - the window is Vietnam calendar days, not rolling hours: a meeting counts when it started on or after the start of the Vietnam day six days before the one p_now falls in (open-ended above, as the due definer's);
--   - a meeting takes one of the 50 places only if it has something to show, a published decision (text with something in it) or a published item still open, by the very rules the due definer counts them by (the task
--     an accepted item is with is read the way the member's own row security shows it: absent, so open, when it is in another legal entity or a private project the member is not part of).
-- Applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.weekly_tracked_hits(
  p_org_id uuid,
  p_user_id uuid,
  p_now timestamptz DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- The context gate of tracker_alert_hits and minutes_wake_open: only the system's own command, in the org it asks about. A worker context of another org (or none) cannot ask for a member's count.
  IF ludy_kernel.ctx_org_id() IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR p_org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  -- Meetings is on for the org, the org is active and the member's account is not disabled: else no count (the due definer decides the same before a notice is ever built; this definer does not rely on that).
  IF NOT ludy_kernel.org_app_on(p_org_id, 'meetings')
     OR NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = p_org_id AND t.status = 'active')
     OR NOT EXISTS (SELECT 1 FROM ludy_kernel.user_account u WHERE u.id = p_user_id AND u.disabled_at IS NULL) THEN
    RETURN NULL;
  END IF;
  RETURN (
  WITH scoped AS (
    -- The member's scope as enter_context seals it (the same rule as the due definer): the whole org for an owner or an admin, for a member with an org-wide role assignment and for one with no assignment at all;
    -- a member limited to some legal entities reads an org-visible meeting only through a reader row (the policy's '*' branch).
    SELECT (m.role IN ('owner', 'admin')
            OR NOT EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id)
            OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment a WHERE a.org_id = m.org_id AND a.user_id = m.user_id AND a.legal_entity_id IS NULL)) AS whole_org
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = p_org_id AND m.user_id = p_user_id AND m.role IN ('owner', 'admin', 'member')
  ),
  readable AS (
    -- The meetings the weekly counts read for this member, as weekly_notices_due and the "This week" card read them (#7371, #7313): readable, started on or after the start of the Vietnam day six days before the one p_now falls
    -- in, not past the text date, and with something to show, a published decision (text with something in it) or a published action item still open (the very rules the due definer counts them by); newest first.
    SELECT mt.id AS meeting_id,
           pg_catalog.row_number() OVER (ORDER BY mt.started_at DESC, mt.id) AS rn
    FROM scoped s
    JOIN ludy_meetings.meeting mt ON mt.org_id = p_org_id
    WHERE mt.started_at >= (((COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 6)::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh')
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > (COALESCE(p_now, pg_catalog.now()) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date)
      AND (
        mt.recorder_user_id = p_user_id
        OR (mt.visibility = 'org' AND s.whole_org)
        OR EXISTS (SELECT 1 FROM ludy_meetings.meeting_reader r WHERE r.org_id = mt.org_id AND r.meeting_id = mt.id AND r.user_id = p_user_id)
      )
      AND (
        EXISTS (
          SELECT 1 FROM ludy_meetings.meeting_result res, pg_catalog.jsonb_array_elements(res.decisions) e
          WHERE res.org_id = mt.org_id AND res.meeting_id = mt.id AND res.stage = 'published'
            AND pg_catalog.jsonb_typeof(e) = 'string' AND (e #>> '{}') ~ '[^[:space:]]'
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_meetings.action_item i
          LEFT JOIN ludy_kernel.task t ON t.org_id = i.org_id AND t.id = i.task_id
          AND (t.legal_entity_id IS NULL OR s.whole_org OR EXISTS (SELECT 1 FROM ludy_kernel.role_assignment ra WHERE ra.org_id = t.org_id AND ra.user_id = p_user_id AND ra.legal_entity_id = t.legal_entity_id))
          AND NOT EXISTS (
            SELECT 1 FROM ludy_projects.project_task pt
            JOIN ludy_projects.project pr ON pr.org_id = pt.org_id AND pr.id = pt.project_id
            WHERE pt.org_id = t.org_id AND pt.task_id = t.id AND pr.visibility <> 'org'
              AND pr.owner_user_id IS DISTINCT FROM p_user_id
              AND NOT EXISTS (SELECT 1 FROM ludy_projects.project_member pm WHERE pm.org_id = pr.org_id AND pm.project_id = pr.id AND pm.user_id = p_user_id)
              AND NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = t.org_id AND tm.user_id = p_user_id AND tm.role IN ('owner', 'admin'))
          )
          WHERE i.org_id = mt.org_id AND i.meeting_id = mt.id AND i.stage = 'published'
            AND (t.status IS NULL OR t.status IN ('todo', 'in_progress', 'waiting', 'in_review'))
        )
      )
  )
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM scoped) AND EXISTS (SELECT 1 FROM ludy_meetings.tracker_term x WHERE x.org_id = p_org_id)
           THEN LEAST(999, COALESCE((
             SELECT pg_catalog.sum(h.hits)
             FROM readable r
             CROSS JOIN LATERAL ludy_meetings.tracker_hits_in(p_org_id, r.meeting_id) h
             WHERE r.rn <= 50
           ), 0))::integer
         END
  );
END;
$$;
REVOKE ALL ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.weekly_tracked_hits(uuid, uuid, timestamptz) TO ludy_worker;
