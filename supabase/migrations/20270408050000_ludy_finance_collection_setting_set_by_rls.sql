-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up from #2494 / #2496 (Refs #5429): bind collection_setting.set_by to the active user, restrict system writes to unattributed system contexts, and enforce whole-org le_scope on writes while keeping owner/admin role checks.

SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS collection_setting_insert ON ludy_finance.collection_setting;
CREATE POLICY collection_setting_insert ON ludy_finance.collection_setting
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NULL
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND (set_by IS NULL OR set_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = collection_setting.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS collection_setting_update ON ludy_finance.collection_setting;
CREATE POLICY collection_setting_update ON ludy_finance.collection_setting
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NULL
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = collection_setting.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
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
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND (set_by IS NULL OR set_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = collection_setting.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );
