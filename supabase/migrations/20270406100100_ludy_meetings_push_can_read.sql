-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only definer re-checking whether a member can still read a meeting when kernel.push.targets runs (#4589).
-- Runs in the system context (ludy_worker), where meeting_read and meeting_reader_read RLS policies return zero rows;
-- returns only a boolean scalar (no meeting title or text, matching ADR-0047 and meetings-readers.db.test.ts).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.can_read_meeting_for_push(
  p_org_id uuid,
  p_meeting_id uuid,
  p_user_id uuid,
  p_now timestamptz
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR p_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_meeting_id IS NULL OR p_user_id IS NULL OR p_now IS NULL THEN
    RETURN false;
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'meetings') THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting mt
    JOIN ludy_kernel.tenant t ON t.org_id = mt.org_id AND t.status = 'active'
    JOIN ludy_kernel.tenant_member tm ON tm.org_id = mt.org_id AND tm.user_id = p_user_id AND tm.role IN ('owner', 'admin', 'member')
    JOIN ludy_kernel.user_account ua ON ua.id = tm.user_id AND ua.disabled_at IS NULL
    WHERE mt.org_id = v_org
      AND mt.id = p_meeting_id
      AND (mt.text_retention_date IS NULL OR mt.text_retention_date > ((p_now AT TIME ZONE 'UTC') + interval '7 hours')::date)
      AND (
        mt.recorder_user_id = p_user_id
        OR (
          mt.visibility = 'org'
          AND (
            tm.role IN ('owner', 'admin')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.role_assignment ra
              WHERE ra.org_id = v_org AND ra.user_id = p_user_id AND ra.legal_entity_id IS NULL
            )
            OR NOT EXISTS (
              SELECT 1 FROM ludy_kernel.role_assignment ra
              WHERE ra.org_id = v_org AND ra.user_id = p_user_id
            )
          )
        )
        OR EXISTS (
          SELECT 1 FROM ludy_meetings.meeting_reader rd
          WHERE rd.org_id = v_org AND rd.meeting_id = mt.id AND rd.user_id = p_user_id
        )
      )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_meetings.can_read_meeting_for_push(uuid, uuid, uuid, timestamptz) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.can_read_meeting_for_push(uuid, uuid, uuid, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.can_read_meeting_for_push(uuid, uuid, uuid, timestamptz) TO ludy_worker;
