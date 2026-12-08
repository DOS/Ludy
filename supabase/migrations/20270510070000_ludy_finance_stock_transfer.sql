-- SPDX-License-Identifier: AGPL-3.0-only
-- Inter-warehouse stock transfers (issue #7041, Refs #2525, #2499; Build 14c):
-- stock_transfer, append-only stock_transfer_line, and transfer_line_id / transfer_side on stock_move.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Stock transfers (draft -> confirmed | cancelled)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_transfer (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  transfer_no text NOT NULL CHECK (pg_catalog.char_length(transfer_no) BETWEEN 1 AND 60),
  transfer_date date NOT NULL,
  from_warehouse_id uuid NOT NULL,
  to_warehouse_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'cancelled')),
  note text,
  created_by uuid,
  confirmed_by uuid,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_transfer_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT stock_transfer_no_uq UNIQUE (org_id, legal_entity_id, transfer_no),
  CONSTRAINT stock_transfer_diff_wh_ck CHECK (from_warehouse_id <> to_warehouse_id),
  CONSTRAINT stock_transfer_state_ck CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL)),
  CONSTRAINT stock_transfer_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT stock_transfer_from_wh_fk FOREIGN KEY (org_id, legal_entity_id, from_warehouse_id) REFERENCES ludy_finance.stock_warehouse (org_id, legal_entity_id, id),
  CONSTRAINT stock_transfer_to_wh_fk FOREIGN KEY (org_id, legal_entity_id, to_warehouse_id) REFERENCES ludy_finance.stock_warehouse (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS stock_transfer_entity_idx ON ludy_finance.stock_transfer (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS stock_transfer_from_wh_idx ON ludy_finance.stock_transfer (org_id, legal_entity_id, from_warehouse_id);
CREATE INDEX IF NOT EXISTS stock_transfer_to_wh_idx ON ludy_finance.stock_transfer (org_id, legal_entity_id, to_warehouse_id);
CREATE INDEX IF NOT EXISTS stock_transfer_date_idx ON ludy_finance.stock_transfer (org_id, legal_entity_id, transfer_date DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_transfer', true);
GRANT UPDATE (status, confirmed_by, confirmed_at, updated_at) ON ludy_finance.stock_transfer TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_transfer;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.stock_transfer
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.stock_transfer ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_transfer;
CREATE POLICY le_scope ON ludy_finance.stock_transfer AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_transfer_insert ON ludy_finance.stock_transfer;
CREATE POLICY stock_transfer_insert ON ludy_finance.stock_transfer AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_transfer.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

DROP POLICY IF EXISTS stock_transfer_update ON ludy_finance.stock_transfer;
CREATE POLICY stock_transfer_update ON ludy_finance.stock_transfer AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_transfer.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_transfer.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

CREATE OR REPLACE FUNCTION ludy_finance.stock_transfer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by IS NOT NULL THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_STATE' USING ERRCODE = '23514';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM ludy_finance.stock_period p
      WHERE p.org_id = NEW.org_id
        AND p.legal_entity_id = NEW.legal_entity_id
        AND p.period_month >= pg_catalog.date_trunc('month', NEW.transfer_date)::date
    ) THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_CLOSED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'STOCK_TRANSFER_FROZEN' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'draft' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by IS NOT NULL THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_STATE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.confirmed_at IS NOT NULL OR NEW.confirmed_by IS NOT NULL THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_STATE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'confirmed' THEN
    IF EXISTS (
      SELECT 1
      FROM ludy_finance.stock_period p
      WHERE p.org_id = NEW.org_id
        AND p.legal_entity_id = NEW.legal_entity_id
        AND p.period_month >= pg_catalog.date_trunc('month', NEW.transfer_date)::date
    ) THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_CLOSED' USING ERRCODE = '23514';
    END IF;
    IF (SELECT ludy_kernel.ctx_actor_type()) = 'user'
       AND NEW.confirmed_by IS DISTINCT FROM (SELECT ludy_kernel.ctx_user_id()) THEN
      RAISE EXCEPTION 'STOCK_TRANSFER_STATE' USING ERRCODE = '23514';
    END IF;
    NEW.confirmed_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'STOCK_TRANSFER_STATE' USING ERRCODE = '23514';
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_transfer_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_transfer_guard ON ludy_finance.stock_transfer;
CREATE TRIGGER stock_transfer_guard BEFORE INSERT OR UPDATE ON ludy_finance.stock_transfer
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_transfer_guard();

-- ---------------------------------------------------------------------------
-- 2. Stock transfer lines (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.stock_transfer_line (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  transfer_id uuid NOT NULL,
  line_no int NOT NULL CHECK (line_no >= 1),
  item_id uuid NOT NULL,
  quantity ludy_finance.quantity NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, id),
  CONSTRAINT stock_transfer_line_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT stock_transfer_line_no_uq UNIQUE (org_id, transfer_id, line_no),
  CONSTRAINT stock_transfer_line_item_uq UNIQUE (org_id, transfer_id, item_id),
  CONSTRAINT stock_transfer_line_transfer_fk FOREIGN KEY (org_id, legal_entity_id, transfer_id) REFERENCES ludy_finance.stock_transfer (org_id, legal_entity_id, id),
  CONSTRAINT stock_transfer_line_item_fk FOREIGN KEY (org_id, legal_entity_id, item_id) REFERENCES ludy_finance.stock_item (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS stock_transfer_line_transfer_idx ON ludy_finance.stock_transfer_line (org_id, legal_entity_id, transfer_id);
CREATE INDEX IF NOT EXISTS stock_transfer_line_item_idx ON ludy_finance.stock_transfer_line (org_id, legal_entity_id, item_id);
CREATE INDEX IF NOT EXISTS stock_transfer_line_entity_idx ON ludy_finance.stock_transfer_line (legal_entity_id, org_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.stock_transfer_line', true);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.stock_transfer_line;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id, transfer_id ON ludy_finance.stock_transfer_line
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill('ludy_finance.stock_transfer', 'transfer_id');
ALTER TABLE ludy_finance.stock_transfer_line ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.stock_transfer_line;
CREATE POLICY le_scope ON ludy_finance.stock_transfer_line AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS stock_transfer_line_insert ON ludy_finance.stock_transfer_line;
CREATE POLICY stock_transfer_line_insert ON ludy_finance.stock_transfer_line AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = stock_transfer_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

SELECT ludy_kernel.make_append_only('ludy_finance.stock_transfer_line');

CREATE OR REPLACE FUNCTION ludy_finance.stock_transfer_line_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_status text;
BEGIN
  SELECT t.status INTO v_status
  FROM ludy_finance.stock_transfer t
  WHERE t.org_id = NEW.org_id AND t.id = NEW.transfer_id
  FOR SHARE;
  IF FOUND AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'STOCK_TRANSFER_FROZEN' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_transfer_line_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS stock_transfer_line_guard ON ludy_finance.stock_transfer_line;
CREATE TRIGGER stock_transfer_line_guard BEFORE INSERT ON ludy_finance.stock_transfer_line
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.stock_transfer_line_guard();

-- ---------------------------------------------------------------------------
-- 3. Extend stock_move with transfer_line_id, transfer_side, and 'transfer' source_type
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.stock_move ADD COLUMN IF NOT EXISTS transfer_line_id uuid;
ALTER TABLE ludy_finance.stock_move ADD COLUMN IF NOT EXISTS transfer_side text;

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_transfer_side_check;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_transfer_side_check CHECK (transfer_side IS NULL OR transfer_side IN ('out', 'in'));

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_transfer_line_fk;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_transfer_line_fk FOREIGN KEY (org_id, legal_entity_id, transfer_line_id)
  REFERENCES ludy_finance.stock_transfer_line (org_id, legal_entity_id, id);

CREATE INDEX IF NOT EXISTS stock_move_transfer_line_idx
  ON ludy_finance.stock_move (org_id, legal_entity_id, transfer_line_id)
  WHERE transfer_line_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS stock_move_transfer_side_uq
  ON ludy_finance.stock_move (org_id, transfer_line_id, transfer_side)
  WHERE source_type = 'transfer';

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_source_type_check;
ALTER TABLE ludy_finance.stock_move
  ADD CONSTRAINT stock_move_source_type_check CHECK (
    source_type IN ('document_line', 'manual', 'reversal', 'order_line', 'count', 'crm_order_line', 'sale_return', 'transfer')
  );

ALTER TABLE ludy_finance.stock_move DROP CONSTRAINT IF EXISTS stock_move_source_ck;
ALTER TABLE ludy_finance.stock_move ADD CONSTRAINT stock_move_source_ck CHECK (
  CASE source_type
    WHEN 'document_line' THEN NOT is_opening AND document_id IS NOT NULL AND line_no IS NOT NULL AND line_attempt IS NOT NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                              AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                              AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'order_line' THEN NOT is_opening AND order_line_id IS NOT NULL AND order_move IS NOT NULL AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL
                           AND ((order_move = 'ship' AND quantity < 0) OR (order_move = 'return' AND quantity > 0))
                           AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                           AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'count' THEN NOT is_opening AND count_line_id IS NOT NULL AND amount IS NOT NULL AND ((quantity > 0 AND amount > 0) OR (quantity < 0 AND amount < 0))
                      AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                      AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                      AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'crm_order_line' THEN NOT is_opening AND crm_order_id IS NOT NULL AND crm_order_line_no IS NOT NULL AND quantity < 0
                               AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                               AND count_line_id IS NULL AND amount IS NULL AND return_of_move_id IS NULL
                               AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'sale_return' THEN NOT is_opening AND return_of_move_id IS NOT NULL AND quantity > 0
                            AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                            AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL
                            AND transfer_line_id IS NULL AND transfer_side IS NULL
    WHEN 'transfer' THEN NOT is_opening AND transfer_line_id IS NOT NULL AND transfer_side IS NOT NULL AND warehouse_id IS NOT NULL AND amount IS NULL
                         AND ((transfer_side = 'out' AND quantity < 0) OR (transfer_side = 'in' AND quantity > 0))
                         AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                         AND count_line_id IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
    WHEN 'manual' THEN document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
                       AND count_line_id IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
                       AND transfer_line_id IS NULL AND transfer_side IS NULL
                       AND ((is_opening AND quantity > 0 AND amount IS NOT NULL AND amount > 0) OR (NOT is_opening AND amount IS NULL))
    ELSE NOT is_opening AND document_id IS NULL AND line_no IS NULL AND line_attempt IS NULL AND order_line_id IS NULL AND order_move IS NULL AND order_attempt = 1
         AND count_line_id IS NULL AND amount IS NULL AND crm_order_id IS NULL AND crm_order_line_no IS NULL AND return_of_move_id IS NULL
         AND transfer_line_id IS NULL AND transfer_side IS NULL
  END
);
