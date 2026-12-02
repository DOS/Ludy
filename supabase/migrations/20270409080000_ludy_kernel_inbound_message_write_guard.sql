-- SPDX-License-Identifier: AGPL-3.0-only
-- Add defense-in-depth restrictive INSERT, UPDATE, and DELETE policies on
-- ludy_kernel.inbound_message (#5594 item 4a / #2302).
-- Only active system contexts (without user or agent ids) and active org owners
-- may write rows under ludy_tenant; viewers, members, admins, and agents cannot.

SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS inbound_message_insert ON ludy_kernel.inbound_message;
CREATE POLICY inbound_message_insert ON ludy_kernel.inbound_message
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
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
          AND m.role = 'owner'
      )
    )
  );

DROP POLICY IF EXISTS inbound_message_update ON ludy_kernel.inbound_message;
CREATE POLICY inbound_message_update ON ludy_kernel.inbound_message
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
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
          AND m.role = 'owner'
      )
    )
  )
  WITH CHECK (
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
          AND m.role = 'owner'
      )
    )
  );

DROP POLICY IF EXISTS inbound_message_delete ON ludy_kernel.inbound_message;
CREATE POLICY inbound_message_delete ON ludy_kernel.inbound_message
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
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
          AND m.role = 'owner'
      )
    )
  );
