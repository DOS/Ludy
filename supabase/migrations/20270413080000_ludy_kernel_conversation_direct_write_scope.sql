-- SPDX-License-Identifier: AGPL-3.0-only
-- Split kernel.conversation.direct.read from writing direct/email conversations in the database (#2331 item 7, step 2 of 2).
-- Reading direct/email threads continues to require kernel.conversation.direct.read; writing (INSERT/UPDATE/WITH CHECK
-- p_write = true) now additionally requires kernel.conversation.direct.write, both seeded for desk.agent.

SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.role_permission (role_key, permission)
VALUES ('desk.agent', 'kernel.conversation.direct.write')
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_access(p_kind text, p_connection_id uuid, p_write boolean)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE ludy_kernel.ctx_actor_type()
    WHEN 'system' THEN true
    WHEN 'user' THEN COALESCE((
      SELECT CASE
        WHEN m.role IN ('owner', 'admin') THEN true
        WHEN p_write AND m.role = 'viewer' THEN false
        WHEN p_write AND p_kind IN ('direct', 'email') AND NOT (
          ludy_kernel.ctx_has_permission('kernel.conversation.direct.read')
          AND ludy_kernel.ctx_has_permission('kernel.conversation.direct.write')
        ) THEN false
        WHEN p_kind IN ('direct', 'email') AND NOT ludy_kernel.ctx_has_permission('kernel.conversation.direct.read') THEN false
        WHEN p_kind NOT IN ('direct', 'comment_thread', 'email') THEN false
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

-- Reply mail rows (source = 'kernel.conversation.reply') stay readable by direct.read holders and MCP grants,
-- while direct tenant INSERT/UPDATE must satisfy write access on the referenced conversation message.
DROP POLICY IF EXISTS mail_message_conversation_reply ON ludy_kernel.mail_message;
CREATE POLICY mail_message_conversation_reply ON ludy_kernel.mail_message AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (source IS DISTINCT FROM 'kernel.conversation.reply' OR ludy_kernel.ctx_actor_type() = 'system'
         OR EXISTS (SELECT 1 FROM ludy_kernel.conversation_message m WHERE m.org_id = mail_message.org_id AND m.id = mail_message.source_id))
  WITH CHECK (source IS DISTINCT FROM 'kernel.conversation.reply' OR ludy_kernel.ctx_actor_type() = 'system'
         OR EXISTS (
           SELECT 1 FROM ludy_kernel.conversation_message m
           WHERE m.org_id = mail_message.org_id AND m.id = mail_message.source_id
             AND ludy_kernel.conversation_access(m.kind, m.channel_connection_id, true)
         ));
