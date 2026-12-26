-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 54A Slice 189 (#13039):
--   Persistent tenant-scoped ludy_sign.envelope_post_seal_state ledger tracking
--   idempotent post-seal handoffs (sales e-invoice draft, expense bill ref,
--   project kickoff, CRM sync, contract direction, and ops status).
--   PRIMARY KEY (org_id, envelope_id), RLS via ludy_kernel.apply_tenant_rls,
--   user/system only (agent reads none), envelope-visibility restrictive policy
--   protecting hr_contract & meeting_minutes.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_post_seal_state (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  contract_direction text NOT NULL DEFAULT 'revenue'
    CHECK (contract_direction IN ('revenue', 'expense', 'internal')),
  sales_invoice_draft_id uuid,
  expense_bill_ref_id uuid,
  project_id uuid,
  crm_synced_at timestamptz,
  ops_status text NOT NULL DEFAULT 'pending'
    CHECK (ops_status IN ('pending', 'completed', 'skipped')),
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_post_seal_state_org_envelope_uidx UNIQUE (org_id, envelope_id),
  CONSTRAINT envelope_post_seal_state_envelope_fk FOREIGN KEY (org_id, envelope_id)
    REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS envelope_post_seal_state_org_ops_idx
  ON ludy_sign.envelope_post_seal_state (org_id, ops_status, updated_at DESC);

CREATE OR REPLACE FUNCTION ludy_sign.envelope_post_seal_state_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.envelope_post_seal_state_touch_updated_at()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS envelope_post_seal_state_touch_updated_at ON ludy_sign.envelope_post_seal_state;
CREATE TRIGGER envelope_post_seal_state_touch_updated_at
  BEFORE UPDATE ON ludy_sign.envelope_post_seal_state
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.envelope_post_seal_state_touch_updated_at();

SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_post_seal_state');

-- migration-lint: cross-module install agent write guard from ludy_kernel (#13039).
SELECT ludy_kernel.agent_write_guard_install('ludy_sign.envelope_post_seal_state');

DROP POLICY IF EXISTS envelope_post_seal_state_select ON ludy_sign.envelope_post_seal_state;
CREATE POLICY envelope_post_seal_state_select ON ludy_sign.envelope_post_seal_state
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_post_seal_state.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS envelope_post_seal_state_insert ON ludy_sign.envelope_post_seal_state;
CREATE POLICY envelope_post_seal_state_insert ON ludy_sign.envelope_post_seal_state
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_post_seal_state.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_post_seal_state_update ON ludy_sign.envelope_post_seal_state;
CREATE POLICY envelope_post_seal_state_update ON ludy_sign.envelope_post_seal_state
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_post_seal_state.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_post_seal_state.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_post_seal_state_delete ON ludy_sign.envelope_post_seal_state;
CREATE POLICY envelope_post_seal_state_delete ON ludy_sign.envelope_post_seal_state
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_post_seal_state.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS hr_contract_envelope_access ON ludy_sign.envelope_post_seal_state;
CREATE POLICY hr_contract_envelope_access ON ludy_sign.envelope_post_seal_state
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_post_seal_state.org_id
        AND e.id = envelope_post_seal_state.envelope_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_post_seal_state.org_id
        AND e.id = envelope_post_seal_state.envelope_id
    )
  );
