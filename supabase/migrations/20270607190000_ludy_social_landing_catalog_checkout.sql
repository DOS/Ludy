-- SPDX-License-Identifier: AGPL-3.0-only
-- Self-Service Mini-Catalog and Direct VietQR Order Checkout on Landing Pages (Issue #12504, Wave G1):
--   1. Creates tenant table `ludy_social.landing_page_catalog_item` (up to 12 items per page enforced by
--      `sort_order BETWEEN 0 AND 11` + `UNIQUE (org_id, page_id, sort_order)`, `NUMERIC(20,4)` unit_price,
--      `apply_tenant_rls`, composite FK to `ludy_kernel.file` ON DELETE SET NULL).
--   2. Adds `catalog_enabled` & `checkout_cta_label` to `ludy_social.landing_page`, and PII-free
--      `submission_kind` & `sales_order_id` to `ludy_social.landing_page_submission`.
--   3. Widens `ludy_crm.sales_order` for `pending_confirmation` status, `'landing_page'` source_channel,
--      `landing_page_id`, `GRANT UPDATE (confirmed_at)`, updated `sales_order_guard()`, `sales_order_link_insert`,
--      `ludy_crm.public_page_org('order_link', ...)`, `ludy_crm.sales_order_link_view`, and `sales_order_link_logo`.
--   4. Restates `ludy_social.landing_page_view` & `ludy_social.landing_page_file` (authorizing catalog item images),
--      and adds public `SECURITY DEFINER` RPCs `ludy_social.landing_page_promo_preview(text, jsonb)` and
--      `ludy_social.landing_page_checkout(text, jsonb, text)` enforcing BOTH `org_app_on(..., 'social')` AND
--      `org_app_on(..., 'crm')` (ludy_app EXECUTE only).
--   5. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270607160000_ludy_sign_member_ca_connection.sql`,
--      inserting `'ludy_social.landing_page_catalog_item'` in `v_social` right ahead of `'ludy_social.landing_page_submission'`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_social.landing_page_catalog_item
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_social.landing_page_catalog_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  page_id uuid NOT NULL,
  sort_order smallint NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 11),
  source_kind text NOT NULL CHECK (source_kind IN ('quote_preset', 'stock_item', 'custom')),
  source_id uuid,
  display_title text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(display_title)) BETWEEN 1 AND 160),
  description text CHECK (description IS NULL OR pg_catalog.char_length(description) <= 400),
  unit text CHECK (unit IS NULL OR pg_catalog.char_length(pg_catalog.btrim(unit)) BETWEEN 1 AND 30),
  media_file_id uuid,
  unit_price numeric(20, 4) NOT NULL CHECK (unit_price > 0),
  currency text NOT NULL DEFAULT 'VND' REFERENCES ludy_kernel.currency (code),
  vat_rate text NOT NULL DEFAULT '0%' CHECK (vat_rate IN ('0%', '5%', '8%', '10%', 'exempt')),
  max_qty integer NOT NULL DEFAULT 10 CHECK (max_qty BETWEEN 1 AND 999),
  active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT landing_page_catalog_item_page_fk FOREIGN KEY (org_id, page_id) REFERENCES ludy_social.landing_page (org_id, id) ON DELETE CASCADE,
  CONSTRAINT landing_page_catalog_item_page_sort_uq UNIQUE (org_id, page_id, sort_order),
  CONSTRAINT landing_page_catalog_item_media_fk FOREIGN KEY (org_id, media_file_id) REFERENCES ludy_kernel.file (org_id, id) ON DELETE SET NULL (media_file_id),
  CONSTRAINT landing_page_catalog_item_source_ck CHECK (source_kind <> 'custom' OR source_id IS NULL)
);

CREATE INDEX IF NOT EXISTS landing_page_catalog_item_media_idx
  ON ludy_social.landing_page_catalog_item (org_id, media_file_id)
  WHERE media_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS landing_page_catalog_item_active_idx
  ON ludy_social.landing_page_catalog_item (org_id, page_id, sort_order)
  WHERE active;

-- migration-lint: cross-module #12504 apply standard tenant RLS and agent_write_guard to ludy_social.landing_page_catalog_item
SELECT ludy_kernel.apply_tenant_rls('ludy_social.landing_page_catalog_item');

-- ============================================================================
-- 2. Extend ludy_social.landing_page and ludy_social.landing_page_submission
-- ============================================================================
ALTER TABLE ludy_social.landing_page
  ADD COLUMN IF NOT EXISTS catalog_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS checkout_cta_label text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page'::regclass
      AND conname = 'landing_page_checkout_cta_label_check'
  ) THEN
    ALTER TABLE ludy_social.landing_page
      ADD CONSTRAINT landing_page_checkout_cta_label_check
      CHECK (checkout_cta_label IS NULL OR pg_catalog.char_length(pg_catalog.btrim(checkout_cta_label)) BETWEEN 1 AND 60);
  END IF;
END $$;

ALTER TABLE ludy_social.landing_page_submission
  ADD COLUMN IF NOT EXISTS submission_kind text NOT NULL DEFAULT 'lead',
  ADD COLUMN IF NOT EXISTS sales_order_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.landing_page_submission'::regclass
      AND conname = 'landing_page_submission_kind_check'
  ) THEN
    ALTER TABLE ludy_social.landing_page_submission
      ADD CONSTRAINT landing_page_submission_kind_check
      CHECK (submission_kind IN ('lead', 'order'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS landing_page_submission_order_idx
  ON ludy_social.landing_page_submission (org_id, page_id, sales_order_id)
  WHERE sales_order_id IS NOT NULL;

-- ============================================================================
-- 3. Extend ludy_crm.sales_order for pending_confirmation & landing_page source
-- ============================================================================
-- migration-lint: cross-module #12504 add non-PII landing_page_id reference on ludy_crm.sales_order for self-service landing-page orders
ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS landing_page_id uuid;

-- migration-lint: cross-module #12504 widen ludy_crm.sales_order status and source_channel CHECK constraints for pending_confirmation and landing_page
DO $$
BEGIN
  -- migration-lint: cross-module #12504 drop legacy sales_order_status_check to add pending_confirmation
  ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_status_check;
  -- migration-lint: cross-module #12504 add widened sales_order_status_check including pending_confirmation
  ALTER TABLE ludy_crm.sales_order
    ADD CONSTRAINT sales_order_status_check
    CHECK (status IN ('pending_confirmation', 'confirmed', 'cancelled'));

  -- migration-lint: cross-module #12504 drop legacy sales_order_source_channel_check to add landing_page
  ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_source_channel_check;
  -- migration-lint: cross-module #12504 add widened sales_order_source_channel_check including landing_page
  ALTER TABLE ludy_crm.sales_order
    ADD CONSTRAINT sales_order_source_channel_check
    CHECK (source_channel IS NULL OR source_channel IN (
      'zalo_oa', 'facebook_page', 'instagram', 'whatsapp', 'telegram',
      'threads', 'youtube', 'google_business', 'tiktok_shop', 'email',
      'bio_inquiry', 'web_chat', 'landing_page', 'sandbox'
    ));
END $$;

-- migration-lint: cross-module #12504 index landing_page_id on ludy_crm.sales_order
CREATE INDEX IF NOT EXISTS sales_order_landing_page_idx
  ON ludy_crm.sales_order (org_id, landing_page_id, created_at DESC, id DESC)
  WHERE landing_page_id IS NOT NULL;

-- migration-lint: cross-module #12504 grant tenant UPDATE on confirmed_at so crm.sales_order.confirm can stamp confirmation time
GRANT UPDATE (confirmed_at) ON ludy_crm.sales_order TO ludy_tenant;

-- migration-lint: cross-module #12504 allow issuing public order links on pending_confirmation self-service orders as well as confirmed orders
DROP POLICY IF EXISTS sales_order_link_insert ON ludy_crm.sales_order_link;
-- migration-lint: cross-module #12504 recreate sales_order_link_insert admitting pending_confirmation and confirmed orders
CREATE POLICY sales_order_link_insert ON ludy_crm.sales_order_link AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = sales_order_link.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN ('owner', 'admin', 'member'))
      AND EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = sales_order_link.org_id AND o.id = sales_order_link.order_id AND o.status IN ('pending_confirmation', 'confirmed'))
      AND sales_order_link.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND sales_order_link.created_at BETWEEN pg_catalog.now() - pg_catalog.make_interval(mins => 1) AND pg_catalog.now() + pg_catalog.make_interval(mins => 1)
      AND sales_order_link.revoked_at IS NULL AND sales_order_link.first_viewed_at IS NULL AND sales_order_link.views = 0));

-- Restate ludy_crm.sales_order_guard() whole from 20270607020000_ludy_crm_order_payment_link.sql,
-- adding human-only pending_confirmation -> confirmed transition and pending_confirmation -> cancelled
-- while preserving strictly human-only paid confirmation on confirmed orders.
-- migration-lint: cross-module #12504 restate ludy_crm.sales_order_guard for pending_confirmation -> confirmed and cancelled transitions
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
  -- Human confirmation of a self-service pending_confirmation order (#12504).
  IF OLD.status = 'pending_confirmation' AND NEW.status = 'confirmed' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'ORDER_CONFIRM_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may confirm a pending self-service order';
    END IF;
    IF (v_new - 'status' - 'confirmed_at') IS DISTINCT FROM (v_old - 'status' - 'confirmed_at')
       OR NEW.confirmed_at IS NULL THEN
      RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'confirming a pending order changes status and confirmed_at only';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('pending_confirmation', 'confirmed') AND NEW.status = 'cancelled' THEN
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
  IF OLD.status IN ('pending_confirmation', 'confirmed') AND NEW.status = OLD.status THEN
    -- One-time lazy payment_code backfill for legacy confirmed VND orders created before #12303.
    IF OLD.status = 'confirmed' AND OLD.payment_code IS NULL AND NEW.payment_code IS NOT NULL THEN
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
    ELSIF OLD.status = 'confirmed' AND OLD.payment_status IN ('unpaid', 'proposed') AND NEW.payment_status = 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human can confirm order payment';
      END IF;
      IF (v_new - v_pay_paid_cols) IS DISTINCT FROM (v_old - v_pay_paid_cols) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'confirming payment changes only the paid columns';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order does not change except for confirmation, payment state transitions, or a single cancellation';
END $$;
-- migration-lint: cross-module #12504 revoke PUBLIC execute on restated ludy_crm.sales_order_guard
REVOKE ALL ON FUNCTION ludy_crm.sales_order_guard() FROM PUBLIC;

-- Restate ludy_crm.public_page_org(text, text) from 20270607110000_ludy_crm_customer_portal.sql
-- so 'order_link' admits pending_confirmation self-service orders (#12504).
-- migration-lint: cross-module #12504 restate ludy_crm.public_page_org so order_link allows pending_confirmation self-service orders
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
      AND o.status IN ('pending_confirmation', 'confirmed', 'cancelled');
    RETURN v_org;
  ELSIF p_kind = 'customer_portal_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    WITH RECURSIVE link_row AS (
      SELECT l.org_id, l.party_id
      FROM ludy_crm.customer_portal_link l
      JOIN ludy_kernel.tenant t
        ON t.org_id = l.org_id
       AND t.status = 'active'
       AND ludy_kernel.org_app_on(t.org_id, 'crm')
      WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
        AND l.revoked_at IS NULL
        AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now())
      LIMIT 1
    ),
    party_chain(org_id, id, duplicate_of, erased_at, depth) AS (
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, 1
      FROM link_row lr
      JOIN ludy_kernel.party p
        ON p.org_id = lr.org_id
       AND p.id = lr.party_id
      WHERE p.erased_at IS NULL
      UNION ALL
      SELECT p.org_id, p.id, p.duplicate_of, p.erased_at, pc.depth + 1
      FROM party_chain pc
      JOIN ludy_kernel.party p
        ON p.org_id = pc.org_id
       AND p.id = pc.duplicate_of
      WHERE pc.depth < 10
        AND p.erased_at IS NULL
    )
    SELECT pc.org_id INTO v_org
    FROM party_chain pc
    WHERE pc.duplicate_of IS NULL
    ORDER BY pc.depth DESC
    LIMIT 1;
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown crm public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

-- migration-lint: cross-module #12504 restated ludy_crm.public_page_org EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM PUBLIC;
-- migration-lint: cross-module #12504 restated ludy_crm.public_page_org EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12504 restated ludy_crm.public_page_org EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12504 restated ludy_crm.public_page_org EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.public_page_org(text, text) TO ludy_app;

-- Restate ludy_crm.sales_order_link_view(text) from 20270607100000_ludy_crm_promo_codes.sql
-- to admit pending_confirmation self-service orders with VietQR, payment collection, and bankNote ready (#12504).
-- migration-lint: cross-module #12504 restate ludy_crm.sales_order_link_view for pending_confirmation self-service orders with VietQR ready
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
            WHEN v_order.status IN ('pending_confirmation', 'confirmed') AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection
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

-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_view EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_view(text) TO ludy_app;

-- Restate ludy_crm.sales_order_link_logo(text) so pending_confirmation orders also render the seller logo (#12504).
-- migration-lint: cross-module #12504 restate ludy_crm.sales_order_link_logo to admit pending_confirmation orders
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
  IF v_order.id IS NULL OR v_order.status NOT IN ('pending_confirmation', 'confirmed', 'cancelled') THEN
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

-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_logo EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_logo(text) FROM PUBLIC;
-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_logo EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_logo EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_logo(text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12504 restated ludy_crm.sales_order_link_logo EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_logo(text) TO ludy_app;

-- ============================================================================
-- 4. Restate ludy_social.landing_page_view & landing_page_file, and create
--    ludy_social.landing_page_promo_preview & landing_page_checkout
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_social.landing_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_org_name text;
  v_email_opt_in boolean := false;
  v_web_chat_widget_key text := NULL;
  v_catalog_active boolean := false;
  v_catalog_items jsonb := '[]'::jsonb;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE p.slug = p_slug
    AND p.status = 'published';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_page.org_id;

  v_email_opt_in := v_page.email_sequence_id IS NOT NULL
    AND ludy_kernel.org_app_on(v_page.org_id, 'email')
    AND EXISTS (
      SELECT 1
      FROM ludy_email.sequence s
      JOIN ludy_email.topic tp
        ON tp.org_id = s.org_id
       AND tp.id = s.topic_id
      WHERE s.org_id = v_page.org_id
        AND s.id = v_page.email_sequence_id
        AND s.status = 'active'
        AND s.approved_content_hash IS NOT NULL
        AND s.approved_by IS NOT NULL
        AND s.approved_at IS NOT NULL
        AND tp.archived_at IS NULL
    );

  IF v_page.web_chat_enabled THEN
    SELECT w.widget_key INTO v_web_chat_widget_key
    FROM ludy_kernel.web_chat_widget w
    WHERE w.org_id = v_page.org_id
      AND w.enabled
      AND w.show_on_landing_pages
    ORDER BY w.created_at ASC, w.id ASC
    LIMIT 1;
  END IF;

  IF v_page.catalog_enabled AND ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', ci.id,
          'sortOrder', ci.sort_order,
          'displayTitle', ci.display_title,
          'description', ci.description,
          'unit', ci.unit,
          'mediaFileId', ci.media_file_id,
          'unitPrice', pg_catalog.trim_scale(ci.unit_price)::text,
          'currency', ci.currency,
          'vatRate', ci.vat_rate,
          'maxQty', ci.max_qty
        ) ORDER BY ci.sort_order ASC, ci.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_catalog_items
    FROM (
      SELECT c.*
      FROM ludy_social.landing_page_catalog_item c
      WHERE c.org_id = v_page.org_id
        AND c.page_id = v_page.id
        AND c.active
      ORDER BY c.sort_order ASC, c.id ASC
      LIMIT 12
    ) ci;
    v_catalog_active := pg_catalog.jsonb_array_length(v_catalog_items) > 0;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'pageId', v_page.id,
    'pageUpdatedAt', pg_catalog.to_char(v_page.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'slug', v_page.slug,
    'title', v_page.title,
    'orgName', v_org_name,
    'headline', v_page.headline,
    'subheadline', v_page.subheadline,
    'heroFileId', v_page.hero_file_id,
    'accent', v_page.accent,
    'benefits', v_page.benefits,
    'offerTitle', v_page.offer_title,
    'offerHighlight', v_page.offer_highlight,
    'offerNote', v_page.offer_note,
    'faqs', v_page.faqs,
    'ctaLabel', v_page.cta_label,
    'thankYouMessage', v_page.thank_you_message,
    'formFields', v_page.form_fields,
    'emailOptInEnabled', v_email_opt_in,
    'emailConsentLabel', v_page.email_consent_label,
    'webChatWidgetKey', v_web_chat_widget_key,
    'allowPromoCode', v_page.allow_promo_code,
    'catalogEnabled', v_catalog_active,
    'checkoutCtaLabel', v_page.checkout_cta_label,
    'catalogItems', v_catalog_items
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_view(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.landing_page_file(p_slug text, p_file uuid)
RETURNS TABLE (storage_key text, generation text, sha256 text, content_type text, size_bytes bigint)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_allowed boolean := false;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' OR p_file IS NULL THEN
    RETURN;
  END IF;
  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE p.slug = p_slug
    AND p.status = 'published';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_page.hero_file_id IS NOT NULL AND p_file = v_page.hero_file_id THEN
    v_allowed := true;
  ELSIF v_page.catalog_enabled AND ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_social.landing_page_catalog_item ci
      WHERE ci.org_id = v_page.org_id
        AND ci.page_id = v_page.id
        AND ci.active
        AND ci.media_file_id = p_file
    ) INTO v_allowed;
  END IF;

  IF NOT v_allowed THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT f.storage_key, f.generation, f.sha256, f.content_type, f.size_bytes::bigint
      FROM ludy_kernel.file f
     WHERE f.org_id = v_page.org_id
       AND f.id = p_file
       AND f.source = 'social'
       AND f.content_type IN ('image/jpeg', 'image/png', 'image/webp');
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_file(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_file(text, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_file(text, uuid) TO ludy_app;

-- Public promo preview for Mini-Catalog checkout (#12504):
-- Enforces BOTH org_app_on('social') AND org_app_on('crm'); returns NULL when disabled/not published/catalog off;
-- raises uniform opaque P0002 ('promo_code_invalid') on any invalid/expired/cross-org/exhausted/min-order promo.
CREATE OR REPLACE FUNCTION ludy_social.landing_page_promo_preview(p_slug text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_expired_quote_holds integer := 0;
  v_promo_discount numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid catalog preview' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    v_qty := v_qty_text::integer;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_cat.unit_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
      AND pc.status = 'active'
      AND (pc.starts_at IS NULL OR pc.starts_at <= pg_catalog.now())
      AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
      AND (pc.currency IS NULL OR pc.currency = v_currency)
      AND (pc.min_order_amount IS NULL OR v_subtotal >= pc.min_order_amount);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'valid', true,
    'promoCode', v_promo_code,
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'discountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'total', pg_catalog.trim_scale(v_total)::text
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) TO ludy_app;

-- Public self-service checkout for Mini-Catalog (#12504):
-- Enforces BOTH org_app_on('social') AND org_app_on('crm'); creates ONLY a pending_confirmation
-- ludy_crm.sales_order (NEVER posts ledger, invoice, or stock), atomically redeems optional Wave F1
-- promo code, creates sales_order_link from caller-supplied SHA-256 token digest, records PII-free
-- landing_page_submission, and enqueues zero-PII landing_page_checkout notice for worker finalization.
CREATE OR REPLACE FUNCTION ludy_social.landing_page_checkout(p_slug text, p_payload jsonb, p_token_sha256 text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_buyer_name text;
  v_email text;
  v_phone text;
  v_phone_k text;
  v_shipping_address text;
  v_note text;
  v_consent text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_at_pos integer;
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_resolved_lines jsonb := '[]'::jsonb;
  v_line_no smallint := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_promo_code_id uuid := NULL;
  v_promo_code_applied text := NULL;
  v_promo_discount numeric(20, 4) := 0;
  v_expired_quote_holds integer := 0;
  v_party_uses integer := 0;
  v_total numeric(20, 4) := 0;
  v_bucket text;
  v_entity_id uuid;
  v_party_id uuid;
  v_party_ids uuid[];
  v_order_id uuid := ludy_kernel.uuid_v7();
  v_alloc record;
  v_year text;
  v_order_number text;
  v_payment_code text := NULL;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_seed bytea;
  v_cand text;
  v_attempt integer;
  v_i integer;
  v_submission_id uuid;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_page_id := pg_catalog.btrim(COALESCE(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(COALESCE(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at <> '' THEN
    IF NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
      RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
       <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
      RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_buyer_name := pg_catalog.btrim(COALESCE(p_payload ->> 'buyerName', COALESCE(p_payload ->> 'name', '')));
  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(COALESCE(p_payload ->> 'phone', ''));
  v_shipping_address := pg_catalog.btrim(COALESCE(p_payload ->> 'shippingAddress', ''));
  v_note := pg_catalog.btrim(COALESCE(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(COALESCE(p_payload ->> 'consentVersion', ''));
  v_utm_source := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'referrerHost', ''))), '');

  -- Keep UTM/referrer attribution strictly non-PII.
  IF v_utm_source IS NOT NULL AND (pg_catalog.length(v_utm_source) > 80 OR v_utm_source !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_source ~ '[0-9]{7,}') THEN
    v_utm_source := NULL;
  END IF;
  IF v_utm_medium IS NOT NULL AND (pg_catalog.length(v_utm_medium) > 80 OR v_utm_medium !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_medium ~ '[0-9]{7,}') THEN
    v_utm_medium := NULL;
  END IF;
  IF v_utm_campaign IS NOT NULL AND (pg_catalog.length(v_utm_campaign) > 80 OR v_utm_campaign !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_campaign ~ '[0-9]{7,}') THEN
    v_utm_campaign := NULL;
  END IF;
  IF v_utm_content IS NOT NULL AND (pg_catalog.length(v_utm_content) > 80 OR v_utm_content !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_content ~ '[0-9]{7,}') THEN
    v_utm_content := NULL;
  END IF;
  IF v_utm_term IS NOT NULL AND (pg_catalog.length(v_utm_term) > 80 OR v_utm_term !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_term ~ '[0-9]{7,}') THEN
    v_utm_term := NULL;
  END IF;
  IF v_referrer_host IS NOT NULL AND (pg_catalog.length(v_referrer_host) > 253 OR v_referrer_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$') THEN
    v_referrer_host := NULL;
  END IF;

  v_at_pos := pg_catalog.strpos(v_email, '@');
  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_buyer_name) NOT BETWEEN 1 AND 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_shipping_address) > 400
     OR pg_catalog.length(v_note) > 500
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  -- Validate and price selected catalog items from server-side catalog definitions ONLY (never trusting client prices).
  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    v_qty := v_qty_text::integer;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_cat.unit_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
    v_line_no := v_line_no + 1;
    v_resolved_lines := v_resolved_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineNo', v_line_no,
        'description', v_cat.display_title,
        'unit', v_cat.unit,
        'quantity', v_qty,
        'unitPrice', v_cat.unit_price,
        'vatRate', v_cat.vat_rate,
        'amount', v_line_amount,
        'vatAmount', v_line_vat,
        'stockItemId', CASE WHEN v_cat.source_kind = 'stock_item' THEN v_cat.source_id ELSE NULL END
      )
    );
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  -- Serialize per landing page so the hourly cap holds under concurrent checkouts.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > v_now - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  -- Resolve org's default legal entity for numbering & VietQR bank lookup.
  SELECT le.id INTO v_entity_id
  FROM ludy_kernel.legal_entity le
  WHERE le.org_id = v_page.org_id
  ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
  LIMIT 1;
  IF v_entity_id IS NULL THEN
    RAISE EXCEPTION 'ORG_DEFAULT_ENTITY_MISSING' USING ERRCODE = '55000';
  END IF;

  -- Resolve or create canonical non-erased party (match by phone_key first, then lower(btrim(email))).
  v_party_id := NULL;
  IF v_phone <> '' THEN
    v_phone_k := ludy_kernel.phone_key(v_phone);
    IF v_phone_k IS NOT NULL THEN
      SELECT canonical.id INTO v_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party canonical
        ON canonical.org_id = p.org_id
       AND canonical.id = COALESCE(p.duplicate_of, p.id)
      WHERE p.org_id = v_page.org_id
        AND p.phone IS NOT NULL
        AND ludy_kernel.phone_key(p.phone) = v_phone_k
        AND p.erased_at IS NULL
        AND canonical.erased_at IS NULL
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1;
    END IF;
  END IF;
  IF v_party_id IS NULL AND v_email <> '' THEN
    SELECT canonical.id INTO v_party_id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party canonical
      ON canonical.org_id = p.org_id
     AND canonical.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = v_page.org_id
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
      AND p.erased_at IS NULL
      AND canonical.erased_at IS NULL
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  IF v_party_id IS NULL THEN
    INSERT INTO ludy_kernel.party (
      org_id, kind, name, phone, phone_trust, email, email_trust, address, source_trust, actor_origin, tainted
    )
    VALUES (
      v_page.org_id,
      'person',
      v_buyer_name,
      NULLIF(v_phone, ''),
      CASE WHEN v_phone <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_email, ''),
      CASE WHEN v_email <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_shipping_address, ''),
      'external',
      'ui',
      true
    )
    RETURNING id INTO v_party_id;
  END IF;

  -- Atomic Wave F1 promo validation & reservation under FOR UPDATE row lock (only when allow_promo_code is enabled).
  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
    FOR UPDATE;
    IF NOT FOUND
       OR v_promo.status <> 'active'
       OR (v_promo.starts_at IS NOT NULL AND v_promo.starts_at > v_now)
       OR (v_promo.expires_at IS NOT NULL AND v_promo.expires_at <= v_now)
       OR (v_promo.currency IS NOT NULL AND v_promo.currency <> v_currency)
       OR (v_promo.min_order_amount IS NOT NULL AND v_subtotal < v_promo.min_order_amount) THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < v_today;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.max_uses_per_party IS NOT NULL THEN
      SELECT COALESCE(pg_catalog.array_agg(p.id), ARRAY[v_party_id]::uuid[]) INTO v_party_ids
      FROM ludy_kernel.party p
      WHERE p.org_id = v_page.org_id
        AND (p.id = v_party_id OR p.duplicate_of = v_party_id);
      SELECT pg_catalog.count(*)::int INTO v_party_uses
      FROM ludy_crm.promo_redemption pr
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.party_id = ANY(v_party_ids)
        AND pr.status = 'applied'
        AND NOT (pr.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < v_today);
      IF v_party_uses >= v_promo.max_uses_per_party THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    v_promo_code_id := v_promo.id;
    v_promo_code_applied := v_promo.code;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  -- Allocate gapless DH-YYYY-NNNN order number in the org's default legal entity.
  SELECT a.period_key, a.number INTO v_alloc
  FROM ludy_kernel.number_allocate(v_page.org_id, v_entity_id, 'crm.sales_order', v_today, 'crm.sales_order', v_order_id) a;
  v_year := CASE WHEN v_alloc.period_key ~ '^[0-9]{4}' THEN pg_catalog.substr(v_alloc.period_key, 1, 4) ELSE pg_catalog.to_char(v_today, 'YYYY') END;
  v_order_number := 'DH-' OPERATOR(pg_catalog.||) v_year OPERATOR(pg_catalog.||) '-' OPERATOR(pg_catalog.||)
    CASE
      WHEN pg_catalog.length(v_alloc.number::text) >= 4 THEN v_alloc.number::text
      ELSE pg_catalog.lpad(v_alloc.number::text, 4, '0')
    END;

  -- Allocate unique VND VietQR payment transfer code (^LDYDH[A-Z0-9]{8}$).
  IF v_currency = 'VND' THEN
    FOR v_attempt IN 1..8 LOOP
      v_seed := pg_catalog.sha256(
        pg_catalog.convert_to(v_order_id::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) v_attempt::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) pg_catalog.gen_random_uuid()::text, 'UTF8')
      );
      v_cand := 'LDYDH';
      FOR v_i IN 0..7 LOOP
        v_cand := v_cand OPERATOR(pg_catalog.||) pg_catalog.substr(v_alphabet, (pg_catalog.get_byte(v_seed, v_i) % 32) + 1, 1);
      END LOOP;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order o
        WHERE o.org_id = v_page.org_id AND o.payment_code = v_cand
      ) THEN
        v_payment_code := v_cand;
        EXIT;
      END IF;
    END LOOP;
    IF v_payment_code IS NULL THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_CODE_EXHAUSTED' USING ERRCODE = '53000';
    END IF;
  END IF;

  -- Create ONLY a pending_confirmation sales_order (NEVER posts ledger, invoice, or stock).
  INSERT INTO ludy_crm.sales_order (
    org_id, id, quote_id, deal_id, party_id, issuer_entity_id,
    number, order_date, status, currency,
    buyer_name, buyer_tax_code, buyer_address, buyer_email,
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, total,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_total,
    v_payment_code, 'unpaid',
    NULL, NULL, 'landing_page', v_page.id,
    v_page.created_by
  );

  INSERT INTO ludy_crm.sales_order_line (
    org_id, order_id, line_no, kind, description, unit,
    quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id
  )
  SELECT
    v_page.org_id,
    v_order_id,
    (l ->> 'lineNo')::smallint,
    'item',
    l ->> 'description',
    NULLIF(l ->> 'unit', ''),
    (l ->> 'quantity')::numeric(20, 6),
    (l ->> 'unitPrice')::numeric(24, 8),
    0,
    CASE WHEN (l ->> 'vatRate') = 'exempt' THEN 'KCT' ELSE (l ->> 'vatRate') END,
    (l ->> 'amount')::numeric(20, 4),
    (l ->> 'vatAmount')::numeric(20, 4),
    CASE WHEN NULLIF(l ->> 'stockItemId', '') IS NOT NULL THEN (l ->> 'stockItemId')::uuid ELSE NULL END
  FROM pg_catalog.jsonb_array_elements(v_resolved_lines) AS l;

  IF v_note <> '' THEN
    INSERT INTO ludy_crm.sales_order_line (
      org_id, order_id, line_no, kind, description, unit,
      quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id
    )
    VALUES (
      v_page.org_id,
      v_order_id,
      (v_line_no + 1)::smallint,
      'text',
      pg_catalog.left(v_note, 500),
      NULL,
      NULL,
      NULL,
      0,
      NULL,
      0,
      0,
      NULL
    );
  END IF;

  IF v_promo_code_id IS NOT NULL THEN
    UPDATE ludy_crm.promo_code
    SET redemption_count = redemption_count + 1,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_promo_code_id;

    INSERT INTO ludy_crm.promo_redemption (
      org_id, promo_code_id, target_kind, quote_id, sales_order_id, party_id,
      currency, order_subtotal, discount_amount, status, applied_by
    )
    VALUES (
      v_page.org_id, v_promo_code_id, 'sales_order', NULL, v_order_id, v_party_id,
      v_currency, v_subtotal, v_promo_discount, 'applied', v_page.created_by
    );
  END IF;

  -- Issue public capability-token order link (30 days; raw token never stored in Postgres).
  INSERT INTO ludy_crm.sales_order_link (
    org_id, order_id, token_sha256, expires_at, created_by
  )
  VALUES (
    v_page.org_id, v_order_id, p_token_sha256, v_now + interval '30 days', v_page.created_by
  );

  -- Record strictly PII-free order submission row.
  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, party_id, sales_order_id, promo_code_id,
    submission_kind, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, v_party_id, v_order_id, v_promo_code_id,
    'order', 'queued', v_consent, false,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id INTO v_submission_id;

  -- Enqueue ZERO-PII worker notice for Wave F4 attribution, loyalty rollup, activity log, and Dy wake.
  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'orgId', v_page.org_id,
      'submissionId', v_submission_id,
      'pageId', v_page.id,
      'pageSlug', v_page.slug,
      'orderId', v_order_id,
      'partyId', v_party_id,
      'placedOn', v_today::text,
      'amount', pg_catalog.trim_scale(v_total)::text,
      'currency', v_currency,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page_checkout', v_bucket, v_body);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orderId', v_order_id,
    'orderNumber', v_order_number,
    'submissionId', v_submission_id,
    'status', 'pending_confirmation',
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'promoCode', v_promo_code_applied,
    'promoDiscountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'paymentCode', v_payment_code
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;

-- ============================================================================
-- 5. Restate ludy_kernel.org_purge(integer) verbatim from
--    20270607160000_ludy_sign_member_ca_connection.sql adding
--    'ludy_social.landing_page_catalog_item' ahead of 'ludy_social.landing_page_submission'.
-- ============================================================================
-- migration-lint: cross-module #12504 org_purge restates the full cross-module table list from 20270607160000_ludy_sign_member_ca_connection.sql to delete ludy_social.landing_page_catalog_item ahead of ludy_social.landing_page_submission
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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

-- migration-lint: cross-module #12504 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12504 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12504 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12504 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;

-- ============================================================================
-- 8. Restate ludy_kernel.conversation_inbound_claim(integer, integer)
--    so dropped (poison/expired) landing_page_checkout notices also preserve
--    ONLY PII-free {orgId, submissionId} metadata so the worker marks the
--    landing_page_submission row 'failed' (#12504).
-- ============================================================================
-- migration-lint: cross-module #12504 restate conversation_inbound_claim to preserve PII-free {orgId, submissionId} for dropped landing_page_checkout notices alongside landing_page while keeping p_limit clamp and ludy_worker-only EXECUTE
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_inbound_claim(p_limit integer, p_lease_seconds integer)
RETURNS TABLE (seq bigint, provider text, body bytea, attempts integer, dropped boolean, reason text, received_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_rec record;
  v_json jsonb;
BEGIN
  FOR v_rec IN
    WITH due AS (
      SELECT p.seq, (p.received_at < pg_catalog.now() - pg_catalog.make_interval(days => 7)) AS stale
      FROM ludy_kernel.conversation_inbound_pending p
      WHERE p.claimed_until IS NULL OR p.claimed_until < pg_catalog.now() OR p.received_at < pg_catalog.now() - pg_catalog.make_interval(days => 7)
      ORDER BY p.seq LIMIT LEAST(GREATEST(COALESCE(p_limit, 1), 1), 1000) FOR UPDATE SKIP LOCKED
    ), expired AS (
      DELETE FROM ludy_kernel.conversation_inbound_pending p USING due WHERE p.seq = due.seq AND due.stale
      RETURNING p.seq, p.provider, p.body, p.attempts, p.received_at
    ), poison AS (
      DELETE FROM ludy_kernel.conversation_inbound_pending p USING due WHERE p.seq = due.seq AND NOT due.stale AND p.attempts >= 5
      RETURNING p.seq, p.provider, p.body, p.attempts, p.received_at
    ), taken AS (
      UPDATE ludy_kernel.conversation_inbound_pending p
      SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(secs => p_lease_seconds), attempts = p.attempts + 1
      FROM due WHERE p.seq = due.seq AND NOT due.stale AND p.attempts < 5
      RETURNING p.seq, p.provider, p.body, p.attempts, p.received_at
    )
    SELECT t.seq, t.provider, t.body, t.attempts, false AS dropped, NULL::text AS reason, t.received_at FROM taken t
    UNION ALL
    SELECT d.seq, d.provider, CASE WHEN d.provider IN ('landing_page', 'landing_page_checkout') THEN d.body ELSE NULL::bytea END, d.attempts, true AS dropped, 'poison'::text AS reason, d.received_at FROM poison d
    UNION ALL
    SELECT e.seq, e.provider, CASE WHEN e.provider IN ('landing_page', 'landing_page_checkout') THEN e.body ELSE NULL::bytea END, e.attempts, true AS dropped, 'expired'::text AS reason, e.received_at FROM expired e
    ORDER BY 1
  LOOP
    seq := v_rec.seq;
    provider := v_rec.provider;
    attempts := v_rec.attempts;
    dropped := v_rec.dropped;
    reason := v_rec.reason;
    received_at := v_rec.received_at;
    IF NOT v_rec.dropped THEN
      body := v_rec.body;
    ELSIF v_rec.provider IN ('landing_page', 'landing_page_checkout') AND v_rec.body IS NOT NULL THEN
      body := NULL;
      BEGIN
        v_json := pg_catalog.convert_from(v_rec.body, 'UTF8')::jsonb;
        IF pg_catalog.jsonb_typeof(v_json) = 'object'
           AND pg_catalog.jsonb_typeof(v_json -> 'orgId') = 'string'
           AND pg_catalog.jsonb_typeof(v_json -> 'submissionId') = 'string' THEN
          body := pg_catalog.convert_to(
            pg_catalog.jsonb_build_object(
              'orgId', v_json ->> 'orgId',
              'submissionId', v_json ->> 'submissionId'
            )::text,
            'UTF8'
          );
        END IF;
      EXCEPTION WHEN others THEN
        body := NULL;
      END;
    ELSE
      body := NULL;
    END IF;
    RETURN NEXT;
  END LOOP;
END $$;

-- migration-lint: cross-module #12504 restated conversation_inbound_claim EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) FROM PUBLIC;
-- migration-lint: cross-module #12504 restated conversation_inbound_claim EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12504 restated conversation_inbound_claim EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12504 restated conversation_inbound_claim EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_inbound_claim(integer, integer) TO ludy_worker;
