-- SPDX-License-Identifier: AGPL-3.0-only
-- External Collaborator (CTV / KOC) Affiliate Tracking Links and Monthly Commission Statements (Issue #12847, Wave I3):
--   1. Creates tenant tables `ludy_crm.affiliate_partner` (single-level CTV/KOC only, zero MLM, REVOKE DELETE + immutability guard)
--      and append-only `ludy_crm.affiliate_commission_ledger` (REVOKE UPDATE, DELETE FROM ludy_tenant, apply_tenant_rls,
--      NUMERIC(20,4) amounts, partial unique indexes enforcing idempotent accrual/clawback/monthly settlement).
--   2. Adds `affiliate_partner_id` and `affiliate_code` to `ludy_crm.sales_order` and restates `ludy_crm.sales_order_guard()`.
--   3. Adds optional `affiliate_code` to `ludy_social.campaign_qr` and restates `ludy_social.campaign_qr_resolve(text, boolean, boolean)`.
--   4. Restates `ludy_social.landing_page_checkout(text, jsonb, text)` verbatim from 20270608110000 adding non-enumerating
--      `affiliateCode` / `ctv` resolution with anti-self-purchase guard.
--   5. Restates `ludy_crm.customer_portal_link_view(text)` verbatim from 20270608110000 adding read-only zero-PII/zero-UUID `affiliate` summary card.
--   6. Restates `ludy_kernel.org_purge(integer)` verbatim from 20270608110000 deleting `ludy_crm.affiliate_commission_ledger`
--      ahead of `order_return_claim`/`sales_order` and `ludy_crm.affiliate_partner` right after `sales_order` (ahead of `ludy_kernel.party`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.affiliate_partner (single-level CTV / KOC, zero MLM)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.affiliate_partner (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  party_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9_-]{3,32}$'),
  code_norm text NOT NULL CHECK (code_norm = pg_catalog.upper(code) AND code_norm ~ '^[A-Z0-9_-]{3,32}$'),
  rate_kind text NOT NULL CHECK (rate_kind IN ('percent', 'fixed_vnd')),
  rate_value numeric(20,4) NOT NULL,
  currency text NOT NULL DEFAULT 'VND' REFERENCES ludy_kernel.currency (code) CHECK (currency = 'VND'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused')),
  default_landing_slug text CHECK (default_landing_slug IS NULL OR default_landing_slug ~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$'),
  campaign_qr_code text CHECK (campaign_qr_code IS NULL OR campaign_qr_code ~ '^[A-Za-z0-9]{8,16}$'),
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 500),
  finance_handoff_note text CHECK (finance_handoff_note IS NULL OR pg_catalog.char_length(finance_handoff_note) <= 500),
  erased_at timestamptz,
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT affiliate_partner_org_party_uq UNIQUE (org_id, party_id),
  CONSTRAINT affiliate_partner_org_code_uq UNIQUE (org_id, code_norm),
  CONSTRAINT affiliate_partner_party_fk
    FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT affiliate_partner_rate_bounds_ck
    CHECK (
      (rate_kind = 'percent' AND rate_value > 0 AND rate_value <= 100)
      OR (rate_kind = 'fixed_vnd' AND rate_value > 0 AND rate_value <= 1000000000)
    )
);

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_partner_org_status
  ON ludy_crm.affiliate_partner (org_id, status, created_at DESC, id DESC);

-- migration-lint: cross-module #12847 apply standard tenant RLS and agent_write_guard to ludy_crm.affiliate_partner
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.affiliate_partner');

REVOKE ALL ON ludy_crm.affiliate_partner FROM PUBLIC;
REVOKE DELETE ON ludy_crm.affiliate_partner FROM ludy_tenant;
GRANT SELECT, INSERT, UPDATE ON ludy_crm.affiliate_partner TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_crm.affiliate_partner_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'AFFILIATE_PARTNER_NO_DELETE' USING ERRCODE = '42501', DETAIL = 'affiliate partners are paused, never deleted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
      RETURN NEW;
    END IF;
    IF (NEW.org_id, NEW.id, NEW.party_id, NEW.code, NEW.code_norm, NEW.currency, NEW.created_by, NEW.created_at)
       IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.party_id, OLD.code, OLD.code_norm, OLD.currency, OLD.created_by, OLD.created_at) THEN
      RAISE EXCEPTION 'AFFILIATE_PARTNER_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'affiliate partner identity, party, code, and currency are immutable';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.affiliate_partner_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS affiliate_partner_guard ON ludy_crm.affiliate_partner;
CREATE TRIGGER affiliate_partner_guard
  BEFORE UPDATE OR DELETE ON ludy_crm.affiliate_partner
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.affiliate_partner_guard();

-- ============================================================================
-- 2. ludy_crm.affiliate_commission_ledger (append-only VND commission ledger)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.affiliate_commission_ledger (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  affiliate_partner_id uuid NOT NULL,
  statement_month text NOT NULL CHECK (statement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  entry_kind text NOT NULL CHECK (entry_kind IN ('accrual', 'clawback', 'clawback_reversal', 'carry_forward_out', 'carry_forward_in', 'settlement')),
  amount numeric(20,4) NOT NULL CHECK (amount <> 0),
  currency text NOT NULL DEFAULT 'VND' REFERENCES ludy_kernel.currency (code) CHECK (currency = 'VND'),
  order_net_base numeric(20,4) CHECK (order_net_base IS NULL OR order_net_base >= 0),
  rate_kind text CHECK (rate_kind IS NULL OR rate_kind IN ('percent', 'fixed_vnd')),
  rate_value numeric(20,4) CHECK (rate_value IS NULL OR rate_value > 0),
  sales_order_id uuid,
  order_return_claim_id uuid,
  source_ledger_id uuid,
  payout_ref text CHECK (payout_ref IS NULL OR pg_catalog.char_length(payout_ref) <= 120),
  finance_handoff_note text CHECK (finance_handoff_note IS NULL OR pg_catalog.char_length(finance_handoff_note) <= 500),
  note text CHECK (note IS NULL OR pg_catalog.char_length(note) <= 500),
  actor_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT affiliate_ledger_partner_fk
    FOREIGN KEY (org_id, affiliate_partner_id) REFERENCES ludy_crm.affiliate_partner (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT affiliate_ledger_order_fk
    FOREIGN KEY (org_id, sales_order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT affiliate_ledger_return_fk
    FOREIGN KEY (org_id, order_return_claim_id) REFERENCES ludy_crm.order_return_claim (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT affiliate_ledger_source_fk
    FOREIGN KEY (org_id, source_ledger_id) REFERENCES ludy_crm.affiliate_commission_ledger (org_id, id) ON DELETE CASCADE,
  CONSTRAINT affiliate_ledger_sign_ck
    CHECK (
      (entry_kind IN ('accrual', 'clawback_reversal', 'carry_forward_out') AND amount > 0)
      OR (entry_kind IN ('clawback', 'carry_forward_in', 'settlement') AND amount < 0)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_affiliate_ledger_order_accrual
  ON ludy_crm.affiliate_commission_ledger (org_id, sales_order_id)
  WHERE entry_kind = 'accrual' AND sales_order_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_ledger_return_claim
  ON ludy_crm.affiliate_commission_ledger (org_id, order_return_claim_id)
  WHERE order_return_claim_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_ledger_source
  ON ludy_crm.affiliate_commission_ledger (org_id, source_ledger_id)
  WHERE source_ledger_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_affiliate_ledger_cancel_clawback
  ON ludy_crm.affiliate_commission_ledger (org_id, sales_order_id)
  WHERE entry_kind = 'clawback' AND sales_order_id IS NOT NULL AND order_return_claim_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_affiliate_ledger_partner_month_settlement
  ON ludy_crm.affiliate_commission_ledger (org_id, affiliate_partner_id, statement_month)
  WHERE entry_kind = 'settlement';

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_ledger_partner_month
  ON ludy_crm.affiliate_commission_ledger (org_id, affiliate_partner_id, statement_month DESC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_ledger_month
  ON ludy_crm.affiliate_commission_ledger (org_id, statement_month DESC, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_crm_affiliate_ledger_order
  ON ludy_crm.affiliate_commission_ledger (org_id, sales_order_id)
  WHERE sales_order_id IS NOT NULL;

-- migration-lint: cross-module #12847 apply standard tenant RLS and agent_write_guard to append-only ludy_crm.affiliate_commission_ledger
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.affiliate_commission_ledger');

REVOKE ALL ON ludy_crm.affiliate_commission_ledger FROM PUBLIC;
REVOKE UPDATE, DELETE ON ludy_crm.affiliate_commission_ledger FROM ludy_tenant;
GRANT SELECT, INSERT ON ludy_crm.affiliate_commission_ledger TO ludy_tenant;

-- Append-only immutability guard: ledger rows are never updated; only org_purge (system/no actor) may delete.
CREATE OR REPLACE FUNCTION ludy_crm.affiliate_commission_ledger_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := NULLIF(pg_catalog.current_setting('ludy.actor_type', true), '');
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'AFFILIATE_LEDGER_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'affiliate_commission_ledger is append-only';
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF v_actor IS NULL OR v_actor = 'system' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'AFFILIATE_LEDGER_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'affiliate_commission_ledger rows cannot be deleted';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.affiliate_commission_ledger_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS affiliate_commission_ledger_guard ON ludy_crm.affiliate_commission_ledger;
CREATE TRIGGER affiliate_commission_ledger_guard
  BEFORE UPDATE OR DELETE ON ludy_crm.affiliate_commission_ledger
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.affiliate_commission_ledger_guard();

-- ============================================================================
-- 3. Add affiliate attribution columns to ludy_crm.sales_order & restate guard
-- ============================================================================
ALTER TABLE ludy_crm.sales_order
  ADD COLUMN IF NOT EXISTS affiliate_partner_id uuid,
  ADD COLUMN IF NOT EXISTS affiliate_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_affiliate_partner_fk'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_affiliate_partner_fk
      FOREIGN KEY (org_id, affiliate_partner_id) REFERENCES ludy_crm.affiliate_partner (org_id, id) ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_crm.sales_order'::regclass AND conname = 'sales_order_affiliate_pair_ck'
  ) THEN
    ALTER TABLE ludy_crm.sales_order
      ADD CONSTRAINT sales_order_affiliate_pair_ck CHECK (
        (affiliate_partner_id IS NULL AND affiliate_code IS NULL)
        OR (affiliate_partner_id IS NOT NULL AND affiliate_code IS NOT NULL AND affiliate_code ~ '^[A-Z0-9_-]{3,32}$')
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS sales_order_org_affiliate_idx
  ON ludy_crm.sales_order (org_id, affiliate_partner_id, created_at DESC)
  WHERE affiliate_partner_id IS NOT NULL;

GRANT UPDATE (affiliate_partner_id, affiliate_code) ON ludy_crm.sales_order TO ludy_tenant;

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
  v_aff_cols text[] := ARRAY['affiliate_partner_id', 'affiliate_code'];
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
    -- One-time human affiliate partner attribution on an unattributed active order (#12847, Wave I3).
    IF OLD.affiliate_partner_id IS NULL AND NEW.affiliate_partner_id IS NOT NULL THEN
      IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
        RAISE EXCEPTION 'ORDER_AFFILIATE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may attribute an order to an affiliate partner';
      END IF;
      IF (v_new - v_aff_cols) IS DISTINCT FROM (v_old - v_aff_cols)
         OR NEW.affiliate_code IS NULL
         OR NEW.affiliate_code !~ '^[A-Z0-9_-]{3,32}$' THEN
        RAISE EXCEPTION 'ORDER_AFFILIATE_INVALID' USING ERRCODE = '42501', DETAIL = 'attributing an order changes only affiliate_partner_id and affiliate_code';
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
-- 4. Optional affiliate_code on ludy_social.campaign_qr & restate resolver
-- ============================================================================
-- migration-lint: cross-module #12847 add optional affiliate_code to ludy_social.campaign_qr for /q/<code> -> ?ctv=<code> handoff
ALTER TABLE ludy_social.campaign_qr
  ADD COLUMN IF NOT EXISTS affiliate_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_social.campaign_qr'::regclass AND conname = 'campaign_qr_affiliate_code_ck'
  ) THEN
    -- migration-lint: cross-module #12847 validate optional campaign_qr.affiliate_code format
    ALTER TABLE ludy_social.campaign_qr
      ADD CONSTRAINT campaign_qr_affiliate_code_ck
      CHECK (affiliate_code IS NULL OR affiliate_code ~ '^[A-Z0-9_-]{3,32}$');
  END IF;
END $$;

-- migration-lint: cross-module #12847 restate ludy_social.campaign_qr_resolve verbatim from 20270608050000 adding optional affiliateCode in JSON payload
CREATE OR REPLACE FUNCTION ludy_social.campaign_qr_resolve(
  p_code text,
  p_count boolean DEFAULT true,
  p_crm_entitled boolean DEFAULT false
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_qr record;
  v_target_path text;
  v_fragment text := NULL;
  v_day date;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[A-Za-z0-9]{8,16}$' THEN
    RETURN NULL;
  END IF;

  SELECT q.*, t.slug AS org_slug INTO v_qr
  FROM ludy_social.campaign_qr q
  JOIN ludy_kernel.tenant t
    ON t.org_id = q.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE q.code = p_code
    AND q.status = 'active';

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_qr.target_kind = 'landing_page' THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_social.landing_page lp
      WHERE lp.org_id = v_qr.org_id
        AND lp.slug = v_qr.target_slug
        AND lp.status = 'published'
    ) THEN
      RETURN NULL;
    END IF;
    v_target_path := '/p/' || v_qr.target_slug;
  ELSIF v_qr.target_kind = 'bio_page' THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_social.bio_page bp
      WHERE bp.org_id = v_qr.org_id
        AND bp.slug = v_qr.target_slug
        AND bp.published
    ) THEN
      RETURN NULL;
    END IF;
    v_target_path := '/b/' || v_qr.target_slug;
  ELSIF v_qr.target_kind = 'booking_page' THEN
    IF NOT coalesce(p_crm_entitled, false)
       OR NOT ludy_kernel.org_app_on(v_qr.org_id, 'crm')
       OR v_qr.org_slug IS NULL
       OR v_qr.org_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$' THEN
      RETURN NULL;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM ludy_crm.event_type et
      WHERE et.org_id = v_qr.org_id
        AND et.slug = v_qr.target_slug
        AND et.active
    ) THEN
      RETURN NULL;
    END IF;
    v_target_path := '/-/b/' || v_qr.org_slug || '/' || v_qr.target_slug;
  ELSIF v_qr.target_kind = 'feedback' THEN
    IF EXISTS (
      SELECT 1 FROM ludy_social.landing_page lp
      WHERE lp.org_id = v_qr.org_id
        AND lp.slug = v_qr.target_slug
        AND lp.status = 'published'
    ) THEN
      v_target_path := '/p/' || v_qr.target_slug;
    ELSIF EXISTS (
      SELECT 1 FROM ludy_social.bio_page bp
      WHERE bp.org_id = v_qr.org_id
        AND bp.slug = v_qr.target_slug
        AND bp.published
        AND bp.inquiry_enabled
    ) THEN
      v_target_path := '/b/' || v_qr.target_slug;
      v_fragment := 'inquiry';
    ELSE
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  IF coalesce(p_count, false) THEN
    v_day := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
    INSERT INTO ludy_social.campaign_qr_scan_daily (org_id, campaign_qr_id, scan_date, scan_count)
    VALUES (v_qr.org_id, v_qr.id, v_day, 1)
    ON CONFLICT (org_id, campaign_qr_id, scan_date)
    DO UPDATE SET
      scan_count = ludy_social.campaign_qr_scan_daily.scan_count + 1,
      updated_at = pg_catalog.now();
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'code', v_qr.code,
    'targetKind', v_qr.target_kind,
    'targetPath', v_target_path,
    'utmCampaign', v_qr.utm_campaign,
    'placement', v_qr.placement,
    'fragment', v_fragment,
    'affiliateCode', v_qr.affiliate_code
  );
END $$;

-- migration-lint: cross-module #12847 restated ludy_social.campaign_qr_resolve EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.campaign_qr_resolve(text, boolean, boolean) FROM PUBLIC;
-- migration-lint: cross-module #12847 restated ludy_social.campaign_qr_resolve EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE ANY (ARRAY['ludy\_%', 'crove\_%']) AND rolname <> current_user LOOP
    -- migration-lint: cross-module #12847 restated ludy_social.campaign_qr_resolve EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.campaign_qr_resolve(text, boolean, boolean) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12847 restated ludy_social.campaign_qr_resolve EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.campaign_qr_resolve(text, boolean, boolean) TO ludy_app;

-- ============================================================================
-- 5. Restate ludy_social.landing_page_checkout(text, jsonb, text)
-- ============================================================================
-- migration-lint: cross-module #12847 restate ludy_social.landing_page_checkout verbatim from 20270608110000 adding non-enumerating affiliateCode / ctv attribution and anti-self-purchase guard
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
  v_affiliate_code text;
  v_affiliate_partner_id uuid := NULL;
  v_affiliate_code_applied text := NULL;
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
  v_affiliate_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'affiliateCode', COALESCE(p_payload ->> 'ctv', '')))), '');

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
  IF v_affiliate_code IS NOT NULL AND v_affiliate_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    v_affiliate_code := NULL;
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

  -- Resolve optional single-level active affiliate collaborator code (strictly non-enumerating, anti-self-purchase, #12847).
  IF v_affiliate_code IS NOT NULL THEN
    SELECT ap.id, ap.code_norm
    INTO v_affiliate_partner_id, v_affiliate_code_applied
    FROM ludy_crm.affiliate_partner ap
    JOIN ludy_kernel.party ap_p0
      ON ap_p0.org_id = ap.org_id AND ap_p0.id = ap.party_id
    JOIN ludy_kernel.party ap_p
      ON ap_p.org_id = ap_p0.org_id AND ap_p.id = COALESCE(ap_p0.duplicate_of, ap_p0.id)
    WHERE ap.org_id = v_page.org_id
      AND ap.code_norm = v_affiliate_code
      AND ap.status = 'active'
      AND ap.erased_at IS NULL
      AND ap_p.erased_at IS NULL
      AND ap_p.id <> v_party_id
      AND ap_p0.id <> v_party_id
      AND NOT (
        v_email <> ''
        AND (
          (ap_p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p.email)) = v_email)
          OR (ap_p0.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p0.email)) = v_email)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm = v_email
          )
        )
      )
      AND NOT (
        v_phone_k IS NOT NULL
        AND (
          (ap_p.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p.phone) = v_phone_k)
          OR (ap_p0.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p0.phone) = v_phone_k)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'phone'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND ludy_kernel.phone_key(cp.value_norm) = v_phone_k
          )
        )
      )
    LIMIT 1;
  END IF;

  -- Create ONLY a pending_confirmation sales_order (NEVER posts ledger, invoice, or stock).
  INSERT INTO ludy_crm.sales_order (
    org_id, id, quote_id, deal_id, party_id, issuer_entity_id,
    number, order_date, status, currency,
    buyer_name, buyer_tax_code, buyer_address, buyer_email,
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, gift_card_id, gift_card_code, gift_card_applied_amount, total,
    affiliate_partner_id, affiliate_code,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_gc_id, v_gc_code_applied, v_gc_applied, v_total,
    v_affiliate_partner_id, v_affiliate_code_applied,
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

-- migration-lint: cross-module #12847 restated ludy_social.landing_page_checkout EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
-- migration-lint: cross-module #12847 restated ludy_social.landing_page_checkout EXECUTE matrix
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12847 restated ludy_social.landing_page_checkout EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12847 restated ludy_social.landing_page_checkout EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_crm.customer_portal_link_view(text)
-- ============================================================================
-- migration-lint: cross-module #12847 restate ludy_crm.customer_portal_link_view verbatim from 20270608110000 adding read-only zero-PII/zero-UUID affiliate commission summary card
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
  v_affiliate jsonb := NULL;
  v_aff ludy_crm.affiliate_partner;
  v_aff_ids uuid[];
  v_aff_share_path text := NULL;
  v_aff_qr_path text := NULL;
  v_aff_month text;
  v_aff_cur_orders int := 0;
  v_aff_cur_accrued numeric(20,4) := 0;
  v_aff_cur_clawback numeric(20,4) := 0;
  v_aff_cur_net numeric(20,4) := 0;
  v_aff_cur_settled boolean := false;
  v_aff_life_net numeric(20,4) := 0;
  v_aff_life_settled numeric(20,4) := 0;
  v_aff_carry_deficit numeric(20,4) := 0;
  v_aff_month_carry numeric(20,4) := 0;
  v_aff_cur_carry numeric(20,4) := 0;
  v_aff_m_rec record;
  v_aff_months jsonb := '[]'::jsonb;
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

  -- Read-only zero-PII/zero-UUID CTV affiliate commission summary when the customer is a registered collaborator (#12847, Wave I3).
  -- Aggregate across all non-erased partner records in the merged party cluster so merged duplicate CTVs keep full history.
  SELECT pg_catalog.array_agg(ap.id ORDER BY (ap.status = 'active') DESC, ap.created_at ASC, ap.id ASC)
  INTO v_aff_ids
  FROM ludy_crm.affiliate_partner ap
  WHERE ap.org_id = v_link.org_id
    AND ap.party_id = ANY(v_party_ids)
    AND ap.erased_at IS NULL;

  IF v_aff_ids IS NOT NULL AND pg_catalog.array_length(v_aff_ids, 1) > 0 THEN
    SELECT ap.* INTO v_aff
    FROM ludy_crm.affiliate_partner ap
    WHERE ap.org_id = v_link.org_id
      AND ap.id = v_aff_ids[1];
  END IF;

  IF v_aff.id IS NOT NULL THEN
    v_aff_month := pg_catalog.to_char(v_today_vn, 'YYYY-MM');
    IF v_social_on THEN
      IF v_aff.default_landing_slug IS NOT NULL AND EXISTS (
        SELECT 1 FROM ludy_social.landing_page lp
        WHERE lp.org_id = v_link.org_id
          AND lp.slug = v_aff.default_landing_slug
          AND lp.status = 'published'
          AND lp.catalog_enabled
      ) THEN
        v_aff_share_path := '/p/' || v_aff.default_landing_slug || '?ctv=' || v_aff.code_norm;
      ELSE
        SELECT '/p/' || lp.slug || '?ctv=' || v_aff.code_norm INTO v_aff_share_path
        FROM ludy_social.landing_page lp
        WHERE lp.org_id = v_link.org_id
          AND lp.status = 'published'
          AND lp.catalog_enabled
        ORDER BY lp.updated_at DESC, lp.id DESC
        LIMIT 1;
      END IF;
      IF v_aff.campaign_qr_code IS NOT NULL AND EXISTS (
        SELECT 1 FROM ludy_social.campaign_qr q
        WHERE q.org_id = v_link.org_id
          AND q.code = v_aff.campaign_qr_code
          AND q.status = 'active'
      ) THEN
        v_aff_qr_path := '/q/' || v_aff.campaign_qr_code;
      END IF;
    END IF;

    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE l.statement_month = v_aff_month AND l.entry_kind = 'accrual'), 0)::int,
      COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.statement_month = v_aff_month AND l.entry_kind = 'accrual'), 0)::numeric(20,4),
      COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.statement_month = v_aff_month AND l.entry_kind IN ('clawback', 'clawback_reversal', 'carry_forward_in', 'carry_forward_out')), 0)::numeric(20,4),
      COALESCE(pg_catalog.bool_or(l.statement_month = v_aff_month AND l.entry_kind = 'settlement'), false),
      COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0)::numeric(20,4),
      COALESCE(pg_catalog.sum(-l.amount) FILTER (WHERE l.entry_kind = 'settlement'), 0)::numeric(20,4)
    INTO
      v_aff_cur_orders,
      v_aff_cur_accrued,
      v_aff_cur_clawback,
      v_aff_cur_settled,
      v_aff_life_net,
      v_aff_life_settled
    FROM ludy_crm.affiliate_commission_ledger l
    WHERE l.org_id = v_link.org_id
      AND l.affiliate_partner_id = ANY(v_aff_ids);

    -- Walk full partner history chronologically so EVERY unsettled month (including past unsettled months in recentMonths)
    -- carries forward prior unsettled deficits identically to modules/crm/src/affiliates.ts computeCarryForwardFromHistory.
    v_aff_carry_deficit := 0;
    v_aff_cur_carry := 0;
    v_aff_months := '[]'::jsonb;
    FOR v_aff_m_rec IN
      SELECT
        l.statement_month,
        pg_catalog.count(*) FILTER (WHERE l.entry_kind = 'accrual')::int AS order_count,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind = 'accrual'), 0)::numeric(20,4) AS accrued,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind IN ('clawback', 'clawback_reversal', 'carry_forward_in', 'carry_forward_out')), 0)::numeric(20,4) AS clawback,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0)::numeric(20,4) AS m_net,
        COALESCE(pg_catalog.bool_or(l.entry_kind = 'settlement'), false) AS m_settled,
        pg_catalog.max(l.created_at) FILTER (WHERE l.entry_kind = 'settlement') AS settled_at
      FROM ludy_crm.affiliate_commission_ledger l
      WHERE l.org_id = v_link.org_id
        AND l.affiliate_partner_id = ANY(v_aff_ids)
      GROUP BY l.statement_month
      ORDER BY l.statement_month ASC
    LOOP
      v_aff_month_carry := CASE WHEN v_aff_m_rec.m_settled THEN 0 ELSE v_aff_carry_deficit END;

      v_aff_months := v_aff_months || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'month', v_aff_m_rec.statement_month,
          'orderCount', v_aff_m_rec.order_count,
          'accrued', pg_catalog.trim_scale(v_aff_m_rec.accrued)::text,
          'clawback', pg_catalog.trim_scale(v_aff_m_rec.clawback + v_aff_month_carry)::text,
          'netPayable', pg_catalog.trim_scale(v_aff_m_rec.accrued + v_aff_m_rec.clawback + v_aff_month_carry)::text,
          'settled', v_aff_m_rec.m_settled,
          'settledAt', CASE WHEN v_aff_m_rec.settled_at IS NOT NULL THEN pg_catalog.to_char(v_aff_m_rec.settled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END
        )
      );

      IF NOT v_aff_m_rec.m_settled THEN
        IF v_aff_carry_deficit < 0 THEN
          IF v_aff_carry_deficit + v_aff_m_rec.m_net >= 0 THEN
            v_aff_carry_deficit := 0;
          ELSE
            v_aff_carry_deficit := v_aff_carry_deficit + v_aff_m_rec.m_net;
          END IF;
        ELSIF v_aff_m_rec.m_net < 0 THEN
          v_aff_carry_deficit := v_aff_m_rec.m_net;
        END IF;
      END IF;

      IF v_aff_m_rec.statement_month < v_aff_month THEN
        v_aff_cur_carry := v_aff_carry_deficit;
      END IF;
    END LOOP;

    IF v_aff_cur_settled THEN
      v_aff_cur_carry := 0;
    END IF;
    v_aff_cur_clawback := v_aff_cur_clawback + v_aff_cur_carry;
    v_aff_cur_net := v_aff_cur_accrued + v_aff_cur_clawback;

    SELECT COALESCE(
      pg_catalog.jsonb_agg(e.elem ORDER BY e.elem->>'month' DESC),
      '[]'::jsonb
    )
    INTO v_aff_months
    FROM (
      SELECT elem
      FROM pg_catalog.jsonb_array_elements(v_aff_months) AS elem
      ORDER BY elem->>'month' DESC
      LIMIT 6
    ) e;

    v_affiliate := pg_catalog.jsonb_build_object(
      'code', v_aff.code_norm,
      'status', v_aff.status,
      'rateKind', v_aff.rate_kind,
      'rateValue', pg_catalog.trim_scale(v_aff.rate_value)::text,
      'currency', v_aff.currency,
      'sharePath', v_aff_share_path,
      'qrPath', v_aff_qr_path,
      'currentMonth', v_aff_month,
      'currentMonthOrders', v_aff_cur_orders,
      'currentMonthAccrued', pg_catalog.trim_scale(v_aff_cur_accrued)::text,
      'currentMonthClawback', pg_catalog.trim_scale(v_aff_cur_clawback)::text,
      'currentMonthNet', pg_catalog.trim_scale(v_aff_cur_net)::text,
      'currentMonthSettled', v_aff_cur_settled,
      'lifetimeNetEarned', pg_catalog.trim_scale(v_aff_life_net)::text,
      'lifetimeSettled', pg_catalog.trim_scale(v_aff_life_settled)::text,
      'recentMonths', v_aff_months
    );
  END IF;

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
    'referral', v_referral,
    'affiliate', v_affiliate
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
-- 7. Restate ludy_kernel.org_purge(integer) verbatim adding affiliate tables
-- ============================================================================
-- migration-lint: cross-module #12847 org_purge restates the full cross-module table list from 20270609100000_ludy_finance_supplier_disbursement.sql verbatim, adding ludy_crm.affiliate_commission_ledger and ludy_crm.affiliate_partner in child-before-parent order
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
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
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
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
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
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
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
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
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

-- migration-lint: cross-module #12847 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12847 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12847 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12847 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
