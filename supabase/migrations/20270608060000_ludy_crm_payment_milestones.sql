-- SPDX-License-Identifier: AGPL-3.0-only
-- Split-Milestone & Deposit VietQR Payment Schedules on Quotes and Sales Orders (#12627, Wave H1):
--   1. ludy_crm.quote_payment_milestone: 2..4 payment tranches on a draft quote summing strictly to quote.total
--      via a DEFERRABLE INITIALLY DEFERRED constraint trigger, NUMERIC(20,4) amounts, deterministic LDYM codes.
--   2. ludy_crm.sales_order_payment_milestone: 2..4 payment tranches on a sales order with strictly human-only
--      paid/waived transitions, immutable terminal states, bank-feed proposal staging, and deferred sum guard.
--   3. Restate ludy_crm.sales_order_guard() to prevent cancelling an order when any milestone is paid or has
--      a staged payment proposal.
--   4. Register zero-PII engage.order_milestone_due wake event type in ludy_kernel.mcp_wake_event_type.
--   5. Restate ludy_crm.quote_link_view(text), ludy_crm.sales_order_link_view(text), and
--      ludy_crm.customer_portal_link_view(text) to expose zero-UUID/zero-PII milestone schedules and
--      per-milestone VietQR candidates for the next unpaid tranche while preserving all #12423 guards.
--   6. Restate ludy_kernel.org_purge(integer) verbatim from 20270608020000_ludy_crm_referral_rewards.sql
--      adding ludy_crm.sales_order_payment_milestone and ludy_crm.quote_payment_milestone ahead of their parents.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_crm.quote_payment_milestone
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.quote_payment_milestone (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  quote_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 4),
  label text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 1 AND 120),
  percent numeric(7,4) CHECK (percent IS NULL OR (percent > 0 AND percent <= 100)),
  amount numeric(20,4) NOT NULL CHECK (amount > 0),
  due_kind text NOT NULL DEFAULT 'on_acceptance' CHECK (due_kind IN ('on_acceptance', 'days_after_order', 'fixed_date')),
  due_days smallint CHECK (due_days IS NULL OR due_days BETWEEN 0 AND 365),
  due_date date,
  payment_code text CHECK (payment_code IS NULL OR payment_code ~ '^LDYM[A-Z0-9]{8}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, quote_id, position),
  FOREIGN KEY (org_id, quote_id) REFERENCES ludy_crm.quote (org_id, id) ON DELETE CASCADE,
  CHECK (
    (due_kind = 'on_acceptance' AND due_days IS NULL AND due_date IS NULL)
    OR (due_kind = 'days_after_order' AND due_days IS NOT NULL AND due_date IS NULL)
    OR (due_kind = 'fixed_date' AND due_days IS NULL AND due_date IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS quote_payment_milestone_payment_code_uidx
  ON ludy_crm.quote_payment_milestone (org_id, payment_code)
  WHERE payment_code IS NOT NULL;

-- migration-lint: cross-module #12627 apply standard tenant RLS and agent_write_guard to ludy_crm.quote_payment_milestone
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.quote_payment_milestone');

REVOKE ALL ON ludy_crm.quote_payment_milestone FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_crm.quote_payment_milestone TO ludy_tenant;

-- Row guard: draft-only mutations on quote payment milestones; VND-only payment codes; no-op updates allowed.
CREATE OR REPLACE FUNCTION ludy_crm.quote_payment_milestone_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_status text;
  v_currency text;
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' THEN NEW.updated_at := pg_catalog.now(); END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF (pg_catalog.to_jsonb(OLD) - 'updated_at') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - 'updated_at') THEN
      RETURN NEW;
    END IF;
    IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.quote_id IS DISTINCT FROM OLD.quote_id THEN
      RAISE EXCEPTION 'QUOTE_MILESTONE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'milestone tenant and parent quote cannot change';
    END IF;
  END IF;

  SELECT q.status, q.currency INTO v_status, v_currency
  FROM ludy_crm.quote q
  WHERE q.org_id = COALESCE(NEW.org_id, OLD.org_id)
    AND q.id = COALESCE(NEW.quote_id, OLD.quote_id);

  IF v_status IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'QUOTE_MILESTONE_NOT_FOUND' USING ERRCODE = '42501', DETAIL = 'parent quote not found';
  END IF;

  IF v_status <> 'draft' THEN
    RAISE EXCEPTION 'QUOTE_MILESTONE_FROZEN' USING ERRCODE = '42501', DETAIL = 'payment milestones can only change while the quote is a draft';
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    IF NEW.payment_code IS NOT NULL AND v_currency <> 'VND' THEN
      RAISE EXCEPTION 'QUOTE_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'milestone VietQR payment codes are VND-only';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' THEN NEW.updated_at := pg_catalog.now(); END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_payment_milestone_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS quote_payment_milestone_guard_trg ON ludy_crm.quote_payment_milestone;
CREATE TRIGGER quote_payment_milestone_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_crm.quote_payment_milestone
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.quote_payment_milestone_guard();

-- Deferred constraint trigger: when a quote has any milestones, enforce 2..4 contiguous tranches summing strictly to quote.total.
-- SECURITY DEFINER so deferred execution at COMMIT succeeds after public SECURITY DEFINER RPCs (quote_link_accept) return to ludy_app.
CREATE OR REPLACE FUNCTION ludy_crm.quote_payment_milestone_sum_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org_id uuid;
  v_quote_id uuid;
  v_total numeric(20,4);
  v_cnt integer;
  v_min integer;
  v_max integer;
  v_sum numeric(20,4);
BEGIN
  IF TG_TABLE_NAME = 'quote' THEN
    v_org_id := NEW.org_id;
    v_quote_id := NEW.id;
  ELSE
    v_org_id := COALESCE(NEW.org_id, OLD.org_id);
    v_quote_id := COALESCE(NEW.quote_id, OLD.quote_id);
  END IF;

  SELECT q.total INTO v_total
  FROM ludy_crm.quote q
  WHERE q.org_id = v_org_id AND q.id = v_quote_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.min(m.position)::integer,
    pg_catalog.max(m.position)::integer,
    COALESCE(pg_catalog.sum(m.amount), 0)
  INTO v_cnt, v_min, v_max, v_sum
  FROM ludy_crm.quote_payment_milestone m
  WHERE m.org_id = v_org_id AND m.quote_id = v_quote_id;

  IF v_cnt = 0 THEN
    RETURN NULL;
  END IF;

  IF v_cnt < 2 OR v_cnt > 4 THEN
    RAISE EXCEPTION 'MILESTONE_COUNT_INVALID' USING ERRCODE = '23514', DETAIL = 'a quote payment schedule must have between 2 and 4 milestones';
  END IF;

  IF v_min <> 1 OR v_max <> v_cnt THEN
    RAISE EXCEPTION 'MILESTONE_POSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'quote payment milestones must be numbered consecutively from 1';
  END IF;

  IF v_sum <> v_total THEN
    RAISE EXCEPTION 'MILESTONE_SUM_MISMATCH' USING ERRCODE = '23514', DETAIL = 'quote payment milestone amounts must sum strictly to the quote total';
  END IF;

  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.quote_payment_milestone_sum_check() FROM PUBLIC;

DROP TRIGGER IF EXISTS quote_payment_milestone_sum_trg ON ludy_crm.quote_payment_milestone;
CREATE CONSTRAINT TRIGGER quote_payment_milestone_sum_trg
  AFTER INSERT OR UPDATE OR DELETE ON ludy_crm.quote_payment_milestone
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.quote_payment_milestone_sum_check();

DROP TRIGGER IF EXISTS quote_total_milestone_sum_trg ON ludy_crm.quote;
CREATE CONSTRAINT TRIGGER quote_total_milestone_sum_trg
  AFTER UPDATE OF total ON ludy_crm.quote
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.quote_payment_milestone_sum_check();

-- ============================================================================
-- 2. ludy_crm.sales_order_payment_milestone
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_crm.sales_order_payment_milestone (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  order_id uuid NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 4),
  label text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 1 AND 120),
  percent numeric(7,4) CHECK (percent IS NULL OR (percent > 0 AND percent <= 100)),
  amount numeric(20,4) NOT NULL CHECK (amount > 0),
  due_date date,
  payment_code text CHECK (payment_code IS NULL OR payment_code ~ '^LDYM[A-Z0-9]{8}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'waived')),
  proposed_source text CHECK (proposed_source IS NULL OR proposed_source IN ('bank_feed', 'payment_collection')),
  proposed_ref_id text CHECK (proposed_ref_id IS NULL OR pg_catalog.length(pg_catalog.btrim(proposed_ref_id)) BETWEEN 1 AND 160),
  proposed_amount numeric(20,4) CHECK (proposed_amount IS NULL OR proposed_amount > 0),
  proposed_at timestamptz,
  dismissed_source text CHECK (dismissed_source IS NULL OR dismissed_source IN ('bank_feed', 'payment_collection')),
  dismissed_ref_id text CHECK (dismissed_ref_id IS NULL OR pg_catalog.length(pg_catalog.btrim(dismissed_ref_id)) BETWEEN 1 AND 160),
  paid_at timestamptz,
  paid_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  paid_note text CHECK (paid_note IS NULL OR pg_catalog.length(paid_note) <= 500),
  waived_at timestamptz,
  waived_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  waived_note text CHECK (waived_note IS NULL OR pg_catalog.length(waived_note) <= 500),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_id, position),
  FOREIGN KEY (org_id, order_id) REFERENCES ludy_crm.sales_order (org_id, id) ON DELETE CASCADE,
  CHECK (
    (proposed_source IS NULL AND proposed_ref_id IS NULL AND proposed_amount IS NULL AND proposed_at IS NULL)
    OR (proposed_source IS NOT NULL AND proposed_ref_id IS NOT NULL AND proposed_amount IS NOT NULL AND proposed_at IS NOT NULL)
  ),
  CHECK (
    (dismissed_source IS NULL AND dismissed_ref_id IS NULL)
    OR (dismissed_source IS NOT NULL AND dismissed_ref_id IS NOT NULL)
  ),
  CHECK (
    (status = 'pending' AND paid_at IS NULL AND paid_by IS NULL AND paid_note IS NULL AND waived_at IS NULL AND waived_by IS NULL AND waived_note IS NULL)
    OR (status = 'paid' AND paid_at IS NOT NULL AND waived_at IS NULL AND waived_by IS NULL AND waived_note IS NULL)
    OR (status = 'waived' AND waived_at IS NOT NULL AND paid_at IS NULL AND paid_by IS NULL AND paid_note IS NULL AND proposed_ref_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS sales_order_payment_milestone_payment_code_uidx
  ON ludy_crm.sales_order_payment_milestone (org_id, payment_code)
  WHERE payment_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS sales_order_payment_milestone_due_idx
  ON ludy_crm.sales_order_payment_milestone (org_id, due_date, order_id)
  WHERE status = 'pending' AND due_date IS NOT NULL;

-- migration-lint: cross-module #12627 apply standard tenant RLS and agent_write_guard to ludy_crm.sales_order_payment_milestone
SELECT ludy_kernel.apply_tenant_rls('ludy_crm.sales_order_payment_milestone');

REVOKE ALL ON ludy_crm.sales_order_payment_milestone FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_crm.sales_order_payment_milestone TO ludy_tenant;

-- Row guard: strictly human-only paid/waived transitions, immutable terminal states, and deterministic proposal staging.
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_payment_milestone_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_order_status text;
  v_order_currency text;
  v_order_payment_status text;
  v_propose_cols text[] := ARRAY['proposed_source', 'proposed_ref_id', 'proposed_amount', 'proposed_at', 'dismissed_source', 'dismissed_ref_id'];
  v_paid_cols text[] := ARRAY['status', 'paid_at', 'paid_by', 'paid_note'];
  v_waived_cols text[] := ARRAY['status', 'waived_at', 'waived_by', 'waived_note'];
  v_edit_cols text[] := ARRAY['position', 'label', 'percent', 'amount', 'due_date', 'payment_code'];
BEGIN
  IF v_actor IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' THEN NEW.updated_at := pg_catalog.now(); END IF;
    RETURN NEW;
  END IF;

  -- Allow RLS WITH CHECK to reject cross-org INSERT/UPDATE attempts before domain guards run.
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  -- Hard database-level invariant (#12627): NO actor (not even system, agent, or MCP) can create a
  -- milestone already paid/waived or mark a milestone paid/waived except a real human user session.
  IF TG_OP = 'INSERT' AND NEW.status <> 'pending' THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'a sales order milestone must start pending';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status IN ('paid', 'waived') AND OLD.status IS DISTINCT FROM NEW.status THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'only a human user may mark a sales order milestone paid or waived';
    END IF;
    SELECT o.status INTO v_order_status
    FROM ludy_crm.sales_order o
    WHERE o.org_id = OLD.org_id AND o.id = OLD.order_id;
    IF OLD.status <> 'pending' OR v_order_status IS DISTINCT FROM 'confirmed' THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'milestone settlement requires a pending milestone on a confirmed sales order';
    END IF;
    IF NEW.status = 'paid' AND (NEW.paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id() OR NEW.paid_at IS NULL) THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'marking a milestone paid requires the confirming user and timestamp';
    END IF;
    IF NEW.status = 'waived' AND (NEW.waived_by IS DISTINCT FROM ludy_kernel.ctx_user_id() OR NEW.waived_at IS NULL OR OLD.proposed_ref_id IS NOT NULL) THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'waiving a milestone requires the confirming user, timestamp, and no active payment proposal';
    END IF;
  END IF;

  IF v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'pending'
         OR NEW.proposed_source IS NOT NULL OR NEW.proposed_ref_id IS NOT NULL OR NEW.proposed_amount IS NOT NULL OR NEW.proposed_at IS NOT NULL
         OR NEW.dismissed_source IS NOT NULL OR NEW.dismissed_ref_id IS NOT NULL
         OR NEW.paid_at IS NOT NULL OR NEW.paid_by IS NOT NULL OR NEW.paid_note IS NOT NULL
         OR NEW.waived_at IS NOT NULL OR NEW.waived_by IS NOT NULL OR NEW.waived_note IS NOT NULL THEN
        RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'a new sales order milestone starts pending with no proposal or settlement facts';
      END IF;
      SELECT o.status, o.currency, o.payment_status INTO v_order_status, v_order_currency, v_order_payment_status
      FROM ludy_crm.sales_order o
      WHERE o.org_id = NEW.org_id AND o.id = NEW.order_id;
      IF v_order_status IS NULL OR v_order_status NOT IN ('pending_confirmation', 'confirmed') OR v_order_payment_status <> 'unpaid' THEN
        RAISE EXCEPTION 'ORDER_MILESTONE_LOCKED' USING ERRCODE = '42501', DETAIL = 'milestones can only be set on an active unpaid sales order';
      END IF;
      IF NEW.payment_code IS NOT NULL AND v_order_currency <> 'VND' THEN
        RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'milestone VietQR payment codes are VND-only';
      END IF;
      RETURN NEW;
    END IF;
    -- System actor may only stage bank-feed/collection proposals on pending VND milestones (never mutate terminal rows).
    v_old := pg_catalog.to_jsonb(OLD) - 'updated_at';
    v_new := pg_catalog.to_jsonb(NEW) - 'updated_at';
    IF v_old IS NOT DISTINCT FROM v_new THEN
      RETURN NEW;
    END IF;
    SELECT o.status, o.currency, o.payment_status INTO v_order_status, v_order_currency, v_order_payment_status
    FROM ludy_crm.sales_order o
    WHERE o.org_id = OLD.org_id AND o.id = OLD.order_id;
    IF OLD.status <> 'pending' OR NEW.status <> 'pending'
       OR v_order_status IS NULL OR v_order_status NOT IN ('pending_confirmation', 'confirmed')
       OR v_order_currency <> 'VND' OR v_order_payment_status <> 'unpaid'
       OR OLD.payment_code IS NULL
       OR (v_new - v_propose_cols) IS DISTINCT FROM (v_old - v_propose_cols)
       OR OLD.proposed_ref_id IS NOT NULL
       OR NEW.proposed_ref_id IS NULL
       OR NEW.proposed_amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_FROZEN' USING ERRCODE = '42501', DETAIL = 'system context may only stage an exact-amount payment match proposal on a pending VND milestone';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot create sales order payment milestones';
    END IF;
    IF NEW.status <> 'pending'
       OR NEW.proposed_source IS NOT NULL OR NEW.proposed_ref_id IS NOT NULL OR NEW.proposed_amount IS NOT NULL OR NEW.proposed_at IS NOT NULL
       OR NEW.dismissed_source IS NOT NULL OR NEW.dismissed_ref_id IS NOT NULL
       OR NEW.paid_at IS NOT NULL OR NEW.paid_by IS NOT NULL OR NEW.paid_note IS NOT NULL
       OR NEW.waived_at IS NOT NULL OR NEW.waived_by IS NOT NULL OR NEW.waived_note IS NOT NULL THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'a new sales order milestone starts pending with no proposal or settlement facts';
    END IF;
    SELECT o.status, o.currency, o.payment_status INTO v_order_status, v_order_currency, v_order_payment_status
    FROM ludy_crm.sales_order o
    WHERE o.org_id = NEW.org_id AND o.id = NEW.order_id;
    IF v_order_status IS NULL OR v_order_status NOT IN ('pending_confirmation', 'confirmed') OR v_order_payment_status <> 'unpaid' THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_LOCKED' USING ERRCODE = '42501', DETAIL = 'milestones can only be set on an active unpaid sales order';
    END IF;
    IF NEW.payment_code IS NOT NULL AND v_order_currency <> 'VND' THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'milestone VietQR payment codes are VND-only';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot delete sales order payment milestones';
    END IF;
    IF OLD.status <> 'pending' OR OLD.proposed_ref_id IS NOT NULL THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_LOCKED' USING ERRCODE = '42501', DETAIL = 'a paid, waived, or payment-proposed milestone cannot be deleted';
    END IF;
    SELECT o.status, o.payment_status INTO v_order_status, v_order_payment_status
    FROM ludy_crm.sales_order o
    WHERE o.org_id = OLD.org_id AND o.id = OLD.order_id;
    IF v_order_status IS NOT NULL AND (v_order_status NOT IN ('pending_confirmation', 'confirmed') OR v_order_payment_status <> 'unpaid') THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_LOCKED' USING ERRCODE = '42501', DETAIL = 'milestones cannot be deleted once the order is paid or cancelled';
    END IF;
    RETURN OLD;
  END IF;

  v_old := pg_catalog.to_jsonb(OLD) - 'updated_at';
  v_new := pg_catalog.to_jsonb(NEW) - 'updated_at';
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_HUMAN_ONLY' USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot modify sales order payment milestones';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'milestone tenant and parent order cannot change';
  END IF;

  IF OLD.status IN ('paid', 'waived') THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_FROZEN' USING ERRCODE = '42501', DETAIL = 'a paid or waived milestone is immutable';
  END IF;

  SELECT o.status, o.currency, o.payment_status INTO v_order_status, v_order_currency, v_order_payment_status
  FROM ludy_crm.sales_order o
  WHERE o.org_id = OLD.org_id AND o.id = OLD.order_id;

  IF v_order_status IS NULL OR v_order_status NOT IN ('pending_confirmation', 'confirmed') THEN
    RAISE EXCEPTION 'ORDER_MILESTONE_LOCKED' USING ERRCODE = '42501', DETAIL = 'milestones cannot change on a cancelled order';
  END IF;

  -- Transition 1: human confirms milestone paid.
  IF OLD.status = 'pending' AND NEW.status = 'paid' THEN
    IF (v_new - v_paid_cols) IS DISTINCT FROM (v_old - v_paid_cols) THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'marking a milestone paid changes only the paid columns';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- Transition 2: human waives milestone.
  IF OLD.status = 'pending' AND NEW.status = 'waived' THEN
    IF (v_new - v_waived_cols) IS DISTINCT FROM (v_old - v_waived_cols) THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'waiving a milestone changes only the waived columns';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- Transition 3: staging a bank-feed / payment-collection match proposal on a pending VND milestone.
  IF OLD.status = 'pending' AND NEW.status = 'pending' AND OLD.proposed_ref_id IS NULL AND NEW.proposed_ref_id IS NOT NULL THEN
    IF (v_new - v_propose_cols) IS DISTINCT FROM (v_old - v_propose_cols)
       OR v_order_currency <> 'VND' OR OLD.payment_code IS NULL
       OR NEW.proposed_amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'a milestone payment match proposal requires a VND milestone with a transfer code and exact amount match';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- Transition 4: dismissing a staged match proposal.
  IF OLD.status = 'pending' AND NEW.status = 'pending' AND OLD.proposed_ref_id IS NOT NULL AND NEW.proposed_ref_id IS NULL THEN
    IF (v_new - v_propose_cols) IS DISTINCT FROM (v_old - v_propose_cols)
       OR NEW.dismissed_source IS DISTINCT FROM OLD.proposed_source
       OR NEW.dismissed_ref_id IS DISTINCT FROM OLD.proposed_ref_id THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'dismissing a milestone proposal clears proposal fields and records the dismissed reference';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- Transition 5: editing schedule fields on an unproposed pending milestone of an unpaid order.
  IF OLD.status = 'pending' AND NEW.status = 'pending' AND OLD.proposed_ref_id IS NULL
     AND v_order_payment_status = 'unpaid'
     AND (v_new - v_edit_cols) IS NOT DISTINCT FROM (v_old - v_edit_cols) THEN
    IF NEW.payment_code IS NOT NULL AND v_order_currency <> 'VND' THEN
      RAISE EXCEPTION 'ORDER_MILESTONE_INVALID' USING ERRCODE = '42501', DETAIL = 'milestone VietQR payment codes are VND-only';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'ORDER_MILESTONE_FROZEN' USING ERRCODE = '42501', DETAIL = 'unsupported sales order milestone modification';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_payment_milestone_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS sales_order_payment_milestone_guard_trg ON ludy_crm.sales_order_payment_milestone;
CREATE TRIGGER sales_order_payment_milestone_guard_trg
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_crm.sales_order_payment_milestone
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.sales_order_payment_milestone_guard();

-- Deferred constraint trigger: when a sales order has any milestones, enforce 2..4 contiguous tranches summing strictly to sales_order.total.
-- SECURITY DEFINER so deferred execution at COMMIT never depends on caller table privileges.
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_payment_milestone_sum_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org_id uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_order_id uuid := COALESCE(NEW.order_id, OLD.order_id);
  v_total numeric(20,4);
  v_cnt integer;
  v_min integer;
  v_max integer;
  v_sum numeric(20,4);
BEGIN
  SELECT o.total INTO v_total
  FROM ludy_crm.sales_order o
  WHERE o.org_id = v_org_id AND o.id = v_order_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.min(m.position)::integer,
    pg_catalog.max(m.position)::integer,
    COALESCE(pg_catalog.sum(m.amount), 0)
  INTO v_cnt, v_min, v_max, v_sum
  FROM ludy_crm.sales_order_payment_milestone m
  WHERE m.org_id = v_org_id AND m.order_id = v_order_id;

  IF v_cnt = 0 THEN
    RETURN NULL;
  END IF;

  IF v_cnt < 2 OR v_cnt > 4 THEN
    RAISE EXCEPTION 'MILESTONE_COUNT_INVALID' USING ERRCODE = '23514', DETAIL = 'a sales order payment schedule must have between 2 and 4 milestones';
  END IF;

  IF v_min <> 1 OR v_max <> v_cnt THEN
    RAISE EXCEPTION 'MILESTONE_POSITION_INVALID' USING ERRCODE = '23514', DETAIL = 'sales order payment milestones must be numbered consecutively from 1';
  END IF;

  IF v_sum <> v_total THEN
    RAISE EXCEPTION 'MILESTONE_SUM_MISMATCH' USING ERRCODE = '23514', DETAIL = 'sales order payment milestone amounts must sum strictly to the order total';
  END IF;

  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_crm.sales_order_payment_milestone_sum_check() FROM PUBLIC;

DROP TRIGGER IF EXISTS sales_order_payment_milestone_sum_trg ON ludy_crm.sales_order_payment_milestone;
CREATE CONSTRAINT TRIGGER sales_order_payment_milestone_sum_trg
  AFTER INSERT OR UPDATE OR DELETE ON ludy_crm.sales_order_payment_milestone
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.sales_order_payment_milestone_sum_check();

-- ============================================================================
-- 3. Restate ludy_crm.sales_order_guard() verbatim from 20270607190000_ludy_social_landing_catalog_checkout.sql
--    blocking order cancellation whenever any payment milestone is paid or has a staged proposal.
-- ============================================================================
-- migration-lint: cross-module #12627 restate ludy_crm.sales_order_guard to also block cancellation when a payment milestone is paid or proposed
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
REVOKE ALL ON FUNCTION ludy_crm.sales_order_guard() FROM PUBLIC;

-- ============================================================================
-- 4. Register zero-PII engage.order_milestone_due wake event type
-- ============================================================================
-- migration-lint: cross-module #12627 register engage.order_milestone_due in ludy_kernel.mcp_wake_event_type
INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr)
VALUES (
  'engage.order_milestone_due',
  'ludy.engage.write',
  '{"order_id":"id","milestone_id":"id","due_on":"date","amount":"amount","currency":["vnd","usd","eur","gbp","jpy","krw","cny","thb","sgd","myr","idr","php","aud","twd","other"],"urgency":["due_soon","overdue"]}'::jsonb,
  'ADR-0051 decision 13'
)
ON CONFLICT (type) DO NOTHING;

-- ============================================================================
-- 5. Restate ludy_crm.quote_link_view(text) to expose zero-UUID/zero-PII milestone schedule
--    and per-milestone VietQR candidates for the next unpaid tranche while preserving #12303/#12423 guards.
-- ============================================================================
-- migration-lint: cross-module #12627 restate audited ludy_crm.quote_link_view from 20270607100000 to expose split payment milestones and per-milestone VietQR for the next unpaid tranche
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

  IF v_quote.status IN ('sent', 'accepted') AND v_finance_on AND NOT v_has_milestones THEN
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
      ELSIF v_can_pay_tranche
        AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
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

  v_show_bank_note := CASE
    WHEN v_has_milestones THEN (v_next_unpaid_pos IS NOT NULL AND NOT v_has_proposed_milestone AND v_can_pay_tranche)
    ELSE (v_effective_payment_status = 'unpaid' AND NOT v_order_settled AND NOT v_has_partial_collection)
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
-- 5b. Restate ludy_crm.quote_link_accept(text, smallint[], text, text, text)
--     verbatim from 20270607100000_ludy_crm_promo_codes.sql adding proportional
--     rescaling of ludy_crm.quote_payment_milestone when optional line selection
--     changes quote.total so the deferred sum constraint passes and quote_link_view
--     serves the updated deposit amount immediately.
-- ============================================================================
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
  v_ms_cnt integer := 0;
  v_ms_old_sum numeric(20, 4) := 0;
  v_ms_all_pct boolean := false;
  v_ms_pct_sum numeric(20, 4) := 0;
  v_ms_use_pct boolean := false;
  v_ms_running numeric(20, 4) := 0;
  v_ms_idx integer := 0;
  v_ms_valid boolean := false;
  v_ms_amt numeric(20, 4);
  v_ms_ids uuid[];
  v_ms_amounts numeric(20, 4)[];
  v_ms_row record;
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

  -- Proportionally rescale any quote payment milestones when optional line selection changes quote.total (#12627).
  IF v_total IS DISTINCT FROM v_quote.total THEN
    SELECT
      pg_catalog.count(*)::int,
      COALESCE(pg_catalog.sum(m.amount), 0),
      COALESCE(pg_catalog.bool_and(m.percent IS NOT NULL), false),
      COALESCE(pg_catalog.sum(m.percent), 0)
    INTO v_ms_cnt, v_ms_old_sum, v_ms_all_pct, v_ms_pct_sum
    FROM ludy_crm.quote_payment_milestone m
    WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id;

    IF v_ms_cnt > 0 THEN
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_quote.currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_quote.currency = 'VND' THEN 0 ELSE 2 END;
      END IF;

      v_ms_use_pct := v_ms_all_pct AND v_ms_pct_sum = 100;
      v_ms_running := 0;
      v_ms_idx := 0;
      v_ms_valid := (v_ms_cnt BETWEEN 2 AND 4) AND v_ms_old_sum > 0;
      v_ms_ids := ARRAY[]::uuid[];
      v_ms_amounts := ARRAY[]::numeric(20, 4)[];

      IF v_ms_valid THEN
        FOR v_ms_row IN
          SELECT m.id, m.amount, m.percent
          FROM ludy_crm.quote_payment_milestone m
          WHERE m.org_id = v_quote.org_id AND m.quote_id = v_quote.id
          ORDER BY m.position ASC
        LOOP
          v_ms_idx := v_ms_idx + 1;
          IF v_ms_idx < v_ms_cnt THEN
            IF v_ms_use_pct THEN
              v_ms_amt := pg_catalog.round((v_total * v_ms_row.percent) / 100, v_minor_units);
            ELSE
              v_ms_amt := pg_catalog.round((v_total * v_ms_row.amount) / v_ms_old_sum, v_minor_units);
            END IF;
            IF v_ms_amt <= 0 THEN
              v_ms_valid := false;
              EXIT;
            END IF;
            v_ms_running := v_ms_running + v_ms_amt;
          ELSE
            v_ms_amt := pg_catalog.round(v_total - v_ms_running, v_minor_units);
            IF v_ms_amt <= 0 THEN
              v_ms_valid := false;
              EXIT;
            END IF;
          END IF;
          v_ms_ids := pg_catalog.array_append(v_ms_ids, v_ms_row.id);
          v_ms_amounts := pg_catalog.array_append(v_ms_amounts, v_ms_amt);
        END LOOP;
      END IF;

      IF v_ms_valid THEN
        FOR v_ms_idx IN 1..v_ms_cnt LOOP
          UPDATE ludy_crm.quote_payment_milestone
          SET amount = v_ms_amounts[v_ms_idx],
              updated_at = v_now
          WHERE org_id = v_quote.org_id AND id = v_ms_ids[v_ms_idx];
        END LOOP;
      ELSE
        DELETE FROM ludy_crm.quote_payment_milestone
        WHERE org_id = v_quote.org_id AND quote_id = v_quote.id;
      END IF;
    END IF;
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
-- 6. Restate ludy_crm.sales_order_link_view(text) from 20270607190000_ludy_social_landing_catalog_checkout.sql
--    adding zero-UUID/zero-PII milestone progress and per-milestone VietQR for the next unpaid tranche.
-- ============================================================================
-- migration-lint: cross-module #12627 restate ludy_crm.sales_order_link_view to expose split payment milestones and per-milestone VietQR for the next unpaid tranche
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

  IF v_order.status IN ('pending_confirmation', 'confirmed') AND v_finance_on AND NOT v_has_milestones THEN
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
        AND v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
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

  v_show_bank_note := (
    v_order.status IN ('pending_confirmation', 'confirmed')
    AND v_order.total > 0
    AND v_effective_payment_status = 'unpaid'
    AND NOT v_has_partial_collection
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
-- 7. Restate ludy_crm.customer_portal_link_view(text) from 20270608020000_ludy_crm_referral_rewards.sql
--    preserving #12423/#12507 logic and adding per-order milestones, milestoneSummary, and next-tranche VietQR.
-- ============================================================================
-- migration-lint: cross-module #12627 audited ludy_crm.customer_portal_link_view resolves Finance bank/collection state when org_app_on('finance'), public landing/bio share slug when org_app_on('social'), and per-order milestone schedules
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

-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) verbatim from 20270608050000_ludy_social_campaign_qr_studio.sql
--    adding ludy_crm.sales_order_payment_milestone ahead of ludy_crm.sales_order and
--    ludy_crm.quote_payment_milestone ahead of ludy_crm.quote.
-- ============================================================================
-- migration-lint: cross-module #12627 org_purge restates the full cross-module table list from 20270608050000_ludy_social_campaign_qr_studio.sql adding ludy_crm.sales_order_payment_milestone and ludy_crm.quote_payment_milestone ahead of their parent tables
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
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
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

-- migration-lint: cross-module #12627 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #12627 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12627 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12627 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
