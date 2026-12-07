-- SPDX-License-Identifier: AGPL-3.0-only
-- Stock costing methods (issue #7039, Refs #2525, #2499; Build 14a): per-entity fiscal-year costing method
-- (monthly_weighted_average, moving_average, fifo), closed period method stamp, and append-only FIFO closing layers.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Per-entity fiscal-year costing policy
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_costing_policy (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  fiscal_year int NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2100),
  method text NOT NULL CHECK (method IN ('monthly_weighted_average', 'moving_average', 'fifo')),
  set_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_costing_policy_year_uq UNIQUE (org_id, legal_entity_id, fiscal_year),
  CONSTRAINT stock_costing_policy_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
);
CREATE INDEX IF NOT EXISTS stock_costing_policy_entity_idx ON ludy_finance.stock_costing_policy (legal_entity_id, org_id);
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_costing_policy', true);
GRANT UPDATE (method, set_by, updated_at) ON ludy_finance.stock_costing_policy TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_costing_policy;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.stock_costing_policy
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.stock_costing_policy ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_costing_policy;
CREATE POLICY le_scope ON ludy_finance.stock_costing_policy AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_costing_policy_insert ON ludy_finance.stock_costing_policy;
CREATE POLICY stock_costing_policy_insert ON ludy_finance.stock_costing_policy AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_costing_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));

DROP POLICY IF EXISTS stock_costing_policy_update ON ludy_finance.stock_costing_policy;
CREATE POLICY stock_costing_policy_update ON ludy_finance.stock_costing_policy AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_costing_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_costing_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin')));

-- Once any calendar month in a fiscal year is closed for an entity, its costing method for that year is locked.
CREATE OR REPLACE FUNCTION ludy_finance.stock_costing_policy_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_finance.stock_move:' || NEW.org_id::text || ':' || NEW.legal_entity_id::text, 0));
  IF EXISTS (
       SELECT 1 FROM ludy_finance.stock_period p
       WHERE p.org_id = NEW.org_id
         AND p.legal_entity_id = NEW.legal_entity_id
         AND pg_catalog.date_part('year', p.period_month)::int = NEW.fiscal_year) THEN
    RAISE EXCEPTION 'STOCK_COSTING_YEAR_LOCKED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_costing_policy_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_costing_policy_guard ON ludy_finance.stock_costing_policy;
CREATE TRIGGER stock_costing_policy_guard BEFORE INSERT OR UPDATE ON ludy_finance.stock_costing_policy
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_costing_policy_guard();

-- ---------------------------------------------------------------------------
-- 2. Stamp closed stock periods with the costing method used
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_period
  ADD COLUMN IF NOT EXISTS costing_method text NOT NULL DEFAULT 'monthly_weighted_average'
  CHECK (costing_method IN ('monthly_weighted_average', 'moving_average', 'fifo'));

-- ---------------------------------------------------------------------------
-- 3. Append-only remaining FIFO cost layers at month close
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_period_layer (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_id uuid NOT NULL,
  item_id uuid NOT NULL,
  layer_seq int NOT NULL CHECK (layer_seq >= 1),
  source_date date NOT NULL,
  source_move_id uuid,
  remaining_quantity ludy_finance.quantity NOT NULL CHECK (remaining_quantity > 0),
  unit_cost numeric(28, 10) NOT NULL CHECK (unit_cost >= 0),
  remaining_value numeric(20, 4) NOT NULL CHECK (remaining_value >= 0),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_period_layer_seq_uq UNIQUE (org_id, period_id, item_id, layer_seq),
  CONSTRAINT stock_period_layer_period_fk FOREIGN KEY (org_id, legal_entity_id, period_id) REFERENCES ludy_finance.stock_period (org_id, legal_entity_id, id),
  CONSTRAINT stock_period_layer_item_fk FOREIGN KEY (org_id, legal_entity_id, item_id) REFERENCES ludy_finance.stock_item (org_id, legal_entity_id, id),
  CONSTRAINT stock_period_layer_move_fk FOREIGN KEY (org_id, source_move_id) REFERENCES ludy_finance.stock_move (org_id, id)
);
CREATE INDEX IF NOT EXISTS stock_period_layer_period_idx ON ludy_finance.stock_period_layer (org_id, legal_entity_id, period_id);
CREATE INDEX IF NOT EXISTS stock_period_layer_item_idx ON ludy_finance.stock_period_layer (org_id, legal_entity_id, item_id);
CREATE INDEX IF NOT EXISTS stock_period_layer_entity_idx ON ludy_finance.stock_period_layer (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS stock_period_layer_move_idx ON ludy_finance.stock_period_layer (org_id, source_move_id) WHERE source_move_id IS NOT NULL;
SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_period_layer', true);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_period_layer;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id, period_id ON ludy_finance.stock_period_layer
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill('ludy_finance.stock_period', 'period_id');
ALTER TABLE ludy_finance.stock_period_layer ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_period_layer;
CREATE POLICY le_scope ON ludy_finance.stock_period_layer AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_period_layer_insert ON ludy_finance.stock_period_layer;
CREATE POLICY stock_period_layer_insert ON ludy_finance.stock_period_layer AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_period_layer.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

SELECT ludy_kernel.make_append_only('ludy_finance.stock_period_layer');
