-- SPDX-License-Identifier: AGPL-3.0-only
-- One-time Ludy Welcome & Quick-Start transactional onboarding email (#10383).
-- Adds welcome_mail_sent_at to ludy_kernel.user_account (default NULL for new accounts),
-- backfills pre-existing accounts so zero existing users receive retroactive welcome mail,
-- and provides SECURITY DEFINER helpers to check and atomically claim the one-time send.

ALTER TABLE ludy_kernel.user_account
  ADD COLUMN IF NOT EXISTS welcome_mail_sent_at timestamptz;

UPDATE ludy_kernel.user_account
   SET welcome_mail_sent_at = COALESCE(welcome_mail_sent_at, created_at)
 WHERE welcome_mail_sent_at IS NULL;

CREATE OR REPLACE FUNCTION ludy_kernel.welcome_mail_pending(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
BEGIN
  IF v_ctx IS NOT NULL THEN
    IF (v_ctx ->> 'kind') = 'member_briefing' OR ludy_kernel.ctx_actor_type() = 'agent' THEN
      RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF p_user_id IS NULL OR ludy_kernel.ctx_user_id() IS DISTINCT FROM p_user_id THEN
      RAISE EXCEPTION 'WELCOME_MAIL_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
  ELSE
    -- Org-less read (runtime.forUser in me.get): only the API login role (ludy_app) outside a tenant role
    -- may call without a sealed tenant context, matching ludy_kernel.session_revoked_orgs.
    IF p_user_id IS NULL
       OR NOT pg_catalog.pg_has_role(session_user, 'ludy_app', 'MEMBER')
       OR pg_catalog.current_setting('role', true) NOT IN ('none', '') THEN
      RAISE EXCEPTION 'WELCOME_MAIL_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN EXISTS (
    SELECT 1
      FROM ludy_kernel.user_account u
     WHERE u.id = p_user_id
       AND u.disabled_at IS NULL
       AND u.welcome_mail_sent_at IS NULL
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.claim_welcome_mail(p_user_id uuid)
RETURNS TABLE (claimed boolean, email text, display_name text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_email text;
  v_name text;
BEGIN
  IF (v_ctx ->> 'kind') = 'member_briefing' OR ludy_kernel.ctx_actor_type() = 'agent' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_user_id IS NULL OR ludy_kernel.ctx_user_id() IS DISTINCT FROM p_user_id THEN
    RAISE EXCEPTION 'WELCOME_MAIL_SELF_ONLY' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_kernel.user_account u
     SET welcome_mail_sent_at = pg_catalog.now()
   WHERE u.id = p_user_id
     AND u.disabled_at IS NULL
     AND u.welcome_mail_sent_at IS NULL
  RETURNING u.email, u.display_name
    INTO v_email, v_name;

  IF FOUND THEN
    RETURN QUERY SELECT true, v_email, v_name;
  ELSE
    RETURN QUERY SELECT false, NULL::text, NULL::text;
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.welcome_mail_pending(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.welcome_mail_pending(uuid) TO ludy_tenant, ludy_app;

REVOKE ALL ON FUNCTION ludy_kernel.claim_welcome_mail(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.claim_welcome_mail(uuid) TO ludy_tenant;
