-- SPDX-License-Identifier: AGPL-3.0-only
-- Direct Sales Orders from Inbox / Chat Commerce (Wave D1, #12121):
-- 1. Allows direct sales orders without a prior quote or deal by making quote_id and deal_id nullable
--    (while enforcing quote_id IS NULL OR deal_id IS NOT NULL, and keeping UNIQUE (org_id, quote_id)
--    which in PostgreSQL NULLS DISTINCT allows multiple direct orders with NULL quote_id while preserving
--    one-order-per-quote uniqueness and the FK-supporting index).
-- 2. Adds non-PII source attribution columns conversation_id (FK ludy_kernel.conversation ON DELETE SET NULL)
--    and source_channel (closed union of Inbox conversation providers, checked by check-unions.db.test.ts).
-- 3. Updates sales_order_insert RESTRICTIVE RLS policy to admit direct human-confirmed orders (quote_id IS NULL,
--    total > 0, org-scoped party, issuer entity, and optional deal/conversation) while keeping the quote-backed
--    branch unchanged.
-- 4. Updates sales_order_guard() so FK ON DELETE SET NULL (conversation_id) on conversation removal does not
--    trip ORDER_FROZEN while keeping all order fields frozen to tenant users except cancellation.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.sales_order
  ALTER COLUMN quote_id DROP NOT NULL,
  ALTER COLUMN deal_id DROP NOT NULL;

ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS conversation_id uuid,
  ADD COLUMN IF NOT EXISTS source_channel text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'sales_order_quote_deal_check'
      AND conrelid = 'ludy_crm.sales_order'::regclass
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_quote_deal_check
      CHECK (quote_id IS NULL OR deal_id IS NOT NULL) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.sales_order VALIDATE CONSTRAINT sales_order_quote_deal_check;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'sales_order_source_channel_check'
      AND conrelid = 'ludy_crm.sales_order'::regclass
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_source_channel_check
      CHECK (source_channel IS NULL OR source_channel IN (
        'zalo_oa', 'facebook_page', 'instagram', 'whatsapp', 'telegram',
        'threads', 'youtube', 'google_business', 'tiktok_shop', 'email',
        'bio_inquiry', 'sandbox'
      )) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.sales_order VALIDATE CONSTRAINT sales_order_source_channel_check;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'sales_order_conversation_fk'
      AND conrelid = 'ludy_crm.sales_order'::regclass
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_conversation_fk
      FOREIGN KEY (org_id, conversation_id)
      REFERENCES ludy_kernel.conversation (org_id, id)
      ON DELETE SET NULL (conversation_id) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.sales_order VALIDATE CONSTRAINT sales_order_conversation_fk;
END $$;

CREATE INDEX IF NOT EXISTS sales_order_conversation_idx
  ON ludy_crm.sales_order (org_id, conversation_id, created_at DESC, id DESC)
  WHERE conversation_id IS NOT NULL;

DROP POLICY IF EXISTS sales_order_insert ON ludy_crm.sales_order;
CREATE POLICY sales_order_insert ON ludy_crm.sales_order AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND sales_order.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND sales_order.status = 'confirmed' AND sales_order.cancelled_at IS NULL AND sales_order.cancel_reason IS NULL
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

CREATE OR REPLACE FUNCTION ludy_crm.sales_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order is cancelled, never deleted';
  END IF;
  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;
  IF (pg_catalog.to_jsonb(NEW) - v_keep) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep) THEN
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
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status' - 'cancelled_at' - 'cancel_reason') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status' - 'cancelled_at' - 'cancel_reason')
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
  RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order does not change but to be cancelled once';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_guard() FROM PUBLIC;
