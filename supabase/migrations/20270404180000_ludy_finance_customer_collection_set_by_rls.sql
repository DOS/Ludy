-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up from #2494 (Refs #2496): bind customer_collection.set_by to the active user and enforce whole-org le_scope on writes.

SET LOCAL lock_timeout = '2s';

DROP POLICY IF EXISTS customer_collection_insert ON ludy_finance.customer_collection;
CREATE POLICY customer_collection_insert ON ludy_finance.customer_collection
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND (set_by IS NULL OR set_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_collection.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS customer_collection_update ON ludy_finance.customer_collection;
CREATE POLICY customer_collection_update ON ludy_finance.customer_collection
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_collection.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
      AND (set_by IS NULL OR set_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = customer_collection.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );
