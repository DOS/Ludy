-- SPDX-License-Identifier: AGPL-3.0-only
-- Sales Order VietQR, payment link, and public order tracking/payment page (Issue #12303, Wave E1):
--   1. Adds VND payment transfer code (`LDYDH[A-Z0-9]{8}`), match proposal, and human-confirmed paid
--      columns on `ludy_crm.sales_order` with column-level UPDATE grants and updated `sales_order_insert`
--      + `sales_order_guard()` trigger enforcing human-only paid confirmation at the DB level.
--   2. Creates tenant table `ludy_crm.sales_order_link` (SHA-256 hashed 43-char 256-bit capability token,
--      `apply_tenant_rls`, column-level `GRANT UPDATE (revoked_at, revoked_by)`, RESTRICTIVE human/system
--      insert and update policies).
--   3. Extends `ludy_crm.public_page_org(text, text)` with `'order_link'` (`org_app_on(org_id, 'crm')`).
--   4. Adds `ludy_crm.sales_order_link_view(text)` and `ludy_crm.sales_order_link_logo(text)`
--      (`SECURITY DEFINER`, `ludy_app`-only EXECUTE, zero buyer/recipient PII or internal IDs).
--   5. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270606190000_ludy_projects_site_logs.sql`,
--      inserting `'ludy_crm.sales_order_link'` ahead of `'ludy_crm.sales_order'`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Payment transfer code, proposal, and human-confirmed paid columns on ludy_crm.sales_order
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS payment_code text,
  ADD COLUMN IF NOT EXISTS payment_status text NOT NULL DEFAULT 'unpaid',
  ADD COLUMN IF NOT EXISTS payment_proposed_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_proposed_source text,
  ADD COLUMN IF NOT EXISTS payment_proposed_ref_id uuid,
  ADD COLUMN IF NOT EXISTS payment_proposed_amount numeric(20,4),
  ADD COLUMN IF NOT EXISTS payment_dismissed_source text,
  ADD COLUMN IF NOT EXISTS payment_dismissed_ref_id uuid,
  ADD COLUMN IF NOT EXISTS payment_paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS payment_paid_by uuid REFERENCES ludy_kernel.user_account(id),
  ADD COLUMN IF NOT EXISTS payment_paid_source text,
  ADD COLUMN IF NOT EXISTS payment_paid_ref_id uuid,
  ADD COLUMN IF NOT EXISTS payment_paid_amount numeric(20,4);

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_code_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_code_check
  CHECK (payment_code IS NULL OR payment_code ~ '^LDYDH[A-Z0-9]{8}$');

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_status_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_status_check
  CHECK (payment_status IN ('unpaid', 'proposed', 'paid'));

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_proposed_source_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_proposed_source_check
  CHECK (payment_proposed_source IS NULL OR payment_proposed_source IN ('bank_feed', 'payment_collection'));

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_proposed_amount_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_proposed_amount_check
  CHECK (payment_proposed_amount IS NULL OR payment_proposed_amount > 0);

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_dismissed_source_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_dismissed_source_check
  CHECK (payment_dismissed_source IS NULL OR payment_dismissed_source IN ('bank_feed', 'payment_collection'));

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_paid_source_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_paid_source_check
  CHECK (payment_paid_source IS NULL OR payment_paid_source IN ('bank_feed', 'payment_collection', 'manual'));

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_paid_amount_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_paid_amount_check
  CHECK (payment_paid_amount IS NULL OR payment_paid_amount > 0);

CREATE UNIQUE INDEX IF NOT EXISTS sales_order_payment_code_uq
  ON ludy_crm.sales_order (org_id, payment_code)
  WHERE payment_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS sales_order_payment_status_idx
  ON ludy_crm.sales_order (org_id, payment_status, confirmed_at DESC)
  WHERE status = 'confirmed';

GRANT UPDATE (
  payment_code,
  payment_status,
  payment_proposed_at,
  payment_proposed_source,
  payment_proposed_ref_id,
  payment_proposed_amount,
  payment_dismissed_source,
  payment_dismissed_ref_id,
  payment_paid_at,
  payment_paid_by,
  payment_paid_source,
  payment_paid_ref_id,
  payment_paid_amount
) ON ludy_crm.sales_order TO ludy_tenant;

DROP POLICY IF EXISTS sales_order_insert ON ludy_crm.sales_order;
CREATE POLICY sales_order_insert ON ludy_crm.sales_order AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND sales_order.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND sales_order.status = 'confirmed' AND sales_order.cancelled_at IS NULL AND sales_order.cancel_reason IS NULL
      AND sales_order.payment_status = 'unpaid'
      AND (sales_order.payment_code IS NULL OR (sales_order.currency = 'VND' AND sales_order.payment_code ~ '^LDYDH[A-Z0-9]{8}$'))
      AND sales_order.payment_proposed_at IS NULL AND sales_order.payment_proposed_source IS NULL AND sales_order.payment_proposed_ref_id IS NULL AND sales_order.payment_proposed_amount IS NULL
      AND sales_order.payment_dismissed_source IS NULL AND sales_order.payment_dismissed_ref_id IS NULL
      AND sales_order.payment_paid_at IS NULL AND sales_order.payment_paid_by IS NULL AND sales_order.payment_paid_source IS NULL AND sales_order.payment_paid_ref_id IS NULL AND sales_order.payment_paid_amount IS NULL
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
      )));

-- ---------------------------------------------------------------------------
-- 2. Update ludy_crm.sales_order_guard() for human-only paid confirmation and immutable payment_code
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
  v_pay_propose_cols text[] := ARRAY['payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id'];
  v_pay_paid_cols text[] := ARRAY['payment_status', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'];
BEGIN
  -- Hard database-level invariant (#12303): NO actor (not even system, agent, or MCP) can mark a sales order
  -- paid except a real human user session (`ctx_actor_type() = 'user'` with a non-null `ctx_user_id()`).
  -- Only superuser/migration statements with no runtime context (`v_actor IS NULL`) bypass this check.
  IF v_actor IS NOT NULL THEN
    IF TG_OP = 'INSERT' AND NEW.payment_status = 'paid' THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'an order cannot be created as paid';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may confirm an order as paid';
      END IF;
      IF OLD.status <> 'confirmed'
         OR NEW.payment_paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
         OR NEW.payment_paid_at IS NULL
         OR NEW.payment_paid_source IS NULL
         OR NEW.payment_paid_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'paid confirmation requires a confirmed order, the confirming user, timestamp, source and exact total';
      END IF;
    END IF;
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order is cancelled, never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.payment_status <> 'unpaid'
       OR (NEW.payment_code IS NOT NULL AND (NEW.currency <> 'VND' OR NEW.payment_code !~ '^LDYDH[A-Z0-9]{8}$'))
       OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
       OR NEW.payment_dismissed_source IS NOT NULL OR NEW.payment_dismissed_ref_id IS NOT NULL
       OR NEW.payment_paid_at IS NOT NULL OR NEW.payment_paid_by IS NOT NULL OR NEW.payment_paid_source IS NOT NULL OR NEW.payment_paid_ref_id IS NOT NULL OR NEW.payment_paid_amount IS NOT NULL THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a new order starts unpaid with no payment proposal or paid facts';
    END IF;
    RETURN NEW;
  END IF;
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  -- Allow the FK ON DELETE SET NULL (conversation_id) cascade when a source conversation is deleted;
  -- ludy_tenant holds no UPDATE grant on conversation_id, and the referenced conversation must already be gone.
  IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL
     AND (pg_catalog.to_jsonb(NEW) - 'conversation_id') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'conversation_id')
     AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = NEW.org_id AND c.id = OLD.conversation_id) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'confirmed' AND NEW.status = 'cancelled' THEN
    IF OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'an order with confirmed or proposed payment cannot be cancelled';
    END IF;
    IF (v_new - 'status' - 'cancelled_at' - 'cancel_reason') IS DISTINCT FROM (v_old - 'status' - 'cancelled_at' - 'cancel_reason')
       OR NEW.cancelled_at IS NULL OR NEW.cancel_reason IS NULL THEN
      RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'a cancellation changes the status, its time and its reason only';
    END IF;
    IF EXISTS (SELECT 1 FROM ludy_crm.sales_order_delivery d
      WHERE d.org_id = OLD.org_id AND d.order_id = OLD.id AND d.kind = 'delivery'
        AND NOT EXISTS (SELECT 1 FROM ludy_crm.sales_order_delivery r WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal')) THEN
      RAISE EXCEPTION 'ORDER_DELIVERED' USING ERRCODE = '42501', DETAIL = 'an order with a delivery that was not reversed is not cancelled';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'confirmed' AND NEW.status = 'confirmed' THEN
    -- One-time lazy payment_code backfill for legacy confirmed VND orders created before #12303.
    IF OLD.payment_code IS NULL AND NEW.payment_code IS NOT NULL THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot backfill order payment codes';
      END IF;
      IF (v_new - 'payment_code') IS DISTINCT FROM (v_old - 'payment_code')
         OR OLD.currency <> 'VND'
         OR NEW.payment_code !~ '^LDYDH[A-Z0-9]{8}$' THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'payment code backfill is VND-only and changes only payment_code';
      END IF;
      RETURN NEW;
    END IF;
    -- Bank-feed / payment-collection deterministic match staging: allowed for human editors or system worker, never AI agents.
    IF OLD.payment_status = 'unpaid' AND NEW.payment_status = 'proposed' THEN
      IF v_actor NOT IN ('user', 'system') OR (v_actor = 'user' AND ludy_kernel.ctx_user_id() IS NULL) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot change order payment state';
      END IF;
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR OLD.currency <> 'VND' OR OLD.payment_code IS NULL
         OR NEW.payment_proposed_at IS NULL OR NEW.payment_proposed_source IS NULL
         OR NEW.payment_proposed_ref_id IS NULL OR NEW.payment_proposed_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a payment match proposal requires a VND order with a transfer code and exact total match';
      END IF;
      RETURN NEW;
    ELSIF OLD.payment_status = 'proposed' AND NEW.payment_status = 'unpaid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human can dismiss an order payment proposal';
      END IF;
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL
         OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
         OR NEW.payment_dismissed_source IS DISTINCT FROM OLD.payment_proposed_source
         OR NEW.payment_dismissed_ref_id IS DISTINCT FROM OLD.payment_proposed_ref_id THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'dismissing a payment proposal clears the proposal fields and records the dismissed reference';
      END IF;
      RETURN NEW;
    ELSIF OLD.payment_status IN ('unpaid', 'proposed') AND NEW.payment_status = 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human can confirm order payment';
      END IF;
      IF (v_new - v_pay_paid_cols) IS DISTINCT FROM (v_old - v_pay_paid_cols) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'confirming payment changes only the paid columns';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order does not change except for payment state transitions or a single cancellation';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_guard() FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- 3. Public capability-token link table ludy_crm.sales_order_link
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_crm.sales_order_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  order_id uuid NOT NULL,
  token_sha256 text NOT NULL CONSTRAINT sales_order_link_token_format CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  revoked_at timestamptz,
  revoked_by uuid,
  first_viewed_at timestamptz,
  views integer NOT NULL DEFAULT 0 CHECK (views >= 0),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sales_order_link_token_uq UNIQUE (token_sha256),
  CONSTRAINT sales_order_link_order_fk FOREIGN KEY (org_id, order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE CASCADE,
  CONSTRAINT sales_order_link_expiry CHECK (expires_at > created_at AND expires_at <= created_at + interval '180 days'),
  CONSTRAINT sales_order_link_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);

CREATE INDEX IF NOT EXISTS sales_order_link_order_idx
  ON ludy_crm.sales_order_link (org_id, order_id, created_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.sales_order_link');
REVOKE UPDATE, DELETE ON ludy_crm.sales_order_link FROM ludy_tenant;
GRANT UPDATE (revoked_at, revoked_by) ON ludy_crm.sales_order_link TO ludy_tenant;

DROP POLICY IF EXISTS sales_order_link_insert ON ludy_crm.sales_order_link;
CREATE POLICY sales_order_link_insert ON ludy_crm.sales_order_link AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = sales_order_link.org_id AND o.id = sales_order_link.order_id AND o.status = 'confirmed')
      AND sales_order_link.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND sales_order_link.created_at BETWEEN pg_catalog.now() - pg_catalog.make_interval(mins => 1) AND pg_catalog.now() + pg_catalog.make_interval(mins => 1)
      AND sales_order_link.revoked_at IS NULL AND sales_order_link.first_viewed_at IS NULL AND sales_order_link.views = 0));

DROP POLICY IF EXISTS sales_order_link_update ON ludy_crm.sales_order_link;
CREATE POLICY sales_order_link_update ON ludy_crm.sales_order_link AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')))
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member')));

-- A link is revoked once and in the revoker's own name; nothing else about it changes (mirrors quote_link_guard).
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_link_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL OR ludy_kernel.ctx_actor_type() = 'system' OR NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
    RAISE EXCEPTION 'ORDER_LINK_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a link is revoked once, in the name of the person who revokes it';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_guard() FROM PUBLIC;
DROP TRIGGER IF EXISTS sales_order_link_guard ON ludy_crm.sales_order_link;
CREATE TRIGGER sales_order_link_guard BEFORE UPDATE ON ludy_crm.sales_order_link
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.sales_order_link_guard();
ALTER TABLE ludy_crm.sales_order_link ENABLE ALWAYS TRIGGER sales_order_link_guard;

CREATE INDEX IF NOT EXISTS sales_order_proposed_ref_idx
  ON ludy_crm.sales_order (org_id, payment_proposed_source, payment_proposed_ref_id)
  WHERE payment_status = 'proposed' AND payment_proposed_ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS sales_order_paid_ref_idx
  ON ludy_crm.sales_order (org_id, payment_paid_source, payment_paid_ref_id)
  WHERE payment_status = 'paid' AND payment_paid_ref_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Extend ludy_crm.public_page_org(text, text) with 'order_link'
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.public_page_org(p_kind text, p_key text)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_org_slug text;
  v_type_slug text;
  v_token text;
BEGIN
  IF p_kind = 'booking_page' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) > 121 OR p_key !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*$' THEN
      RETURN NULL;
    END IF;
    v_org_slug := pg_catalog.split_part(p_key, '/', 1);
    v_type_slug := pg_catalog.split_part(p_key, '/', 2);
    IF pg_catalog.length(v_org_slug) > 60 OR pg_catalog.length(v_type_slug) > 60 THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_kernel.tenant t
    JOIN ludy_crm.event_type e
      ON e.org_id = t.org_id
     AND e.slug = v_type_slug
     AND e.active
    WHERE t.slug = v_org_slug
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'crm');
    RETURN v_org;
  ELSIF p_kind = 'booking_manage' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) > 197 OR p_key !~ '^[a-z0-9]+(-[a-z0-9]+)*/[a-z0-9]+(-[a-z0-9]+)*/[0-9a-f]{32}\.[0-9]{1,9}\.[0-9a-f]{32}$' THEN
      RETURN NULL;
    END IF;
    v_org_slug := pg_catalog.split_part(p_key, '/', 1);
    v_type_slug := pg_catalog.split_part(p_key, '/', 2);
    v_token := pg_catalog.split_part(p_key, '/', 3);
    IF pg_catalog.length(v_org_slug) > 60 OR pg_catalog.length(v_type_slug) > 60 THEN
      RETURN NULL;
    END IF;
    SELECT f.org_id INTO v_org
    FROM ludy_crm.booking_manage_find(v_org_slug, v_type_slug, v_token) f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm');
    RETURN v_org;
  ELSIF p_kind = 'booking_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.booking_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND f.revoked_at IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = f.org_id
          AND m.user_id = f.user_id
          AND m.role IN ('owner', 'admin', 'member')
          AND u.disabled_at IS NULL
      );
    RETURN v_org;
  ELSIF p_kind = 'quote_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.quote_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    JOIN ludy_crm.quote q
      ON q.org_id = l.org_id
     AND q.id = l.quote_id
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND q.status IN ('sent', 'accepted', 'declined');
    RETURN v_org;
  ELSIF p_kind = 'order_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.sales_order_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    JOIN ludy_crm.sales_order o
      ON o.org_id = l.org_id
     AND o.id = l.order_id
    WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND o.status IN ('confirmed', 'cancelled');
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown crm public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Public order tracking & payment definers (ludy_app EXECUTE only)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12303 audited ludy_crm.sales_order_link_view resolves VND-only Finance bank account / Tingee collection when org_app_on(org_id, 'finance')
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
  IF v_order.id IS NULL OR v_order.status NOT IN ('confirmed', 'cancelled') THEN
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
  SET views = views + 1,
      first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now())
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  v_finance_on := ludy_kernel.org_app_on(v_order.org_id, 'finance');

  IF v_order.quote_id IS NOT NULL THEN
    SELECT COALESCE(q.payment_status, 'unpaid'), q.payment_code
    INTO v_quote_payment_status, v_quote_payment_code
    FROM ludy_crm.quote q
    WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id;
  END IF;
  -- If the linked quote already has a proposed or confirmed payment, never ask the customer to pay again:
  -- surface `proposed` (awaiting seller confirmation on the order) without auto-marking the order `paid`.
  v_effective_payment_status := CASE
    WHEN v_order.payment_status = 'unpaid' AND COALESCE(v_quote_payment_status, 'unpaid') <> 'unpaid' THEN 'proposed'
    ELSE v_order.payment_status
  END;

  IF v_order.status = 'confirmed' AND v_finance_on THEN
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
    ORDER BY sh.created_at DESC
    LIMIT 5
  ) s;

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
            WHEN v_order.status = 'confirmed' AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection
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
          'lineNo', l.line_no,
          'kind', l.kind,
          'description', l.description,
          'unit', l.unit,
          'quantity', CASE WHEN l.quantity IS NOT NULL THEN pg_catalog.trim_scale(l.quantity)::text ELSE NULL END,
          'unitPrice', CASE WHEN l.unit_price IS NOT NULL THEN pg_catalog.trim_scale(l.unit_price)::text ELSE NULL END,
          'discountPercent', pg_catalog.trim_scale(l.discount_percent)::text,
          'vatRate', l.vat_rate,
          'amount', pg_catalog.trim_scale(l.amount)::text,
          'vatAmount', pg_catalog.trim_scale(l.vat_amount)::text,
          'deliveredQuantity', pg_catalog.trim_scale(COALESCE((
            SELECT pg_catalog.sum(d.quantity)
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = l.org_id AND d.order_id = l.order_id AND d.line_no = l.line_no AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1 FROM ludy_crm.sales_order_delivery r
                WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
              )
          ), 0))::text
        ) ORDER BY l.line_no)
        FROM ludy_crm.sales_order_line l
        WHERE l.org_id = v_order.org_id AND l.order_id = v_order.id
      ), '[]'::jsonb),
      'fulfillment', pg_catalog.jsonb_build_object(
        'status', v_fulfillment_status,
        'deliveredLines', v_delivered_lines,
        'totalLines', v_total_lines,
        'shipments', v_shipments
      ),
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr,
      'hasPartialCollection', v_has_partial_collection
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5b. Restate ludy_crm.quote_link_view(text) so a quote whose linked sales order
--     already has a proposed/paid payment or partial/paid order collection intent
--     withholds pending VietQR and collection instructions (#12303, symmetric
--     double-payment protection).
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12303 restate audited ludy_crm.quote_link_view to suppress duplicate payment instructions when its linked sales order is paid or has an active collection
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_can_self_accept boolean := false;
  v_can_respond boolean := false;
  v_finance_on boolean := false;
  v_order_cancelled boolean := false;
  v_order_id uuid := NULL;
  v_order_payment_code text := NULL;
  v_order_payment_status text := 'unpaid';
  v_order_payment_paid_at timestamptz := NULL;
  v_order_settled boolean := false;
  v_effective_payment_status text := 'unpaid';
  v_has_partial_collection boolean := false;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RETURN NULL;
  END IF;
  -- Locked first (a send of a revision waits), so the status read here is the one the two updates below act on.
  SELECT q.* INTO v_quote FROM ludy_crm.quote q WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status NOT IN ('sent', 'accepted', 'declined') THEN
    RETURN NULL;
  END IF;
  -- The quote row first, then the link: the send of a revision locks them in that order too, so the two cannot deadlock.
  IF v_quote.first_viewed_at IS NULL THEN
    UPDATE ludy_crm.quote SET first_viewed_at = pg_catalog.now() WHERE org_id = v_quote.org_id AND id = v_quote.id AND status IN ('sent', 'accepted', 'declined');
  END IF;
  UPDATE ludy_crm.quote_link SET views = views + 1, first_viewed_at = coalesce(first_viewed_at, pg_catalog.now()) WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  v_can_self_accept := (
    v_quote.status = 'sent'
    AND v_quote.valid_until >= v_today
    AND v_quote.customer_response_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.quote r
      WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.party p
      WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL
    )
  );

  IF v_quote.status = 'accepted' THEN
    SELECT o.id, o.payment_code, COALESCE(o.payment_status, 'unpaid'), o.payment_paid_at, (o.status = 'cancelled')
    INTO v_order_id, v_order_payment_code, v_order_payment_status, v_order_payment_paid_at, v_order_cancelled
    FROM ludy_crm.sales_order o
    WHERE o.org_id = v_quote.org_id AND o.quote_id = v_quote.id
    LIMIT 1;
    v_order_cancelled := COALESCE(v_order_cancelled, false);
    v_order_payment_status := COALESCE(v_order_payment_status, 'unpaid');
    v_order_settled := v_order_payment_status <> 'unpaid';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = v_quote.org_id
      AND (v_quote.issuer_entity_id IS NULL OR i.legal_entity_id = v_quote.issuer_entity_id)
      AND (
        (i.reference_kind = 'quote' AND (i.reference_id = v_quote.id::text OR (v_quote.payment_code IS NOT NULL AND i.reference_id = v_quote.payment_code)))
        OR (v_order_id IS NOT NULL AND i.reference_kind = 'sales_order' AND (i.reference_id = v_order_id::text OR (v_order_payment_code IS NOT NULL AND i.reference_id = v_order_payment_code)))
      )
      AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
  ) INTO v_has_partial_collection;

  v_effective_payment_status := CASE
    WHEN v_quote.payment_status = 'unpaid' AND v_order_payment_status = 'paid' THEN 'paid'
    WHEN v_quote.payment_status = 'unpaid' AND v_order_payment_status = 'proposed' THEN 'proposed'
    ELSE v_quote.payment_status
  END;

  v_can_respond := v_can_self_accept AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection;

  v_finance_on := ludy_kernel.org_app_on(v_quote.org_id, 'finance');

  IF v_quote.status IN ('sent', 'accepted') AND v_finance_on THEN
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
    WHERE i.org_id = v_quote.org_id
      AND (v_quote.issuer_entity_id IS NULL OR i.legal_entity_id = v_quote.issuer_entity_id)
      AND i.reference_kind = 'quote'
      AND (i.reference_id = v_quote.id::text OR (v_quote.payment_code IS NOT NULL AND i.reference_id = v_quote.payment_code))
      AND i.amount = v_quote.total
      AND i.currency = v_quote.currency
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND v_effective_payment_status = 'unpaid'
          AND NOT v_order_settled
          AND NOT v_has_partial_collection
          AND (v_quote.status = 'accepted' OR v_quote.customer_response_at IS NULL)
          AND NOT v_order_cancelled
          AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, i.created_at DESC
    LIMIT 1;

    IF v_quote.currency = 'VND' AND v_quote.payment_code IS NOT NULL THEN
      IF v_quote.payment_status = 'paid' THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_quote.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_quote.payment_paid_amount, v_quote.total))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_quote.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_effective_payment_status = 'unpaid'
        AND NOT v_order_settled
        AND (v_quote.status = 'accepted' OR v_quote.customer_response_at IS NULL)
        AND NOT v_order_cancelled
        AND NOT v_has_partial_collection
        AND v_quote.issuer_entity_id IS NOT NULL
        AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today) THEN
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
        INTO v_vietqr_candidates
        FROM (
          SELECT b.bank_code, b.account_number
          FROM ludy_finance.bank_account_number b
          WHERE b.org_id = v_quote.org_id
            AND b.legal_entity_id = v_quote.issuer_entity_id
            AND b.bank_code IS NOT NULL
            AND pg_catalog.left(b.bank_account, 4) <> '1122'
          ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
          LIMIT 10
        ) c;
        IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', v_quote.payment_code,
            'amount', pg_catalog.trim_scale(v_quote.total)::text,
            'currency', 'VND',
            'candidates', v_vietqr_candidates,
            'paidAt', NULL
          );
        END IF;
      END IF;
    END IF;
  END IF;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'number', v_quote.number,
      'revision', v_quote.revision,
      'status', v_quote.status,
      'expired', v_quote.status = 'sent' AND v_quote.valid_until < v_today,
      'validUntil', v_quote.valid_until,
      'sentAt', v_quote.sent_at,
      'notes', v_quote.remarks,
      'terms', v_quote.terms,
      'currency', v_quote.currency,
      'localizationPack', COALESCE(v_quote.sent_localization_pack, 'vn'),
      'subtotal', v_quote.subtotal::text,
      'vatAmount', v_quote.vat_amount::text,
      'total', v_quote.total::text,
      'canSelfAccept', v_can_self_accept,
      'canRespond', v_can_respond,
      'acceptedByName', v_quote.accepted_by_name,
      'acceptedNote', v_quote.accepted_note,
      'acceptedAt', CASE WHEN v_quote.accepted_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.accepted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'customerResponseAction', v_quote.customer_response_action,
      'customerResponseReasonCode', v_quote.customer_response_reason_code,
      'customerResponseNote', NULL,
      'customerResponseAt', CASE WHEN v_quote.customer_response_at IS NOT NULL
        THEN pg_catalog.to_char(v_quote.customer_response_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paymentStatus', v_effective_payment_status,
      'paymentPaidAt', CASE
        WHEN v_quote.payment_paid_at IS NOT NULL
          THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        WHEN v_order_payment_status = 'paid' AND v_order_payment_paid_at IS NOT NULL
          THEN pg_catalog.to_char(v_order_payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'seller', CASE WHEN v_quote.seller_name IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'name', v_quote.seller_name,
          'taxCode', v_quote.seller_tax_code,
          'address', v_quote.seller_address,
          'phone', v_quote.seller_phone,
          'email', v_quote.seller_email,
          'bankNote', CASE WHEN v_effective_payment_status = 'unpaid' AND NOT v_order_settled AND NOT v_has_partial_collection THEN v_quote.seller_bank_note ELSE NULL END)
        ELSE (
        SELECT pg_catalog.jsonb_build_object(
          'name', coalesce(e.name, t.name),
          'taxCode', e.tax_code,
          'address', t.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', CASE WHEN v_effective_payment_status = 'unpaid' AND NOT v_order_settled AND NOT v_has_partial_collection THEN s.bank_note ELSE NULL END)
        FROM ludy_kernel.tenant t
        LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = t.org_id AND e.id = v_quote.issuer_entity_id
        LEFT JOIN ludy_crm.quote_setting s ON s.org_id = t.org_id
        WHERE t.org_id = v_quote.org_id) END,
      'hasLogo', EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = v_quote.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
          AND f.id = CASE WHEN v_quote.seller_logo_frozen THEN v_quote.seller_logo_file_id
                          ELSE (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_quote.org_id) END),
      'buyer', pg_catalog.jsonb_build_object('name', v_quote.buyer_name, 'taxCode', v_quote.buyer_tax_code, 'address', v_quote.buyer_address),
      'lines', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'lineNo', l.line_no,
          'kind', l.kind,
          'description', l.description,
          'unit', l.unit,
          'quantity', l.quantity::text,
          'unitPrice', l.unit_price::text,
          'discountPercent', l.discount_percent::text,
          'vatRate', l.vat_rate,
          'amount', l.amount::text,
          'vatAmount', l.vat_amount::text,
          'optional', l.optional,
          'selected', CASE
            WHEN v_quote.status = 'accepted' AND v_quote.accepted_line_nos IS NOT NULL THEN (l.kind = 'text' OR l.line_no = ANY(v_quote.accepted_line_nos))
            ELSE l.selected
          END) ORDER BY l.line_no)
        FROM ludy_crm.quote_line l
        WHERE l.org_id = v_quote.org_id AND l.quote_id = v_quote.id), '[]'::jsonb),
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr));
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_view(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_view(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_crm.sales_order_link_logo(p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.sales_order_link;
  v_order ludy_crm.sales_order;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.sales_order_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant t
    WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')
  ) THEN
    RETURN NULL;
  END IF;
  SELECT o.* INTO v_order FROM ludy_crm.sales_order o
  WHERE o.org_id = v_link.org_id AND o.id = v_link.order_id;
  IF v_order.id IS NULL OR v_order.status NOT IN ('confirmed', 'cancelled') THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.party p
    WHERE p.org_id = v_order.org_id AND p.id = v_order.party_id AND p.erased_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;
  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'storageKey', f.storage_key,
      'generation', f.generation,
      'sha256', f.sha256,
      'contentType', f.content_type,
      'sizeBytes', f.size_bytes
    )
    FROM ludy_kernel.file f
    WHERE f.org_id = v_order.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
      AND f.id = COALESCE(
        (SELECT q.seller_logo_file_id FROM ludy_crm.quote q WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id AND q.seller_logo_frozen),
        (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_order.org_id)
      )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_logo(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_logo(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_logo(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Restate ludy_kernel.org_purge(integer) adding ludy_crm.sales_order_link ahead of ludy_crm.sales_order
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12303 org_purge restates the full cross-module table list from 20270606190000_ludy_projects_site_logs.sql to delete ludy_crm.sales_order_link ahead of ludy_crm.sales_order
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
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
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
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.landing_page_submission', 'ludy_social.landing_page',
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

-- migration-lint: cross-module #12303 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12303 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12303 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12303 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
