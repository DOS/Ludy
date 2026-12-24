-- SPDX-License-Identifier: AGPL-3.0-only
-- Promo and voucher codes for Quotes, Sales Orders, and Landing Pages (Wave F1, #12387):
-- 1. ludy_crm.promo_code & ludy_crm.promo_redemption with org_id, PRIMARY KEY (org_id, id), apply_tenant_rls,
--    and atomic redemption cap constraints.
-- 2. Promo columns on ludy_crm.quote and ludy_crm.sales_order + updated ludy_crm.quote_guard().
-- 3. Optional allow_promo_code on ludy_social.landing_page, promo_code_id on ludy_social.landing_page_submission,
--    and restated ludy_social.landing_page_view / ludy_social.landing_page_submit with opaque server-side validation.
-- 4. Verbatim restated ludy_kernel.org_purge(integer) deleting promo_redemption before sales_order/quote and promo_code after.

-- ============================================================================
-- 1. ludy_crm.promo_code
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.promo_code (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{3,32}$'),
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR pg_catalog.char_length(description) <= 500),
  discount_kind text NOT NULL CHECK (discount_kind IN ('percent', 'fixed')),
  discount_value numeric(20,4) NOT NULL CHECK (discount_value > 0),
  currency text CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  min_order_amount numeric(20,4) CHECK (min_order_amount IS NULL OR min_order_amount >= 0),
  max_discount_amount numeric(20,4) CHECK (max_discount_amount IS NULL OR max_discount_amount > 0),
  starts_at timestamptz,
  expires_at timestamptz,
  max_total_uses integer CHECK (max_total_uses IS NULL OR max_total_uses >= 1),
  max_uses_per_party integer CHECK (max_uses_per_party IS NULL OR max_uses_per_party >= 1),
  redemption_count integer NOT NULL DEFAULT 0 CHECK (redemption_count >= 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT promo_code_org_code_uq UNIQUE (org_id, code),
  CONSTRAINT promo_code_percent_bounds_ck CHECK (discount_kind <> 'percent' OR discount_value <= 100),
  CONSTRAINT promo_code_fixed_currency_ck CHECK (discount_kind <> 'fixed' OR currency IS NOT NULL),
  CONSTRAINT promo_code_amount_currency_ck CHECK ((min_order_amount IS NULL AND max_discount_amount IS NULL) OR currency IS NOT NULL),
  CONSTRAINT promo_code_window_ck CHECK (starts_at IS NULL OR expires_at IS NULL OR expires_at > starts_at)
  -- max_total_uses is enforced atomically under FOR UPDATE + conditional UPDATE in reservePromoCode()
  -- so a quote revision draft can temporarily hold the superseded quote's slot until send or delete.
);

CREATE INDEX IF NOT EXISTS promo_code_org_status_idx
  ON ludy_crm.promo_code (org_id, status, created_at DESC, id DESC);

-- migration-lint: cross-module #12387 apply standard tenant RLS and agent_write_guard to ludy_crm.promo_code
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.promo_code');

-- ============================================================================
-- 2. ludy_crm.promo_redemption
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.promo_redemption (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  promo_code_id uuid NOT NULL,
  target_kind text NOT NULL CHECK (target_kind IN ('quote', 'sales_order')),
  quote_id uuid,
  sales_order_id uuid,
  party_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  order_subtotal numeric(20,4) NOT NULL CHECK (order_subtotal >= 0),
  discount_amount numeric(20,4) NOT NULL CHECK (discount_amount > 0),
  status text NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'released')),
  applied_by uuid NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  released_by uuid,
  released_at timestamptz,
  release_reason text CHECK (release_reason IS NULL OR pg_catalog.char_length(release_reason) <= 200),
  PRIMARY KEY (org_id, id),
  CONSTRAINT promo_redemption_promo_fk FOREIGN KEY (org_id, promo_code_id) REFERENCES ludy_crm.promo_code (org_id, id),
  CONSTRAINT promo_redemption_quote_fk FOREIGN KEY (org_id, quote_id) REFERENCES ludy_crm.quote (org_id, id) ON DELETE SET NULL (quote_id),
  CONSTRAINT promo_redemption_sales_order_fk FOREIGN KEY (org_id, sales_order_id) REFERENCES ludy_crm.sales_order (org_id, id),
  CONSTRAINT promo_redemption_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id),
  CONSTRAINT promo_redemption_target_ck CHECK (
    status = 'released'
    OR (target_kind = 'quote' AND quote_id IS NOT NULL AND sales_order_id IS NULL)
    OR (target_kind = 'sales_order' AND sales_order_id IS NOT NULL)
  ),
  CONSTRAINT promo_redemption_released_ck CHECK (
    (status = 'applied' AND released_at IS NULL)
    OR (status = 'released' AND released_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS promo_redemption_org_promo_idx
  ON ludy_crm.promo_redemption (org_id, promo_code_id);

CREATE INDEX IF NOT EXISTS promo_redemption_org_promo_party_idx
  ON ludy_crm.promo_redemption (org_id, promo_code_id, party_id)
  WHERE status = 'applied';

CREATE UNIQUE INDEX IF NOT EXISTS promo_redemption_org_quote_active_uq
  ON ludy_crm.promo_redemption (org_id, quote_id)
  WHERE status = 'applied' AND quote_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS promo_redemption_org_order_active_uq
  ON ludy_crm.promo_redemption (org_id, sales_order_id)
  WHERE status = 'applied' AND sales_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS promo_redemption_org_quote_idx
  ON ludy_crm.promo_redemption (org_id, quote_id)
  WHERE quote_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS promo_redemption_org_order_idx
  ON ludy_crm.promo_redemption (org_id, sales_order_id)
  WHERE sales_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS promo_redemption_org_party_idx
  ON ludy_crm.promo_redemption (org_id, party_id);

-- migration-lint: cross-module #12387 apply standard tenant RLS and agent_write_guard to ludy_crm.promo_redemption
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.promo_redemption');

-- ============================================================================
-- 3. Promo columns on ludy_crm.quote and ludy_crm.sales_order
-- ============================================================================
ALTER TABLE ludy_crm.quote
  ADD COLUMN IF NOT EXISTS promo_code_id uuid,
  ADD COLUMN IF NOT EXISTS promo_code text,
  ADD COLUMN IF NOT EXISTS promo_discount_amount numeric(20,4) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_promo_code_fk'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_promo_code_fk FOREIGN KEY (org_id, promo_code_id) REFERENCES ludy_crm.promo_code (org_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_promo_discount_nonneg_ck'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_promo_discount_nonneg_ck CHECK (promo_discount_amount >= 0 AND promo_discount_amount <= subtotal);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_promo_pair_ck'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_promo_pair_ck CHECK (
        (promo_code_id IS NULL AND promo_code IS NULL AND promo_discount_amount = 0)
        OR (promo_code_id IS NOT NULL AND promo_code IS NOT NULL AND promo_code ~ '^[A-Z0-9_-]{3,32}$' AND promo_discount_amount >= 0)
      );
  END IF;
  ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_total_check;
  ALTER TABLE ludy_crm.quote
    ADD CONSTRAINT quote_total_check CHECK (total = subtotal + vat_amount - promo_discount_amount);
END $$;

CREATE INDEX IF NOT EXISTS quote_org_promo_code_idx
  ON ludy_crm.quote (org_id, promo_code_id)
  WHERE promo_code_id IS NOT NULL;

GRANT UPDATE (promo_code_id, promo_code, promo_discount_amount) ON ludy_crm.quote TO ludy_tenant;

ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS promo_code_id uuid,
  ADD COLUMN IF NOT EXISTS promo_code text,
  ADD COLUMN IF NOT EXISTS promo_discount_amount numeric(20,4) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_promo_code_fk'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_promo_code_fk FOREIGN KEY (org_id, promo_code_id) REFERENCES ludy_crm.promo_code (org_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_promo_discount_nonneg_ck'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_promo_discount_nonneg_ck CHECK (promo_discount_amount >= 0 AND promo_discount_amount <= subtotal);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_promo_pair_ck'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_promo_pair_ck CHECK (
        (promo_code_id IS NULL AND promo_code IS NULL AND promo_discount_amount = 0)
        OR (promo_code_id IS NOT NULL AND promo_code IS NOT NULL AND promo_code ~ '^[A-Z0-9_-]{3,32}$' AND promo_discount_amount >= 0)
      );
  END IF;
  ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_total_check;
  ALTER TABLE ludy_crm.sales_order
    ADD CONSTRAINT sales_order_total_check CHECK (total = subtotal + vat_amount - promo_discount_amount);
END $$;

CREATE INDEX IF NOT EXISTS sales_order_org_promo_code_idx
  ON ludy_crm.sales_order (org_id, promo_code_id)
  WHERE promo_code_id IS NOT NULL;

-- ============================================================================
-- 4. Restate ludy_crm.quote_guard() to protect promo columns on insert & send
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.quote_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_source ludy_crm.quote;
  v_old jsonb;
  v_new jsonb;
  -- The columns an edit, a send and a revision's own save are allowed to change as bookkeeping.
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
  v_pay_propose_cols text[] := ARRAY['payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id'];
  v_pay_paid_cols text[] := ARRAY['payment_status', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'];
BEGIN
  -- Hard database-level invariant (#6822): NO actor (not even system, agent, or MCP) can mark a quote
  -- paid except a real human user session (`ctx_actor_type() = 'user'` with a non-null `ctx_user_id()`).
  -- System contexts (`'system'`), agent contexts, and MCP write contexts (`'agent'` with NULL `ctx_user_id()`) are all refused.
  -- Only superuser/migration statements with no runtime context (`v_actor IS NULL`) bypass this check.
  IF v_actor IS NOT NULL THEN
    IF TG_OP = 'INSERT' AND NEW.payment_status = 'paid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'a quote cannot be created as paid';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may confirm a quote as paid';
      END IF;
      IF OLD.status NOT IN ('sent', 'accepted')
         OR NEW.payment_paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
         OR NEW.payment_paid_at IS NULL
         OR NEW.payment_paid_source IS NULL
         OR NEW.payment_paid_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'paid confirmation requires a sent or accepted quote, the confirming user, timestamp, source and exact total';
      END IF;
    END IF;
  END IF;

  -- Only the system context and a statement with no context at all are not held for other transitions: any other actor (a person, an agent) is.
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only a draft quote is deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- A row for another org is the tenant policy's to refuse (its own message), not this guard's.
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.sent_via IS NOT NULL OR NEW.first_viewed_at IS NOT NULL
       OR NEW.decided_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.accepted_envelope_id IS NOT NULL
       OR NEW.accepted_by_name IS NOT NULL OR NEW.accepted_note IS NOT NULL OR NEW.accepted_at IS NOT NULL
       OR NEW.accepted_line_nos IS NOT NULL OR NEW.accepted_idempotency_key IS NOT NULL
       OR NEW.customer_response_action IS NOT NULL OR NEW.customer_response_reason_code IS NOT NULL
       OR NEW.customer_response_note IS NOT NULL OR NEW.customer_response_at IS NOT NULL
       OR NEW.customer_response_idempotency_key IS NOT NULL
       OR NEW.sent_pdf_sha256 IS NOT NULL OR NEW.sent_localization_pack IS NOT NULL
       OR NEW.issuer_entity_id IS NOT NULL OR NEW.buyer_name IS NOT NULL
       OR NEW.buyer_tax_code IS NOT NULL OR NEW.buyer_address IS NOT NULL OR NEW.buyer_email IS NOT NULL
       OR NEW.seller_name IS NOT NULL OR NEW.seller_tax_code IS NOT NULL OR NEW.seller_address IS NOT NULL OR NEW.seller_phone IS NOT NULL OR NEW.seller_email IS NOT NULL OR NEW.seller_bank_note IS NOT NULL
       OR NEW.seller_logo_file_id IS NOT NULL OR NEW.seller_logo_frozen
       OR NEW.payment_code IS NOT NULL OR NEW.payment_status <> 'unpaid'
       OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
       OR NEW.payment_dismissed_source IS NOT NULL OR NEW.payment_dismissed_ref_id IS NOT NULL
       OR NEW.payment_paid_at IS NOT NULL OR NEW.payment_paid_by IS NOT NULL OR NEW.payment_paid_source IS NOT NULL OR NEW.payment_paid_ref_id IS NOT NULL OR NEW.payment_paid_amount IS NOT NULL
       OR NEW.promo_code_id IS NOT NULL OR NEW.promo_code IS NOT NULL OR NEW.promo_discount_amount <> 0 THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is created as a fresh draft';
    END IF;
    IF NEW.revises_id IS NOT NULL THEN
      SELECT q.* INTO v_source FROM ludy_crm.quote q WHERE q.org_id = NEW.org_id AND q.id = NEW.revises_id;
      IF v_source.id IS NULL OR v_source.deal_id IS DISTINCT FROM NEW.deal_id OR v_source.party_id IS DISTINCT FROM NEW.party_id
         OR v_source.status NOT IN ('sent', 'declined') OR NEW.revision IS DISTINCT FROM v_source.revision + 1 THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a revision names a sent or declined quote of the same deal and customer, and the next revision number';
      END IF;
    ELSIF NEW.revision <> 1 THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote that revises none is revision 1';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  -- A statement that changes nothing changes nothing, whoever runs it and whatever the quote's state.
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.deal_id, NEW.party_id, NEW.revises_id, NEW.revision, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.deal_id, OLD.party_id, OLD.revises_id, OLD.revision, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'QUOTE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a quote keeps its deal, its customer, the quote it revises and its revision';
  END IF;
  IF OLD.status = 'draft' THEN
    IF NEW.status = 'draft' THEN
      -- An edit changes the Q1 columns (including currency and promo code while draft) only.
      IF (NEW.number, NEW.sent_at, NEW.sent_via, NEW.first_viewed_at, NEW.decided_at, NEW.decline_reason, NEW.accepted_envelope_id,
          NEW.accepted_by_name, NEW.accepted_note, NEW.accepted_at, NEW.accepted_line_nos, NEW.accepted_idempotency_key,
          NEW.customer_response_action, NEW.customer_response_reason_code, NEW.customer_response_note, NEW.customer_response_at, NEW.customer_response_idempotency_key,
          NEW.sent_pdf_sha256, NEW.sent_localization_pack,
          NEW.issuer_entity_id, NEW.buyer_name, NEW.buyer_tax_code, NEW.buyer_address, NEW.buyer_email,
          NEW.seller_name, NEW.seller_tax_code, NEW.seller_address, NEW.seller_phone, NEW.seller_email, NEW.seller_bank_note, NEW.seller_logo_file_id, NEW.seller_logo_frozen,
          NEW.payment_code, NEW.payment_status, NEW.payment_proposed_at, NEW.payment_proposed_source, NEW.payment_proposed_ref_id, NEW.payment_proposed_amount, NEW.payment_dismissed_source, NEW.payment_dismissed_ref_id,
          NEW.payment_paid_at, NEW.payment_paid_by, NEW.payment_paid_source, NEW.payment_paid_ref_id, NEW.payment_paid_amount)
         IS DISTINCT FROM (OLD.number, OLD.sent_at, OLD.sent_via, OLD.first_viewed_at, OLD.decided_at, OLD.decline_reason, OLD.accepted_envelope_id,
          OLD.accepted_by_name, OLD.accepted_note, OLD.accepted_at, OLD.accepted_line_nos, OLD.accepted_idempotency_key,
          OLD.customer_response_action, OLD.customer_response_reason_code, OLD.customer_response_note, OLD.customer_response_at, OLD.customer_response_idempotency_key,
          OLD.sent_pdf_sha256, OLD.sent_localization_pack,
          OLD.issuer_entity_id, OLD.buyer_name, OLD.buyer_tax_code, OLD.buyer_address, OLD.buyer_email,
          OLD.seller_name, OLD.seller_tax_code, OLD.seller_address, OLD.seller_phone, OLD.seller_email, OLD.seller_bank_note, OLD.seller_logo_file_id, OLD.seller_logo_frozen,
          OLD.payment_code, OLD.payment_status, OLD.payment_proposed_at, OLD.payment_proposed_source, OLD.payment_proposed_ref_id, OLD.payment_proposed_amount, OLD.payment_dismissed_source, OLD.payment_dismissed_ref_id,
          OLD.payment_paid_at, OLD.payment_paid_by, OLD.payment_paid_source, OLD.payment_paid_ref_id, OLD.payment_paid_amount) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a draft is sent by the send command, not edited into a sent one';
      END IF;
    ELSIF NEW.status = 'sent' THEN
      -- The send: what the customer will see is what was saved (the totals, the currency, promo code, the validity, the notes and the terms do not change in the same statement).
      IF (NEW.subtotal, NEW.vat_amount, NEW.total, NEW.valid_until, NEW.remarks, NEW.terms, NEW.currency, NEW.promo_code_id, NEW.promo_code, NEW.promo_discount_amount)
         IS DISTINCT FROM (OLD.subtotal, OLD.vat_amount, OLD.total, OLD.valid_until, OLD.remarks, OLD.terms, OLD.currency, OLD.promo_code_id, OLD.promo_code, OLD.promo_discount_amount) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote is sent as it was saved';
      END IF;
      IF NEW.number IS NULL OR NEW.number !~ '^BG-[0-9]{4}-[0-9]{4,}$' OR NEW.sent_at IS NULL OR NEW.sent_via IS NULL OR NEW.issuer_entity_id IS NULL OR NEW.buyer_name IS NULL OR NEW.seller_name IS NULL
         OR NEW.sent_pdf_sha256 IS NULL OR NEW.sent_pdf_sha256 !~ '^[0-9a-f]{64}$'
         OR (NEW.sent_localization_pack IS NOT NULL AND NEW.sent_localization_pack NOT IN ('vn', 'global'))
         OR NEW.first_viewed_at IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.accepted_envelope_id IS NOT NULL
         OR NEW.accepted_by_name IS NOT NULL OR NEW.accepted_note IS NOT NULL OR NEW.accepted_at IS NOT NULL
         OR NEW.accepted_line_nos IS NOT NULL OR NEW.accepted_idempotency_key IS NOT NULL
         OR NEW.customer_response_action IS NOT NULL OR NEW.customer_response_reason_code IS NOT NULL
         OR NEW.customer_response_note IS NOT NULL OR NEW.customer_response_at IS NOT NULL
         OR NEW.customer_response_idempotency_key IS NOT NULL
         OR (NEW.payment_code IS NOT NULL AND (NEW.currency <> 'VND' OR NEW.payment_code !~ '^LDYQ[A-Z0-9]{8}$'))
         OR NEW.payment_status <> 'unpaid'
         OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
         OR NEW.payment_dismissed_source IS NOT NULL OR NEW.payment_dismissed_ref_id IS NOT NULL
         OR NEW.payment_paid_at IS NOT NULL OR NEW.payment_paid_by IS NOT NULL OR NEW.payment_paid_source IS NOT NULL OR NEW.payment_paid_ref_id IS NOT NULL OR NEW.payment_paid_amount IS NOT NULL THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has its number, time, way, issuing entity, seller, buyer and sent pdf digest, and none of the decision or paid facts';
      END IF;
      IF NEW.total <= 0 OR NEW.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1
         OR NEW.sent_at < pg_catalog.now() - pg_catalog.make_interval(days => 1) OR NEW.sent_at > pg_catalog.now() + pg_catalog.make_interval(days => 1) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has a total above zero, a validity that has not passed and a send time of now';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM ludy_crm.quote_line l WHERE l.org_id = NEW.org_id AND l.quote_id = NEW.id AND l.kind = 'item' AND l.selected) THEN
        RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a sent quote has a selected priced line';
      END IF;
      -- A revision keeps the number of the quote it revises.
      IF NEW.revises_id IS NOT NULL THEN
        SELECT q.* INTO v_source FROM ludy_crm.quote q WHERE q.org_id = NEW.org_id AND q.id = NEW.revises_id;
        IF v_source.id IS NULL OR v_source.number IS DISTINCT FROM NEW.number OR v_source.status NOT IN ('sent', 'declined') THEN
          RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a revision is sent under the number of the quote it revises';
        END IF;
      END IF;
    ELSE
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a draft is sent and nothing else';
    END IF;
  ELSIF OLD.status = 'sent' AND NEW.status IN ('accepted', 'declined') THEN
    -- A person records the customer's decision (Q4, ADR-0050): only the status, the decision time, a decline's reason, and (for eSign accept) accepted_envelope_id change;
    -- the quote was not expired; an acceptance has its sales order, made earlier in the same transaction.
    IF NEW.status = 'declined' AND OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'a quote with confirmed or proposed payment cannot be declined';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status' - 'decided_at' - 'decline_reason' - 'accepted_envelope_id')
       IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status' - 'decided_at' - 'decline_reason' - 'accepted_envelope_id') THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a decision changes the status, its time and its reason only';
    END IF;
    IF NEW.decided_at IS NULL
       OR (NEW.status = 'accepted' AND NEW.decline_reason IS NOT NULL)
       OR (NEW.status = 'declined' AND NEW.accepted_envelope_id IS NOT NULL)
       OR NEW.decided_at < pg_catalog.now() - pg_catalog.make_interval(days => 1)
       OR NEW.decided_at > pg_catalog.now() + pg_catalog.make_interval(days => 1) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a decision has the time of now, and an acceptance has no decline reason';
    END IF;
    IF OLD.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a quote past its validity is revised, not decided';
    END IF;
    IF NEW.status = 'accepted' AND NOT EXISTS (SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = NEW.org_id AND o.quote_id = NEW.id) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an accepted quote has its sales order';
    END IF;
    IF NEW.status = 'accepted' AND NEW.accepted_envelope_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order o WHERE o.org_id = NEW.org_id AND o.quote_id = NEW.id AND o.accepted_via = 'esign'
    ) THEN
      RAISE EXCEPTION 'QUOTE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an accepted envelope requires an order accepted via esign';
    END IF;
  ELSIF OLD.status IN ('sent', 'declined') AND NEW.status = 'superseded' THEN
    -- Replaced by the revision that was sent in this transaction (a declined quote is revised too): nothing but the status changes.
    IF OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'a quote with confirmed or proposed payment cannot be superseded';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status')
       OR NOT EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = OLD.org_id AND r.revises_id = OLD.id AND r.status = 'sent') THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a sent or declined quote is only replaced by its sent revision';
    END IF;
  ELSIF OLD.status IN ('sent', 'accepted') AND NEW.status = OLD.status THEN
    -- Payment proposal staging, dismissal, or human paid confirmation on a sent/accepted quote (#6822).
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot change quote payment state';
    END IF;
    IF OLD.payment_status = 'unpaid' AND NEW.payment_status = 'proposed' THEN
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR OLD.currency <> 'VND' OR OLD.payment_code IS NULL
         OR NEW.payment_proposed_at IS NULL OR NEW.payment_proposed_source IS NULL
         OR NEW.payment_proposed_ref_id IS NULL OR NEW.payment_proposed_amount IS DISTINCT FROM OLD.total THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a payment match proposal requires a VND quote with a transfer code and exact total match';
      END IF;
    ELSIF OLD.payment_status = 'proposed' AND NEW.payment_status = 'unpaid' THEN
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR NEW.payment_proposed_at IS NOT NULL OR NEW.payment_proposed_source IS NOT NULL
         OR NEW.payment_proposed_ref_id IS NOT NULL OR NEW.payment_proposed_amount IS NOT NULL
         OR NEW.payment_dismissed_source IS DISTINCT FROM OLD.payment_proposed_source
         OR NEW.payment_dismissed_ref_id IS DISTINCT FROM OLD.payment_proposed_ref_id THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'dismissing a payment proposal clears the proposal fields and records the dismissed reference';
      END IF;
    ELSIF OLD.payment_status IN ('unpaid', 'proposed') AND NEW.payment_status = 'paid' THEN
      IF (v_new - v_pay_paid_cols) IS DISTINCT FROM (v_old - v_pay_paid_cols) THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'confirming payment changes only the paid columns';
      END IF;
    ELSE
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
    END IF;
  ELSE
    RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_guard() FROM PUBLIC;

-- Restate ludy_crm.quote_link_view (from 20270607020000) to include applied promoCode, promoDiscountAmount, and promoTerms
-- while preserving symmetric double-payment protection from #12303.
-- migration-lint: cross-module #12387 restate audited ludy_crm.quote_link_view from 20270607020000 to include applied promoCode, promoDiscountAmount, and promoTerms for public quote display and optional-line recalculation
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_promo_terms jsonb := NULL;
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

  IF v_quote.promo_code_id IS NOT NULL THEN
    SELECT pg_catalog.jsonb_build_object(
      'discountKind', p.discount_kind,
      'discountValue', pg_catalog.trim_scale(p.discount_value)::text,
      'minOrderAmount', CASE WHEN p.min_order_amount IS NOT NULL THEN pg_catalog.trim_scale(p.min_order_amount)::text ELSE NULL END,
      'maxDiscountAmount', CASE WHEN p.max_discount_amount IS NOT NULL THEN pg_catalog.trim_scale(p.max_discount_amount)::text ELSE NULL END
    )
    INTO v_promo_terms
    FROM ludy_crm.promo_code p
    WHERE p.org_id = v_quote.org_id AND p.id = v_quote.promo_code_id;
  END IF;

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
      'promoCode', v_quote.promo_code,
      'promoDiscountAmount', pg_catalog.trim_scale(v_quote.promo_discount_amount)::text,
      'promoTerms', v_promo_terms,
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

-- Restate ludy_crm.sales_order_link_view (from 20270607080000) to expose promoCode and promoDiscountAmount on the public order page
-- while preserving the Finance-off partial-collection guard and shipment filter from #12423.
-- migration-lint: cross-module #12387 restate audited ludy_crm.sales_order_link_view from 20270607080000 to include applied promoCode and promoDiscountAmount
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

  -- Money already collected blocks a second transfer whether or not Finance is on now (#12423): the bank note below is
  -- shown with Finance off, so this check must not depend on v_finance_on.
  IF v_order.status = 'confirmed' THEN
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

  IF v_order.status = 'confirmed' AND v_finance_on THEN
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
      -- A quote that failed or was cancelled before the carrier took the parcel has no tracking code; it must not use
      -- up the five rows and hide a real shipment (#12423).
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

-- Restate ludy_crm.quote_link_accept (from 20270605080000) so public self-accept recomputes promo_discount_amount on optional-line changes and enforces min_order_amount.
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_accept(
  p_token text,
  p_selected_line_nos smallint[],
  p_accepted_by_name text,
  p_accepted_note text,
  p_idempotency_key text
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_promo ludy_crm.promo_code;
  v_minor_units integer := 0;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_name text;
  v_note text;
  v_idem text;
  v_input_count integer;
  v_distinct_count integer;
  v_matched_count integer;
  v_missing_mandatory boolean;
  v_locked_nos smallint[];
  v_subtotal numeric(20, 4);
  v_vat_amount numeric(20, 4);
  v_promo_discount numeric(20, 4);
  v_total numeric(20, 4);
  v_clear_proposal boolean := false;
  v_updated integer;
  v_event uuid;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')) THEN
    RETURN NULL;
  END IF;

  SELECT q.* INTO v_quote FROM ludy_crm.quote q WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status = 'draft' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.org_id = v_quote.org_id AND l.id = v_link.id FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.party p WHERE p.org_id = v_quote.org_id AND p.id = v_quote.party_id AND p.erased_at IS NULL) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_PARTY_ERASED', 'httpStatus', 410, 'message', 'Báo giá này không còn hiệu lực');
  END IF;

  v_idem := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  IF v_idem IS NOT NULL AND v_idem !~ '^[A-Za-z0-9_-]{8,64}$' THEN
    v_idem := NULL;
  END IF;

  IF v_quote.status = 'accepted' THEN
    IF v_idem IS NOT NULL AND v_quote.accepted_idempotency_key = v_idem THEN
      RETURN pg_catalog.jsonb_build_object(
        'ok', true,
        'quoteId', v_quote.id,
        'status', 'accepted',
        'subtotal', pg_catalog.trim_scale(v_quote.subtotal)::text,
        'vatAmount', pg_catalog.trim_scale(v_quote.vat_amount)::text,
        'total', pg_catalog.trim_scale(v_quote.total)::text,
        'selectedLineNos', COALESCE(pg_catalog.to_jsonb(v_quote.accepted_line_nos), '[]'::jsonb),
        'acceptedByName', COALESCE(v_quote.accepted_by_name, ''),
        'acceptedNote', v_quote.accepted_note,
        'acceptedAt', pg_catalog.to_char(COALESCE(v_quote.accepted_at, v_quote.decided_at, v_now) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_ALREADY_ACCEPTED', 'httpStatus', 409, 'message', 'Báo giá này đã được chấp nhận trước đó');
  END IF;

  IF v_quote.status IN ('declined', 'superseded') THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_WITHDRAWN', 'httpStatus', 410, 'message', 'Báo giá này đã bị thu hồi hoặc đã có bản thay thế');
  END IF;
  IF v_quote.status <> 'sent' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_NOT_DECIDABLE', 'httpStatus', 409, 'message', 'Báo giá này hiện không thể chấp nhận');
  END IF;
  IF v_quote.customer_response_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_REVISION_REQUESTED', 'httpStatus', 409, 'message', 'Báo giá này đang chờ bản sửa đổi mới theo yêu cầu của khách hàng');
  END IF;
  IF v_quote.valid_until < v_today THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_EXPIRED', 'httpStatus', 410, 'message', 'Báo giá này đã hết hạn hiệu lực');
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = v_quote.org_id AND r.revises_id = v_quote.id AND r.status IN ('draft', 'sent')) THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_WITHDRAWN', 'httpStatus', 410, 'message', 'Báo giá này đã có bản sửa đổi mới hơn');
  END IF;
  IF v_quote.issuer_entity_id IS NULL OR v_quote.buyer_name IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_INCOMPLETE', 'httpStatus', 422, 'message', 'Báo giá chưa đủ thông tin người bán và người mua');
  END IF;

  v_name := pg_catalog.btrim(COALESCE(p_accepted_by_name, ''));
  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Vui lòng nhập họ và tên người xác nhận hợp lệ');
  END IF;
  v_note := NULLIF(pg_catalog.btrim(COALESCE(p_accepted_note, '')), '');
  IF v_note IS NOT NULL AND pg_catalog.length(v_note) > 500 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Ghi chú tối đa 500 ký tự');
  END IF;

  v_input_count := COALESCE(pg_catalog.cardinality(p_selected_line_nos), 0);
  IF v_input_count = 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_SELECTION_EMPTY', 'httpStatus', 422, 'message', 'Vui lòng chọn ít nhất một mục hàng để chấp nhận báo giá');
  END IF;

  SELECT pg_catalog.count(DISTINCT n)::int INTO v_distinct_count
  FROM pg_catalog.unnest(p_selected_line_nos) AS n
  WHERE n IS NOT NULL;
  IF v_distinct_count <> v_input_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_LINE_SELECTION_INVALID', 'httpStatus', 422, 'message', 'Danh sách mục hàng được chọn không hợp lệ');
  END IF;

  SELECT pg_catalog.count(*)::int INTO v_matched_count
  FROM ludy_crm.quote_line l
  WHERE l.org_id = v_quote.org_id
    AND l.quote_id = v_quote.id
    AND l.kind = 'item'
    AND l.line_no = ANY(p_selected_line_nos);
  IF v_matched_count <> v_input_count THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_LINE_SELECTION_INVALID', 'httpStatus', 422, 'message', 'Danh sách mục hàng được chọn không hợp lệ');
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_crm.quote_line l
    WHERE l.org_id = v_quote.org_id
      AND l.quote_id = v_quote.id
      AND l.kind = 'item'
      AND NOT l.optional
      AND NOT (l.line_no = ANY(p_selected_line_nos))
  ) INTO v_missing_mandatory;
  IF v_missing_mandatory THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_MANDATORY_LINE_REQUIRED', 'httpStatus', 422, 'message', 'Không thể bỏ chọn các mục bắt buộc trong báo giá');
  END IF;

  SELECT pg_catalog.array_agg(n ORDER BY n) INTO v_locked_nos
  FROM pg_catalog.unnest(p_selected_line_nos) AS n;

  SELECT
    COALESCE(pg_catalog.sum(l.amount), 0)::numeric(20, 4),
    COALESCE(pg_catalog.sum(l.vat_amount), 0)::numeric(20, 4)
  INTO v_subtotal, v_vat_amount
  FROM ludy_crm.quote_line l
  WHERE l.org_id = v_quote.org_id
    AND l.quote_id = v_quote.id
    AND l.kind = 'item'
    AND l.line_no = ANY(v_locked_nos);

  IF v_quote.promo_code_id IS NULL THEN
    v_promo_discount := 0;
  ELSIF v_subtotal = v_quote.subtotal THEN
    v_promo_discount := LEAST(COALESCE(v_quote.promo_discount_amount, 0), v_subtotal);
  ELSE
    SELECT p.* INTO v_promo
    FROM ludy_crm.promo_code p
    WHERE p.org_id = v_quote.org_id AND p.id = v_quote.promo_code_id;
    IF v_promo.id IS NULL THEN
      v_promo_discount := LEAST(COALESCE(v_quote.promo_discount_amount, 0), v_subtotal);
    ELSE
      IF v_promo.min_order_amount IS NOT NULL AND v_subtotal < v_promo.min_order_amount THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', false,
          'code', 'PROMO_MIN_ORDER_NOT_MET',
          'httpStatus', 422,
          'message', 'Tổng tiền các mục đã chọn chưa đạt giá trị tối thiểu để áp dụng mã ưu đãi trên báo giá này'
        );
      END IF;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_quote.currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_quote.currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
      IF v_promo.discount_kind = 'percent' THEN
        v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
      ELSE
        v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
      END IF;
      IF v_promo.max_discount_amount IS NOT NULL THEN
        v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
      END IF;
      IF v_promo_discount > v_subtotal THEN
        v_promo_discount := v_subtotal;
      END IF;
      IF v_promo_discount <= 0 THEN
        RETURN pg_catalog.jsonb_build_object(
          'ok', false,
          'code', 'PROMO_DISCOUNT_ZERO',
          'httpStatus', 422,
          'message', 'Giá trị giảm giá của mã ưu đãi bằng 0 với các mục đã chọn'
        );
      END IF;
    END IF;
  END IF;
  v_total := v_subtotal + v_vat_amount - v_promo_discount;

  IF v_total <= 0 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_SELECTION_EMPTY', 'httpStatus', 422, 'message', 'Tổng tiền các mục đã chọn phải lớn hơn 0');
  END IF;

  IF v_total IS DISTINCT FROM v_quote.total THEN
    IF v_quote.payment_status = 'paid' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'code', 'QUOTE_ALREADY_PAID', 'httpStatus', 409, 'message', 'Báo giá này đã được xác nhận thanh toán nên không thể thay đổi tổng tiền');
    END IF;
    IF v_quote.payment_status = 'proposed' THEN
      v_clear_proposal := true;
    END IF;
  END IF;

  UPDATE ludy_crm.quote
  SET status = 'accepted',
      decided_at = v_now,
      accepted_at = v_now,
      accepted_by_name = v_name,
      accepted_note = v_note,
      accepted_line_nos = v_locked_nos,
      accepted_idempotency_key = v_idem,
      subtotal = v_subtotal,
      vat_amount = v_vat_amount,
      promo_discount_amount = v_promo_discount,
      total = v_total,
      payment_status = CASE WHEN v_clear_proposal THEN 'unpaid' ELSE payment_status END,
      payment_proposed_at = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_at END,
      payment_proposed_source = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_source END,
      payment_proposed_ref_id = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_ref_id END,
      payment_proposed_amount = CASE WHEN v_clear_proposal THEN NULL ELSE payment_proposed_amount END,
      version = version + 1,
      updated_at = v_now
  WHERE org_id = v_quote.org_id AND id = v_quote.id AND status = 'sent' AND customer_response_at IS NULL;

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RETURN NULL;
  END IF;

  IF v_quote.promo_code_id IS NOT NULL
    AND (v_subtotal IS DISTINCT FROM v_quote.subtotal OR v_promo_discount IS DISTINCT FROM v_quote.promo_discount_amount) THEN
    UPDATE ludy_crm.promo_redemption
    SET order_subtotal = v_subtotal,
        discount_amount = v_promo_discount
    WHERE org_id = v_quote.org_id
      AND quote_id = v_quote.id
      AND status = 'applied';
  END IF;

  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (
    v_quote.org_id,
    'crm.quote.self_accepted',
    pg_catalog.jsonb_build_object(
      'quoteId', v_quote.id,
      'dealId', v_quote.deal_id,
      'linkId', v_link.id,
      'acceptedOn', v_today::text
    ),
    'system'
  )
  RETURNING id INTO v_event;
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_quote.org_id, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'ok', true,
    'quoteId', v_quote.id,
    'status', 'accepted',
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'selectedLineNos', pg_catalog.to_jsonb(v_locked_nos),
    'acceptedByName', v_name,
    'acceptedNote', v_note,
    'acceptedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_accept(text, smallint[], text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_accept(text, smallint[], text, text, text) TO ludy_app;

-- ============================================================================
-- 5. Landing page promo code toggle & opaque server-side validation (#12387)
-- ============================================================================
-- migration-lint: cross-module #12387 add optional allow_promo_code toggle to ludy_social.landing_page (default false)
ALTER TABLE ludy_social.landing_page
  ADD COLUMN IF NOT EXISTS allow_promo_code boolean NOT NULL DEFAULT false;

-- migration-lint: cross-module #12387 add PII-free promo_code_id reference to ludy_social.landing_page_submission
ALTER TABLE ludy_social.landing_page_submission
  ADD COLUMN IF NOT EXISTS promo_code_id uuid;

-- migration-lint: cross-module #12387 index promo_code_id on ludy_social.landing_page_submission
CREATE INDEX IF NOT EXISTS landing_page_submission_org_promo_idx
  ON ludy_social.landing_page_submission (org_id, promo_code_id)
  WHERE promo_code_id IS NOT NULL;

-- migration-lint: cross-module #12387 restate ludy_social.landing_page_view to expose allowPromoCode while preserving webChatWidgetKey and email opt-in
CREATE OR REPLACE FUNCTION ludy_social.landing_page_view(p_slug text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_org_name text;
  v_email_opt_in boolean := false;
  v_web_chat_widget_key text := NULL;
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
    'allowPromoCode', v_page.allow_promo_code
  );
END $$;

-- migration-lint: cross-module #12387 restated ludy_social.landing_page_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM PUBLIC;
-- migration-lint: cross-module #12387 restated ludy_social.landing_page_view EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12387 restated ludy_social.landing_page_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_view(text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12387 restated ludy_social.landing_page_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_view(text) TO ludy_app;

-- migration-lint: cross-module #12387 restate ludy_social.landing_page_submit to validate optional promoCode against ludy_crm.promo_code with opaque P0002 error
CREATE OR REPLACE FUNCTION ludy_social.landing_page_submit(p_slug text, p_payload jsonb)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_name text;
  v_email text;
  v_phone text;
  v_company text;
  v_note text;
  v_consent text;
  v_email_consent boolean;
  v_email_consent_text text;
  v_email_consent_version text;
  v_stored_consent_version text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_promo_code text;
  v_promo_code_id uuid := NULL;
  v_bucket text;
  v_id uuid;
  v_consented_at timestamptz;
  v_body bytea;
  v_req_name boolean;
  v_req_email boolean;
  v_req_phone boolean;
  v_req_company boolean;
  v_req_note boolean;
  v_at_pos int;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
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

  -- Bind submission to the exact page ID and config timestamp rendered to the visitor so slug
  -- reassignment across orgs or mid-session config edits cannot route PII or consent elsewhere.
  v_expected_page_id := pg_catalog.btrim(coalesce(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(coalesce(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at <> '' THEN
    IF NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
      RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
       <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
      RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_name := pg_catalog.btrim(coalesce(p_payload ->> 'name', ''));
  v_email := pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(coalesce(p_payload ->> 'phone', ''));
  v_company := pg_catalog.btrim(coalesce(p_payload ->> 'company', ''));
  v_note := pg_catalog.btrim(coalesce(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(coalesce(p_payload ->> 'consentVersion', ''));
  v_email_consent := (pg_catalog.lower(coalesce(p_payload ->> 'emailMarketingConsent', '')) = 'true')
    AND v_page.email_sequence_id IS NOT NULL
    AND ludy_kernel.org_app_on(v_page.org_id, 'email')
    AND v_email <> '';
  v_utm_source := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'referrerHost', ''))), '');

  -- Keep UTM/referrer attribution strictly non-PII: drop free-text or identifier-like tokens instead of storing them.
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

  v_req_name := coalesce(v_page.form_fields ->> 'name', 'required') = 'required';
  v_req_email := coalesce(v_page.form_fields ->> 'email', 'optional') = 'required';
  v_req_phone := coalesce(v_page.form_fields ->> 'phone', 'required') = 'required';
  v_req_company := coalesce(v_page.form_fields ->> 'company', 'hidden') = 'required';
  v_req_note := coalesce(v_page.form_fields ->> 'note', 'optional') = 'required';
  v_at_pos := pg_catalog.strpos(v_email, '@');

  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_name) > 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_company) > 160
     OR pg_catalog.length(v_note) > 2000
     OR (v_req_name AND v_name = '')
     OR (v_req_email AND v_email = '')
     OR (v_req_phone AND v_phone = '')
     OR (v_req_company AND v_company = '')
     OR (v_req_note AND v_note = '')
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;

  -- Server-side promo validation when enabled on this page (#12387): uniform opaque P0002 error on
  -- any non-existent, cross-org, paused, archived, unstarted, expired, or exhausted code.
  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(coalesce(p_payload ->> 'promoCode', ''))), '');
    IF v_promo_code IS NOT NULL THEN
      IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' OR NOT ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
      SELECT pc.id INTO v_promo_code_id
      FROM ludy_crm.promo_code pc
      WHERE pc.org_id = v_page.org_id
        AND pc.code = v_promo_code
        AND pc.status = 'active'
        AND (pc.starts_at IS NULL OR pc.starts_at <= pg_catalog.now())
        AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
        AND (
          pc.max_total_uses IS NULL
          OR (
            pc.redemption_count - (
              SELECT pg_catalog.count(*)::int
              FROM ludy_crm.promo_redemption pr
              JOIN ludy_crm.quote q
                ON q.org_id = pr.org_id AND q.id = pr.quote_id
              WHERE pr.org_id = pc.org_id
                AND pr.promo_code_id = pc.id
                AND pr.target_kind = 'quote'
                AND pr.status = 'applied'
                AND q.status = 'sent'
                AND q.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            )
          ) < pc.max_total_uses
        )
      LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  END IF;

  -- Serialize per landing page so the hourly cap holds under concurrent requests.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > pg_catalog.now() - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  v_email_consent_text := COALESCE(
    NULLIF(pg_catalog.btrim(v_page.email_consent_label), ''),
    'Tôi đồng ý nhận email tin tức và ưu đãi tiếp theo (có thể hủy đăng ký bất kỳ lúc nào).'
  );
  IF v_email_consent THEN
    v_email_consent_version := 'lp-email-v1:' OPERATOR(pg_catalog.||) pg_catalog.substr(
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_email_consent_text, 'UTF8')), 'hex'),
      1,
      16
    );
    v_stored_consent_version := pg_catalog.left(v_consent OPERATOR(pg_catalog.||) '|' OPERATOR(pg_catalog.||) v_email_consent_version, 64);
  ELSE
    v_email_consent_version := NULL;
    v_stored_consent_version := v_consent;
  END IF;

  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, email_sequence_id, promo_code_id, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, CASE WHEN v_email_consent THEN v_page.email_sequence_id ELSE NULL END, v_promo_code_id, 'queued', v_stored_consent_version, v_email_consent,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id, consented_at INTO v_id, v_consented_at;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'submissionId', v_id,
      'orgId', v_page.org_id,
      'pageId', v_page.id,
      'slug', v_page.slug,
      'pageTitle', v_page.title,
      'pipelineId', v_page.pipeline_id,
      'stageId', v_page.stage_id,
      'sourceTag', v_page.source_tag,
      'emailSequenceId', v_page.email_sequence_id,
      'promoCodeId', v_promo_code_id,
      'promoCode', v_promo_code,
      'name', NULLIF(v_name, ''),
      'email', NULLIF(v_email, ''),
      'phone', NULLIF(v_phone, ''),
      'company', NULLIF(v_company, ''),
      'note', NULLIF(v_note, ''),
      'consentVersion', v_stored_consent_version,
      'emailConsentTextVersion', v_email_consent_version,
      'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'emailMarketingConsent', v_email_consent,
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
  VALUES ('landing_page', v_bucket, v_body);

  RETURN v_id;
END $$;

-- migration-lint: cross-module #12387 restated ludy_social.landing_page_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_submit(text, jsonb) FROM PUBLIC;
-- migration-lint: cross-module #12387 restated ludy_social.landing_page_submit EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12387 restated ludy_social.landing_page_submit EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_submit(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12387 restated ludy_social.landing_page_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_submit(text, jsonb) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_kernel.org_purge(integer) verbatim from 20270607050000
--    adding ludy_crm.promo_redemption before sales_order/quote and ludy_crm.promo_code after.
-- ============================================================================
-- migration-lint: cross-module #12387 org_purge restates the full cross-module table list from 20270607090000_ludy_crm_attribution.sql to delete ludy_crm.promo_redemption ahead of sales_order/quote and ludy_crm.promo_code after quote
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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

-- migration-lint: cross-module #12387 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12387 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12387 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12387 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
