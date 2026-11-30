-- SPDX-License-Identifier: AGPL-3.0-only
-- Guard ludy_kernel.inbound_message against database reads by viewers and legal-entity-limited members (#2302),
-- matching the lookup-code protection on ludy_kernel.inbox_item (inbox_item_read, #2286).
-- member_vy is closed via member_vy_sealed_closed (#5556); only active whole-org org_chart agents keep reading
-- in agent context per the existing mail-closure invariant (mcp-mail-closed, #5567).

SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS inbound_message_read ON ludy_kernel.inbound_message;
CREATE POLICY inbound_message_read ON ludy_kernel.inbound_message
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NULL
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = inbound_message.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND (SELECT '*' = ANY (ludy_kernel.ctx_le_scope()::text[])))
          )
      )
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'agent'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NOT NULL
      AND (SELECT '*' = ANY (ludy_kernel.ctx_le_scope()::text[]))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.agent a
        WHERE a.org_id = inbound_message.org_id
          AND a.id = (SELECT ludy_kernel.ctx_agent_id())
          AND a.kind = 'org_chart'
          AND a.status = 'active'
      )
    )
  );
