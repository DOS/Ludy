-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Meetings, issue #7106 (follow-up of #7105 / #7098): how long ago the recorder confirmed the notice, so the chunk route can refuse a piece that began before it BEFORE the body is read, sealed and stored
-- (today the in-transaction gate of meetings.bot.chunk refuses it after the bytes were sealed and written, and the blob is then deleted).
--   * bot_session_notice_age(token hash): the API login (ludy_app) with no member context, called next to bot_session_verify in verifyBotToken (which enforces entitledTo for the session's org before it is used).
--     How many milliseconds before this call the notice was confirmed, by the database's own clock (clock_timestamp() less notice_confirmed_at, never below 0, rounded down so the age is never overstated), or NULL
--     while it is not confirmed or for any token that is not a claimed, unexpired session of an org with Meetings on. An age and not a time, so no clock of the kernel's process is compared with the database's.
--     Read only, STABLE, SECURITY DEFINER with search_path = pg_catalog, pg_temp.
-- A new function and not a changed result of bot_session_verify: CREATE OR REPLACE cannot change a function's result columns, and the migrate invariant re-applies every older file, so the older migration that
-- made bot_session_verify (20270421120000) must stay re-applicable as it is. The in-transaction gate of meetings.bot.chunk stays as defence in depth.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_meetings.bot_session_notice_age(p_token_hash text)
RETURNS bigint
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_age bigint;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'BOT_API_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  SELECT GREATEST(0::bigint, pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.clock_timestamp() - s.notice_confirmed_at) * 1000)::bigint)
    INTO v_age
    FROM ludy_meetings.bot_session s
   WHERE s.token_hash = p_token_hash AND s.status = 'claimed' AND s.token_expires_at > pg_catalog.clock_timestamp()
     AND s.notice_confirmed_at IS NOT NULL
     AND ludy_kernel.org_app_on(s.org_id, 'meetings');
  RETURN v_age;
END $$;
REVOKE ALL ON FUNCTION ludy_meetings.bot_session_notice_age(text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user AND rolname NOT IN ('ludy_app') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_meetings.bot_session_notice_age(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_meetings.bot_session_notice_age(text) TO ludy_app;
