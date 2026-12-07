-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #7092 (ADR-0052). The kernel reads the org's billing entitlement BEFORE it spends a bot capture grant, so an org that is not entitled leaves the grant unspent (to be exchanged once the entitlement
-- returns), and no transaction is held open over the billing read. The org of a grant is known only from the grant, so this definer tells it, without spending anything.
--   * bot_grant_peek(grant hash, meeting): the API login (ludy_app) with no member context, like bot_grant_exchange. STABLE and read only. Returns only the org id, and only for a grant that bot_grant_exchange would
--     spend right now (unspent, unexpired, bound to that meeting, the org app on, the recorder still an owner, admin or member of an active org, the capture open). One row, or none for every refusal alike.
-- The exchange keeps every one of those checks itself and stays the only place a grant is spent. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.bot_grant_peek(p_grant_hash text, p_meeting uuid)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_grant_hash IS NULL OR p_grant_hash !~ '^[0-9a-f]{64}$' OR p_meeting IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT s.org_id
      FROM ludy_meetings.bot_session s
     WHERE s.grant_hash = p_grant_hash AND s.meeting_id = p_meeting AND s.status = 'waiting' AND s.expires_at > pg_catalog.now()
       AND s.token_hash IS NULL
       AND ludy_kernel.org_app_on(s.org_id, 'meetings')
       AND EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member tm
           JOIN ludy_kernel.tenant t ON t.org_id = tm.org_id AND t.status = 'active'
           JOIN ludy_kernel.user_account u ON u.id = tm.user_id AND u.disabled_at IS NULL
          WHERE tm.org_id = s.org_id AND tm.user_id = s.recorder_user_id AND tm.role IN ('owner', 'admin', 'member'))
       AND EXISTS (
         SELECT 1 FROM ludy_meetings.capture_session c
          WHERE c.org_id = s.org_id AND c.meeting_id = s.meeting_id AND c.kind = 'bot' AND c.ended_at IS NULL);
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_peek(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_grant_peek(text, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_grant_peek(text, uuid) TO ludy_app;
