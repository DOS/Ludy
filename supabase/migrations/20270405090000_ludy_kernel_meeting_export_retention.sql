-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (issue #4601, ADR-0047 point 7): enforce text_retention_date in ludy_kernel.meeting_export_rows()
-- so meetings whose text retention period has ended (text_retention_date <= today in Asia/Ho_Chi_Minh) are
-- excluded from org exports and roadmap_signal quote_excerpt scrubbing even before the nightly meeting_text_purge
-- job runs. Preserves existing visibility = 'org', security, role guard, and ACL grants.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.meeting_export_rows()
RETURNS SETOF ludy_meetings.meeting LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_today date := (pg_catalog.timezone('Asia/Ho_Chi_Minh', pg_catalog.now()))::date;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'MEETINGS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT m.*
    FROM ludy_meetings.meeting m
    WHERE m.org_id = v_org
      AND m.visibility = 'org'
      AND (m.text_retention_date IS NULL OR m.text_retention_date > v_today)
    ORDER BY m.started_at, m.id;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.meeting_export_rows() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.meeting_export_rows() TO ludy_tenant;
