-- SPDX-License-Identifier: AGPL-3.0-only
-- Sales Order Returns, Exchanges, and Warranty Claims on Order Page and Customer Hub (Issue #12631, Wave H5):
--   1. Adds optional `warranty_months` (integer NULL, 1..120, default NULL) to `ludy_crm.quote_line`
--      and `ludy_crm.sales_order_line`.
--   2. Creates tenant table `ludy_crm.order_return_claim` (strictly order-line-bound via composite FK
--      `(org_id, sales_order_id, line_no)`, single-open-claim-per-line partial unique index,
--      `apply_tenant_rls`, `REVOKE DELETE`, column-level `GRANT UPDATE`, `RESTRICTIVE` human/system
--      INSERT/UPDATE policies, and `BEFORE UPDATE` guard trigger `ludy_crm.order_return_claim_guard()`).
--   3. Creates `ludy_app`-only `SECURITY DEFINER` RPCs:
--      - `ludy_crm.order_return_claim_submit(text, smallint, text, numeric, text, text)`
--      - `ludy_crm.customer_portal_return_claim_submit(text, uuid, smallint, text, numeric, text, text)`
--   4. Restates `ludy_crm.sales_order_link_view(text)` verbatim from `20270607190000_ludy_social_landing_catalog_checkout.sql`
--      adding per-line verified warranty badges (`warrantyMonths`, `deliveredOn`, `warrantyExpiresOn`, `warrantyStatus`)
--      and zero-UUID `returnClaims`.
--   5. Restates `ludy_crm.customer_portal_link_view(text)` verbatim from `20270608020000_ludy_crm_referral_rewards.sql`
--      preserving `#12423`, Wave G2 `servicePacks`, Wave G3 `referral`, and Wave G4 `feedback` while adding
--      per-order `returnClaimTargetRef` (XOR-masked 32-hex, zero UUIDs), `warrantyLines`, and `returnClaims`.
--   6. Registers zero-PII wake event `'engage.order_return_claim_received'` in `ludy_kernel.mcp_wake_event_type`.
--   7. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270608020000_ludy_crm_referral_rewards.sql`,
--      inserting `'ludy_crm.order_return_claim'` ahead of `'ludy_crm.sales_order_delivery'`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Optional warranty_months on quote_line and sales_order_line (default NULL)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.quote_line
  ADD COLUMN IF NOT EXISTS warranty_months integer NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote_line'::regclass
      AND conname = 'quote_line_warranty_months_chk'
  ) THEN
    ALTER TABLE ludy_crm.quote_line
      ADD CONSTRAINT quote_line_warranty_months_chk
      CHECK (warranty_months IS NULL OR (warranty_months BETWEEN 1 AND 120));
  END IF;
END $$;

ALTER TABLE ludy_crm.sales_order_line
  ADD COLUMN IF NOT EXISTS warranty_months integer NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order_line'::regclass
      AND conname = 'sales_order_line_warranty_months_chk'
  ) THEN
    ALTER TABLE ludy_crm.sales_order_line
      ADD CONSTRAINT sales_order_line_warranty_months_chk
      CHECK (warranty_months IS NULL OR (warranty_months BETWEEN 1 AND 120));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Tenant table ludy_crm.order_return_claim
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_crm.order_return_claim (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  sales_order_id uuid NOT NULL,
  line_no smallint NOT NULL CONSTRAINT order_return_claim_line_no_chk CHECK (line_no BETWEEN 1 AND 100),
  party_id uuid NOT NULL,
  stock_item_id uuid NULL,
  claim_type text NOT NULL CONSTRAINT order_return_claim_type_chk CHECK (claim_type IN ('return', 'exchange', 'warranty')),
  status text NOT NULL DEFAULT 'submitted' CONSTRAINT order_return_claim_status_chk CHECK (
    status IN ('submitted', 'reviewing', 'approved_exchange', 'approved_credit', 'approved_refund_pending', 'warranty_repair', 'rejected', 'closed')
  ),
  final_decision text NULL CONSTRAINT order_return_claim_final_decision_chk CHECK (
    final_decision IS NULL OR final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending', 'warranty_repair', 'rejected')
  ),
  quantity numeric(16,4) NOT NULL DEFAULT 1 CONSTRAINT order_return_claim_quantity_chk CHECK (quantity > 0),
  reason text NOT NULL CONSTRAINT order_return_claim_reason_chk CHECK (pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 1 AND 1000),
  evidence_note text NULL CONSTRAINT order_return_claim_evidence_note_chk CHECK (evidence_note IS NULL OR pg_catalog.char_length(evidence_note) <= 500),
  source_channel text NOT NULL DEFAULT 'order_link' CONSTRAINT order_return_claim_source_channel_chk CHECK (
    source_channel IN ('order_link', 'customer_portal', 'internal')
  ),
  warranty_months_snapshot integer NULL CONSTRAINT order_return_claim_warranty_months_chk CHECK (
    warranty_months_snapshot IS NULL OR (warranty_months_snapshot BETWEEN 1 AND 120)
  ),
  delivered_on date NULL,
  warranty_expires_on date NULL,
  warranty_valid_at_claim boolean NULL,
  resolution_note text NULL CONSTRAINT order_return_claim_resolution_note_chk CHECK (
    resolution_note IS NULL OR pg_catalog.char_length(resolution_note) <= 1000
  ),
  decided_by uuid NULL,
  decided_at timestamptz NULL,
  closed_by uuid NULL,
  closed_at timestamptz NULL,
  replacement_order_id uuid NULL,
  tainted boolean NOT NULL DEFAULT true,
  erased_at timestamptz NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT order_return_claim_order_fk FOREIGN KEY (org_id, sales_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE CASCADE,
  CONSTRAINT order_return_claim_line_fk FOREIGN KEY (org_id, sales_order_id, line_no) REFERENCES ludy_crm.sales_order_line (org_id, order_id, line_no) ON DELETE CASCADE,
  CONSTRAINT order_return_claim_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT order_return_claim_replacement_order_fk FOREIGN KEY (org_id, replacement_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE SET NULL (replacement_order_id),
  CONSTRAINT order_return_claim_decided_chk CHECK (decided_by IS NULL OR decided_at IS NOT NULL),
  CONSTRAINT order_return_claim_closed_chk CHECK (closed_by IS NULL OR (status = 'closed' AND closed_at IS NOT NULL)),
  CONSTRAINT order_return_claim_replacement_distinct_chk CHECK (replacement_order_id IS NULL OR replacement_order_id <> sales_order_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS order_return_claim_open_line_uq
  ON ludy_crm.order_return_claim (org_id, sales_order_id, line_no)
  WHERE status IN ('submitted', 'reviewing');

CREATE INDEX IF NOT EXISTS order_return_claim_org_status_idx
  ON ludy_crm.order_return_claim (org_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS order_return_claim_org_order_line_idx
  ON ludy_crm.order_return_claim (org_id, sales_order_id, line_no, created_at DESC);

CREATE INDEX IF NOT EXISTS order_return_claim_org_party_idx
  ON ludy_crm.order_return_claim (org_id, party_id, created_at DESC);

CREATE INDEX IF NOT EXISTS order_return_claim_org_stock_item_idx
  ON ludy_crm.order_return_claim (org_id, stock_item_id, created_at DESC)
  WHERE stock_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS order_return_claim_replacement_order_fk_idx
  ON ludy_crm.order_return_claim (org_id, replacement_order_id)
  WHERE replacement_order_id IS NOT NULL;

-- migration-lint: cross-module #12631 apply standard tenant RLS and agent_write_guard to ludy_crm.order_return_claim
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.order_return_claim');
REVOKE UPDATE, DELETE ON ludy_crm.order_return_claim FROM ludy_tenant;
GRANT UPDATE (
  status,
  final_decision,
  reason,
  evidence_note,
  resolution_note,
  decided_by,
  decided_at,
  closed_by,
  closed_at,
  replacement_order_id,
  erased_at,
  updated_at
) ON ludy_crm.order_return_claim TO ludy_tenant;

DROP POLICY IF EXISTS order_return_claim_insert ON ludy_crm.order_return_claim;
CREATE POLICY order_return_claim_insert ON ludy_crm.order_return_claim AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = order_return_claim.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.party p
        WHERE p.org_id = order_return_claim.org_id
          AND p.id = order_return_claim.party_id
          AND p.erased_at IS NULL
          AND p.duplicate_of IS NULL
      )
      AND order_return_claim.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND order_return_claim.status = 'submitted'
      AND order_return_claim.decided_by IS NULL
      AND order_return_claim.decided_at IS NULL
      AND order_return_claim.closed_by IS NULL
      AND order_return_claim.closed_at IS NULL
      AND order_return_claim.replacement_order_id IS NULL
      AND order_return_claim.erased_at IS NULL
    )
  );

DROP POLICY IF EXISTS order_return_claim_update ON ludy_crm.order_return_claim;
CREATE POLICY order_return_claim_update ON ludy_crm.order_return_claim AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = order_return_claim.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = order_return_claim.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

CREATE OR REPLACE FUNCTION ludy_crm.order_return_claim_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user_id uuid;
  v_role text;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL
     OR ludy_kernel.ctx_actor_type() = 'system'
     OR NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.sales_order_id IS DISTINCT FROM OLD.sales_order_id
     OR NEW.line_no IS DISTINCT FROM OLD.line_no
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.stock_item_id IS DISTINCT FROM OLD.stock_item_id
     OR NEW.claim_type IS DISTINCT FROM OLD.claim_type
     OR NEW.quantity IS DISTINCT FROM OLD.quantity
     OR NEW.source_channel IS DISTINCT FROM OLD.source_channel
     OR NEW.warranty_months_snapshot IS DISTINCT FROM OLD.warranty_months_snapshot
     OR NEW.delivered_on IS DISTINCT FROM OLD.delivered_on
     OR NEW.warranty_expires_on IS DISTINCT FROM OLD.warranty_expires_on
     OR NEW.warranty_valid_at_claim IS DISTINCT FROM OLD.warranty_valid_at_claim
     OR NEW.tainted IS DISTINCT FROM OLD.tainted
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ORDER_RETURN_CLAIM_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'claim identity and submitted facts cannot be altered';
  END IF;

  v_user_id := ludy_kernel.ctx_user_id();
  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = NEW.org_id AND m.user_id = v_user_id
  LIMIT 1;

  IF pg_catalog.current_setting('ludy.pdpl_erase', true) = NEW.org_id::text AND v_role IN ('owner', 'admin') THEN
    IF OLD.erased_at IS NOT NULL AND NEW.erased_at IS NULL THEN
      RAISE EXCEPTION 'ORDER_RETURN_CLAIM_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'PDPL erase cannot clear erased_at';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.evidence_note IS DISTINCT FROM OLD.evidence_note
     OR NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    RAISE EXCEPTION 'ORDER_RETURN_CLAIM_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'customer claim reason and evidence are immutable outside PDPL erasure';
  END IF;

  IF OLD.replacement_order_id IS NOT NULL AND NEW.replacement_order_id IS DISTINCT FROM OLD.replacement_order_id THEN
    IF EXISTS (
      SELECT 1 FROM ludy_crm.sales_order ro
      WHERE ro.org_id = OLD.org_id
        AND ro.id = OLD.replacement_order_id
        AND ro.status <> 'cancelled'
    ) THEN
      RAISE EXCEPTION 'ORDER_RETURN_CLAIM_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'replacement_order_id cannot be overwritten while linked order is active';
    END IF;
  END IF;

  IF OLD.replacement_order_id IS NOT NULL
     AND NEW.status IS DISTINCT FROM OLD.status
     AND NEW.status NOT IN ('approved_exchange', 'warranty_repair', 'closed') THEN
    IF EXISTS (
      SELECT 1 FROM ludy_crm.sales_order ro
      WHERE ro.org_id = OLD.org_id
        AND ro.id = OLD.replacement_order_id
        AND ro.status <> 'cancelled'
    ) THEN
      RAISE EXCEPTION 'ORDER_RETURN_CLAIM_REPLACEMENT_ACTIVE'
        USING ERRCODE = '42501', DETAIL = 'cannot change claim decision while a non-cancelled replacement order is linked';
    END IF;
  END IF;

  IF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
    IF NEW.decided_by IS DISTINCT FROM v_user_id OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'ORDER_RETURN_CLAIM_INVALID_ACTOR'
        USING ERRCODE = '42501', DETAIL = 'decided_by must match the acting user';
    END IF;
  END IF;

  IF NEW.closed_by IS DISTINCT FROM OLD.closed_by OR NEW.closed_at IS DISTINCT FROM OLD.closed_at THEN
    IF NEW.status <> 'closed' OR NEW.closed_by IS DISTINCT FROM v_user_id OR NEW.closed_at IS NULL THEN
      RAISE EXCEPTION 'ORDER_RETURN_CLAIM_INVALID_ACTOR'
        USING ERRCODE = '42501', DETAIL = 'closing a claim must record the acting user and timestamp';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.order_return_claim_guard() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.order_return_claim_guard() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS order_return_claim_guard ON ludy_crm.order_return_claim;
CREATE TRIGGER order_return_claim_guard BEFORE UPDATE ON ludy_crm.order_return_claim
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.order_return_claim_guard();
ALTER TABLE ludy_crm.order_return_claim ENABLE ALWAYS TRIGGER order_return_claim_guard;

-- Allow human editors to create a pending_confirmation replacement sales order draft (total >= 0,
-- quote_id IS NULL) strictly when an approved exchange or warranty_repair claim awaits a replacement
-- order for that party; confirmed orders retain all existing checks unchanged.
DROP POLICY IF EXISTS sales_order_insert ON ludy_crm.sales_order;
CREATE POLICY sales_order_insert ON ludy_crm.sales_order AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND sales_order.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND sales_order.cancelled_at IS NULL AND sales_order.cancel_reason IS NULL
      AND sales_order.payment_status = 'unpaid'
      AND (sales_order.payment_code IS NULL OR (sales_order.currency = 'VND' AND sales_order.payment_code ~ '^LDYDH[A-Z0-9]{8}$'))
      AND sales_order.payment_proposed_at IS NULL AND sales_order.payment_proposed_source IS NULL AND sales_order.payment_proposed_ref_id IS NULL AND sales_order.payment_proposed_amount IS NULL
      AND sales_order.payment_dismissed_source IS NULL AND sales_order.payment_dismissed_ref_id IS NULL
      AND sales_order.payment_paid_at IS NULL AND sales_order.payment_paid_by IS NULL AND sales_order.payment_paid_source IS NULL AND sales_order.payment_paid_ref_id IS NULL AND sales_order.payment_paid_amount IS NULL
      AND (
        (sales_order.status = 'confirmed'
          AND (
            (sales_order.quote_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM ludy_crm.quote q WHERE q.org_id = sales_order.org_id AND q.id = sales_order.quote_id AND q.status = 'sent'
                AND q.deal_id = sales_order.deal_id AND q.party_id = sales_order.party_id AND q.issuer_entity_id = sales_order.issuer_entity_id
                AND q.currency = sales_order.currency))
            OR (sales_order.quote_id IS NULL
              AND sales_order.total > 0
              AND EXISTS (SELECT 1 FROM ludy_kernel.party p WHERE p.org_id = sales_order.org_id AND p.id = sales_order.party_id)
              AND EXISTS (SELECT 1 FROM ludy_kernel.legal_entity e WHERE e.org_id = sales_order.org_id AND e.id = sales_order.issuer_entity_id)
              AND (sales_order.deal_id IS NULL
                OR EXISTS (SELECT 1 FROM ludy_crm.deal d WHERE d.org_id = sales_order.org_id AND d.id = sales_order.deal_id AND d.party_id = sales_order.party_id))
              AND (sales_order.conversation_id IS NULL
                OR EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = sales_order.org_id AND c.id = sales_order.conversation_id)))
          ))
        OR (sales_order.status = 'pending_confirmation'
          AND sales_order.quote_id IS NULL
          AND sales_order.subtotal = 0
          AND sales_order.vat_amount = 0
          AND sales_order.total = 0
          AND sales_order.payment_code IS NULL
          AND sales_order.conversation_id IS NULL
          AND EXISTS (SELECT 1 FROM ludy_kernel.party p WHERE p.org_id = sales_order.org_id AND p.id = sales_order.party_id AND p.erased_at IS NULL)
          AND EXISTS (SELECT 1 FROM ludy_kernel.legal_entity e WHERE e.org_id = sales_order.org_id AND e.id = sales_order.issuer_entity_id)
          AND (sales_order.deal_id IS NULL
            OR EXISTS (SELECT 1 FROM ludy_crm.deal d WHERE d.org_id = sales_order.org_id AND d.id = sales_order.deal_id AND d.party_id = sales_order.party_id))
          AND EXISTS (
            SELECT 1 FROM ludy_crm.order_return_claim rc
            WHERE rc.org_id = sales_order.org_id
              AND rc.party_id = sales_order.party_id
              AND rc.status IN ('approved_exchange', 'warranty_repair')
              AND rc.replacement_order_id IS NULL
              AND rc.erased_at IS NULL
          ))
      )));

DROP POLICY IF EXISTS sales_order_line_insert ON ludy_crm.sales_order_line;
CREATE POLICY sales_order_line_insert ON ludy_crm.sales_order_line AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = sales_order_line.org_id AND o.id = sales_order_line.order_id AND o.status IN ('pending_confirmation', 'confirmed')
        AND o.created_at = pg_catalog.now())));

-- ---------------------------------------------------------------------------
-- 3. Public self-service claim submission definers (ludy_app only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.order_return_claim_submit(
  p_token text,
  p_line_no smallint,
  p_claim_type text,
  p_quantity numeric,
  p_reason text,
  p_evidence_note text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.sales_order_link;
  v_order ludy_crm.sales_order;
  v_canonical_id uuid;
  v_next_id uuid;
  v_hops integer := 0;
  v_line ludy_crm.sales_order_line;
  v_delivered_qty numeric := 0;
  v_delivered_on date := NULL;
  v_today_vn date;
  v_expires_on date := NULL;
  v_warranty_valid boolean := NULL;
  v_existing ludy_crm.order_return_claim;
  v_claim_id uuid;
  v_reason text;
  v_evidence text;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  IF p_line_no IS NULL OR p_line_no < 1 OR p_line_no > 100 THEN
    RAISE EXCEPTION 'INVALID_LINE_NO' USING ERRCODE = '22023';
  END IF;
  IF p_claim_type IS NULL OR p_claim_type NOT IN ('return', 'exchange', 'warranty') THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TYPE' USING ERRCODE = '22023';
  END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), '');
  IF v_reason IS NULL OR pg_catalog.char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION 'INVALID_REASON' USING ERRCODE = '22023';
  END IF;

  v_evidence := NULLIF(pg_catalog.btrim(COALESCE(p_evidence_note, '')), '');
  IF v_evidence IS NOT NULL THEN
    IF pg_catalog.char_length(v_evidence) > 500
       OR v_evidence ~* '(https?://|www\.|<[^>]+>)' THEN
      RAISE EXCEPTION 'INVALID_EVIDENCE_NOTE' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.sales_order_link l
  JOIN ludy_kernel.tenant t
    ON t.org_id = l.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  -- Lock order first, then link (consistent lock order).
  SELECT o.* INTO v_order
  FROM ludy_crm.sales_order o
  WHERE o.org_id = v_link.org_id AND o.id = v_link.order_id
  FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status <> 'confirmed' THEN
    RETURN NULL;
  END IF;

  v_canonical_id := v_order.party_id;
  LOOP
    SELECT p.duplicate_of INTO v_next_id
    FROM ludy_kernel.party p
    WHERE p.org_id = v_order.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    EXIT WHEN v_next_id IS NULL;
    v_canonical_id := v_next_id;
    v_hops := v_hops + 1;
    IF v_hops >= 10 THEN
      RETURN NULL;
    END IF;
  END LOOP;

  SELECT l.* INTO v_link
  FROM ludy_crm.sales_order_link l
  WHERE l.org_id = v_order.org_id AND l.id = v_link.id
  FOR SHARE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  SELECT sl.* INTO v_line
  FROM ludy_crm.sales_order_line sl
  WHERE sl.org_id = v_order.org_id
    AND sl.order_id = v_order.id
    AND sl.line_no = p_line_no
    AND sl.kind = 'item';
  IF v_line.id IS NULL THEN
    RAISE EXCEPTION 'ORDER_LINE_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(pg_catalog.sum(d.quantity), 0), pg_catalog.max(d.delivered_on)
  INTO v_delivered_qty, v_delivered_on
  FROM ludy_crm.sales_order_delivery d
  WHERE d.org_id = v_order.org_id
    AND d.order_id = v_order.id
    AND d.line_no = v_line.line_no
    AND d.kind = 'delivery'
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_delivery r
      WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
    );

  IF v_delivered_qty <= 0 OR v_delivered_on IS NULL THEN
    RAISE EXCEPTION 'ORDER_LINE_NOT_DELIVERED' USING ERRCODE = 'P0001';
  END IF;
  IF p_claim_type IN ('return', 'exchange') THEN
    SELECT v_delivered_qty - COALESCE(pg_catalog.sum(c.quantity), 0)
    INTO v_delivered_qty
    FROM ludy_crm.order_return_claim c
    WHERE c.org_id = v_order.org_id
      AND c.sales_order_id = v_order.id
      AND c.line_no = v_line.line_no
      AND c.erased_at IS NULL
      AND (
        c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending')
        OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
        OR (
          c.replacement_order_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order ro
            WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
          )
        )
      );
  END IF;
  IF p_quantity > v_delivered_qty THEN
    RAISE EXCEPTION 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' USING ERRCODE = '22023';
  END IF;
  IF p_claim_type = 'warranty' AND v_line.warranty_months IS NULL THEN
    RAISE EXCEPTION 'WARRANTY_NOT_CONFIGURED' USING ERRCODE = '22023';
  END IF;

  v_today_vn := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  IF v_line.warranty_months IS NOT NULL THEN
    v_expires_on := (v_delivered_on + pg_catalog.make_interval(months => v_line.warranty_months))::date;
    v_warranty_valid := (v_today_vn <= v_expires_on);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('crm.order_return_claim:' || v_order.org_id::text || ':' || v_order.id::text || ':' || v_line.line_no::text, 0)
  );

  SELECT c.* INTO v_existing
  FROM ludy_crm.order_return_claim c
  WHERE c.org_id = v_order.org_id
    AND c.sales_order_id = v_order.id
    AND c.line_no = v_line.line_no
    AND c.status IN ('submitted', 'reviewing')
  LIMIT 1
  FOR UPDATE;

  IF v_existing.id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'already_open',
      'claimType', v_existing.claim_type,
      'claimStatus', v_existing.status,
      'lineNo', v_existing.line_no,
      'quantity', pg_catalog.trim_scale(v_existing.quantity)::text,
      'submittedAt', pg_catalog.to_char(v_existing.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'warrantyMonths', v_existing.warranty_months_snapshot,
      'warrantyExpiresOn', CASE WHEN v_existing.warranty_expires_on IS NOT NULL THEN v_existing.warranty_expires_on::text ELSE NULL END,
      'warrantyValidAtClaim', v_existing.warranty_valid_at_claim
    );
  END IF;

  INSERT INTO ludy_crm.order_return_claim (
    org_id,
    sales_order_id,
    line_no,
    party_id,
    stock_item_id,
    claim_type,
    status,
    quantity,
    reason,
    evidence_note,
    source_channel,
    warranty_months_snapshot,
    delivered_on,
    warranty_expires_on,
    warranty_valid_at_claim,
    tainted,
    created_by,
    created_at,
    updated_at
  ) VALUES (
    v_order.org_id,
    v_order.id,
    v_line.line_no,
    v_canonical_id,
    v_line.stock_item_id,
    p_claim_type,
    'submitted',
    p_quantity,
    v_reason,
    v_evidence,
    'order_link',
    v_line.warranty_months,
    v_delivered_on,
    v_expires_on,
    v_warranty_valid,
    true,
    NULL,
    v_now,
    v_now
  )
  RETURNING id INTO v_claim_id;

  -- migration-lint: cross-module #12631 record zero-PII audit_event on public order return/warranty claim submit
  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_order.org_id,
    v_now,
    'system',
    NULL,
    'crm.order_return_claim.public_submit',
    ludy_kernel.uuid_v7(),
    'ok',
    'crm.order_return_claim',
    v_claim_id,
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_claim_id::text || ':' || v_line.line_no::text || ':' || p_claim_type || ':' || pg_catalog.trim_scale(p_quantity)::text,
          'UTF8'
        )
      ),
      'hex'
    ),
    pg_catalog.jsonb_build_object(
      'sourceChannel', 'order_link',
      'lineNo', v_line.line_no,
      'claimType', p_claim_type,
      'warrantyValidAtClaim', v_warranty_valid
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'submitted',
    'claimType', p_claim_type,
    'claimStatus', 'submitted',
    'lineNo', v_line.line_no,
    'quantity', pg_catalog.trim_scale(p_quantity)::text,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'warrantyMonths', v_line.warranty_months,
    'warrantyExpiresOn', CASE WHEN v_expires_on IS NOT NULL THEN v_expires_on::text ELSE NULL END,
    'warrantyValidAtClaim', v_warranty_valid
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.order_return_claim_submit(text, smallint, text, numeric, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.order_return_claim_submit(text, smallint, text, numeric, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.order_return_claim_submit(text, smallint, text, numeric, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.customer_portal_return_claim_submit(
  p_token text,
  p_sales_order_id uuid,
  p_line_no smallint,
  p_claim_type text,
  p_quantity numeric,
  p_reason text,
  p_evidence_note text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.customer_portal_link;
  v_canonical_id uuid;
  v_party_ids uuid[];
  v_order ludy_crm.sales_order;
  v_line ludy_crm.sales_order_line;
  v_delivered_qty numeric := 0;
  v_delivered_on date := NULL;
  v_today_vn date;
  v_expires_on date := NULL;
  v_warranty_valid boolean := NULL;
  v_existing ludy_crm.order_return_claim;
  v_claim_id uuid;
  v_reason text;
  v_evidence text;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  IF p_sales_order_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF p_line_no IS NULL OR p_line_no < 1 OR p_line_no > 100 THEN
    RAISE EXCEPTION 'INVALID_LINE_NO' USING ERRCODE = '22023';
  END IF;
  IF p_claim_type IS NULL OR p_claim_type NOT IN ('return', 'exchange', 'warranty') THEN
    RAISE EXCEPTION 'INVALID_CLAIM_TYPE' USING ERRCODE = '22023';
  END IF;
  IF p_quantity IS NULL OR p_quantity <= 0 THEN
    RAISE EXCEPTION 'INVALID_QUANTITY' USING ERRCODE = '22023';
  END IF;

  v_reason := NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), '');
  IF v_reason IS NULL OR pg_catalog.char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION 'INVALID_REASON' USING ERRCODE = '22023';
  END IF;

  v_evidence := NULLIF(pg_catalog.btrim(COALESCE(p_evidence_note, '')), '');
  IF v_evidence IS NOT NULL THEN
    IF pg_catalog.char_length(v_evidence) > 500
       OR v_evidence ~* '(https?://|www\.|<[^>]+>)' THEN
      RAISE EXCEPTION 'INVALID_EVIDENCE_NOTE' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  JOIN ludy_kernel.tenant t
    ON t.org_id = l.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_link.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock canonical party, then portal link, then sales order (consistent lock order).
  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.org_id = v_link.org_id AND l.id = v_link.id
  FOR SHARE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE cluster(id, depth) AS (
    SELECT p.id, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
    UNION
    SELECT p.id, c.depth + 1
    FROM cluster c
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.duplicate_of = c.id
    WHERE c.depth < 10 AND p.erased_at IS NULL
  )
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT id), ARRAY[v_canonical_id]::uuid[])
  INTO v_party_ids
  FROM cluster;

  SELECT o.* INTO v_order
  FROM ludy_crm.sales_order o
  WHERE o.org_id = v_link.org_id
    AND o.id = p_sales_order_id
    AND o.party_id = ANY(v_party_ids)
    AND o.status = 'confirmed'
  FOR UPDATE;
  IF v_order.id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT sl.* INTO v_line
  FROM ludy_crm.sales_order_line sl
  WHERE sl.org_id = v_order.org_id
    AND sl.order_id = v_order.id
    AND sl.line_no = p_line_no
    AND sl.kind = 'item';
  IF v_line.id IS NULL THEN
    RAISE EXCEPTION 'ORDER_LINE_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(pg_catalog.sum(d.quantity), 0), pg_catalog.max(d.delivered_on)
  INTO v_delivered_qty, v_delivered_on
  FROM ludy_crm.sales_order_delivery d
  WHERE d.org_id = v_order.org_id
    AND d.order_id = v_order.id
    AND d.line_no = v_line.line_no
    AND d.kind = 'delivery'
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_delivery r
      WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
    );

  IF v_delivered_qty <= 0 OR v_delivered_on IS NULL THEN
    RAISE EXCEPTION 'ORDER_LINE_NOT_DELIVERED' USING ERRCODE = 'P0001';
  END IF;
  IF p_claim_type IN ('return', 'exchange') THEN
    SELECT v_delivered_qty - COALESCE(pg_catalog.sum(c.quantity), 0)
    INTO v_delivered_qty
    FROM ludy_crm.order_return_claim c
    WHERE c.org_id = v_order.org_id
      AND c.sales_order_id = v_order.id
      AND c.line_no = v_line.line_no
      AND c.erased_at IS NULL
      AND (
        c.status IN ('approved_exchange', 'approved_credit', 'approved_refund_pending')
        OR (c.status = 'closed' AND c.final_decision IN ('approved_exchange', 'approved_credit', 'approved_refund_pending'))
        OR (
          c.replacement_order_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order ro
            WHERE ro.org_id = c.org_id AND ro.id = c.replacement_order_id AND ro.status <> 'cancelled'
          )
        )
      );
  END IF;
  IF p_quantity > v_delivered_qty THEN
    RAISE EXCEPTION 'CLAIM_QUANTITY_EXCEEDS_DELIVERED' USING ERRCODE = '22023';
  END IF;
  IF p_claim_type = 'warranty' AND v_line.warranty_months IS NULL THEN
    RAISE EXCEPTION 'WARRANTY_NOT_CONFIGURED' USING ERRCODE = '22023';
  END IF;

  v_today_vn := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  IF v_line.warranty_months IS NOT NULL THEN
    v_expires_on := (v_delivered_on + pg_catalog.make_interval(months => v_line.warranty_months))::date;
    v_warranty_valid := (v_today_vn <= v_expires_on);
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('crm.order_return_claim:' || v_order.org_id::text || ':' || v_order.id::text || ':' || v_line.line_no::text, 0)
  );

  SELECT c.* INTO v_existing
  FROM ludy_crm.order_return_claim c
  WHERE c.org_id = v_order.org_id
    AND c.sales_order_id = v_order.id
    AND c.line_no = v_line.line_no
    AND c.status IN ('submitted', 'reviewing')
  LIMIT 1
  FOR UPDATE;

  IF v_existing.id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'already_open',
      'claimType', v_existing.claim_type,
      'claimStatus', v_existing.status,
      'lineNo', v_existing.line_no,
      'quantity', pg_catalog.trim_scale(v_existing.quantity)::text,
      'submittedAt', pg_catalog.to_char(v_existing.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'warrantyMonths', v_existing.warranty_months_snapshot,
      'warrantyExpiresOn', CASE WHEN v_existing.warranty_expires_on IS NOT NULL THEN v_existing.warranty_expires_on::text ELSE NULL END,
      'warrantyValidAtClaim', v_existing.warranty_valid_at_claim
    );
  END IF;

  INSERT INTO ludy_crm.order_return_claim (
    org_id,
    sales_order_id,
    line_no,
    party_id,
    stock_item_id,
    claim_type,
    status,
    quantity,
    reason,
    evidence_note,
    source_channel,
    warranty_months_snapshot,
    delivered_on,
    warranty_expires_on,
    warranty_valid_at_claim,
    tainted,
    created_by,
    created_at,
    updated_at
  ) VALUES (
    v_order.org_id,
    v_order.id,
    v_line.line_no,
    v_canonical_id,
    v_line.stock_item_id,
    p_claim_type,
    'submitted',
    p_quantity,
    v_reason,
    v_evidence,
    'customer_portal',
    v_line.warranty_months,
    v_delivered_on,
    v_expires_on,
    v_warranty_valid,
    true,
    NULL,
    v_now,
    v_now
  )
  RETURNING id INTO v_claim_id;

  -- migration-lint: cross-module #12631 record zero-PII audit_event on customer portal return/warranty claim submit
  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_order.org_id,
    v_now,
    'system',
    NULL,
    'crm.order_return_claim.portal_submit',
    ludy_kernel.uuid_v7(),
    'ok',
    'crm.order_return_claim',
    v_claim_id,
    pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_claim_id::text || ':' || v_line.line_no::text || ':' || p_claim_type || ':' || pg_catalog.trim_scale(p_quantity)::text,
          'UTF8'
        )
      ),
      'hex'
    ),
    pg_catalog.jsonb_build_object(
      'sourceChannel', 'customer_portal',
      'lineNo', v_line.line_no,
      'claimType', p_claim_type,
      'warrantyValidAtClaim', v_warranty_valid
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'submitted',
    'claimType', p_claim_type,
    'claimStatus', 'submitted',
    'lineNo', v_line.line_no,
    'quantity', pg_catalog.trim_scale(p_quantity)::text,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'warrantyMonths', v_line.warranty_months,
    'warrantyExpiresOn', CASE WHEN v_expires_on IS NOT NULL THEN v_expires_on::text ELSE NULL END,
    'warrantyValidAtClaim', v_warranty_valid
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.customer_portal_return_claim_submit(text, uuid, smallint, text, numeric, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.customer_portal_return_claim_submit(text, uuid, smallint, text, numeric, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.customer_portal_return_claim_submit(text, uuid, smallint, text, numeric, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_crm.sales_order_link_view(text) verbatim from
--    20270607190000_ludy_social_landing_catalog_checkout.sql adding verified
--    digital warranty badges per line and zero-UUID returnClaims.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12631 restate ludy_crm.sales_order_link_view with warranty badge fields and zero-UUID returnClaims
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.sales_order_link;
  v_order ludy_crm.sales_order;
  v_tenant ludy_kernel.tenant;
  v_finance_on boolean := false;
  v_quote_payment_status text := 'unpaid';
  v_quote_payment_code text := NULL;
  v_effective_payment_status text := 'unpaid';
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_has_partial_collection boolean := false;
  v_total_lines integer := 0;
  v_delivered_lines integer := 0;
  v_any_delivered boolean := false;
  v_fulfillment_status text := 'pending';
  v_shipments jsonb := '[]'::jsonb;
  v_return_claims jsonb := '[]'::jsonb;
  v_today_vn date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.sales_order_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock order first, then link (consistent lock order to prevent deadlocks).
  SELECT o.* INTO v_order FROM ludy_crm.sales_order o
  WHERE o.org_id = v_link.org_id AND o.id = v_link.order_id FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status NOT IN ('pending_confirmation', 'confirmed', 'cancelled') THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.party p
    WHERE p.org_id = v_order.org_id AND p.id = v_order.party_id AND p.erased_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  -- Re-verify link is still active after locking the order so a concurrent revocation is never bypassed.
  SELECT l.* INTO v_link FROM ludy_crm.sales_order_link l
  WHERE l.org_id = v_order.org_id AND l.id = v_link.id FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_crm.sales_order_link
  SET views = views + 1, first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now())
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  IF v_order.quote_id IS NOT NULL THEN
    SELECT COALESCE(q.payment_status, 'unpaid'), q.payment_code
    INTO v_quote_payment_status, v_quote_payment_code
    FROM ludy_crm.quote q
    WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id;
    v_quote_payment_status := COALESCE(v_quote_payment_status, 'unpaid');
  END IF;

  v_effective_payment_status := CASE
    WHEN v_order.payment_status = 'unpaid' AND v_quote_payment_status <> 'unpaid' THEN 'proposed'
    ELSE v_order.payment_status
  END;

  v_finance_on := ludy_kernel.org_app_on(v_order.org_id, 'finance');

  -- Money already collected blocks a second transfer whether or not Finance is on now (#12423).
  IF v_order.status IN ('pending_confirmation', 'confirmed') THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_finance.payment_collection_intent i
      WHERE i.org_id = v_order.org_id
        AND (v_order.issuer_entity_id IS NULL OR i.legal_entity_id = v_order.issuer_entity_id)
        AND i.provider = 'tingee'
        AND (
          (i.reference_kind = 'sales_order' AND (i.reference_id = v_order.id::text OR (v_order.payment_code IS NOT NULL AND i.reference_id = v_order.payment_code)))
          OR (v_order.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = v_order.quote_id::text OR (v_quote_payment_code IS NOT NULL AND i.reference_id = v_quote_payment_code)))
        )
        AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
    ) INTO v_has_partial_collection;
  END IF;

  IF v_order.status IN ('pending_confirmation', 'confirmed') AND v_finance_on THEN
    SELECT pg_catalog.jsonb_build_object(
      'provider', i.provider,
      'status', i.status,
      'amount', pg_catalog.trim_scale(i.amount)::text,
      'currency', i.currency,
      'paymentUrl', CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
      'qrData', i.qr_data,
      'virtualAccountNumber', i.virtual_account_number,
      'bankCode', i.bank_code,
      'expiresAt', CASE WHEN i.expires_at IS NOT NULL
        THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN i.paid_at IS NOT NULL
        THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END
    )
    INTO v_payment_collection
    FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = v_order.org_id
      AND (v_order.issuer_entity_id IS NULL OR i.legal_entity_id = v_order.issuer_entity_id)
      AND i.provider = 'tingee'
      AND (
        (i.reference_kind = 'sales_order' AND (i.reference_id = v_order.id::text OR (v_order.payment_code IS NOT NULL AND i.reference_id = v_order.payment_code)))
        OR (v_order.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = v_order.quote_id::text OR (v_quote_payment_code IS NOT NULL AND i.reference_id = v_quote_payment_code)))
      )
      AND i.amount = v_order.total
      AND i.currency = v_order.currency
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND v_effective_payment_status = 'unpaid'
          AND NOT v_has_partial_collection
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, (i.reference_kind = 'sales_order') DESC, i.created_at DESC
    LIMIT 1;

    IF v_order.currency = 'VND' AND v_order.payment_code IS NOT NULL THEN
      IF v_effective_payment_status = 'paid' THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_order.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_order.payment_paid_amount, v_order.total))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_order.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_order.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_effective_payment_status = 'unpaid'
        AND NOT v_has_partial_collection
        AND v_order.issuer_entity_id IS NOT NULL THEN
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
        INTO v_vietqr_candidates
        FROM (
          SELECT b.bank_code, b.account_number
          FROM ludy_finance.bank_account_number b
          WHERE b.org_id = v_order.org_id
            AND b.legal_entity_id = v_order.issuer_entity_id
            AND b.bank_code IS NOT NULL
            AND pg_catalog.left(b.bank_account, 4) <> '1122'
          ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
          LIMIT 10
        ) c;
        IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', v_order.payment_code,
            'amount', pg_catalog.trim_scale(v_order.total)::text,
            'currency', 'VND',
            'candidates', v_vietqr_candidates,
            'paidAt', NULL
          );
        END IF;
      END IF;
    END IF;
  END IF;

  -- Zero-PII line-level delivery progress.
  SELECT
    pg_catalog.count(*)::int,
    pg_catalog.count(*) FILTER (WHERE COALESCE(d.delivered_qty, 0) >= COALESCE(l.quantity, 0) AND l.quantity IS NOT NULL)::int,
    COALESCE(pg_catalog.bool_or(COALESCE(d.delivered_qty, 0) > 0), false)
  INTO v_total_lines, v_delivered_lines, v_any_delivered
  FROM ludy_crm.sales_order_line l
  LEFT JOIN (
    SELECT d1.line_no, pg_catalog.sum(d1.quantity) AS delivered_qty
    FROM ludy_crm.sales_order_delivery d1
    WHERE d1.org_id = v_order.org_id
      AND d1.order_id = v_order.id
      AND d1.kind = 'delivery'
      AND NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order_delivery r
        WHERE r.org_id = d1.org_id AND r.reverses_id = d1.id AND r.kind = 'reversal'
      )
    GROUP BY d1.line_no
  ) d ON d.line_no = l.line_no
  WHERE l.org_id = v_order.org_id AND l.order_id = v_order.id AND l.kind = 'item';

  IF v_total_lines > 0 AND v_delivered_lines >= v_total_lines THEN
    v_fulfillment_status := 'delivered';
  ELSIF v_any_delivered THEN
    v_fulfillment_status := 'partial';
  ELSE
    v_fulfillment_status := 'pending';
  END IF;

  -- Zero-PII shipment tracking summary (never recipient name, phone, address, district/ward, or internal IDs).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'carrier', s.carrier,
        'status', s.status,
        'trackingCode', s.tracking_code,
        'expectedDeliveryAt', CASE WHEN s.expected_delivery_at IS NOT NULL
          THEN pg_catalog.to_char(s.expected_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'statusAt', CASE WHEN s.status_at IS NOT NULL
          THEN pg_catalog.to_char(s.status_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END
      ) ORDER BY s.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_shipments
  FROM (
    SELECT sh.carrier, sh.status, sh.tracking_code, sh.expected_delivery_at, sh.status_at, sh.created_at
    FROM ludy_crm.sales_order_shipment sh
    WHERE sh.org_id = v_order.org_id
      AND sh.order_id = v_order.id
      AND sh.status NOT IN ('quoting', 'quoted')
      AND NOT (sh.status IN ('failed', 'cancelled') AND sh.tracking_code IS NULL)
    ORDER BY sh.created_at DESC
    LIMIT 5
  ) s;

  -- Zero-UUID, zero-internal-note order return/exchange/warranty claims (LIMIT 20).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'lineNo', rc.line_no,
        'claimType', rc.claim_type,
        'status', rc.status,
        'quantity', pg_catalog.trim_scale(rc.quantity)::text,
        'submittedAt', pg_catalog.to_char(rc.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'decidedAt', CASE WHEN rc.decided_at IS NOT NULL
          THEN pg_catalog.to_char(rc.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'closedAt', CASE WHEN rc.closed_at IS NOT NULL
          THEN pg_catalog.to_char(rc.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'warrantyMonths', rc.warranty_months_snapshot,
        'warrantyExpiresOn', CASE WHEN rc.warranty_expires_on IS NOT NULL THEN rc.warranty_expires_on::text ELSE NULL END,
        'warrantyValidAtClaim', rc.warranty_valid_at_claim
      ) ORDER BY rc.created_at DESC, rc.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_return_claims
  FROM (
    SELECT c.id, c.line_no, c.claim_type, c.status, c.quantity, c.created_at, c.decided_at, c.closed_at,
           c.warranty_months_snapshot, c.warranty_expires_on, c.warranty_valid_at_claim
    FROM ludy_crm.order_return_claim c
    WHERE c.org_id = v_order.org_id
      AND c.sales_order_id = v_order.id
      AND c.erased_at IS NULL
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 20
  ) rc;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'number', v_order.number,
      'orderDate', v_order.order_date::text,
      'status', v_order.status,
      'confirmedAt', pg_catalog.to_char(v_order.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'cancelledAt', CASE WHEN v_order.cancelled_at IS NOT NULL
        THEN pg_catalog.to_char(v_order.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'currency', v_order.currency,
      'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
      'subtotal', pg_catalog.trim_scale(v_order.subtotal)::text,
      'vatAmount', pg_catalog.trim_scale(v_order.vat_amount)::text,
      'promoCode', v_order.promo_code,
      'promoDiscountAmount', pg_catalog.trim_scale(v_order.promo_discount_amount)::text,
      'total', pg_catalog.trim_scale(v_order.total)::text,
      'paymentCode', CASE WHEN v_order.currency = 'VND' THEN v_order.payment_code ELSE NULL END,
      'paymentStatus', v_effective_payment_status,
      'paymentPaidAt', CASE WHEN v_order.payment_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_order.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'seller', (
        SELECT pg_catalog.jsonb_build_object(
          'name', COALESCE(e.name, v_tenant.name),
          'taxCode', e.tax_code,
          'address', v_tenant.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', CASE
            WHEN v_order.status IN ('pending_confirmation', 'confirmed') AND v_order.total > 0 AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection
            THEN s.bank_note
            ELSE NULL
          END
        )
        FROM (SELECT 1) AS _one
        LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = v_order.org_id AND e.id = v_order.issuer_entity_id
        LEFT JOIN ludy_crm.quote_setting s ON s.org_id = v_order.org_id
      ),
      'hasLogo', EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = v_order.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
          AND f.id = COALESCE(
            (SELECT q.seller_logo_file_id FROM ludy_crm.quote q WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id AND q.seller_logo_frozen),
            (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_order.org_id)
          )
      ),
      'lines', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'lineNo', lx.line_no,
          'kind', lx.kind,
          'description', lx.description,
          'unit', lx.unit,
          'quantity', CASE WHEN lx.quantity IS NOT NULL THEN pg_catalog.trim_scale(lx.quantity)::text ELSE NULL END,
          'unitPrice', CASE WHEN lx.unit_price IS NOT NULL THEN pg_catalog.trim_scale(lx.unit_price)::text ELSE NULL END,
          'discountPercent', pg_catalog.trim_scale(lx.discount_percent)::text,
          'vatRate', lx.vat_rate,
          'amount', pg_catalog.trim_scale(lx.amount)::text,
          'vatAmount', pg_catalog.trim_scale(lx.vat_amount)::text,
          'deliveredQuantity', pg_catalog.trim_scale(lx.delivered_qty)::text,
          'deliveredOn', CASE WHEN lx.delivered_on IS NOT NULL THEN lx.delivered_on::text ELSE NULL END,
          'warrantyMonths', lx.warranty_months,
          'warrantyExpiresOn', CASE
            WHEN lx.warranty_months IS NOT NULL AND lx.delivered_on IS NOT NULL
            THEN (lx.delivered_on + pg_catalog.make_interval(months => lx.warranty_months))::date::text
            ELSE NULL
          END,
          'warrantyStatus', CASE
            WHEN lx.warranty_months IS NULL OR lx.delivered_on IS NULL THEN 'none'
            WHEN v_today_vn <= (lx.delivered_on + pg_catalog.make_interval(months => lx.warranty_months))::date THEN 'active'
            ELSE 'expired'
          END,
          'hasOpenClaim', lx.has_open_claim
        ) ORDER BY lx.line_no)
        FROM (
          SELECT
            l.line_no,
            l.kind,
            l.description,
            l.unit,
            l.quantity,
            l.unit_price,
            l.discount_percent,
            l.vat_rate,
            l.amount,
            l.vat_amount,
            l.warranty_months,
            COALESCE(dlv.delivered_qty, 0) AS delivered_qty,
            dlv.delivered_on,
            EXISTS (
              SELECT 1 FROM ludy_crm.order_return_claim oc
              WHERE oc.org_id = l.org_id
                AND oc.sales_order_id = l.order_id
                AND oc.line_no = l.line_no
                AND oc.status IN ('submitted', 'reviewing')
                AND oc.erased_at IS NULL
            ) AS has_open_claim
          FROM ludy_crm.sales_order_line l
          LEFT JOIN LATERAL (
            SELECT
              pg_catalog.sum(d.quantity) AS delivered_qty,
              pg_catalog.max(d.delivered_on) AS delivered_on
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = l.org_id
              AND d.order_id = l.order_id
              AND d.line_no = l.line_no
              AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1 FROM ludy_crm.sales_order_delivery r
                WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
              )
          ) dlv ON true
          WHERE l.org_id = v_order.org_id AND l.order_id = v_order.id
        ) lx
      ), '[]'::jsonb),
      'fulfillment', pg_catalog.jsonb_build_object(
        'status', v_fulfillment_status,
        'deliveredLines', v_delivered_lines,
        'totalLines', v_total_lines,
        'shipments', v_shipments
      ),
      'returnClaims', v_return_claims,
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr,
      'hasPartialCollection', v_has_partial_collection
    )
  );
END $$;

-- migration-lint: cross-module #12631 restated ludy_crm.sales_order_link_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12631 restated ludy_crm.sales_order_link_view EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12631 restated ludy_crm.sales_order_link_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12631 restated ludy_crm.sales_order_link_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Restate ludy_crm.customer_portal_link_view(text) verbatim from
--    20270608020000_ludy_crm_referral_rewards.sql adding per-order zero-UUID
--    warrantyLines, returnClaims, and XOR-masked returnClaimTargetRef.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12631 restated ludy_crm.customer_portal_link_view preserving #12423, Wave G2/G3/G4 and adding warranty badges and return claims
CREATE OR REPLACE FUNCTION ludy_crm.customer_portal_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.customer_portal_link;
  v_tenant ludy_kernel.tenant;
  v_canonical_id uuid;
  v_party_ids uuid[];
  v_creator_role text;
  v_finance_on boolean := false;
  v_social_on boolean := false;
  v_token_mask bytea;
  v_today_vn date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_quotes jsonb := '[]'::jsonb;
  v_orders jsonb := '[]'::jsonb;
  v_retainers jsonb := '[]'::jsonb;
  v_bookings jsonb := '[]'::jsonb;
  v_service_packs jsonb := '[]'::jsonb;
  v_has_unpaid_order boolean := false;
  v_seller jsonb;
  v_has_logo boolean := false;
  v_program ludy_crm.referral_program;
  v_ref_code ludy_crm.customer_referral_code;
  v_share_path text := NULL;
  v_target_slug text := NULL;
  v_month_key text;
  v_rewards_this_month int := 0;
  v_total_successful int := 0;
  v_pending_referrals int := 0;
  v_earned_vouchers jsonb := '[]'::jsonb;
  v_referral jsonb := NULL;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  v_token_mask := pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8'));

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.token_sha256 = pg_catalog.encode(v_token_mask, 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= pg_catalog.now()) THEN
    RETURN NULL;
  END IF;

  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Resolve canonical non-erased keeper party (COALESCE(duplicate_of, id) chain up to 10 hops).
  WITH RECURSIVE party_chain(id, duplicate_of, depth) AS (
    SELECT p.id, p.duplicate_of, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_link.party_id AND p.erased_at IS NULL
    UNION ALL
    SELECT p.id, p.duplicate_of, pc.depth + 1
    FROM party_chain pc
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.id = pc.duplicate_of
    WHERE pc.depth < 10 AND p.erased_at IS NULL
  )
  SELECT pc.id INTO v_canonical_id
  FROM party_chain pc
  WHERE pc.duplicate_of IS NULL
  ORDER BY pc.depth DESC
  LIMIT 1;
  IF v_canonical_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock canonical party first (consistent lock order), verify not erased, then lock and re-verify link.
  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
  FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.customer_portal_link l
  WHERE l.org_id = v_link.org_id AND l.id = v_link.id
  FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= pg_catalog.now()) THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_crm.customer_portal_link
  SET views = views + 1,
      first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now()),
      last_viewed_at = pg_catalog.now()
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  -- Non-erased party cluster: canonical keeper plus merged non-erased duplicates pointing to it.
  WITH RECURSIVE cluster(id, depth) AS (
    SELECT p.id, 1
    FROM ludy_kernel.party p
    WHERE p.org_id = v_link.org_id AND p.id = v_canonical_id AND p.erased_at IS NULL
    UNION
    SELECT p.id, c.depth + 1
    FROM cluster c
    JOIN ludy_kernel.party p ON p.org_id = v_link.org_id AND p.duplicate_of = c.id
    WHERE c.depth < 10 AND p.erased_at IS NULL
  )
  SELECT COALESCE(pg_catalog.array_agg(DISTINCT id), ARRAY[v_canonical_id]::uuid[])
  INTO v_party_ids
  FROM cluster;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by
  LIMIT 1;

  v_finance_on := ludy_kernel.org_app_on(v_link.org_id, 'finance');
  v_social_on := ludy_kernel.org_app_on(v_link.org_id, 'social');

  -- 1. Non-draft Quotes (LIMIT 20): zero internal notes, margins, deals, or internal UUIDs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'number', qx.number,
        'revision', qx.revision,
        'status', qx.status,
        'validUntil', qx.valid_until::text,
        'currency', qx.currency,
        'subtotal', pg_catalog.trim_scale(qx.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(qx.vat_amount)::text,
        'total', pg_catalog.trim_scale(qx.total)::text,
        'sentAt', CASE WHEN qx.sent_at IS NOT NULL
          THEN pg_catalog.to_char(qx.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'decidedAt', CASE WHEN qx.decided_at IS NOT NULL
          THEN pg_catalog.to_char(qx.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'paymentStatus', qx.effective_payment_status,
        'lineCount', qx.line_count
      ) ORDER BY COALESCE(qx.sent_at, qx.updated_at) DESC, qx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_quotes
  FROM (
    SELECT
      q.id,
      q.number,
      q.revision,
      q.status,
      q.valid_until,
      q.currency,
      q.subtotal,
      q.vat_amount,
      q.total,
      q.sent_at,
      q.decided_at,
      q.updated_at,
      CASE
        WHEN COALESCE(q.payment_status, 'unpaid') = 'unpaid'
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order so
            WHERE so.org_id = q.org_id AND so.quote_id = q.id AND so.status = 'confirmed' AND so.payment_status = 'paid'
          ) THEN 'paid'
        WHEN COALESCE(q.payment_status, 'unpaid') = 'unpaid'
          AND EXISTS (
            SELECT 1 FROM ludy_crm.sales_order so
            WHERE so.org_id = q.org_id AND so.quote_id = q.id AND so.status = 'confirmed' AND so.payment_status = 'proposed'
          ) THEN 'proposed'
        ELSE COALESCE(q.payment_status, 'unpaid')
      END AS effective_payment_status,
      (SELECT pg_catalog.count(*)::int FROM ludy_crm.quote_line ql WHERE ql.org_id = q.org_id AND ql.quote_id = q.id AND ql.kind = 'item') AS line_count
    FROM ludy_crm.quote q
    WHERE q.org_id = v_link.org_id
      AND q.party_id = ANY(v_party_ids)
      AND q.status IN ('sent', 'accepted', 'declined')
      AND q.number IS NOT NULL
    ORDER BY COALESCE(q.sent_at, q.updated_at) DESC, q.id DESC
    LIMIT 20
  ) qx;

  -- 2. Confirmed & cancelled Sales Orders (LIMIT 20): payment status, VND VietQR candidates, fulfillment & zero-PII shipping tracking,
  -- zero-UUID inline CSAT feedback state, plus Wave H5 warrantyLines & returnClaims.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'number', ox.number,
        'orderDate', ox.order_date::text,
        'status', ox.status,
        'confirmedAt', pg_catalog.to_char(ox.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'cancelledAt', CASE WHEN ox.cancelled_at IS NOT NULL
          THEN pg_catalog.to_char(ox.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'currency', ox.currency,
        'subtotal', pg_catalog.trim_scale(ox.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(ox.vat_amount)::text,
        'total', pg_catalog.trim_scale(ox.total)::text,
        'paymentCode', CASE WHEN ox.currency = 'VND' THEN ox.payment_code ELSE NULL END,
        'paymentStatus', ox.effective_payment_status,
        'paymentPaidAt', CASE WHEN ox.payment_paid_at IS NOT NULL
          THEN pg_catalog.to_char(ox.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'hasPartialCollection', ox.has_partial_collection,
        'vietQr', ox.viet_qr,
        'fulfillment', pg_catalog.jsonb_build_object(
          'status', ox.fulfillment_status,
          'deliveredLines', ox.delivered_lines,
          'totalLines', ox.total_lines,
          'shipments', ox.shipments
        ),
        'feedback', pg_catalog.jsonb_build_object(
          'eligible', ox.feedback_eligible,
          'submitted', ox.feedback_submitted_at IS NOT NULL,
          'rating', ox.feedback_rating,
          'submittedAt', CASE WHEN ox.feedback_submitted_at IS NOT NULL
            THEN pg_catalog.to_char(ox.feedback_submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'targetRef', CASE WHEN ox.feedback_eligible AND ox.feedback_submitted_at IS NULL
            THEN ox.feedback_target_ref
            ELSE NULL END
        ),
        'returnClaimTargetRef', CASE WHEN ox.status = 'confirmed' AND ox.any_delivered
          THEN ox.feedback_target_ref
          ELSE NULL END,
        'warrantyLines', ox.warranty_lines,
        'returnClaims', ox.return_claims
      ) ORDER BY ox.order_date DESC, ox.confirmed_at DESC, ox.id DESC
    ),
    '[]'::jsonb
  ),
  COALESCE(pg_catalog.bool_or(ox.status = 'confirmed' AND ox.total > 0 AND ox.effective_payment_status = 'unpaid' AND NOT ox.has_partial_collection), false)
  INTO v_orders, v_has_unpaid_order
  FROM (
    SELECT
      o.id,
      o.number,
      o.order_date,
      o.status,
      o.confirmed_at,
      o.cancelled_at,
      o.currency,
      o.subtotal,
      o.vat_amount,
      o.total,
      o.payment_code,
      o.payment_paid_at,
      eff.effective_payment_status,
      pc.has_partial_collection,
      CASE
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL AND eff.effective_payment_status = 'paid' THEN
          pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(o.payment_paid_amount, o.total))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN o.payment_paid_at IS NOT NULL
              THEN pg_catalog.to_char(o.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          )
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL
          AND eff.effective_payment_status = 'unpaid' AND NOT pc.has_partial_collection AND o.issuer_entity_id IS NOT NULL
          AND bank_c.candidates IS NOT NULL AND pg_catalog.jsonb_array_length(bank_c.candidates) > 0 THEN
          pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(o.total)::text,
            'currency', 'VND',
            'candidates', bank_c.candidates,
            'paidAt', NULL
          )
        ELSE NULL
      END AS viet_qr,
      ful.total_lines,
      ful.delivered_lines,
      ful.any_delivered,
      CASE
        WHEN ful.total_lines > 0 AND ful.delivered_lines >= ful.total_lines THEN 'delivered'
        WHEN ful.any_delivered THEN 'partial'
        ELSE 'pending'
      END AS fulfillment_status,
      COALESCE(ship.shipments, '[]'::jsonb) AS shipments,
      (o.status = 'confirmed' AND (o.payment_status = 'paid' OR (ful.total_lines > 0 AND ful.delivered_lines >= ful.total_lines))) AS feedback_eligible,
      fb.submitted_at AS feedback_submitted_at,
      fb.rating AS feedback_rating,
      (
        SELECT pg_catalog.string_agg(
          pg_catalog.lpad(pg_catalog.to_hex(pg_catalog.get_byte(pg_catalog.uuid_send(o.id), gs.i) # pg_catalog.get_byte(v_token_mask, gs.i)), 2, '0'),
          '' ORDER BY gs.i
        )
        FROM pg_catalog.generate_series(0, 15) AS gs(i)
      ) AS feedback_target_ref,
      COALESCE(wl.lines, '[]'::jsonb) AS warranty_lines,
      COALESCE(rc.claims, '[]'::jsonb) AS return_claims
    FROM (
      SELECT so.*
      FROM ludy_crm.sales_order so
      WHERE so.org_id = v_link.org_id
        AND so.party_id = ANY(v_party_ids)
        AND so.status IN ('confirmed', 'cancelled')
      ORDER BY so.order_date DESC, so.confirmed_at DESC, so.id DESC
      LIMIT 20
    ) o
    LEFT JOIN ludy_crm.quote lq
      ON lq.org_id = o.org_id AND lq.id = o.quote_id
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN o.payment_status = 'unpaid' AND COALESCE(lq.payment_status, 'unpaid') <> 'unpaid' THEN 'proposed'
        ELSE o.payment_status
      END AS effective_payment_status
    ) eff
    CROSS JOIN LATERAL (
      -- Money already collected blocks a second transfer whether or not Finance is on now (#12423): seller.bankNote
      -- and transfer instructions are shown with Finance off, so this check must not depend on v_finance_on.
      SELECT CASE
        WHEN o.status = 'confirmed' THEN EXISTS (
          SELECT 1 FROM ludy_finance.payment_collection_intent i
          WHERE i.org_id = o.org_id
            AND (o.issuer_entity_id IS NULL OR i.legal_entity_id = o.issuer_entity_id)
            AND i.provider = 'tingee'
            AND (
              (i.reference_kind = 'sales_order' AND (i.reference_id = o.id::text OR (o.payment_code IS NOT NULL AND i.reference_id = o.payment_code)))
              OR (o.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = o.quote_id::text OR (lq.payment_code IS NOT NULL AND i.reference_id = lq.payment_code)))
            )
            AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
        )
        ELSE false
      END AS has_partial_collection
    ) pc
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number)) AS candidates
      FROM (
        SELECT b.bank_code, b.account_number
        FROM ludy_finance.bank_account_number b
        WHERE v_finance_on
          AND o.status = 'confirmed'
          AND o.currency = 'VND'
          AND o.payment_code IS NOT NULL
          AND eff.effective_payment_status = 'unpaid'
          AND NOT pc.has_partial_collection
          AND o.issuer_entity_id IS NOT NULL
          AND b.org_id = o.org_id
          AND b.legal_entity_id = o.issuer_entity_id
          AND b.bank_code IS NOT NULL
          AND pg_catalog.left(b.bank_account, 4) <> '1122'
        ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
        LIMIT 10
      ) c
    ) bank_c ON true
    CROSS JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::int AS total_lines,
        pg_catalog.count(*) FILTER (WHERE COALESCE(d.delivered_qty, 0) >= COALESCE(l.quantity, 0) AND l.quantity IS NOT NULL)::int AS delivered_lines,
        COALESCE(pg_catalog.bool_or(COALESCE(d.delivered_qty, 0) > 0), false) AS any_delivered
      FROM ludy_crm.sales_order_line l
      LEFT JOIN (
        SELECT d1.line_no, pg_catalog.sum(d1.quantity) AS delivered_qty
        FROM ludy_crm.sales_order_delivery d1
        WHERE d1.org_id = o.org_id
          AND d1.order_id = o.id
          AND d1.kind = 'delivery'
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.sales_order_delivery r
            WHERE r.org_id = d1.org_id AND r.reverses_id = d1.id AND r.kind = 'reversal'
          )
        GROUP BY d1.line_no
      ) d ON d.line_no = l.line_no
      WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item'
    ) ful
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'carrier', s.carrier,
          'status', s.status,
          'trackingCode', s.tracking_code,
          'expectedDeliveryAt', CASE WHEN s.expected_delivery_at IS NOT NULL
            THEN pg_catalog.to_char(s.expected_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'statusAt', CASE WHEN s.status_at IS NOT NULL
            THEN pg_catalog.to_char(s.status_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ORDER BY s.created_at DESC
      ) AS shipments
      FROM (
        SELECT sh.carrier, sh.status, sh.tracking_code, sh.expected_delivery_at, sh.status_at, sh.created_at
        FROM ludy_crm.sales_order_shipment sh
        WHERE sh.org_id = o.org_id
          AND sh.order_id = o.id
          AND sh.status NOT IN ('quoting', 'quoted')
          -- A quote that failed or was cancelled before the carrier took the parcel has no tracking code; it must not
          -- consume the five-row limit and hide real shipments (#12423).
          AND NOT (sh.status IN ('failed', 'cancelled') AND sh.tracking_code IS NULL)
        ORDER BY sh.created_at DESC
        LIMIT 5
      ) s
    ) ship ON true
    LEFT JOIN LATERAL (
      SELECT cf.submitted_at, cf.rating
      FROM ludy_crm.customer_feedback cf
      WHERE cf.org_id = o.org_id
        AND cf.sales_order_id = o.id
        AND cf.submitted_at IS NOT NULL
        AND cf.erased_at IS NULL
      ORDER BY cf.submitted_at DESC
      LIMIT 1
    ) fb ON true
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'lineNo', wlx.line_no,
          'description', wlx.description,
          'quantity', CASE WHEN wlx.quantity IS NOT NULL THEN pg_catalog.trim_scale(wlx.quantity)::text ELSE NULL END,
          'deliveredQuantity', pg_catalog.trim_scale(wlx.delivered_qty)::text,
          'deliveredOn', CASE WHEN wlx.delivered_on IS NOT NULL THEN wlx.delivered_on::text ELSE NULL END,
          'warrantyMonths', wlx.warranty_months,
          'warrantyExpiresOn', CASE
            WHEN wlx.warranty_months IS NOT NULL AND wlx.delivered_on IS NOT NULL
            THEN (wlx.delivered_on + pg_catalog.make_interval(months => wlx.warranty_months))::date::text
            ELSE NULL
          END,
          'warrantyStatus', CASE
            WHEN wlx.warranty_months IS NULL OR wlx.delivered_on IS NULL THEN 'none'
            WHEN v_today_vn <= (wlx.delivered_on + pg_catalog.make_interval(months => wlx.warranty_months))::date THEN 'active'
            ELSE 'expired'
          END,
          'hasOpenClaim', wlx.has_open_claim
        ) ORDER BY wlx.line_no
      ) AS lines
      FROM (
        SELECT
          l.line_no,
          l.description,
          l.quantity,
          l.warranty_months,
          COALESCE(dlv.delivered_qty, 0) AS delivered_qty,
          dlv.delivered_on,
          EXISTS (
            SELECT 1 FROM ludy_crm.order_return_claim oc
            WHERE oc.org_id = l.org_id
              AND oc.sales_order_id = l.order_id
              AND oc.line_no = l.line_no
              AND oc.status IN ('submitted', 'reviewing')
              AND oc.erased_at IS NULL
          ) AS has_open_claim
        FROM ludy_crm.sales_order_line l
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.sum(d.quantity) AS delivered_qty,
            pg_catalog.max(d.delivered_on) AS delivered_on
          FROM ludy_crm.sales_order_delivery d
          WHERE d.org_id = l.org_id
            AND d.order_id = l.order_id
            AND d.line_no = l.line_no
            AND d.kind = 'delivery'
            AND NOT EXISTS (
              SELECT 1 FROM ludy_crm.sales_order_delivery r
              WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
            )
        ) dlv ON true
        WHERE l.org_id = o.org_id AND l.order_id = o.id AND l.kind = 'item'
        ORDER BY l.line_no
        LIMIT 30
      ) wlx
    ) wl ON true
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'lineNo', rcx.line_no,
          'claimType', rcx.claim_type,
          'status', rcx.status,
          'quantity', pg_catalog.trim_scale(rcx.quantity)::text,
          'submittedAt', pg_catalog.to_char(rcx.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'decidedAt', CASE WHEN rcx.decided_at IS NOT NULL
            THEN pg_catalog.to_char(rcx.decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'closedAt', CASE WHEN rcx.closed_at IS NOT NULL
            THEN pg_catalog.to_char(rcx.closed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'warrantyMonths', rcx.warranty_months_snapshot,
          'warrantyExpiresOn', CASE WHEN rcx.warranty_expires_on IS NOT NULL THEN rcx.warranty_expires_on::text ELSE NULL END,
          'warrantyValidAtClaim', rcx.warranty_valid_at_claim
        ) ORDER BY rcx.created_at DESC, rcx.id DESC
      ) AS claims
      FROM (
        SELECT c.id, c.line_no, c.claim_type, c.status, c.quantity, c.created_at, c.decided_at, c.closed_at,
               c.warranty_months_snapshot, c.warranty_expires_on, c.warranty_valid_at_claim
        FROM ludy_crm.order_return_claim c
        WHERE c.org_id = o.org_id
          AND c.sales_order_id = o.id
          AND c.erased_at IS NULL
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT 20
      ) rcx
    ) rc ON true
  ) ox;

  -- 3. Active & paused Recurring Retainers (LIMIT 20): zero internal title/notes, cancel_reason, owner, or UUIDs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'cadence', rx.cadence,
        'status', rx.status,
        'amount', pg_catalog.trim_scale(rx.amount)::text,
        'currency', rx.currency,
        'nextRenewalDate', rx.next_renewal_date::text,
        'cycleCount', rx.cycle_count
      ) ORDER BY (rx.status = 'active') DESC, rx.next_renewal_date ASC, rx.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_retainers
  FROM (
    SELECT r.id, r.cadence, r.status, r.amount, r.currency, r.next_renewal_date, r.cycle_count
    FROM ludy_crm.retainer r
    WHERE r.org_id = v_link.org_id
      AND r.party_id = ANY(v_party_ids)
      AND r.status IN ('active', 'paused')
    ORDER BY (r.status = 'active') DESC, r.next_renewal_date ASC, r.id ASC
    LIMIT 20
  ) rx;

  -- 4. Verified upcoming & recent Bookings (LIMIT 20): scoped to the link creator's booking visibility
  -- (owner/admin see org bookings; member sees only bookings they host or hold); zero visitor PII or private URLs.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'eventTitle', bx.event_title,
        'durationMin', bx.duration_min,
        'startsAt', pg_catalog.to_char(bx.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'endsAt', pg_catalog.to_char(bx.ends_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'timeZone', bx.time_zone,
        'status', bx.status,
        'locationKind', bx.location_kind,
        'feedback', pg_catalog.jsonb_build_object(
          'eligible', bx.feedback_eligible,
          'submitted', bx.feedback_submitted_at IS NOT NULL,
          'rating', bx.feedback_rating,
          'submittedAt', CASE WHEN bx.feedback_submitted_at IS NOT NULL
            THEN pg_catalog.to_char(bx.feedback_submitted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'targetRef', CASE WHEN bx.feedback_eligible AND bx.feedback_submitted_at IS NULL
            THEN bx.feedback_target_ref
            ELSE NULL END
        )
      ) ORDER BY (bx.starts_at >= pg_catalog.now()) DESC,
        CASE WHEN bx.starts_at >= pg_catalog.now() THEN bx.starts_at END ASC NULLS LAST,
        bx.starts_at DESC, bx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_bookings
  FROM (
    SELECT
      b.id,
      e.title AS event_title,
      e.duration_min,
      b.starts_at,
      b.ends_at,
      b.time_zone,
      b.status,
      e.location_kind,
      (b.status = 'confirmed' AND b.ends_at <= pg_catalog.now()) AS feedback_eligible,
      fb.submitted_at AS feedback_submitted_at,
      fb.rating AS feedback_rating,
      (
        SELECT pg_catalog.string_agg(
          pg_catalog.lpad(pg_catalog.to_hex(pg_catalog.get_byte(pg_catalog.uuid_send(b.id), gs.i) # pg_catalog.get_byte(v_token_mask, gs.i)), 2, '0'),
          '' ORDER BY gs.i
        )
        FROM pg_catalog.generate_series(0, 15) AS gs(i)
      ) AS feedback_target_ref
    FROM ludy_crm.booking b
    JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
    LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
    LEFT JOIN LATERAL (
      SELECT cf.submitted_at, cf.rating
      FROM ludy_crm.customer_feedback cf
      WHERE cf.org_id = b.org_id
        AND cf.booking_id = b.id
        AND cf.submitted_at IS NOT NULL
        AND cf.erased_at IS NULL
      ORDER BY cf.submitted_at DESC
      LIMIT 1
    ) fb ON true
    WHERE b.org_id = v_link.org_id
      AND b.party_id = ANY(v_party_ids)
      AND b.party_unverified = false
      AND b.status IN ('confirmed', 'pending', 'cancelled')
      AND b.ends_at >= pg_catalog.now() - interval '90 days'
      AND (
        v_creator_role IN ('owner', 'admin')
        OR (
          v_creator_role = 'member'
          AND (
            e.host_user_id = v_link.created_by
            OR ev.user_id = v_link.created_by
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.calendar_event h
              WHERE h.org_id = b.org_id
                AND h.id = ANY(b.hold_event_ids)
                AND h.user_id = v_link.created_by
            )
          )
        )
      )
    ORDER BY (b.starts_at >= pg_catalog.now()) DESC,
      CASE WHEN b.starts_at >= pg_catalog.now() THEN b.starts_at END ASC NULLS LAST,
      b.starts_at DESC, b.id DESC
    LIMIT 20
  ) bx;

  -- 5. Prepaid Service Packages and recent check-in history (LIMIT 20 packs, LIMIT 10 ledger rows per pack;
  -- zero internal notes, actor names, booking notes, or internal UUIDs).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'name', spx.name,
        'totalSessions', spx.total_sessions,
        'remainingSessions', spx.remaining_sessions,
        'status', spx.effective_status,
        'grantedAt', pg_catalog.to_char(spx.granted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'expiresAt', CASE WHEN spx.expires_at IS NOT NULL
          THEN pg_catalog.to_char(spx.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'recentHistory', spx.recent_history
      ) ORDER BY (spx.effective_status = 'active') DESC,
        spx.expires_at ASC NULLS LAST,
        spx.granted_at DESC, spx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_service_packs
  FROM (
    SELECT
      sp.id,
      sp.name,
      sp.total_sessions,
      sp.remaining_sessions,
      CASE
        WHEN sp.status = 'active' AND sp.expires_at IS NOT NULL AND sp.expires_at <= pg_catalog.now() THEN 'expired'
        ELSE sp.status
      END AS effective_status,
      sp.granted_at,
      sp.expires_at,
      COALESCE(hist.entries, '[]'::jsonb) AS recent_history
    FROM (
      SELECT p.*
      FROM ludy_crm.customer_service_pack p
      WHERE p.org_id = v_link.org_id
        AND p.party_id = ANY(v_party_ids)
        AND p.status IN ('active', 'exhausted', 'expired')
      ORDER BY (p.status = 'active' AND (p.expires_at IS NULL OR p.expires_at > pg_catalog.now())) DESC,
        p.expires_at ASC NULLS LAST,
        p.granted_at DESC, p.id DESC
      LIMIT 20
    ) sp
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'entryKind', h.entry_kind,
          'delta', h.delta,
          'balanceAfter', h.balance_after,
          'occurredAt', pg_catalog.to_char(h.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) ORDER BY h.occurred_at DESC, h.id DESC
      ) AS entries
      FROM (
        SELECT l.id, l.entry_kind, l.delta, l.balance_after, l.occurred_at
        FROM ludy_crm.session_credit_ledger l
        WHERE l.org_id = sp.org_id
          AND l.pack_id = sp.id
        ORDER BY l.occurred_at DESC, l.id DESC
        LIMIT 10
      ) h
    ) hist ON true
  ) spx;

  -- 6. Optional Customer Referral summary & earned single-use reward vouchers (#12507, Wave G3):
  -- zero UUIDs, zero referee PII, surfaced only when org referral program is enabled and customer has an active code.
  SELECT rp.* INTO v_program
  FROM ludy_crm.referral_program rp
  WHERE rp.org_id = v_link.org_id
    AND rp.enabled = true
  LIMIT 1;

  IF v_program.id IS NOT NULL THEN
    SELECT crc.* INTO v_ref_code
    FROM ludy_crm.customer_referral_code crc
    WHERE crc.org_id = v_link.org_id
      AND crc.party_id = ANY(v_party_ids)
      AND crc.status = 'active'
    ORDER BY (crc.party_id = v_canonical_id) DESC, crc.created_at ASC, crc.id ASC
    LIMIT 1;

    IF v_ref_code.id IS NOT NULL THEN
      IF v_social_on THEN
        IF v_program.share_target_kind = 'landing_page' AND v_program.share_target_slug IS NOT NULL THEN
          SELECT lp.slug INTO v_target_slug
          FROM ludy_social.landing_page lp
          WHERE lp.org_id = v_link.org_id AND lp.slug = v_program.share_target_slug AND lp.status = 'published'
          LIMIT 1;
          IF v_target_slug IS NOT NULL THEN
            v_share_path := '/p/' OPERATOR(pg_catalog.||) v_target_slug OPERATOR(pg_catalog.||) '?ref=' OPERATOR(pg_catalog.||) v_ref_code.code;
          END IF;
        ELSIF v_program.share_target_kind = 'bio_page' AND v_program.share_target_slug IS NOT NULL THEN
          SELECT bp.slug INTO v_target_slug
          FROM ludy_social.bio_page bp
          WHERE bp.org_id = v_link.org_id AND bp.slug = v_program.share_target_slug AND bp.published = true
          LIMIT 1;
          IF v_target_slug IS NOT NULL THEN
            v_share_path := '/b/' OPERATOR(pg_catalog.||) v_target_slug OPERATOR(pg_catalog.||) '?ref=' OPERATOR(pg_catalog.||) v_ref_code.code;
          END IF;
        ELSE
          SELECT lp.slug INTO v_target_slug
          FROM ludy_social.landing_page lp
          WHERE lp.org_id = v_link.org_id AND lp.status = 'published'
          ORDER BY lp.updated_at DESC, lp.id DESC
          LIMIT 1;
          IF v_target_slug IS NOT NULL THEN
            v_share_path := '/p/' OPERATOR(pg_catalog.||) v_target_slug OPERATOR(pg_catalog.||) '?ref=' OPERATOR(pg_catalog.||) v_ref_code.code;
          ELSE
            SELECT bp.slug INTO v_target_slug
            FROM ludy_social.bio_page bp
            WHERE bp.org_id = v_link.org_id AND bp.published = true
            ORDER BY bp.updated_at DESC, bp.id DESC
            LIMIT 1;
            IF v_target_slug IS NOT NULL THEN
              v_share_path := '/b/' OPERATOR(pg_catalog.||) v_target_slug OPERATOR(pg_catalog.||) '?ref=' OPERATOR(pg_catalog.||) v_ref_code.code;
            END IF;
          END IF;
        END IF;
      END IF;

      v_month_key := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM');

      SELECT
        pg_catalog.count(*) FILTER (WHERE rc.status IN ('rewarded', 'capped'))::int,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'rewarded' AND rc.reward_month = v_month_key)::int,
        pg_catalog.count(*) FILTER (WHERE rc.status = 'pending')::int
      INTO v_total_successful, v_rewards_this_month, v_pending_referrals
      FROM ludy_crm.referral_conversion rc
      WHERE rc.org_id = v_link.org_id
        AND rc.referrer_party_id = ANY(v_party_ids);

      SELECT COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'code', vx.code,
            'discountKind', vx.discount_kind,
            'discountValue', pg_catalog.trim_scale(vx.discount_value)::text,
            'maxDiscountAmount', CASE WHEN vx.max_discount_amount IS NOT NULL
              THEN pg_catalog.trim_scale(vx.max_discount_amount)::text
              ELSE NULL END,
            'currency', vx.currency,
            'expiresAt', CASE WHEN vx.expires_at IS NOT NULL
              THEN pg_catalog.to_char(vx.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END,
            'issuedAt', pg_catalog.to_char(vx.reward_issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'status', CASE
              WHEN vx.redemption_count >= COALESCE(vx.max_total_uses, 1) THEN 'redeemed'
              WHEN vx.promo_status <> 'active' THEN 'revoked'
              WHEN vx.expires_at IS NOT NULL AND vx.expires_at <= pg_catalog.now() THEN 'expired'
              ELSE 'available'
            END
          ) ORDER BY vx.reward_issued_at DESC, vx.conv_id DESC
        ),
        '[]'::jsonb
      )
      INTO v_earned_vouchers
      FROM (
        SELECT
          rc.id AS conv_id,
          rc.reward_issued_at,
          pc.code,
          pc.discount_kind,
          pc.discount_value,
          pc.max_discount_amount,
          pc.currency,
          pc.expires_at,
          pc.redemption_count,
          pc.max_total_uses,
          pc.status AS promo_status
        FROM ludy_crm.referral_conversion rc
        JOIN ludy_crm.promo_code pc
          ON pc.org_id = rc.org_id
         AND pc.id = rc.reward_promo_code_id
        WHERE rc.org_id = v_link.org_id
          AND rc.referrer_party_id = ANY(v_party_ids)
          AND rc.status = 'rewarded'
          AND rc.reward_promo_code_id IS NOT NULL
        ORDER BY rc.reward_issued_at DESC, rc.id DESC
        LIMIT 10
      ) vx;

      v_referral := pg_catalog.jsonb_build_object(
        'code', v_ref_code.code,
        'sharePath', v_share_path,
        'currency', v_program.currency,
        'refereeDiscountKind', v_program.referee_discount_kind,
        'refereeDiscountValue', pg_catalog.trim_scale(v_program.referee_discount_value)::text,
        'refereeMaxDiscountAmount', CASE WHEN v_program.referee_max_discount_amount IS NOT NULL
          THEN pg_catalog.trim_scale(v_program.referee_max_discount_amount)::text
          ELSE NULL END,
        'referrerRewardKind', v_program.referrer_reward_kind,
        'referrerRewardValue', pg_catalog.trim_scale(v_program.referrer_reward_value)::text,
        'referrerMaxDiscountAmount', CASE WHEN v_program.referrer_max_discount_amount IS NOT NULL
          THEN pg_catalog.trim_scale(v_program.referrer_max_discount_amount)::text
          ELSE NULL END,
        'minOrderAmount', pg_catalog.trim_scale(v_program.min_order_amount)::text,
        'monthlyRewardCap', v_program.monthly_reward_cap_per_referrer,
        'rewardsEarnedThisMonth', v_rewards_this_month,
        'totalSuccessfulReferrals', v_total_successful,
        'pendingReferrals', v_pending_referrals,
        'earnedVouchers', v_earned_vouchers
      );
    END IF;
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'name', COALESCE(e.name, v_tenant.name),
    'taxCode', e.tax_code,
    'address', v_tenant.address,
    'phone', s.phone,
    'email', s.email,
    'bankNote', CASE WHEN v_has_unpaid_order THEN s.bank_note ELSE NULL END
  )
  INTO v_seller
  FROM (SELECT 1) AS _one
  LEFT JOIN (
    SELECT le.name, le.tax_code
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = v_link.org_id
    ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
    LIMIT 1
  ) e ON true
  LEFT JOIN ludy_crm.quote_setting s ON s.org_id = v_link.org_id;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_crm.quote_setting s
    JOIN ludy_kernel.file f
      ON f.org_id = s.org_id
     AND f.id = s.logo_file_id
     AND f.source = 'social'
     AND f.content_type IN ('image/png', 'image/jpeg')
    WHERE s.org_id = v_link.org_id
  ) INTO v_has_logo;

  RETURN pg_catalog.jsonb_build_object(
    'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
    'seller', v_seller,
    'hasLogo', v_has_logo,
    'quotes', v_quotes,
    'orders', v_orders,
    'retainers', v_retainers,
    'bookings', v_bookings,
    'servicePacks', v_service_packs,
    'referral', v_referral
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.customer_portal_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.customer_portal_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.customer_portal_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Register zero-PII wake event engage.order_return_claim_received
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12631 register zero-PII wake event engage.order_return_claim_received for Dy return/warranty triage
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.order_return_claim_received', 'ludy.engage.write',
   '{"claim_id":"id","order_id":"id","party_id":"id","claim_type":["return","exchange","warranty"],"warranty_state":["valid","expired","none"],"submitted_on":"date"}'::jsonb,
   'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 7. Restate ludy_kernel.org_purge(integer) verbatim from
--    20270608020000_ludy_crm_referral_rewards.sql inserting
--    'ludy_crm.order_return_claim' ahead of 'ludy_crm.sales_order_delivery'.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12631 org_purge restates the full cross-module table list from 20270608020000_ludy_crm_referral_rewards.sql adding ludy_crm.order_return_claim ahead of ludy_crm.sales_order_delivery
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #12631 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12631 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12631 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12631 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
