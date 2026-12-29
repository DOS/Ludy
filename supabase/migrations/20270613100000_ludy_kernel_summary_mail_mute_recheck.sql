-- SPDX-License-Identifier: AGPL-3.0-only
-- Re-check recipient notification_mute for meetings.summary_ready in ludy_kernel.enter_member_briefing_context (#13695).
-- Restates ludy_kernel.enter_member_briefing_context(uuid, uuid, uuid) from
-- 20270613090000_ludy_kernel_summary_mail_briefing_context.sql verbatim, adding an ELSIF branch for
-- meetings.summary_ready that fails closed (BRIEFING_MAIL_MUTED, 42501) when the recipient has muted
-- meetings.summary_ready in ludy_kernel.notification_mute for p_org_id.
-- Preserves meetings.morning opt-in behavior, search_path, SECURITY DEFINER hardening, and worker-only EXECUTE grant.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #13695 enter_member_briefing_context checks ludy_meetings.morning_notice for meetings.morning mails
CREATE OR REPLACE FUNCTION ludy_kernel.enter_member_briefing_context(
  p_org_id uuid,
  p_member_user_id uuid,
  p_mail_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org_status text;
  v_apps_off text[];
  v_role text;
  v_email text;
  v_mail_source text;
  v_scope jsonb;
BEGIN
  PERFORM ludy_kernel.context_reentry_guard();
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'BRIEFING_CONTEXT_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org_id IS NULL OR p_member_user_id IS NULL OR p_mail_id IS NULL THEN
    RAISE EXCEPTION 'BRIEFING_CONTEXT_INVALID' USING ERRCODE = '42501';
  END IF;

  SELECT t.status, t.apps_off INTO v_org_status, v_apps_off
  FROM ludy_kernel.tenant t
  WHERE t.org_id = p_org_id;
  IF NOT FOUND
     OR v_org_status IS DISTINCT FROM 'active'
     OR 'meetings' = ANY (COALESCE(v_apps_off, '{}'::text[]))
     OR NOT ludy_kernel.org_app_on(p_org_id, 'meetings') THEN
    RAISE EXCEPTION 'BRIEFING_CONTEXT_ORG_INVALID' USING ERRCODE = '42501';
  END IF;

  -- Serialize membership updates/removals with writable callers; READ ONLY callers use snapshot consistency.
  IF pg_catalog.current_setting('transaction_read_only') = 'off' THEN
    PERFORM 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = p_org_id AND m.user_id = p_member_user_id FOR SHARE;
  END IF;

  SELECT m.role, u.email INTO v_role, v_email
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.user_account u ON u.id = m.user_id
  WHERE m.org_id = p_org_id
    AND m.user_id = p_member_user_id
    AND m.role IN ('owner', 'admin', 'member')
    AND u.disabled_at IS NULL;
  IF NOT FOUND OR v_email IS NULL OR pg_catalog.btrim(v_email) = '' THEN
    RAISE EXCEPTION 'BRIEFING_MEMBER_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;

  SELECT msg.source INTO v_mail_source
  FROM ludy_kernel.mail_message msg
  WHERE msg.org_id = p_org_id
    AND msg.id = p_mail_id
    AND msg.status IN ('queued', 'sending')
    AND msg.created_at >= pg_catalog.now() - interval '36 hours'
    AND msg.created_at <= pg_catalog.now() + interval '5 minutes'
    AND msg.to_address IS NOT NULL
    AND pg_catalog.btrim(msg.to_address) <> ''
    AND pg_catalog.lower(pg_catalog.btrim(msg.to_address)) = pg_catalog.lower(pg_catalog.btrim(v_email))
    AND (
      (msg.source = 'meetings.morning' AND msg.source_id = p_member_user_id)
      OR (
        msg.source = 'meetings.summary_ready'
        AND msg.source_id IS NOT NULL
        AND (msg.payload ->> 'recipientUserId') = p_member_user_id::text
      )
    );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'BRIEFING_MAIL_INVALID' USING ERRCODE = '42501';
  END IF;

  IF v_mail_source = 'meetings.morning' THEN
    PERFORM 1
    FROM ludy_meetings.morning_notice mn
    WHERE mn.org_id = p_org_id
      AND mn.user_id = p_member_user_id
      AND mn.enabled = true
      AND mn.content = 'full';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'BRIEFING_OPT_IN_REQUIRED' USING ERRCODE = '42501';
    END IF;
  ELSIF v_mail_source = 'meetings.summary_ready' THEN
    PERFORM 1
    FROM ludy_kernel.notification_mute nm
    WHERE nm.org_id = p_org_id
      AND nm.user_id = p_member_user_id
      AND nm.kind = 'meetings.summary_ready';
    IF FOUND THEN
      RAISE EXCEPTION 'BRIEFING_MAIL_MUTED' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_role NOT IN ('owner', 'admin') AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.role_assignment a
    WHERE a.org_id = p_org_id AND a.user_id = p_member_user_id AND a.legal_entity_id IS NULL
  ) THEN
    SELECT pg_catalog.jsonb_agg(DISTINCT a.legal_entity_id::text ORDER BY a.legal_entity_id::text) INTO v_scope
    FROM ludy_kernel.role_assignment a
    WHERE a.org_id = p_org_id AND a.user_id = p_member_user_id;
  END IF;

  PERFORM ludy_kernel.ctx_write(pg_catalog.jsonb_build_object(
    'v', 1,
    'org', p_org_id,
    'actor', 'agent',
    'user', NULL,
    'role', v_role,
    'agent', p_mail_id,
    'run', NULL,
    'position', NULL,
    'module', 'meetings',
    'max_risk', 'R0',
    'tainted', true,
    'le_scope', COALESCE(v_scope, pg_catalog.jsonb_build_array('*')),
    'flags', '[]'::jsonb,
    'kind', 'member_briefing',
    'member', p_member_user_id));

  RETURN pg_catalog.jsonb_build_object(
    'role', v_role,
    'member', p_member_user_id,
    'mail', p_mail_id,
    'maxRisk', 'R0',
    'tainted', true);
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.enter_member_briefing_context(uuid, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.enter_member_briefing_context(uuid, uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.enter_member_briefing_context(uuid, uuid, uuid) TO ludy_worker;
