-- SPDX-License-Identifier: AGPL-3.0-only
-- Digital Gift Cards and Prepaid Store Credit Wallets VND (Issue #12629, Wave H3):
--   1. Creates tenant tables `ludy_crm.gift_card` (with immutability guard trigger and REVOKE DELETE)
--      and append-only `ludy_crm.gift_card_ledger` (REVOKE UPDATE, DELETE FROM ludy_tenant,
--      apply_tenant_rls, composite (org_id, ...) foreign keys, atomic non-negative NUMERIC(20,4) balance).
--   2. Adds gift card redemption columns (`gift_card_id`, `gift_card_code`, `gift_card_applied_amount`)
--      to `ludy_crm.quote` and `ludy_crm.sales_order` and restates `quote_guard()` and `sales_order_guard()`.
--   3. Extends `ludy_crm.public_page_org(text, text)` with `'gift_card_link'` and creates
--      `ludy_crm.gift_card_link_view(text)` (`SECURITY DEFINER`, `ludy_app`-only, zero PII, zero UUIDs).
--   4. Restates `ludy_crm.customer_portal_link_view(text)`, `ludy_crm.quote_link_view(text)`, and `ludy_crm.sales_order_link_view(text)`
--      so public portals expose bounded zero-PII/zero-UUID `giftCards` balances and compute net VietQR / payment-collection
--      amounts due (`GREATEST(total - gift_card_applied_amount, 0)`).
--   5. Restates `ludy_social.landing_page_promo_preview(text, jsonb)` and `ludy_social.landing_page_checkout(text, jsonb, text)`
--      verbatim from `20270608020000_ludy_crm_referral_rewards.sql` adding optional atomic `giftCardCode` redemption.
--   6. Restates `ludy_kernel.org_purge(integer)` verbatim from `20270608090000_ludy_crm_group_sessions_waitlist.sql`
--      deleting `ludy_crm.gift_card_ledger` ahead of `ludy_crm.sales_order`/`ludy_crm.quote` and `ludy_crm.gift_card` right after `ludy_crm.quote` (ahead of `ludy_kernel.party`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.gift_card
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.gift_card (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('gift_card', 'store_credit')),
  code_norm text NOT NULL CHECK (code_norm ~ '^[A-Z0-9_-]{4,32}$'),
  currency text NOT NULL DEFAULT 'VND' REFERENCES ludy_kernel.currency (code),
  initial_amount numeric(20,4) NOT NULL CHECK (initial_amount > 0),
  balance_amount numeric(20,4) NOT NULL CHECK (balance_amount >= 0),
  party_id uuid,
  source_order_id uuid,
  recipient_label text CHECK (recipient_label IS NULL OR pg_catalog.char_length(pg_catalog.btrim(recipient_label)) BETWEEN 1 AND 120),
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 500),
  token_sha256 text CHECK (token_sha256 IS NULL OR token_sha256 ~ '^[0-9a-f]{64}$'),
  token_revoked_at timestamptz,
  token_revoked_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  issued_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'depleted', 'expired', 'voided')),
  voided_at timestamptz,
  voided_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  void_reason text CHECK (void_reason IS NULL OR pg_catalog.char_length(void_reason) <= 200),
  expiry_reminded_at timestamptz,
  expiry_reminded_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  erased_at timestamptz,
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT gift_card_org_code_uq UNIQUE (org_id, code_norm),
  CONSTRAINT gift_card_party_fk
    FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id),
  CONSTRAINT gift_card_source_order_fk
    FOREIGN KEY (org_id, source_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE SET NULL (source_order_id),
  CONSTRAINT gift_card_balance_bounds_ck
    CHECK (balance_amount >= 0 AND balance_amount <= initial_amount),
  CONSTRAINT gift_card_expiry_after_issue_ck
    CHECK (expires_at IS NULL OR expires_at > issued_at),
  CONSTRAINT gift_card_depleted_ck
    CHECK (status <> 'depleted' OR balance_amount = 0),
  CONSTRAINT gift_card_active_ck
    CHECK (status <> 'active' OR balance_amount > 0),
  CONSTRAINT gift_card_voided_ck
    CHECK (status <> 'voided' OR (balance_amount = 0 AND voided_at IS NOT NULL)),
  CONSTRAINT gift_card_reminded_meta_ck
    CHECK (expiry_reminded_by IS NULL OR expiry_reminded_at IS NOT NULL),
  CONSTRAINT gift_card_token_revoked_meta_ck
    CHECK (token_revoked_by IS NULL OR token_revoked_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_gift_card_token_sha256
  ON ludy_crm.gift_card (token_sha256)
  WHERE token_sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_org_status_exp
  ON ludy_crm.gift_card (org_id, status, expires_at NULLS LAST, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_org_party
  ON ludy_crm.gift_card (org_id, party_id, status, expires_at NULLS LAST, created_at DESC)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_org_source_order
  ON ludy_crm.gift_card (org_id, source_order_id)
  WHERE source_order_id IS NOT NULL;

-- migration-lint: cross-module #12629 apply standard tenant RLS to ludy_crm.gift_card
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.gift_card');

REVOKE ALL ON ludy_crm.gift_card FROM PUBLIC;
REVOKE DELETE ON ludy_crm.gift_card FROM ludy_tenant;
GRANT SELECT, INSERT, UPDATE ON ludy_crm.gift_card TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_crm.gift_card_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'GIFT_CARD_NO_DELETE' USING ERRCODE = '42501', DETAIL = 'gift cards are voided, never deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- Let PostgreSQL RLS WITH CHECK reject cross-org org_id rewrites with standard 42501 RLS error (rls-matrix).
    IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
      RETURN NEW;
    END IF;
    IF (NEW.org_id, NEW.id, NEW.kind, NEW.code_norm, NEW.currency, NEW.initial_amount, NEW.issued_at, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.kind, OLD.code_norm, OLD.currency, OLD.initial_amount, OLD.issued_at, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'GIFT_CARD_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'gift card identity, kind, code, currency, and initial amount are immutable';
    END IF;
    IF OLD.status = 'voided' AND (NEW.status IS DISTINCT FROM 'voided' OR NEW.balance_amount IS DISTINCT FROM 0) THEN
      RAISE EXCEPTION 'GIFT_CARD_VOIDED' USING ERRCODE = '42501', DETAIL = 'a voided gift card cannot be reactivated or credited';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.gift_card_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS gift_card_guard ON ludy_crm.gift_card;
CREATE TRIGGER gift_card_guard
  BEFORE UPDATE OR DELETE ON ludy_crm.gift_card
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.gift_card_guard();

-- ============================================================================
-- 2. ludy_crm.gift_card_ledger (append-only)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.gift_card_ledger (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  gift_card_id uuid NOT NULL,
  entry_kind text NOT NULL CHECK (entry_kind IN ('issue', 'redeem', 'refund_restore', 'expire', 'void')),
  delta_amount numeric(20,4) NOT NULL CHECK (delta_amount <> 0),
  balance_after numeric(20,4) NOT NULL CHECK (balance_after >= 0),
  currency text NOT NULL DEFAULT 'VND' REFERENCES ludy_kernel.currency (code),
  quote_id uuid,
  sales_order_id uuid,
  party_id uuid,
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 300),
  actor_user_id uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT gift_card_ledger_card_fk
    FOREIGN KEY (org_id, gift_card_id) REFERENCES ludy_crm.gift_card (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT gift_card_ledger_quote_fk
    FOREIGN KEY (org_id, quote_id) REFERENCES ludy_crm.quote (org_id, id) ON DELETE SET NULL (quote_id),
  CONSTRAINT gift_card_ledger_order_fk
    FOREIGN KEY (org_id, sales_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE SET NULL (sales_order_id),
  CONSTRAINT gift_card_ledger_party_fk
    FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id),
  CONSTRAINT gift_card_ledger_delta_sign_ck
    CHECK (
      (entry_kind = 'issue' AND delta_amount > 0)
      OR (entry_kind = 'redeem' AND delta_amount < 0)
      OR (entry_kind = 'refund_restore' AND delta_amount > 0)
      OR (entry_kind = 'expire' AND delta_amount < 0 AND balance_after = 0)
      OR (entry_kind = 'void' AND delta_amount < 0 AND balance_after = 0)
    )
);

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_ledger_card
  ON ludy_crm.gift_card_ledger (org_id, gift_card_id, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_ledger_order
  ON ludy_crm.gift_card_ledger (org_id, sales_order_id)
  WHERE sales_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_ledger_quote
  ON ludy_crm.gift_card_ledger (org_id, quote_id)
  WHERE quote_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_gift_card_ledger_party
  ON ludy_crm.gift_card_ledger (org_id, party_id, occurred_at DESC)
  WHERE party_id IS NOT NULL;

-- migration-lint: cross-module #12629 apply standard tenant RLS to append-only ludy_crm.gift_card_ledger
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.gift_card_ledger');

REVOKE ALL ON ludy_crm.gift_card_ledger FROM PUBLIC;
REVOKE UPDATE, DELETE ON ludy_crm.gift_card_ledger FROM ludy_tenant;
GRANT SELECT, INSERT ON ludy_crm.gift_card_ledger TO ludy_tenant;

-- ============================================================================
-- 3. Gift card columns on ludy_crm.quote and ludy_crm.sales_order + restated guards
-- ============================================================================
ALTER TABLE ludy_crm.quote
  ADD COLUMN IF NOT EXISTS gift_card_id uuid,
  ADD COLUMN IF NOT EXISTS gift_card_code text,
  ADD COLUMN IF NOT EXISTS gift_card_applied_amount numeric(20,4) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_gift_card_fk'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_gift_card_fk FOREIGN KEY (org_id, gift_card_id) REFERENCES ludy_crm.gift_card (org_id, id) ON DELETE SET NULL (gift_card_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_gift_card_amount_ck'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_gift_card_amount_ck CHECK (gift_card_applied_amount >= 0 AND (status = 'accepted' OR gift_card_applied_amount <= total));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.quote'::regclass AND conname = 'quote_gift_card_pair_ck'
  ) THEN
    ALTER TABLE ludy_crm.quote
      ADD CONSTRAINT quote_gift_card_pair_ck CHECK (
        (gift_card_id IS NULL AND gift_card_code IS NULL AND gift_card_applied_amount = 0)
        OR (gift_card_id IS NOT NULL AND gift_card_code IS NOT NULL AND gift_card_code ~ '^[A-Z0-9_-]{14,32}$' AND gift_card_applied_amount > 0)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS quote_org_gift_card_idx
  ON ludy_crm.quote (org_id, gift_card_id)
  WHERE gift_card_id IS NOT NULL;

GRANT UPDATE (gift_card_id, gift_card_code, gift_card_applied_amount) ON ludy_crm.quote TO ludy_tenant;

-- Allow 0.0000 payment_paid_amount when a gift card covers 100% of a quote or sales order total (#12629).
ALTER TABLE ludy_crm.quote DROP CONSTRAINT IF EXISTS quote_payment_paid_amount_check;
ALTER TABLE ludy_crm.quote
  ADD CONSTRAINT quote_payment_paid_amount_check
  CHECK (payment_paid_amount IS NULL OR payment_paid_amount >= 0);

ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS gift_card_id uuid,
  ADD COLUMN IF NOT EXISTS gift_card_code text,
  ADD COLUMN IF NOT EXISTS gift_card_applied_amount numeric(20,4) NOT NULL DEFAULT 0;

ALTER TABLE ludy_crm.sales_order DROP CONSTRAINT IF EXISTS sales_order_payment_paid_amount_check;
ALTER TABLE ludy_crm.sales_order
  ADD CONSTRAINT sales_order_payment_paid_amount_check
  CHECK (payment_paid_amount IS NULL OR payment_paid_amount >= 0);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_gift_card_fk'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_gift_card_fk FOREIGN KEY (org_id, gift_card_id) REFERENCES ludy_crm.gift_card (org_id, id) ON DELETE SET NULL (gift_card_id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_gift_card_amount_ck'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_gift_card_amount_ck CHECK (gift_card_applied_amount >= 0 AND gift_card_applied_amount <= total);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_gift_card_pair_ck'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_gift_card_pair_ck CHECK (
        (gift_card_id IS NULL AND gift_card_code IS NULL AND gift_card_applied_amount = 0)
        OR (gift_card_id IS NOT NULL AND gift_card_code IS NOT NULL AND gift_card_code ~ '^[A-Z0-9_-]{14,32}$' AND gift_card_applied_amount > 0)
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS sales_order_org_gift_card_idx
  ON ludy_crm.sales_order (org_id, gift_card_id)
  WHERE gift_card_id IS NOT NULL;

GRANT UPDATE (gift_card_id, gift_card_code, gift_card_applied_amount) ON ludy_crm.sales_order TO ludy_tenant;

-- Restate ludy_crm.quote_guard() from 20270607100000_ludy_crm_promo_codes.sql protecting gift card columns on insert & send.
CREATE OR REPLACE FUNCTION ludy_crm.quote_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_source ludy_crm.quote;
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
  v_pay_propose_cols text[] := ARRAY['payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id'];
  v_pay_paid_cols text[] := ARRAY['payment_status', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'];
  v_gc_cols text[] := ARRAY['gift_card_id', 'gift_card_code', 'gift_card_applied_amount'];
  v_net_due numeric(20,4);
BEGIN
  IF v_actor IS NOT NULL THEN
    IF TG_OP = 'INSERT' AND NEW.payment_status = 'paid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'a quote cannot be created as paid';
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may confirm a quote as paid';
      END IF;
      SELECT GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0)
      INTO v_net_due
      FROM ludy_crm.sales_order o
      WHERE o.org_id = OLD.org_id AND o.quote_id = OLD.id AND o.status <> 'cancelled'
      LIMIT 1;
      v_net_due := COALESCE(v_net_due, GREATEST(OLD.total - COALESCE(OLD.gift_card_applied_amount, 0), 0));
      IF OLD.status NOT IN ('sent', 'accepted')
         OR NEW.payment_paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
         OR NEW.payment_paid_at IS NULL
         OR NEW.payment_paid_source IS NULL
         OR NEW.payment_paid_amount IS DISTINCT FROM v_net_due THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'paid confirmation requires a sent or accepted quote, the confirming user, timestamp, source and exact net amount due';
      END IF;
    END IF;
  END IF;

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
       OR NEW.promo_code_id IS NOT NULL OR NEW.promo_code IS NOT NULL OR NEW.promo_discount_amount <> 0
       OR NEW.gift_card_id IS NOT NULL OR NEW.gift_card_code IS NOT NULL OR NEW.gift_card_applied_amount <> 0 THEN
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
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.deal_id, NEW.party_id, NEW.revises_id, NEW.revision, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.deal_id, OLD.party_id, OLD.revises_id, OLD.revision, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'QUOTE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a quote keeps its deal, its customer, the quote it revises and its revision';
  END IF;
  IF OLD.status = 'draft' THEN
    IF NEW.status = 'draft' THEN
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
      IF (NEW.subtotal, NEW.vat_amount, NEW.total, NEW.valid_until, NEW.remarks, NEW.terms, NEW.currency, NEW.promo_code_id, NEW.promo_code, NEW.promo_discount_amount, NEW.gift_card_id, NEW.gift_card_code, NEW.gift_card_applied_amount)
         IS DISTINCT FROM (OLD.subtotal, OLD.vat_amount, OLD.total, OLD.valid_until, OLD.remarks, OLD.terms, OLD.currency, OLD.promo_code_id, OLD.promo_code, OLD.promo_discount_amount, OLD.gift_card_id, OLD.gift_card_code, OLD.gift_card_applied_amount) THEN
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
    IF OLD.payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'a quote with confirmed or proposed payment cannot be superseded';
    END IF;
    IF (pg_catalog.to_jsonb(NEW) - v_keep - 'status') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - v_keep - 'status')
       OR NOT EXISTS (SELECT 1 FROM ludy_crm.quote r WHERE r.org_id = OLD.org_id AND r.revises_id = OLD.id AND r.status = 'sent') THEN
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a sent or declined quote is only replaced by its sent revision';
    END IF;
  ELSIF OLD.status IN ('sent', 'accepted') AND NEW.status = OLD.status THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'QUOTE_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot change quote payment state';
    END IF;
    IF OLD.payment_status = 'unpaid' AND NEW.payment_status = 'proposed' THEN
      SELECT GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0)
      INTO v_net_due
      FROM ludy_crm.sales_order o
      WHERE o.org_id = OLD.org_id AND o.quote_id = OLD.id AND o.status <> 'cancelled'
      LIMIT 1;
      v_net_due := COALESCE(v_net_due, GREATEST(OLD.total - COALESCE(OLD.gift_card_applied_amount, 0), 0));
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR OLD.currency <> 'VND' OR OLD.payment_code IS NULL
         OR NEW.payment_proposed_at IS NULL OR NEW.payment_proposed_source IS NULL
         OR NEW.payment_proposed_ref_id IS NULL
         OR v_net_due <= 0
         OR NEW.payment_proposed_amount IS DISTINCT FROM v_net_due THEN
        RAISE EXCEPTION 'QUOTE_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a payment match proposal requires a VND quote with a transfer code and exact net amount due match';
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
    ELSIF OLD.status = 'sent'
          AND OLD.payment_status = 'unpaid'
          AND OLD.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
          AND OLD.gift_card_id IS NOT NULL
          AND (v_new - v_gc_cols) IS NOT DISTINCT FROM (v_old - v_gc_cols)
          AND NEW.gift_card_applied_amount < OLD.gift_card_applied_amount
          AND (
            (NEW.gift_card_applied_amount = 0 AND NEW.gift_card_id IS NULL AND NEW.gift_card_code IS NULL)
            OR (NEW.gift_card_applied_amount > 0 AND NEW.gift_card_id IS NOT DISTINCT FROM OLD.gift_card_id AND NEW.gift_card_code IS NOT DISTINCT FROM OLD.gift_card_code)
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_crm.sales_order o
            WHERE o.org_id = OLD.org_id AND o.quote_id = OLD.id AND o.status <> 'cancelled'
          ) THEN
      -- Allow releasing a gift card balance stranded on an expired unpaid sent quote (#12629).
      NULL;
    ELSE
      RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
    END IF;
  ELSE
    RAISE EXCEPTION 'QUOTE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a quote that has left draft does not change';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_guard() FROM PUBLIC;

-- Restate ludy_crm.sales_order_guard() from 20270607190000_ludy_social_landing_catalog_checkout.sql
-- allowing one-time human gift-card/store-credit application on unpaid pending_confirmation/confirmed orders.
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_by', 'updated_at'];
  v_pay_propose_cols text[] := ARRAY['payment_status', 'payment_proposed_at', 'payment_proposed_source', 'payment_proposed_ref_id', 'payment_proposed_amount', 'payment_dismissed_source', 'payment_dismissed_ref_id'];
  v_pay_paid_cols text[] := ARRAY['payment_status', 'payment_paid_at', 'payment_paid_by', 'payment_paid_source', 'payment_paid_ref_id', 'payment_paid_amount'];
  v_gc_cols text[] := ARRAY['gift_card_id', 'gift_card_code', 'gift_card_applied_amount'];
BEGIN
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
         OR NEW.payment_paid_amount IS DISTINCT FROM GREATEST(OLD.total - COALESCE(OLD.gift_card_applied_amount, 0), 0) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'paid confirmation requires a confirmed order, the confirming user, timestamp, source and exact net amount due';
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
  IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL
     AND (pg_catalog.to_jsonb(NEW) - 'conversation_id') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'conversation_id')
     AND NOT EXISTS (SELECT 1 FROM ludy_kernel.conversation c WHERE c.org_id = NEW.org_id AND c.id = OLD.conversation_id) THEN
    RETURN NEW;
  END IF;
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
    IF EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_payment_milestone m
      WHERE m.org_id = OLD.org_id AND m.order_id = OLD.id
        AND (m.status = 'paid' OR m.proposed_ref_id IS NOT NULL)
    ) THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_LOCKED' USING ERRCODE = '42501', DETAIL = 'an order with a paid or payment-proposed milestone cannot be cancelled';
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
    -- One-time human application of a gift card / store credit on an unpaid order (#12629, Wave H3).
    IF OLD.payment_status = 'unpaid' AND OLD.gift_card_id IS NULL AND NEW.gift_card_id IS NOT NULL THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may apply gift card or store credit to an order';
      END IF;
      IF (v_new - v_gc_cols) IS DISTINCT FROM (v_old - v_gc_cols)
         OR NEW.gift_card_code IS NULL
         OR NEW.gift_card_applied_amount <= 0
         OR NEW.gift_card_applied_amount > OLD.total THEN
        RAISE EXCEPTION 'ORDER_GIFT_CARD_INVALID' USING ERRCODE = '42501', DETAIL = 'applying a gift card changes only gift card columns within order total';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.payment_status = 'unpaid' AND NEW.payment_status = 'proposed' THEN
      IF v_actor NOT IN ('user', 'system') OR (v_actor = 'user' AND ludy_kernel.ctx_user_id() IS NULL) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot change order payment state';
      END IF;
      IF (v_new - v_pay_propose_cols) IS DISTINCT FROM (v_old - v_pay_propose_cols)
         OR OLD.currency <> 'VND' OR OLD.payment_code IS NULL
         OR NEW.payment_proposed_at IS NULL OR NEW.payment_proposed_source IS NULL
         OR NEW.payment_proposed_ref_id IS NULL
         OR GREATEST(OLD.total - COALESCE(OLD.gift_card_applied_amount, 0), 0) <= 0
         OR NEW.payment_proposed_amount IS DISTINCT FROM GREATEST(OLD.total - COALESCE(OLD.gift_card_applied_amount, 0), 0) THEN
        RAISE EXCEPTION 'ORDER_PAYMENT_INVALID' USING ERRCODE = '42501', DETAIL = 'a payment match proposal requires a VND order with a transfer code and exact net amount due match';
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
  RAISE EXCEPTION 'ORDER_FROZEN' USING ERRCODE = '42501', DETAIL = 'an order does not change except for confirmation, gift card application, payment state transitions, or a single cancellation';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_guard() FROM PUBLIC;

-- ============================================================================
-- 4. Extend ludy_crm.public_page_org(text, text) with 'gift_card_link'
-- ============================================================================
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
  ELSIF p_kind = 'feedback_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    WITH RECURSIVE link_row AS (
      SELECT f.org_id, f.party_id
      FROM ludy_crm.customer_feedback f
      JOIN ludy_kernel.tenant t
        ON t.org_id = f.org_id
       AND t.status = 'active'
       AND ludy_kernel.org_app_on(t.org_id, 'crm')
      WHERE f.token_hash = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
        AND f.erased_at IS NULL
        AND (
          f.submitted_at IS NOT NULL
          OR (f.revoked_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now()))
        )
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
  ELSIF p_kind = 'gift_card_link' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_crm.gift_card g
    JOIN ludy_kernel.tenant t
      ON t.org_id = g.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'crm')
    WHERE g.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex')
      AND g.token_revoked_at IS NULL
      AND g.erased_at IS NULL
    LIMIT 1;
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

-- ============================================================================
-- 5. Public Gift Card balance view RPC: ludy_crm.gift_card_link_view(text)
--    SECURITY DEFINER, ludy_app-only EXECUTE, zero PII, zero UUIDs, zero internal notes.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_crm.gift_card_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_card ludy_crm.gift_card;
  v_tenant ludy_kernel.tenant;
  v_seller jsonb;
  v_effective_status text;
  v_history jsonb := '[]'::jsonb;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  SELECT g.* INTO v_card
  FROM ludy_crm.gift_card g
  WHERE g.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex')
    AND g.token_revoked_at IS NULL
    AND g.erased_at IS NULL
  LIMIT 1;
  IF v_card.id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_card.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  v_effective_status := CASE
    WHEN v_card.status = 'voided' THEN 'voided'
    WHEN v_card.status = 'expired' OR (v_card.expires_at IS NOT NULL AND v_card.expires_at <= pg_catalog.now() AND v_card.status = 'active') THEN 'expired'
    WHEN v_card.balance_amount <= 0 THEN 'depleted'
    ELSE v_card.status
  END;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'entryKind', h.entry_kind,
        'deltaAmount', pg_catalog.trim_scale(h.delta_amount)::text,
        'balanceAfter', pg_catalog.trim_scale(h.balance_after)::text,
        'currency', h.currency,
        'occurredAt', pg_catalog.to_char(h.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) ORDER BY h.occurred_at DESC, h.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_history
  FROM (
    SELECT l.id, l.entry_kind, l.delta_amount, l.balance_after, l.currency, l.occurred_at
    FROM ludy_crm.gift_card_ledger l
    WHERE l.org_id = v_card.org_id
      AND l.gift_card_id = v_card.id
    ORDER BY l.occurred_at DESC, l.id DESC
    LIMIT 10
  ) h;

  SELECT pg_catalog.jsonb_build_object(
    'name', COALESCE(e.name, v_tenant.name),
    'phone', s.phone,
    'email', s.email
  )
  INTO v_seller
  FROM (SELECT 1) AS _one
  LEFT JOIN (
    SELECT le.name
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = v_card.org_id
    ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
    LIMIT 1
  ) e ON true
  LEFT JOIN ludy_crm.quote_setting s ON s.org_id = v_card.org_id;

  RETURN pg_catalog.jsonb_build_object(
    'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
    'seller', v_seller,
    'kind', v_card.kind,
    'code', v_card.code_norm,
    'currency', v_card.currency,
    'initialAmount', pg_catalog.trim_scale(v_card.initial_amount)::text,
    'balanceAmount', pg_catalog.trim_scale(v_card.balance_amount)::text,
    'status', v_effective_status,
    'recipientLabel', v_card.recipient_label,
    'issuedAt', pg_catalog.to_char(v_card.issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt', CASE WHEN v_card.expires_at IS NOT NULL
      THEN pg_catalog.to_char(v_card.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL END,
    'recentHistory', v_history
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.gift_card_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.gift_card_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.gift_card_link_view(text) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_crm.customer_portal_link_view(text) adding zero-PII giftCards
-- ============================================================================
-- migration-lint: cross-module #12629 restates ludy_crm.customer_portal_link_view verbatim from 20270608020000_ludy_crm_referral_rewards.sql adding bounded zero-PII/zero-UUID giftCards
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
  v_gift_cards jsonb := '[]'::jsonb;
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

  -- 2. Confirmed & cancelled Sales Orders (LIMIT 20): payment status, milestones, VND VietQR candidates,
  --    fulfillment & zero-PII shipping tracking, plus zero-UUID inline CSAT feedback state.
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
        'giftCardAppliedAmount', pg_catalog.trim_scale(COALESCE(ox.gift_card_applied_amount, 0))::text,
        'paymentCode', CASE WHEN ox.currency = 'VND' THEN ox.payment_code ELSE NULL END,
        'paymentStatus', ox.effective_payment_status,
        'paymentPaidAt', CASE WHEN ox.payment_paid_at IS NOT NULL
          THEN pg_catalog.to_char(ox.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'hasPartialCollection', ox.has_partial_collection,
        'vietQr', ox.viet_qr,
        'milestones', ox.milestones,
        'milestoneSummary', ox.milestone_summary,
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
  COALESCE(pg_catalog.bool_or(
    ox.status = 'confirmed'
    AND ox.total > 0
    AND ox.effective_payment_status = 'unpaid'
    AND NOT ox.has_partial_collection
    AND (ox.has_milestones OR GREATEST(ox.total - COALESCE(ox.gift_card_applied_amount, 0), 0) > 0)
    AND (NOT ox.has_milestones OR (ox.next_unpaid_pos IS NOT NULL AND NOT ox.has_proposed_milestone))
  ), false)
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
      o.gift_card_applied_amount,
      o.payment_code,
      o.payment_paid_at,
      eff.effective_payment_status,
      pc.has_partial_collection,
      ms.has_milestones,
      ms.has_proposed_milestone,
      ms.next_unpaid_pos,
      ms.milestones,
      ms.milestone_summary,
      CASE
        WHEN ms.has_milestones THEN NULL
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL AND eff.effective_payment_status = 'paid'
          AND COALESCE(o.payment_paid_amount, GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0)) > 0 THEN
          pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(o.payment_paid_amount, GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0)))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN o.payment_paid_at IS NOT NULL
              THEN pg_catalog.to_char(o.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          )
        WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND' AND o.payment_code IS NOT NULL
          AND eff.effective_payment_status = 'unpaid' AND GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0) > 0
          AND NOT pc.has_partial_collection AND o.issuer_entity_id IS NOT NULL
          AND bank_c.candidates IS NOT NULL AND pg_catalog.jsonb_array_length(bank_c.candidates) > 0 THEN
          pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', o.payment_code,
            'amount', pg_catalog.trim_scale(GREATEST(o.total - COALESCE(o.gift_card_applied_amount, 0), 0))::text,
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
          AND o.total > 0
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
        (pg_catalog.count(*) > 0) AS has_milestones,
        COALESCE(pg_catalog.bool_or(m.status = 'pending' AND m.proposed_ref_id IS NOT NULL), false) AS has_proposed_milestone,
        pg_catalog.min(m.position) FILTER (WHERE m.status = 'pending') AS next_unpaid_pos,
        CASE WHEN pg_catalog.count(*) > 0 THEN
          pg_catalog.jsonb_build_object(
            'count', pg_catalog.count(*)::int,
            'paidCount', pg_catalog.count(*) FILTER (WHERE m.status = 'paid')::int,
            'waivedCount', pg_catalog.count(*) FILTER (WHERE m.status = 'waived')::int,
            'pendingCount', pg_catalog.count(*) FILTER (WHERE m.status = 'pending')::int,
            'paidAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'paid'), 0))::text,
            'waivedAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'waived'), 0))::text,
            'remainingAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'pending'), 0))::text,
            'nextUnpaidPosition', pg_catalog.min(m.position) FILTER (WHERE m.status = 'pending')
          )
        ELSE NULL END AS milestone_summary,
        COALESCE((
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'position', m2.position,
              'label', m2.label,
              'percent', CASE WHEN m2.percent IS NOT NULL THEN pg_catalog.trim_scale(m2.percent)::text ELSE NULL END,
              'amount', pg_catalog.trim_scale(m2.amount)::text,
              'dueDate', CASE WHEN m2.due_date IS NOT NULL THEN m2.due_date::text ELSE NULL END,
              'status', m2.status,
              'paidAt', CASE WHEN m2.paid_at IS NOT NULL
                THEN pg_catalog.to_char(m2.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                ELSE NULL END,
              'waivedAt', CASE WHEN m2.waived_at IS NOT NULL
                THEN pg_catalog.to_char(m2.waived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                ELSE NULL END,
              'paymentCode', CASE WHEN o.currency = 'VND' THEN m2.payment_code ELSE NULL END,
              'vietQr', CASE
                WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND'
                  AND m2.payment_code IS NOT NULL AND m2.status = 'paid' THEN
                  pg_catalog.jsonb_build_object(
                    'status', 'paid',
                    'transferCode', m2.payment_code,
                    'amount', pg_catalog.trim_scale(m2.amount)::text,
                    'currency', 'VND',
                    'bankCode', NULL,
                    'accountNumber', NULL,
                    'paidAt', CASE WHEN m2.paid_at IS NOT NULL
                      THEN pg_catalog.to_char(m2.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                      ELSE NULL END
                  )
                WHEN v_finance_on AND o.status = 'confirmed' AND o.currency = 'VND'
                  AND m2.payment_code IS NOT NULL
                  AND m2.status = 'pending'
                  AND m2.proposed_ref_id IS NULL
                  AND NOT EXISTS (
                    SELECT 1
                    FROM ludy_crm.sales_order_payment_milestone m4
                    WHERE m4.org_id = o.org_id AND m4.order_id = o.id AND m4.status = 'pending' AND m4.proposed_ref_id IS NOT NULL
                  )
                  AND m2.position = (
                    SELECT pg_catalog.min(m3.position)
                    FROM ludy_crm.sales_order_payment_milestone m3
                    WHERE m3.org_id = o.org_id AND m3.order_id = o.id AND m3.status = 'pending'
                  )
                  AND eff.effective_payment_status = 'unpaid' AND NOT pc.has_partial_collection
                  AND bank_c.candidates IS NOT NULL AND pg_catalog.jsonb_array_length(bank_c.candidates) > 0 THEN
                  pg_catalog.jsonb_build_object(
                    'status', 'pending',
                    'transferCode', m2.payment_code,
                    'amount', pg_catalog.trim_scale(m2.amount)::text,
                    'currency', 'VND',
                    'candidates', bank_c.candidates,
                    'paidAt', NULL
                  )
                ELSE NULL
              END
            ) ORDER BY m2.position ASC
          )
          FROM ludy_crm.sales_order_payment_milestone m2
          WHERE m2.org_id = o.org_id AND m2.order_id = o.id
        ), '[]'::jsonb) AS milestones
      FROM ludy_crm.sales_order_payment_milestone m
      WHERE m.org_id = o.org_id AND m.order_id = o.id
    ) ms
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


  -- 7. Active & recent Digital Gift Cards and Store Credit Wallets (#12629, Wave H3):
  -- bounded (LIMIT 20 cards, LIMIT 5 history entries), strictly zero UUIDs, zero PII, zero internal notes.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'kind', gcx.kind,
        'code', gcx.code_norm,
        'currency', gcx.currency,
        'initialAmount', pg_catalog.trim_scale(gcx.initial_amount)::text,
        'balanceAmount', pg_catalog.trim_scale(gcx.balance_amount)::text,
        'status', gcx.effective_status,
        'issuedAt', pg_catalog.to_char(gcx.issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'expiresAt', CASE WHEN gcx.expires_at IS NOT NULL
          THEN pg_catalog.to_char(gcx.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'recentHistory', gcx.recent_history
      ) ORDER BY (gcx.effective_status = 'active') DESC,
        gcx.expires_at ASC NULLS LAST,
        gcx.issued_at DESC, gcx.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_gift_cards
  FROM (
    SELECT
      g.id,
      g.kind,
      g.code_norm,
      g.currency,
      g.initial_amount,
      g.balance_amount,
      CASE
        WHEN g.status = 'expired' OR (g.status = 'active' AND g.expires_at IS NOT NULL AND g.expires_at <= pg_catalog.now()) THEN 'expired'
        WHEN g.balance_amount <= 0 THEN 'depleted'
        ELSE g.status
      END AS effective_status,
      g.issued_at,
      g.expires_at,
      COALESCE(hist.entries, '[]'::jsonb) AS recent_history
    FROM (
      SELECT gc.*
      FROM ludy_crm.gift_card gc
      WHERE gc.org_id = v_link.org_id
        AND gc.party_id = ANY(v_party_ids)
        AND gc.erased_at IS NULL
        AND gc.status IN ('active', 'depleted', 'expired')
      ORDER BY (gc.status = 'active' AND gc.balance_amount > 0 AND (gc.expires_at IS NULL OR gc.expires_at > pg_catalog.now())) DESC,
        gc.expires_at ASC NULLS LAST,
        gc.issued_at DESC, gc.id DESC
      LIMIT 20
    ) g
    LEFT JOIN LATERAL (
      SELECT pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'entryKind', h.entry_kind,
          'deltaAmount', pg_catalog.trim_scale(h.delta_amount)::text,
          'balanceAfter', pg_catalog.trim_scale(h.balance_after)::text,
          'occurredAt', pg_catalog.to_char(h.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) ORDER BY h.occurred_at DESC, h.id DESC
      ) AS entries
      FROM (
        SELECT l.id, l.entry_kind, l.delta_amount, l.balance_after, l.occurred_at
        FROM ludy_crm.gift_card_ledger l
        WHERE l.org_id = g.org_id
          AND l.gift_card_id = g.id
        ORDER BY l.occurred_at DESC, l.id DESC
        LIMIT 5
      ) h
    ) hist ON true
  ) gcx;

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
    'giftCards', v_gift_cards,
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

-- ============================================================================
-- 6b. Restate ludy_crm.quote_link_view(text) verbatim from 20270607100000_ludy_crm_promo_codes.sql
--     to deduct gift_card_applied_amount from VietQR / payment_collection_intent amount due
--     and expose giftCardCode / giftCardAppliedAmount.
-- ============================================================================
-- migration-lint: cross-module #12629 restate audited ludy_crm.quote_link_view from 20270607100000 to compute net VietQR and payment collection amount due after gift card credit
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
  v_order_total numeric(20, 4) := NULL;
  v_order_gift_card_code text := NULL;
  v_order_gift_card_applied numeric(20, 4) := NULL;
  v_effective_gc_code text := NULL;
  v_effective_gc_applied numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
  v_effective_payment_status text := 'unpaid';
  v_has_partial_collection boolean := false;
  v_has_order_milestones boolean := false;
  v_has_quote_milestones boolean := false;
  v_has_milestones boolean := false;
  v_has_proposed_milestone boolean := false;
  v_next_unpaid_pos smallint := NULL;
  v_milestones jsonb := '[]'::jsonb;
  v_milestone_summary jsonb := NULL;
  v_can_pay_tranche boolean := false;
  v_show_bank_note boolean := false;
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

  v_effective_gc_code := v_quote.gift_card_code;
  v_effective_gc_applied := COALESCE(v_quote.gift_card_applied_amount, 0);
  v_amount_due := GREATEST(v_quote.total - v_effective_gc_applied, 0);

  IF v_quote.status = 'accepted' THEN
    SELECT o.id, o.payment_code, COALESCE(o.payment_status, 'unpaid'), o.payment_paid_at, (o.status = 'cancelled'),
           o.total, o.gift_card_code, o.gift_card_applied_amount
    INTO v_order_id, v_order_payment_code, v_order_payment_status, v_order_payment_paid_at, v_order_cancelled,
         v_order_total, v_order_gift_card_code, v_order_gift_card_applied
    FROM ludy_crm.sales_order o
    WHERE o.org_id = v_quote.org_id AND o.quote_id = v_quote.id
    LIMIT 1;
    v_order_cancelled := COALESCE(v_order_cancelled, false);
    v_order_payment_status := COALESCE(v_order_payment_status, 'unpaid');
    v_order_settled := v_order_payment_status <> 'unpaid';
    IF v_order_id IS NOT NULL AND NOT v_order_cancelled THEN
      v_effective_gc_code := COALESCE(v_order_gift_card_code, v_quote.gift_card_code);
      v_effective_gc_applied := COALESCE(v_order_gift_card_applied, 0);
      v_amount_due := GREATEST(COALESCE(v_order_total, v_quote.total) - v_effective_gc_applied, 0);
    END IF;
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

  IF v_order_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_crm.sales_order_payment_milestone m
      WHERE m.org_id = v_quote.org_id AND m.order_id = v_order_id
    ) INTO v_has_order_milestones;
  ELSE
    SELECT EXISTS (
      SELECT 1 FROM ludy_crm.quote_payment_milestone m
      WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id
    ) INTO v_has_quote_milestones;
  END IF;

  v_has_milestones := v_has_order_milestones OR v_has_quote_milestones;

  v_can_pay_tranche := (
    v_quote.status IN ('sent', 'accepted')
    AND v_effective_payment_status = 'unpaid'
    AND NOT v_order_settled
    AND (v_quote.status = 'accepted' OR v_quote.customer_response_at IS NULL)
    AND NOT v_order_cancelled
    AND NOT v_has_partial_collection
    AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
  );

  IF v_finance_on AND v_quote.status IN ('sent', 'accepted') AND v_quote.currency = 'VND'
     AND v_can_pay_tranche AND v_quote.issuer_entity_id IS NOT NULL THEN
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
  END IF;

  IF v_has_order_milestones THEN
    SELECT
      pg_catalog.min(m.position) FILTER (WHERE m.status = 'pending'),
      COALESCE(pg_catalog.bool_or(m.status = 'pending' AND m.proposed_ref_id IS NOT NULL), false)
    INTO v_next_unpaid_pos, v_has_proposed_milestone
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.order_id = v_order_id;

    SELECT pg_catalog.jsonb_build_object(
      'count', pg_catalog.count(*)::int,
      'paidCount', pg_catalog.count(*) FILTER (WHERE m.status = 'paid')::int,
      'waivedCount', pg_catalog.count(*) FILTER (WHERE m.status = 'waived')::int,
      'pendingCount', pg_catalog.count(*) FILTER (WHERE m.status = 'pending')::int,
      'paidAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'paid'), 0))::text,
      'waivedAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'waived'), 0))::text,
      'remainingAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'pending'), 0))::text,
      'nextUnpaidPosition', v_next_unpaid_pos
    )
    INTO v_milestone_summary
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.order_id = v_order_id;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'position', m.position,
          'label', m.label,
          'percent', CASE WHEN m.percent IS NOT NULL THEN pg_catalog.trim_scale(m.percent)::text ELSE NULL END,
          'amount', pg_catalog.trim_scale(m.amount)::text,
          'dueKind', 'fixed_date',
          'dueDays', NULL,
          'dueDate', CASE WHEN m.due_date IS NOT NULL THEN m.due_date::text ELSE NULL END,
          'status', m.status,
          'paidAt', CASE WHEN m.paid_at IS NOT NULL
            THEN pg_catalog.to_char(m.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'waivedAt', CASE WHEN m.waived_at IS NOT NULL
            THEN pg_catalog.to_char(m.waived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'paymentCode', CASE WHEN v_quote.currency = 'VND' THEN m.payment_code ELSE NULL END,
          'vietQr', CASE
            WHEN v_finance_on AND v_quote.currency = 'VND' AND m.payment_code IS NOT NULL AND m.status = 'paid' THEN
              pg_catalog.jsonb_build_object(
                'status', 'paid',
                'transferCode', m.payment_code,
                'amount', pg_catalog.trim_scale(m.amount)::text,
                'currency', 'VND',
                'bankCode', NULL,
                'accountNumber', NULL,
                'paidAt', CASE WHEN m.paid_at IS NOT NULL
                  THEN pg_catalog.to_char(m.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END
              )
            WHEN v_finance_on AND v_quote.currency = 'VND' AND m.payment_code IS NOT NULL
              AND m.status = 'pending' AND m.position = v_next_unpaid_pos
              AND m.proposed_ref_id IS NULL AND NOT v_has_proposed_milestone
              AND v_can_pay_tranche
              AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
              pg_catalog.jsonb_build_object(
                'status', 'pending',
                'transferCode', m.payment_code,
                'amount', pg_catalog.trim_scale(m.amount)::text,
                'currency', 'VND',
                'candidates', v_vietqr_candidates,
                'paidAt', NULL
              )
            ELSE NULL
          END
        ) ORDER BY m.position ASC
      ),
      '[]'::jsonb
    )
    INTO v_milestones
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.order_id = v_order_id;
  ELSIF v_has_quote_milestones THEN
    SELECT pg_catalog.min(m.position)
    INTO v_next_unpaid_pos
    FROM ludy_crm.quote_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id;

    SELECT pg_catalog.jsonb_build_object(
      'count', pg_catalog.count(*)::int,
      'paidCount', CASE WHEN v_effective_payment_status = 'paid' THEN pg_catalog.count(*)::int ELSE 0 END,
      'waivedCount', 0,
      'pendingCount', CASE WHEN v_effective_payment_status = 'paid' THEN 0 ELSE pg_catalog.count(*)::int END,
      'paidAmount', CASE WHEN v_effective_payment_status = 'paid' THEN pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount), 0))::text ELSE '0' END,
      'waivedAmount', '0',
      'remainingAmount', CASE WHEN v_effective_payment_status = 'paid' THEN '0' ELSE pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount), 0))::text END,
      'nextUnpaidPosition', CASE WHEN v_effective_payment_status = 'paid' THEN NULL ELSE v_next_unpaid_pos END
    )
    INTO v_milestone_summary
    FROM ludy_crm.quote_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'position', m.position,
          'label', m.label,
          'percent', CASE WHEN m.percent IS NOT NULL THEN pg_catalog.trim_scale(m.percent)::text ELSE NULL END,
          'amount', pg_catalog.trim_scale(m.amount)::text,
          'dueKind', m.due_kind,
          'dueDays', m.due_days,
          'dueDate', CASE WHEN m.due_date IS NOT NULL THEN m.due_date::text ELSE NULL END,
          'status', CASE WHEN v_effective_payment_status = 'paid' THEN 'paid' ELSE 'pending' END,
          'paidAt', CASE WHEN v_effective_payment_status = 'paid' AND v_quote.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'waivedAt', NULL,
          'paymentCode', CASE WHEN v_quote.currency = 'VND' THEN m.payment_code ELSE NULL END,
          'vietQr', CASE
            WHEN v_finance_on AND v_quote.currency = 'VND' AND m.payment_code IS NOT NULL
              AND v_effective_payment_status <> 'paid'
              AND m.position = v_next_unpaid_pos
              AND v_can_pay_tranche
              AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
              pg_catalog.jsonb_build_object(
                'status', 'pending',
                'transferCode', m.payment_code,
                'amount', pg_catalog.trim_scale(m.amount)::text,
                'currency', 'VND',
                'candidates', v_vietqr_candidates,
                'paidAt', NULL
              )
            ELSE NULL
          END
        ) ORDER BY m.position ASC
      ),
      '[]'::jsonb
    )
    INTO v_milestones
    FROM ludy_crm.quote_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id;
  END IF;

  IF v_quote.status IN ('sent', 'accepted') AND v_finance_on AND NOT v_has_milestones AND v_amount_due > 0 THEN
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
      AND i.amount = v_amount_due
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
      IF v_quote.payment_status = 'paid' AND COALESCE(v_quote.payment_paid_amount, v_amount_due) > 0 THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_quote.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_quote.payment_paid_amount, v_amount_due))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_quote.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_quote.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_can_pay_tranche
        AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'pending',
          'transferCode', v_quote.payment_code,
          'amount', pg_catalog.trim_scale(v_amount_due)::text,
          'currency', 'VND',
          'candidates', v_vietqr_candidates,
          'paidAt', NULL
        );
      END IF;
    END IF;
  END IF;

  v_show_bank_note := CASE
    WHEN v_has_milestones THEN (v_next_unpaid_pos IS NOT NULL AND NOT v_has_proposed_milestone AND v_can_pay_tranche)
    ELSE (v_effective_payment_status = 'unpaid' AND v_amount_due > 0 AND NOT v_order_settled AND NOT v_has_partial_collection)
  END;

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
      'giftCardCode', CASE
        WHEN v_effective_gc_code IS NOT NULL THEN '••••-' || pg_catalog.right(v_effective_gc_code, 4)
        ELSE NULL END,
      'giftCardAppliedAmount', pg_catalog.trim_scale(v_effective_gc_applied)::text,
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
          'bankNote', CASE WHEN v_show_bank_note THEN v_quote.seller_bank_note ELSE NULL END)
        ELSE (
        SELECT pg_catalog.jsonb_build_object(
          'name', coalesce(e.name, t.name),
          'taxCode', e.tax_code,
          'address', t.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', CASE WHEN v_show_bank_note THEN s.bank_note ELSE NULL END)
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
      'vietQr', v_vietqr,
      'milestones', v_milestones,
      'milestoneSummary', v_milestone_summary));
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_link_view(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_view(text) TO ludy_app;

-- ============================================================================
-- 6c. Restate ludy_crm.sales_order_link_view(text) verbatim from
--     20270607190000_ludy_social_landing_catalog_checkout.sql to deduct
--     gift_card_applied_amount from VietQR / payment_collection_intent amount due
--     and expose giftCardCode / giftCardAppliedAmount.
-- ============================================================================
-- migration-lint: cross-module #12629 restate audited ludy_crm.sales_order_link_view from 20270607190000 to compute net VietQR and payment collection amount due after gift card credit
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
  v_has_milestones boolean := false;
  v_has_proposed_milestone boolean := false;
  v_next_unpaid_pos smallint := NULL;
  v_milestones jsonb := '[]'::jsonb;
  v_milestone_summary jsonb := NULL;
  v_amount_due numeric(20, 4) := 0;
  v_show_bank_note boolean := false;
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
  v_amount_due := GREATEST(v_order.total - COALESCE(v_order.gift_card_applied_amount, 0), 0);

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

  SELECT EXISTS (
    SELECT 1 FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_order.org_id AND m.order_id = v_order.id
  ) INTO v_has_milestones;

  IF v_order.status IN ('pending_confirmation', 'confirmed') AND v_finance_on AND v_order.currency = 'VND'
     AND v_order.total > 0
     AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection AND v_order.issuer_entity_id IS NOT NULL THEN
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
  END IF;

  IF v_has_milestones THEN
    SELECT
      pg_catalog.min(m.position) FILTER (WHERE m.status = 'pending'),
      COALESCE(pg_catalog.bool_or(m.status = 'pending' AND m.proposed_ref_id IS NOT NULL), false)
    INTO v_next_unpaid_pos, v_has_proposed_milestone
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_order.org_id AND m.order_id = v_order.id;

    SELECT pg_catalog.jsonb_build_object(
      'count', pg_catalog.count(*)::int,
      'paidCount', pg_catalog.count(*) FILTER (WHERE m.status = 'paid')::int,
      'waivedCount', pg_catalog.count(*) FILTER (WHERE m.status = 'waived')::int,
      'pendingCount', pg_catalog.count(*) FILTER (WHERE m.status = 'pending')::int,
      'paidAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'paid'), 0))::text,
      'waivedAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'waived'), 0))::text,
      'remainingAmount', pg_catalog.trim_scale(COALESCE(pg_catalog.sum(m.amount) FILTER (WHERE m.status = 'pending'), 0))::text,
      'nextUnpaidPosition', v_next_unpaid_pos
    )
    INTO v_milestone_summary
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_order.org_id AND m.order_id = v_order.id;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'position', m.position,
          'label', m.label,
          'percent', CASE WHEN m.percent IS NOT NULL THEN pg_catalog.trim_scale(m.percent)::text ELSE NULL END,
          'amount', pg_catalog.trim_scale(m.amount)::text,
          'dueDate', CASE WHEN m.due_date IS NOT NULL THEN m.due_date::text ELSE NULL END,
          'status', m.status,
          'paidAt', CASE WHEN m.paid_at IS NOT NULL
            THEN pg_catalog.to_char(m.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'waivedAt', CASE WHEN m.waived_at IS NOT NULL
            THEN pg_catalog.to_char(m.waived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'paymentCode', CASE WHEN v_order.currency = 'VND' THEN m.payment_code ELSE NULL END,
          'vietQr', CASE
            WHEN v_finance_on AND v_order.status IN ('pending_confirmation', 'confirmed')
              AND v_order.currency = 'VND' AND m.payment_code IS NOT NULL AND m.status = 'paid' THEN
              pg_catalog.jsonb_build_object(
                'status', 'paid',
                'transferCode', m.payment_code,
                'amount', pg_catalog.trim_scale(m.amount)::text,
                'currency', 'VND',
                'bankCode', NULL,
                'accountNumber', NULL,
                'paidAt', CASE WHEN m.paid_at IS NOT NULL
                  THEN pg_catalog.to_char(m.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END
              )
            WHEN v_finance_on AND v_order.status IN ('pending_confirmation', 'confirmed')
              AND v_order.currency = 'VND' AND m.payment_code IS NOT NULL
              AND m.status = 'pending' AND m.position = v_next_unpaid_pos
              AND m.proposed_ref_id IS NULL AND NOT v_has_proposed_milestone
              AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection
              AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
              pg_catalog.jsonb_build_object(
                'status', 'pending',
                'transferCode', m.payment_code,
                'amount', pg_catalog.trim_scale(m.amount)::text,
                'currency', 'VND',
                'candidates', v_vietqr_candidates,
                'paidAt', NULL
              )
            ELSE NULL
          END
        ) ORDER BY m.position ASC
      ),
      '[]'::jsonb
    )
    INTO v_milestones
    FROM ludy_crm.sales_order_payment_milestone m
    WHERE m.org_id = v_order.org_id AND m.order_id = v_order.id;
  END IF;

  IF v_order.status IN ('pending_confirmation', 'confirmed') AND v_finance_on AND NOT v_has_milestones AND v_amount_due > 0 THEN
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
      AND i.amount = v_amount_due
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
      IF v_effective_payment_status = 'paid' AND COALESCE(v_order.payment_paid_amount, v_amount_due) > 0 THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_order.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_order.payment_paid_amount, v_amount_due))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_order.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_order.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_effective_payment_status = 'unpaid'
        AND NOT v_has_partial_collection
        AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'pending',
          'transferCode', v_order.payment_code,
          'amount', pg_catalog.trim_scale(v_amount_due)::text,
          'currency', 'VND',
          'candidates', v_vietqr_candidates,
          'paidAt', NULL
        );
      END IF;
    END IF;
  END IF;

  v_show_bank_note := (
    v_order.status IN ('pending_confirmation', 'confirmed')
    AND v_order.total > 0
    AND v_effective_payment_status = 'unpaid'
    AND NOT v_has_partial_collection
    AND (v_has_milestones OR v_amount_due > 0)
    AND (NOT v_has_milestones OR (v_next_unpaid_pos IS NOT NULL AND NOT v_has_proposed_milestone))
  );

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

  -- Zero-UUID, zero-internal-note order return/exchange/warranty claims (LIMIT 20; carried from Wave H5 #12631).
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
      'giftCardCode', CASE
        WHEN v_order.gift_card_code IS NOT NULL THEN '••••-' || pg_catalog.right(v_order.gift_card_code, 4)
        ELSE NULL END,
      'giftCardAppliedAmount', pg_catalog.trim_scale(COALESCE(v_order.gift_card_applied_amount, 0))::text,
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
          'bankNote', CASE WHEN v_show_bank_note THEN s.bank_note ELSE NULL END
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
      'hasPartialCollection', v_has_partial_collection,
      'milestones', v_milestones,
      'milestoneSummary', v_milestone_summary
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM PUBLIC;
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


-- ============================================================================
-- 7. Restate landing_page_promo_preview and landing_page_checkout for giftCardCode
-- ============================================================================
-- migration-lint: cross-module #12629 restate ludy_social.landing_page_promo_preview to block party-restricted reward vouchers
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
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_applied numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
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
      AND pc.restricted_party_id IS NULL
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

  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > pg_catalog.now());
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_amount_due := v_total - v_gc_applied;
  ELSE
    v_amount_due := v_total;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'valid', true,
    'promoCode', CASE WHEN v_promo_code IS NOT NULL THEN v_promo.code ELSE NULL END,
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'discountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'giftCardCode', CASE WHEN v_gc_code IS NOT NULL THEN v_gc.code_norm ELSE NULL END,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text
  );
END $$;

-- migration-lint: cross-module #12629 restated ludy_social.landing_page_promo_preview EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM PUBLIC;
-- migration-lint: cross-module #12629 restated ludy_social.landing_page_promo_preview EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12629 restated ludy_social.landing_page_promo_preview EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12629 restated ludy_social.landing_page_promo_preview EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_promo_preview(text, jsonb) TO ludy_app;

-- ============================================================================
-- 8d. Restate ludy_social.landing_page_checkout(text, jsonb, text) verbatim from
--     20270607190000_ludy_social_landing_catalog_checkout.sql to block party-restricted
--     referral reward vouchers (v_promo.restricted_party_id IS NOT NULL) and forward
--     optional sanitized non-enumerating referralCode into the worker notice.
-- ============================================================================
-- migration-lint: cross-module #12629 restate ludy_social.landing_page_checkout to block party-restricted reward vouchers and forward optional non-enumerating referralCode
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
  v_referral_code text;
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
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_id uuid := NULL;
  v_gc_code_applied text := NULL;
  v_gc_applied numeric(20, 4) := 0;
  v_gc_new_balance numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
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
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'referralCode', ''))), '');

  -- Keep UTM/referrer/referral attribution strictly non-PII and non-enumerating.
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
  IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
    v_referral_code := NULL;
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
  -- Party-restricted referral reward vouchers (restricted_party_id IS NOT NULL) are refused uniformly on public checkout (#12629).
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
       OR v_promo.restricted_party_id IS NOT NULL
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

  -- Optional atomic Gift Card / Store Credit redemption under FOR UPDATE row lock (#12629, Wave H3).
  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > v_now)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_new_balance := v_gc.balance_amount - v_gc_applied;
    v_gc_id := v_gc.id;
    v_gc_code_applied := v_gc.code_norm;
    v_amount_due := v_total - v_gc_applied;

    UPDATE ludy_crm.gift_card
    SET balance_amount = v_gc_new_balance,
        status = CASE WHEN v_gc_new_balance = 0 THEN 'depleted' ELSE 'active' END,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_gc.id;
  ELSE
    v_amount_due := v_total;
  END IF;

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
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, gift_card_id, gift_card_code, gift_card_applied_amount, total,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_gc_id, v_gc_code_applied, v_gc_applied, v_total,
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

  IF v_gc_id IS NOT NULL AND v_gc_applied > 0 THEN
    INSERT INTO ludy_crm.gift_card_ledger (
      org_id, gift_card_id, entry_kind, delta_amount, balance_after, currency,
      quote_id, sales_order_id, party_id, note, actor_user_id, occurred_at
    )
    VALUES (
      v_page.org_id, v_gc_id, 'redeem', -v_gc_applied, v_gc_new_balance, v_currency,
      NULL, v_order_id, v_party_id, 'landing_page_checkout', NULL, v_now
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

  -- Enqueue ZERO-PII worker notice for Wave F4 attribution, loyalty rollup, activity log, referral attribution, and Dy wake.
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
      'referrerHost', v_referrer_host,
      'referralCode', v_referral_code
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
    'giftCardCode', v_gc_code_applied,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text,
    'paymentCode', v_payment_code
  );
END $$;

-- migration-lint: cross-module #12629 restated ludy_social.landing_page_checkout EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
-- migration-lint: cross-module #12629 restated ludy_social.landing_page_checkout EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12629 restated ludy_social.landing_page_checkout EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12629 restated ludy_social.landing_page_checkout EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;


-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) verbatim adding gift_card tables
-- ============================================================================
-- migration-lint: cross-module #12629 org_purge restates the full cross-module table list from 20270608090000_ludy_crm_group_sessions_waitlist.sql adding ludy_crm.gift_card_ledger ahead of sales_order/quote and ludy_crm.gift_card right after quote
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
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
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
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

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

-- migration-lint: cross-module #12629 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12629 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12629 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12629 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
