-- SPDX-License-Identifier: AGPL-3.0-only
-- Narrowly scoped sealed-context definer so mailboxConnectImap can preserve the saved IMAP/SMTP
-- username on reconnect when omitted, without exposing the sealed envelope to clients (#13946).
-- migration-lint: cross-module #13946 mailbox_credential_open_for_reconnect verifies active tenant, mail app, and human role in ludy_kernel
CREATE OR REPLACE FUNCTION ludy_mail.mailbox_credential_open_for_reconnect(p_mailbox_id uuid)
RETURNS TABLE (
  key_id text,
  envelope bytea
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_kind text := (SELECT ludy_kernel.ctx_verified()) ->> 'kind';
  v_mailbox ludy_mail.mailbox_account%ROWTYPE;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.left(v_kind, 4) = 'mcp_' OR v_kind = 'member_vy' THEN
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = v_org AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'mail')
  ) THEN
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_mailbox
  FROM ludy_mail.mailbox_account a
  WHERE a.org_id = v_org AND a.id = p_mailbox_id;
  IF NOT FOUND OR v_mailbox.status = 'disconnected' THEN
    RAISE EXCEPTION 'MAILBOX_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_mailbox.status = 'disconnecting' OR v_mailbox.provider IS DISTINCT FROM 'imap_smtp' THEN
    RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_mailbox.scope = 'private' THEN
    IF v_mailbox.owner_user_id IS DISTINCT FROM v_user OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u ON u.id = tm.user_id
      WHERE tm.org_id = v_org AND tm.user_id = v_user
        AND tm.role IN ('owner', 'admin', 'member') AND u.disabled_at IS NULL
    ) THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u ON u.id = tm.user_id
      WHERE tm.org_id = v_org AND tm.user_id = v_user
        AND tm.role IN ('owner', 'admin') AND u.disabled_at IS NULL
    ) THEN
      RAISE EXCEPTION 'MAILBOX_CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN QUERY
    SELECT c.key_id, c.envelope
    FROM ludy_mail.mailbox_credential c
    WHERE c.org_id = v_org AND c.mailbox_id = p_mailbox_id;
END $$;

REVOKE ALL ON FUNCTION ludy_mail.mailbox_credential_open_for_reconnect(uuid) FROM PUBLIC;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_mail.mailbox_credential_open_for_reconnect(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_mail.mailbox_credential_open_for_reconnect(uuid) TO ludy_tenant;
