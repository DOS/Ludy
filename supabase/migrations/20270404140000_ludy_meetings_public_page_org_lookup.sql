-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings (issue #4903, ADR-0053 billing entitlement parity): read-only org resolution for
-- Meetings public pages so the API edge checks both org_app_on and the org's billing entitlement
-- (Runtime.appOn) before minutes_link_view runs or increments views. Idempotent; applied files stay untouched.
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
        WHERE tm.org_id = l.org_id
          AND tm.user_id = l.created_by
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
