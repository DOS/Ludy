-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: Meta Lead Ads read-only conversation kind `lead` (issue #8175, docs/plan/conversations.md section 5.2,
-- docs/plan/conversations-channels.md section 4.8). Idempotent; applied files stay untouched.
--
--   1. Widen the `kind` CHECK constraint on conversation, conversation_message, conversation_attachment,
--      conversation_draft and conversation_composing to allow `'lead'` alongside `'comment_thread'`, `'direct'` and
--      `'email'` (using NOT VALID followed by VALIDATE CONSTRAINT so no table is locked for a full scan).
--   2. Add lead context columns on ludy_kernel.conversation (`lead_form_name`, `lead_ad_name`, `lead_form_id`).
--   3. Update ludy_kernel.conversation_access and ludy_kernel.conversation_access_mcp_member so `'lead'` follows the
--      private-inbox rule (owners and admins, or members holding kernel.conversation.direct.read / direct.write within
--      their channel access scope).
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conrelid::regclass AS tbl, c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.contype = 'c'
      AND c.conrelid IN (
        'ludy_kernel.conversation'::regclass,
        'ludy_kernel.conversation_message'::regclass,
        'ludy_kernel.conversation_attachment'::regclass,
        'ludy_kernel.conversation_draft'::regclass,
        'ludy_kernel.conversation_composing'::regclass)
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%comment_thread%'
      AND pg_catalog.pg_get_constraintdef(c.oid) NOT LIKE '%''lead''%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE %s DROP CONSTRAINT %I', r.tbl, r.conname);
    EXECUTE pg_catalog.format('ALTER TABLE %s ADD CONSTRAINT %I CHECK (kind IN (''comment_thread'', ''direct'', ''email'', ''lead'')) NOT VALID', r.tbl, r.conname);
    EXECUTE pg_catalog.format('ALTER TABLE %s VALIDATE CONSTRAINT %I', r.tbl, r.conname);
  END LOOP;
END $$;

ALTER TABLE ludy_kernel.conversation ADD COLUMN IF NOT EXISTS lead_form_name text;
ALTER TABLE ludy_kernel.conversation ADD COLUMN IF NOT EXISTS lead_ad_name text;
ALTER TABLE ludy_kernel.conversation ADD COLUMN IF NOT EXISTS lead_form_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_lead_form_name_length'
      AND conrelid = 'ludy_kernel.conversation'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_lead_form_name_length
      CHECK (lead_form_name IS NULL OR pg_catalog.length(lead_form_name) BETWEEN 1 AND 300) NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_lead_form_name_length;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_lead_ad_name_length'
      AND conrelid = 'ludy_kernel.conversation'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_lead_ad_name_length
      CHECK (lead_ad_name IS NULL OR pg_catalog.length(lead_ad_name) BETWEEN 1 AND 300) NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_lead_ad_name_length;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'conversation_lead_form_id_ck'
      AND conrelid = 'ludy_kernel.conversation'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_lead_form_id_ck
      CHECK (lead_form_id IS NULL OR lead_form_id ~ '^[A-Za-z0-9_-]{1,64}$') NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_lead_form_id_ck;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_access(p_kind text, p_connection_id uuid, p_write boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE ludy_kernel.ctx_actor_type()
    WHEN 'system' THEN true
    WHEN 'user' THEN COALESCE((
      SELECT CASE
        WHEN m.role IN ('owner', 'admin') THEN true
        WHEN p_write AND m.role = 'viewer' THEN false
        WHEN p_write AND p_kind IN ('direct', 'email', 'lead') AND NOT (
          ludy_kernel.ctx_has_permission('kernel.conversation.direct.read')
          AND ludy_kernel.ctx_has_permission('kernel.conversation.direct.write')
        ) THEN false
        WHEN p_kind IN ('direct', 'email', 'lead') AND NOT ludy_kernel.ctx_has_permission('kernel.conversation.direct.read') THEN false
        WHEN p_kind NOT IN ('direct', 'comment_thread', 'email', 'lead') THEN false
        ELSE NOT EXISTS (SELECT 1 FROM ludy_kernel.channel_access a WHERE a.org_id = m.org_id AND a.user_id = m.user_id)
          OR EXISTS (SELECT 1 FROM ludy_kernel.channel_access a
                     WHERE a.org_id = m.org_id AND a.user_id = m.user_id AND a.channel_connection_id = p_connection_id)
      END
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_user_id()), false)
    ELSE false
  END
$$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_access(text, uuid, boolean) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_access(text, uuid, boolean) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_access_mcp_member(p_kind text, p_connection_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE((
    SELECT CASE
      WHEN m.role IN ('owner', 'admin') THEN true
      WHEN p_kind IN ('direct', 'email', 'lead') AND NOT COALESCE(ludy_kernel.member_has_permission(m.org_id, m.user_id, 'kernel.conversation.direct.read'), false) THEN false
      WHEN p_kind NOT IN ('direct', 'comment_thread', 'email', 'lead') THEN false
      ELSE NOT EXISTS (SELECT 1 FROM ludy_kernel.channel_access a WHERE a.org_id = m.org_id AND a.user_id = m.user_id)
        OR EXISTS (SELECT 1 FROM ludy_kernel.channel_access a
                   WHERE a.org_id = m.org_id AND a.user_id = m.user_id AND a.channel_connection_id = p_connection_id)
    END
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = ludy_kernel.ctx_org_id() AND m.user_id = ludy_kernel.ctx_mcp_member_id()), false)
$$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_access_mcp_member(text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_access_mcp_member(text, uuid) TO ludy_tenant;

-- Skip read-only `lead` threads in automatic reply drafting (#8175), preserving #6830 and #6828 guards,
-- so unreplyable Meta Lead Ads threads never starve global auto-draft scans.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_draft_due(p_limit integer)
RETURNS TABLE (org_id uuid, conversation_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id
  FROM ludy_kernel.conversation c
  JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
  JOIN ludy_kernel.channel_connection ch
    ON ch.org_id = c.org_id
   AND ch.id = c.channel_connection_id
   AND ch.status = 'active'
   AND ch.provider <> 'bio_inquiry'
  LEFT JOIN ludy_kernel.conversation_setting s ON s.org_id = c.org_id
  WHERE c.status = 'new' AND c.kind <> 'lead' AND c.last_seq >= 1 AND COALESCE(s.auto_draft, true)
    AND c.last_inbound_at > pg_catalog.now() - pg_catalog.make_interval(hours => 48)
    AND c.last_inbound_at < pg_catalog.now() - pg_catalog.make_interval(secs => 20)
    AND (c.reply_window_until IS NULL OR c.reply_window_until > pg_catalog.now())
    AND (SELECT pg_catalog.count(*) FROM ludy_kernel.conversation_draft a
         WHERE a.org_id = c.org_id AND a.conversation_id = c.id AND a.source = 'auto' AND a.created_at > pg_catalog.now() - pg_catalog.make_interval(hours => 1)) < 3
    AND COALESCE((
      SELECT m.direction = 'in' AND m.platform_removed_at IS NULL
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = c.org_id AND m.conversation_id = c.id AND NOT m.is_auto_reply
      ORDER BY m.seq DESC
      LIMIT 1
    ), false)
    AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation_draft d
                    WHERE d.org_id = c.org_id AND d.conversation_id = c.id AND (d.state IN ('requested', 'live') OR d.basis_seq >= c.last_seq))
  ORDER BY c.last_inbound_at, c.id
  LIMIT LEAST(GREATEST(p_limit, 1), 100);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_draft_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_draft_due(integer) TO ludy_worker;
