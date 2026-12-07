-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #7106 (follow-up of #7105 / #7098): bot_session_verify also says how long ago the recorder confirmed the notice, so the chunk route can refuse a piece that began before it BEFORE the body is
-- read, sealed and stored (today the in-transaction gate of meetings.bot.chunk refuses it after the bytes were sealed and written, and the blob is then deleted).
--   * notice_age_ms: how many milliseconds before this call the notice was confirmed, by the database's own clock (clock_timestamp() less notice_confirmed_at, never below 0), or NULL while it is not confirmed.
--     Rounded down to the millisecond, so the age is never overstated (a smaller age only makes the gate stricter). An age and not a time, so no clock of the kernel's process is compared with the database's: the route compares it with the age the bot claims for the start of its piece.
-- Nothing else changes: the same arguments, the same rows (one, or none for every refusal alike), read only, the API login (ludy_app) with no member context, SECURITY DEFINER with search_path = pg_catalog,
-- pg_temp. A function whose result columns change cannot be replaced in place, so it is dropped and made again (and its grants given again, as in the migration that made it, 20270421120000). The in-transaction gate
-- of meetings.bot.chunk stays as defence in depth. The drop is a contract marker (ADR-0052) in form only: the function comes back at once under the same name and arguments with one column more, and the kernel
-- reads its columns by name, so a kernel that has not been updated yet reads it as before.
SET LOCAL lock_timeout = '2s';

-- ludy:contract adr=0052
DROP FUNCTION IF EXISTS ludy_meetings.bot_session_verify(text);
CREATE FUNCTION ludy_meetings.bot_session_verify(p_token_hash text)
RETURNS TABLE (org_id uuid, session_id uuid, meeting_id uuid, recorder_user_id uuid, notice_age_ms bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT s.org_id, s.id, s.meeting_id, s.recorder_user_id,
           CASE WHEN s.notice_confirmed_at IS NULL THEN NULL
                ELSE GREATEST(0::bigint, pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp() - s.notice_confirmed_at) * 1000)::bigint)
           END
      FROM ludy_meetings.bot_session s
     WHERE s.token_hash = p_token_hash AND s.status = 'claimed' AND s.token_expires_at > pg_catalog.clock_timestamp()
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
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_verify(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_verify(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_verify(text) TO ludy_app;
