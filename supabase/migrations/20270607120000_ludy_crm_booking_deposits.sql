-- SPDX-License-Identifier: AGPL-3.0-only
-- Booking Deposits and VietQR Pre-Payment Hold on Public Booking Pages (Issue #12388, Wave F2):
--   1. Extends `ludy_crm.event_type` with opt-in VND deposit settings (`deposit_required` defaults false
--      so existing event types remain zero-setup; `deposit_amount` integer VND NUMERIC(20,4),
--      `deposit_currency`, `deposit_hold_minutes` default 30, bounded 10..1440).
--   2. Extends `ludy_crm.booking` with `awaiting_deposit` and `deposit_expired` statuses, deposit
--      tracking columns (`LDYDL[A-Z0-9]{8}` transfer code, hold expiry, match proposal, human-only paid
--      confirmation, single deposit reminder metadata), partial indexes, and `ludy_crm.booking_deposit_guard()`
--      enforcing human-only paid confirmation (`ctx_actor_type() = 'user'`), immutable transfer codes,
--      and safe proposal/expiry transitions at the database level.
--   3. Updates `ludy_crm.booking_page`, `ludy_crm.booking_status`, and `ludy_crm.booking_manage_view`
--      (preserving exact signatures, `booking_event_type`/`booking_manage_find` delegations, and
--      `ludy_app`-only execute grants) to expose deposit configuration, count `awaiting_deposit` holds
--      toward daily limits, and return sanitized Finance-gated VietQR candidates / `provider = 'tingee'`
--      payment collection / `bankNote` ONLY while `status = 'awaiting_deposit' AND deposit_status = 'pending'`
--      with no partial collection and an unexpired hold (withholding BOTH VietQR and `bankNote` otherwise).
--   4. Adds worker-only `ludy_crm.booking_deposit_hold_orgs(timestamptz, uuid, integer)` (`ludy_worker`
--      only) and creates pg-boss queue `crm-booking-deposit-expire`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Opt-in VND deposit columns on ludy_crm.event_type
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.event_type
  ADD COLUMN IF NOT EXISTS deposit_required boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS deposit_amount numeric(20,4),
  ADD COLUMN IF NOT EXISTS deposit_currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS deposit_hold_minutes integer NOT NULL DEFAULT 30;

ALTER TABLE ludy_crm.event_type DROP CONSTRAINT IF EXISTS event_type_deposit_currency_check;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_deposit_currency_check
  CHECK (deposit_currency ~ '^[A-Z]{3}$');

ALTER TABLE ludy_crm.event_type DROP CONSTRAINT IF EXISTS event_type_deposit_hold_minutes_check;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_deposit_hold_minutes_check
  CHECK (deposit_hold_minutes BETWEEN 10 AND 1440);

ALTER TABLE ludy_crm.event_type DROP CONSTRAINT IF EXISTS event_type_deposit_config_check;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_deposit_config_check
  CHECK (
    (NOT deposit_required AND deposit_amount IS NULL)
    OR (
      deposit_required
      AND deposit_amount IS NOT NULL
      AND deposit_amount > 0
      AND deposit_amount = pg_catalog.trunc(deposit_amount)
      AND deposit_currency = 'VND'
    )
  );

GRANT UPDATE (
  deposit_required,
  deposit_amount,
  deposit_currency,
  deposit_hold_minutes
) ON ludy_crm.event_type TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Deposit hold, proposal, human-confirmed paid, and reminder columns on ludy_crm.booking
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_crm.booking
  ADD COLUMN IF NOT EXISTS deposit_amount numeric(20,4),
  ADD COLUMN IF NOT EXISTS deposit_currency text,
  ADD COLUMN IF NOT EXISTS deposit_status text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS deposit_payment_code text,
  ADD COLUMN IF NOT EXISTS deposit_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_expired_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_proposed_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_proposed_source text,
  ADD COLUMN IF NOT EXISTS deposit_proposed_ref_id uuid,
  ADD COLUMN IF NOT EXISTS deposit_proposed_amount numeric(20,4),
  ADD COLUMN IF NOT EXISTS deposit_dismissed_source text,
  ADD COLUMN IF NOT EXISTS deposit_dismissed_ref_id uuid,
  ADD COLUMN IF NOT EXISTS deposit_dismissed_paired_ref_id uuid,
  ADD COLUMN IF NOT EXISTS deposit_paid_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_paid_by uuid REFERENCES ludy_kernel.user_account(id),
  ADD COLUMN IF NOT EXISTS deposit_paid_source text,
  ADD COLUMN IF NOT EXISTS deposit_paid_ref_id uuid,
  ADD COLUMN IF NOT EXISTS deposit_paid_amount numeric(20,4),
  ADD COLUMN IF NOT EXISTS deposit_refund_marked_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_refund_marked_by uuid REFERENCES ludy_kernel.user_account(id),
  ADD COLUMN IF NOT EXISTS deposit_refund_credits jsonb,
  ADD COLUMN IF NOT EXISTS deposit_reminded_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_reminded_by uuid;

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_status_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_status_check
  CHECK (status IN ('pending', 'awaiting_deposit', 'confirmed', 'refused', 'cancelled', 'no_show', 'deposit_expired'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_confirmed_event;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_confirmed_event
  CHECK ((status IN ('awaiting_deposit', 'confirmed', 'cancelled', 'no_show', 'deposit_expired')) = (calendar_event_id IS NOT NULL));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_status_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_status_check
  CHECK (deposit_status IN ('none', 'pending', 'proposed', 'paid', 'expired', 'late_received', 'refund_marked'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_code_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_code_check
  CHECK (deposit_payment_code IS NULL OR deposit_payment_code ~ '^LDYDL[A-Z0-9]{8}$');

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_currency_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_currency_check
  CHECK (deposit_currency IS NULL OR deposit_currency ~ '^[A-Z]{3}$');

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_amount_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_amount_check
  CHECK (deposit_amount IS NULL OR (deposit_amount > 0 AND deposit_amount = pg_catalog.trunc(deposit_amount)));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_proposed_source_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_proposed_source_check
  CHECK (deposit_proposed_source IS NULL OR deposit_proposed_source IN ('bank_feed', 'payment_collection', 'manual'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_proposed_amount_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_proposed_amount_check
  CHECK (deposit_proposed_amount IS NULL OR deposit_proposed_amount > 0);

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_dismissed_source_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_dismissed_source_check
  CHECK (deposit_dismissed_source IS NULL OR deposit_dismissed_source IN ('bank_feed', 'payment_collection'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_paid_source_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_paid_source_check
  CHECK (deposit_paid_source IS NULL OR deposit_paid_source IN ('bank_feed', 'payment_collection', 'manual'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_paid_amount_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_paid_amount_check
  CHECK (deposit_paid_amount IS NULL OR deposit_paid_amount > 0);

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_expired_at_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_expired_at_check
  CHECK (status <> 'deposit_expired' OR deposit_expired_at IS NOT NULL);

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_refund_marked_meta;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_refund_marked_meta
  CHECK ((deposit_status = 'refund_marked') = (deposit_refund_marked_at IS NOT NULL AND deposit_refund_marked_by IS NOT NULL));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_reminded_meta;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_reminded_meta
  CHECK ((deposit_reminded_at IS NOT NULL) = (deposit_reminded_by IS NOT NULL));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_deposit_coherence;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_deposit_coherence
  CHECK (
    (
      (deposit_status = 'none' AND deposit_amount IS NULL AND deposit_currency IS NULL AND deposit_payment_code IS NULL AND deposit_expires_at IS NULL)
      OR (deposit_status <> 'none' AND deposit_amount IS NOT NULL AND deposit_currency = 'VND' AND deposit_payment_code IS NOT NULL AND deposit_expires_at IS NOT NULL)
    )
    AND (status <> 'awaiting_deposit' OR deposit_status IN ('pending', 'proposed'))
    AND (status <> 'deposit_expired' OR deposit_status IN ('expired', 'late_received', 'refund_marked'))
    AND (deposit_status <> 'expired' OR status = 'deposit_expired')
    AND (deposit_status NOT IN ('late_received', 'refund_marked') OR status IN ('deposit_expired', 'cancelled'))
    AND (status <> 'confirmed' OR deposit_status IN ('none', 'paid'))
  );

CREATE UNIQUE INDEX IF NOT EXISTS booking_deposit_payment_code_uq
  ON ludy_crm.booking (org_id, deposit_payment_code)
  WHERE deposit_payment_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS booking_deposit_hold_expires_idx
  ON ludy_crm.booking (org_id, deposit_expires_at)
  WHERE status = 'awaiting_deposit' AND deposit_status = 'pending';

CREATE INDEX IF NOT EXISTS booking_deposit_proposed_ref_idx
  ON ludy_crm.booking (org_id, deposit_proposed_source, deposit_proposed_ref_id)
  WHERE deposit_status IN ('proposed', 'late_received', 'refund_marked') AND deposit_proposed_ref_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS booking_deposit_paid_ref_idx
  ON ludy_crm.booking (org_id, deposit_paid_source, deposit_paid_ref_id)
  WHERE deposit_status = 'paid' AND deposit_paid_ref_id IS NOT NULL;

GRANT UPDATE (
  deposit_amount,
  deposit_currency,
  deposit_status,
  deposit_payment_code,
  deposit_expires_at,
  deposit_expired_at,
  deposit_proposed_at,
  deposit_proposed_source,
  deposit_proposed_ref_id,
  deposit_proposed_amount,
  deposit_dismissed_source,
  deposit_dismissed_ref_id,
  deposit_dismissed_paired_ref_id,
  deposit_paid_at,
  deposit_paid_by,
  deposit_paid_source,
  deposit_paid_ref_id,
  deposit_paid_amount,
  deposit_refund_marked_at,
  deposit_refund_marked_by,
  deposit_refund_credits,
  deposit_reminded_at,
  deposit_reminded_by
) ON ludy_crm.booking TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Database-level guard trigger ludy_crm.booking_deposit_guard()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.booking_deposit_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  -- Superuser / migration statements without runtime context bypass runtime actor checks.
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.deposit_status = 'paid'
       OR NEW.deposit_paid_at IS NOT NULL
       OR NEW.deposit_paid_by IS NOT NULL
       OR NEW.deposit_paid_source IS NOT NULL
       OR NEW.deposit_paid_ref_id IS NOT NULL
       OR NEW.deposit_paid_amount IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'a booking cannot be created with deposit already confirmed paid';
    END IF;
    IF NEW.deposit_status IN ('proposed', 'late_received', 'refund_marked')
       OR NEW.deposit_proposed_at IS NOT NULL
       OR NEW.deposit_dismissed_source IS NOT NULL
       OR NEW.deposit_dismissed_ref_id IS NOT NULL
       OR NEW.deposit_dismissed_paired_ref_id IS NOT NULL
       OR NEW.deposit_refund_marked_at IS NOT NULL
       OR NEW.deposit_refund_marked_by IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'a booking cannot start with a deposit match proposal or refund state';
    END IF;
    IF NEW.status = 'deposit_expired' OR NEW.deposit_status = 'expired' THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'a booking cannot start expired';
    END IF;
    RETURN NEW;
  END IF;

  -- Fast path: rows with no deposit fields changed and no awaiting_deposit/deposit_expired status change.
  IF OLD.deposit_status = 'none'
     AND NEW.deposit_status = 'none'
     AND OLD.status NOT IN ('awaiting_deposit', 'deposit_expired')
     AND NEW.status NOT IN ('awaiting_deposit', 'deposit_expired')
     AND NEW.deposit_amount IS NOT DISTINCT FROM OLD.deposit_amount
     AND NEW.deposit_currency IS NOT DISTINCT FROM OLD.deposit_currency
     AND NEW.deposit_payment_code IS NOT DISTINCT FROM OLD.deposit_payment_code
     AND NEW.deposit_expires_at IS NOT DISTINCT FROM OLD.deposit_expires_at
     AND NEW.deposit_expired_at IS NOT DISTINCT FROM OLD.deposit_expired_at
     AND NEW.deposit_proposed_at IS NOT DISTINCT FROM OLD.deposit_proposed_at
     AND NEW.deposit_proposed_source IS NOT DISTINCT FROM OLD.deposit_proposed_source
     AND NEW.deposit_proposed_ref_id IS NOT DISTINCT FROM OLD.deposit_proposed_ref_id
     AND NEW.deposit_proposed_amount IS NOT DISTINCT FROM OLD.deposit_proposed_amount
     AND NEW.deposit_dismissed_source IS NOT DISTINCT FROM OLD.deposit_dismissed_source
     AND NEW.deposit_dismissed_ref_id IS NOT DISTINCT FROM OLD.deposit_dismissed_ref_id
     AND NEW.deposit_dismissed_paired_ref_id IS NOT DISTINCT FROM OLD.deposit_dismissed_paired_ref_id
     AND NEW.deposit_paid_at IS NOT DISTINCT FROM OLD.deposit_paid_at
     AND NEW.deposit_paid_by IS NOT DISTINCT FROM OLD.deposit_paid_by
     AND NEW.deposit_paid_source IS NOT DISTINCT FROM OLD.deposit_paid_source
     AND NEW.deposit_paid_ref_id IS NOT DISTINCT FROM OLD.deposit_paid_ref_id
     AND NEW.deposit_paid_amount IS NOT DISTINCT FROM OLD.deposit_paid_amount
     AND NEW.deposit_refund_marked_at IS NOT DISTINCT FROM OLD.deposit_refund_marked_at
     AND NEW.deposit_refund_marked_by IS NOT DISTINCT FROM OLD.deposit_refund_marked_by
     AND NEW.deposit_refund_credits IS NOT DISTINCT FROM OLD.deposit_refund_credits THEN
    RETURN NEW;
  END IF;

  -- Once minted, deposit_payment_code, deposit_amount, and deposit_currency are immutable.
  IF OLD.deposit_payment_code IS NOT NULL AND NEW.deposit_payment_code IS DISTINCT FROM OLD.deposit_payment_code THEN
    RAISE EXCEPTION 'BOOKING_DEPOSIT_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'booking deposit payment code cannot be changed once assigned';
  END IF;
  IF OLD.deposit_amount IS NOT NULL AND NEW.deposit_amount IS DISTINCT FROM OLD.deposit_amount THEN
    RAISE EXCEPTION 'BOOKING_DEPOSIT_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'booking deposit amount cannot be changed once assigned';
  END IF;
  IF OLD.deposit_currency IS NOT NULL AND NEW.deposit_currency IS DISTINCT FROM OLD.deposit_currency THEN
    RAISE EXCEPTION 'BOOKING_DEPOSIT_IMMUTABLE'
      USING ERRCODE = '42501', DETAIL = 'booking deposit currency cannot be changed once assigned';
  END IF;

  -- Once confirmed paid, deposit settlement facts are immutable (non-deposit booking lifecycle updates still allowed).
  IF OLD.deposit_status = 'paid' THEN
    IF NEW.deposit_status IS DISTINCT FROM OLD.deposit_status
       OR NEW.deposit_dismissed_source IS DISTINCT FROM OLD.deposit_dismissed_source
       OR NEW.deposit_dismissed_ref_id IS DISTINCT FROM OLD.deposit_dismissed_ref_id
       OR NEW.deposit_dismissed_paired_ref_id IS DISTINCT FROM OLD.deposit_dismissed_paired_ref_id
       OR NEW.deposit_paid_at IS DISTINCT FROM OLD.deposit_paid_at
       OR NEW.deposit_paid_by IS DISTINCT FROM OLD.deposit_paid_by
       OR NEW.deposit_paid_source IS DISTINCT FROM OLD.deposit_paid_source
       OR NEW.deposit_paid_ref_id IS DISTINCT FROM OLD.deposit_paid_ref_id
       OR NEW.deposit_paid_amount IS DISTINCT FROM OLD.deposit_paid_amount
       OR NEW.deposit_refund_marked_at IS DISTINCT FROM OLD.deposit_refund_marked_at
       OR NEW.deposit_refund_marked_by IS DISTINCT FROM OLD.deposit_refund_marked_by
       OR NEW.deposit_refund_credits IS DISTINCT FROM OLD.deposit_refund_credits THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'confirmed booking deposit facts cannot be modified';
    END IF;
    RETURN NEW;
  END IF;

  -- Once marked for refund after late payment, deposit settlement facts are immutable (PDPL erasure still allowed).
  IF OLD.deposit_status = 'refund_marked' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.deposit_status IS DISTINCT FROM OLD.deposit_status
       OR NEW.deposit_proposed_at IS DISTINCT FROM OLD.deposit_proposed_at
       OR NEW.deposit_proposed_source IS DISTINCT FROM OLD.deposit_proposed_source
       OR NEW.deposit_proposed_ref_id IS DISTINCT FROM OLD.deposit_proposed_ref_id
       OR NEW.deposit_proposed_amount IS DISTINCT FROM OLD.deposit_proposed_amount
       OR NEW.deposit_dismissed_source IS DISTINCT FROM OLD.deposit_dismissed_source
       OR NEW.deposit_dismissed_ref_id IS DISTINCT FROM OLD.deposit_dismissed_ref_id
       OR NEW.deposit_dismissed_paired_ref_id IS DISTINCT FROM OLD.deposit_dismissed_paired_ref_id
       OR NEW.deposit_paid_at IS DISTINCT FROM OLD.deposit_paid_at
       OR NEW.deposit_paid_by IS DISTINCT FROM OLD.deposit_paid_by
       OR NEW.deposit_paid_source IS DISTINCT FROM OLD.deposit_paid_source
       OR NEW.deposit_paid_ref_id IS DISTINCT FROM OLD.deposit_paid_ref_id
       OR NEW.deposit_paid_amount IS DISTINCT FROM OLD.deposit_paid_amount
       OR NEW.deposit_refund_marked_at IS DISTINCT FROM OLD.deposit_refund_marked_at
       OR NEW.deposit_refund_marked_by IS DISTINCT FROM OLD.deposit_refund_marked_by
       OR NEW.deposit_refund_credits IS DISTINCT FROM OLD.deposit_refund_credits THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_IMMUTABLE'
        USING ERRCODE = '42501', DETAIL = 'refund-marked booking deposit facts cannot be modified';
    END IF;
    RETURN NEW;
  END IF;

  -- Hard human-only invariant (#12388): NO actor (not system, agent, or MCP) can mark a booking deposit paid
  -- except a real human user session (`ctx_actor_type() = 'user'` with a non-null `ctx_user_id()`).
  -- Allowed from:
  --   1. awaiting_deposit (pending/proposed),
  --   2. human-approved late-payment rebook from matched Finance credit (deposit_expired or cancelled + late_received),
  --   3. human-approved manual late-payment rebook when Finance is off / no bank feed / missing memo code
  --      (deposit_expired + expired or cancelled + pending, strictly with deposit_paid_source = 'manual' and ref_id IS NULL).
  IF NEW.deposit_status = 'paid' AND OLD.deposit_status IS DISTINCT FROM 'paid' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'only a human user may confirm a booking deposit as paid';
    END IF;
    IF NOT (
      (OLD.status = 'awaiting_deposit' AND OLD.deposit_status IN ('pending', 'proposed'))
      OR (OLD.status IN ('deposit_expired', 'cancelled') AND OLD.deposit_status = 'late_received')
      OR (
        OLD.status = 'deposit_expired'
        AND OLD.deposit_status = 'expired'
        AND NEW.deposit_paid_source = 'manual'
        AND NEW.deposit_paid_ref_id IS NULL
      )
      OR (
        OLD.status = 'cancelled'
        AND OLD.deposit_status = 'pending'
        AND NEW.deposit_paid_source = 'manual'
        AND NEW.deposit_paid_ref_id IS NULL
      )
    )
       OR NEW.status <> 'confirmed'
       OR NEW.deposit_paid_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
       OR NEW.deposit_paid_at IS NULL
       OR NEW.deposit_paid_source IS NULL
       OR NEW.deposit_paid_amount IS DISTINCT FROM OLD.deposit_amount THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'confirming a booking deposit requires awaiting_deposit, late_received, or manual late rebook with confirming user, timestamp, source, and exact deposit amount';
    END IF;
    RETURN NEW;
  END IF;

  -- Prevent confirming an awaiting_deposit, deposit_expired, or cancelled deposit booking without confirming its deposit paid.
  IF (OLD.status IN ('awaiting_deposit', 'deposit_expired') OR (OLD.status = 'cancelled' AND OLD.deposit_status <> 'none'))
     AND NEW.status = 'confirmed'
     AND NEW.deposit_status IS DISTINCT FROM 'paid' THEN
    RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
      USING ERRCODE = '42501', DETAIL = 'a deposit booking cannot move to confirmed without human deposit confirmation';
  END IF;

  -- System worker initializes deposit hold on pending -> awaiting_deposit.
  IF OLD.status = 'pending' AND NEW.status = 'awaiting_deposit' THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'only the booking confirmation worker initializes an awaiting_deposit hold';
    END IF;
    IF NEW.deposit_status <> 'pending'
       OR NEW.deposit_amount IS NULL
       OR NEW.deposit_currency <> 'VND'
       OR NEW.deposit_payment_code IS NULL
       OR NEW.deposit_expires_at IS NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'awaiting_deposit requires VND deposit amount, transfer code, and expiry';
    END IF;
    RETURN NEW;
  END IF;

  -- Deterministic match staging (pending -> proposed): allowed for human editors or system worker, never AI/MCP.
  IF OLD.deposit_status = 'pending' AND NEW.deposit_status = 'proposed' THEN
    IF v_actor NOT IN ('user', 'system') OR (v_actor = 'user' AND ludy_kernel.ctx_user_id() IS NULL) THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot stage booking deposit match proposals';
    END IF;
    IF OLD.status <> 'awaiting_deposit'
       OR NEW.status <> 'awaiting_deposit'
       OR NEW.deposit_proposed_at IS NULL
       OR NEW.deposit_proposed_source IS NULL
       OR NEW.deposit_proposed_ref_id IS NULL
       OR NEW.deposit_proposed_amount IS DISTINCT FROM OLD.deposit_amount THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'deposit proposal requires awaiting_deposit and exact deposit amount match';
    END IF;
    RETURN NEW;
  END IF;

  -- Late payment arrival on a recently expired or cancelled deposit hold:
  -- allowed for human editors or system worker, never AI/MCP; strictly keeps status unchanged
  -- (`deposit_expired` or `cancelled`) so the released slot is NOT revived without human review.
  IF NEW.deposit_status = 'late_received' AND OLD.deposit_status IS DISTINCT FROM 'late_received' THEN
    IF v_actor NOT IN ('user', 'system') OR (v_actor = 'user' AND ludy_kernel.ctx_user_id() IS NULL) THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'AI coworkers cannot stage late booking deposit arrivals';
    END IF;
    IF NOT (
      (OLD.status = 'deposit_expired' AND OLD.deposit_status = 'expired')
      OR (OLD.status = 'cancelled' AND OLD.deposit_status = 'pending')
    )
       OR NEW.status IS DISTINCT FROM OLD.status
       OR NEW.deposit_proposed_at IS NULL
       OR NEW.deposit_proposed_source IS NULL
       OR NEW.deposit_proposed_ref_id IS NULL
       OR NEW.deposit_proposed_amount IS DISTINCT FROM OLD.deposit_amount THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'late deposit arrival requires expired or cancelled deposit hold and exact deposit amount match';
    END IF;
    RETURN NEW;
  END IF;

  -- Strictly human-only refund marking:
  --   1. Late payment on expired/cancelled hold (`late_received -> refund_marked`),
  --   2. Cancelling an awaiting_deposit hold that received partial/wrong-amount/duplicate money
  --      (`awaiting_deposit + pending/proposed -> cancelled + refund_marked`, storing actual received amount/ref),
  --   3. Direct refund mark on an expired/cancelled hold after partial/wrong-amount/duplicate money arrived OR
  --      manual late refund declaration when Finance is off / missing memo code (`deposit_proposed_source = 'manual'`, ref_id IS NULL).
  -- NEVER writes deposit_paid_* columns so a false full-paid settlement is impossible.
  IF NEW.deposit_status = 'refund_marked' AND OLD.deposit_status IS DISTINCT FROM 'refund_marked' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'only a human user may mark a booking deposit for refund';
    END IF;
    IF NOT (
      (OLD.status IN ('deposit_expired', 'cancelled') AND OLD.deposit_status = 'late_received' AND NEW.status = OLD.status)
      OR (OLD.status = 'awaiting_deposit' AND OLD.deposit_status IN ('pending', 'proposed') AND NEW.status = 'cancelled' AND NEW.cancelled_at IS NOT NULL)
      OR (OLD.status IN ('deposit_expired', 'cancelled') AND OLD.deposit_status IN ('expired', 'pending') AND NEW.status = OLD.status)
    )
       OR NEW.deposit_refund_marked_at IS NULL
       OR NEW.deposit_refund_marked_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
       OR NEW.deposit_proposed_at IS NULL
       OR NEW.deposit_proposed_source IS NULL
       OR (
         NEW.deposit_proposed_source = 'manual'
         AND (
           NEW.deposit_proposed_ref_id IS NOT NULL
           OR NOT (OLD.status IN ('deposit_expired', 'cancelled') AND OLD.deposit_status IN ('expired', 'pending'))
         )
       )
       OR (
         NEW.deposit_proposed_source <> 'manual'
         AND NEW.deposit_proposed_ref_id IS NULL
       )
       OR NEW.deposit_proposed_amount IS NULL
       OR NEW.deposit_proposed_amount <= 0
       OR NEW.deposit_paid_at IS NOT NULL
       OR NEW.deposit_paid_by IS NOT NULL
       OR NEW.deposit_paid_source IS NOT NULL
       OR NEW.deposit_paid_amount IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'marking a booking deposit for refund requires human actor, received amount/reference (or manual late refund), and no paid settlement';
    END IF;
    RETURN NEW;
  END IF;

  -- Human dismissal of a staged proposal (proposed -> pending).
  IF OLD.deposit_status = 'proposed' AND NEW.deposit_status = 'pending' THEN
    IF v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_user_id() IS NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_HUMAN_ONLY'
        USING ERRCODE = '42501', DETAIL = 'only a human user may dismiss a booking deposit proposal';
    END IF;
    IF OLD.status <> 'awaiting_deposit'
       OR NEW.status <> 'awaiting_deposit'
       OR NEW.deposit_proposed_at IS NOT NULL
       OR NEW.deposit_proposed_source IS NOT NULL
       OR NEW.deposit_proposed_ref_id IS NOT NULL
       OR NEW.deposit_proposed_amount IS NOT NULL
       OR NEW.deposit_dismissed_source IS DISTINCT FROM OLD.deposit_proposed_source
       OR NEW.deposit_dismissed_ref_id IS DISTINCT FROM OLD.deposit_proposed_ref_id THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'dismissing a deposit proposal clears proposal fields and records dismissed reference';
    END IF;
    RETURN NEW;
  END IF;

  -- System worker hold expiry (awaiting_deposit + pending -> deposit_expired + expired).
  -- Never auto-expires a booking whose deposit match is already staged as proposed.
  -- Only applies on transition into deposit_expired/expired so subsequent unrelated updates
  -- (such as PDPL erasure scrubbing visitor fields on an already-expired booking) succeed.
  IF (NEW.status = 'deposit_expired' AND OLD.status IS DISTINCT FROM 'deposit_expired')
     OR (NEW.deposit_status = 'expired' AND OLD.deposit_status IS DISTINCT FROM 'expired') THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'only the expiry worker may expire an unpaid deposit hold';
    END IF;
    IF OLD.status <> 'awaiting_deposit'
       OR OLD.deposit_status <> 'pending'
       OR NEW.status <> 'deposit_expired'
       OR NEW.deposit_status <> 'expired'
       OR NEW.deposit_expired_at IS NULL THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'only an awaiting_deposit booking with pending deposit may expire';
    END IF;
    RETURN NEW;
  END IF;

  -- Allow cancelling an awaiting_deposit hold only when no payment proposal is pending
  -- and protected deposit fields remain unchanged.
  IF OLD.status = 'awaiting_deposit' AND NEW.status = 'cancelled' THEN
    IF OLD.deposit_status <> 'pending' THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_LOCKED'
        USING ERRCODE = '42501', DETAIL = 'an awaiting_deposit booking with a staged deposit proposal cannot be cancelled before resolving the proposal';
    END IF;
    IF NEW.deposit_status IS DISTINCT FROM OLD.deposit_status
       OR NEW.deposit_proposed_at IS DISTINCT FROM OLD.deposit_proposed_at
       OR NEW.deposit_proposed_source IS DISTINCT FROM OLD.deposit_proposed_source
       OR NEW.deposit_proposed_ref_id IS DISTINCT FROM OLD.deposit_proposed_ref_id
       OR NEW.deposit_proposed_amount IS DISTINCT FROM OLD.deposit_proposed_amount
       OR NEW.deposit_dismissed_source IS DISTINCT FROM OLD.deposit_dismissed_source
       OR NEW.deposit_dismissed_ref_id IS DISTINCT FROM OLD.deposit_dismissed_ref_id
       OR NEW.deposit_dismissed_paired_ref_id IS DISTINCT FROM OLD.deposit_dismissed_paired_ref_id
       OR NEW.deposit_paid_at IS DISTINCT FROM OLD.deposit_paid_at
       OR NEW.deposit_paid_by IS DISTINCT FROM OLD.deposit_paid_by
       OR NEW.deposit_paid_source IS DISTINCT FROM OLD.deposit_paid_source
       OR NEW.deposit_paid_ref_id IS DISTINCT FROM OLD.deposit_paid_ref_id
       OR NEW.deposit_paid_amount IS DISTINCT FROM OLD.deposit_paid_amount
       OR NEW.deposit_refund_marked_at IS DISTINCT FROM OLD.deposit_refund_marked_at
       OR NEW.deposit_refund_marked_by IS DISTINCT FROM OLD.deposit_refund_marked_by
       OR NEW.deposit_refund_credits IS DISTINCT FROM OLD.deposit_refund_credits
       OR NEW.deposit_expired_at IS DISTINCT FROM OLD.deposit_expired_at THEN
      RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
        USING ERRCODE = '42501', DETAIL = 'cancelling a pending deposit hold cannot mutate deposit settlement columns';
    END IF;
    RETURN NEW;
  END IF;

  -- Any other update while deposit_status is unchanged (e.g. deposit_reminded_at, deal_id, party verification)
  -- must not mutate protected deposit state columns.
  IF NEW.deposit_status IS NOT DISTINCT FROM OLD.deposit_status
     AND NEW.deposit_proposed_at IS NOT DISTINCT FROM OLD.deposit_proposed_at
     AND NEW.deposit_proposed_source IS NOT DISTINCT FROM OLD.deposit_proposed_source
     AND NEW.deposit_proposed_ref_id IS NOT DISTINCT FROM OLD.deposit_proposed_ref_id
     AND NEW.deposit_proposed_amount IS NOT DISTINCT FROM OLD.deposit_proposed_amount
     AND NEW.deposit_dismissed_source IS NOT DISTINCT FROM OLD.deposit_dismissed_source
     AND NEW.deposit_dismissed_ref_id IS NOT DISTINCT FROM OLD.deposit_dismissed_ref_id
     AND NEW.deposit_dismissed_paired_ref_id IS NOT DISTINCT FROM OLD.deposit_dismissed_paired_ref_id
     AND NEW.deposit_paid_at IS NOT DISTINCT FROM OLD.deposit_paid_at
     AND NEW.deposit_paid_by IS NOT DISTINCT FROM OLD.deposit_paid_by
     AND NEW.deposit_paid_source IS NOT DISTINCT FROM OLD.deposit_paid_source
     AND NEW.deposit_paid_ref_id IS NOT DISTINCT FROM OLD.deposit_paid_ref_id
     AND NEW.deposit_paid_amount IS NOT DISTINCT FROM OLD.deposit_paid_amount
     AND NEW.deposit_refund_marked_at IS NOT DISTINCT FROM OLD.deposit_refund_marked_at
     AND NEW.deposit_refund_marked_by IS NOT DISTINCT FROM OLD.deposit_refund_marked_by
     AND NEW.deposit_refund_credits IS NOT DISTINCT FROM OLD.deposit_refund_credits
     AND NEW.deposit_expired_at IS NOT DISTINCT FROM OLD.deposit_expired_at THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'BOOKING_DEPOSIT_INVALID'
    USING ERRCODE = '42501', DETAIL = 'invalid booking deposit state transition';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_deposit_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS booking_deposit_guard ON ludy_crm.booking;
CREATE TRIGGER booking_deposit_guard
  BEFORE INSERT OR UPDATE ON ludy_crm.booking
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.booking_deposit_guard();
ALTER TABLE ludy_crm.booking ENABLE ALWAYS TRIGGER booking_deposit_guard;

-- ---------------------------------------------------------------------------
-- 4. Public booking page / status / manage definers (exact signatures, ludy_app only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.booking_page(p_org text, p_type text, p_from timestamptz, p_to timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text;
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_zns_available boolean;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_to <= p_from OR p_to - p_from > interval '62 days' THEN
    RAISE EXCEPTION 'invalid range' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.org_name, b.event_type_id INTO v_org, v_name, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  SELECT
    COALESCE(t.localization_pack, 'vn') = 'vn'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.channel_connection cc
      WHERE cc.org_id = t.org_id
        AND cc.provider = 'zalo_oa'
        AND cc.status = 'active'
    )
  INTO v_zns_available
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org;
  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_name,
    'znsAvailable', COALESCE(v_zns_available, false),
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug, 'title', v_type.title, 'description', v_type.description, 'durationMin', v_type.duration_min,
      'bufferBeforeMin', v_type.buffer_before_min, 'bufferAfterMin', v_type.buffer_after_min, 'minNoticeMin', v_type.min_notice_min,
      'horizonDays', v_type.horizon_days, 'dailyLimit', v_type.daily_limit, 'locationKind', v_type.location_kind,
      'depositRequired', v_type.deposit_required,
      'depositAmount', CASE WHEN v_type.deposit_required AND v_type.deposit_amount IS NOT NULL
        THEN pg_catalog.trim_scale(v_type.deposit_amount)::text ELSE NULL END,
      'depositCurrency', CASE WHEN v_type.deposit_required THEN v_type.deposit_currency ELSE NULL END,
      'depositHoldMinutes', v_type.deposit_hold_minutes),
    'assignment', v_type.assignment,
    'hours', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
        ORDER BY r.weekday, r.start_minute)
      FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = v_type.host_user_id), '[]'::jsonb),
    'busy', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
      FROM ludy_kernel.calendar_event ev
      WHERE ev.org_id = v_org AND ev.user_id = v_type.host_user_id AND ev.status = 'active'
        AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb),
    'hosts', coalesce((
      SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'hours', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('weekday', r.weekday, 'start', r.start_minute, 'end', r.end_minute, 'timeZone', r.time_zone)
            ORDER BY r.weekday, r.start_minute)
          FROM ludy_kernel.availability_rule r WHERE r.org_id = v_org AND r.user_id = h.user_id), '[]'::jsonb),
        'busy', coalesce((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(ev.starts_at, ev.ends_at) ORDER BY ev.starts_at)
          FROM ludy_kernel.calendar_event ev
          WHERE ev.org_id = v_org AND ev.user_id = h.user_id AND ev.status = 'active'
            AND ev.starts_at < p_to AND ev.starts_at > p_from - interval '31 days' AND ev.ends_at > p_from), '[]'::jsonb))
        ORDER BY h.position)
      FROM pg_catalog.unnest(ARRAY[v_type.host_user_id] OPERATOR(pg_catalog.||) v_type.co_host_user_ids) WITH ORDINALITY AS h (user_id, position)
      JOIN ludy_kernel.tenant_member m ON m.org_id = v_org AND m.user_id = h.user_id AND m.role IN ('owner', 'admin', 'member')), '[]'::jsonb),
    -- Count both confirmed bookings and active awaiting_deposit holds toward the type's daily limit (#12388).
    'booked', coalesce((
      SELECT pg_catalog.jsonb_agg(bk.starts_at ORDER BY bk.starts_at)
      FROM ludy_crm.booking bk
      WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.status IN ('confirmed', 'awaiting_deposit')
        AND bk.starts_at >= p_from - interval '1 day' AND bk.starts_at < p_to + interval '1 day'), '[]'::jsonb));
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_page(text, text, timestamptz, timestamptz) TO ludy_app;

-- migration-lint: cross-module #12388 audited ludy_crm.booking_status resolves VND-only Finance bank account / Tingee collection when org_app_on(org_id, 'finance')
CREATE OR REPLACE FUNCTION ludy_crm.booking_status(p_org text, p_type text, p_token_sha256 bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_type_id uuid;
  v_bk ludy_crm.booking;
  v_finance_on boolean := false;
  v_default_entity_id uuid := NULL;
  v_has_partial boolean := false;
  v_can_show_pay boolean := false;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id
  FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT bk.* INTO v_bk
  FROM ludy_crm.booking bk
  WHERE bk.org_id = v_org
    AND bk.event_type_id = v_type_id
    AND bk.request_token_sha256 = p_token_sha256;
  IF v_bk.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_bk.deposit_status <> 'none' THEN
    v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');
    IF v_finance_on THEN
      SELECT e.id INTO v_default_entity_id
      FROM ludy_kernel.legal_entity e
      WHERE e.org_id = v_org
      ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
      LIMIT 1;

      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.payment_collection_intent i
        WHERE i.org_id = v_org
          AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
          AND i.provider = 'tingee'
          AND i.reference_kind = 'deposit'
          AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
          AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
      ) INTO v_has_partial;

      IF NOT v_has_partial AND v_bk.deposit_payment_code IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_finance.bank_line bl
          WHERE bl.org_id = v_org
            AND (v_default_entity_id IS NULL OR bl.legal_entity_id = v_default_entity_id)
            AND pg_catalog.left(bl.bank_account, 4) <> '1122'
            AND bl.amount > 0
            AND bl.value_date >= (v_bk.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            AND pg_catalog.upper(COALESCE(bl.description, '') || ' ' || COALESCE(bl.bank_ref, '')) ~ ('(^|[^A-Z0-9])' || v_bk.deposit_payment_code || '([^A-Z0-9]|$)')
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM bl.id)
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM bl.id)
        ) INTO v_has_partial;
      END IF;
    END IF;

    v_can_show_pay :=
      v_bk.status = 'awaiting_deposit'
      AND v_bk.deposit_status = 'pending'
      AND NOT v_has_partial
      AND v_bk.deposit_expires_at IS NOT NULL
      AND v_bk.deposit_expires_at > pg_catalog.now();

    IF v_finance_on THEN
      SELECT pg_catalog.jsonb_build_object(
        'provider', i.provider,
        'status', i.status,
        'amount', pg_catalog.trim_scale(i.amount)::text,
        'currency', i.currency,
        'paymentUrl', CASE WHEN i.status = 'pending' AND i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
        'qrData', CASE WHEN i.status = 'pending' THEN i.qr_data ELSE NULL END,
        'virtualAccountNumber', CASE WHEN i.status = 'pending' THEN i.virtual_account_number ELSE NULL END,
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
      WHERE i.org_id = v_org
        AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
        AND i.provider = 'tingee'
        AND i.reference_kind = 'deposit'
        AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
        AND i.amount = v_bk.deposit_amount
        AND i.currency = v_bk.deposit_currency
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
        AND (
          i.status = 'paid'
          OR (
            i.status = 'pending'
            AND v_can_show_pay
            AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
          )
        )
      ORDER BY (i.status = 'paid') DESC, i.created_at DESC
      LIMIT 1;

      IF v_bk.deposit_currency = 'VND' AND v_bk.deposit_payment_code IS NOT NULL THEN
        IF v_bk.deposit_status = 'paid' THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', v_bk.deposit_payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(v_bk.deposit_paid_amount, v_bk.deposit_amount))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
              THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          );
        ELSIF v_can_show_pay THEN
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
          INTO v_vietqr_candidates
          FROM (
            SELECT b.bank_code, b.account_number
            FROM ludy_finance.bank_account_number b
            WHERE b.org_id = v_org
              AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
              AND b.bank_code IS NOT NULL
              AND pg_catalog.left(b.bank_account, 4) <> '1122'
            ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
            LIMIT 10
          ) c;
          IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
            v_vietqr := pg_catalog.jsonb_build_object(
              'status', 'pending',
              'transferCode', v_bk.deposit_payment_code,
              'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
              'currency', 'VND',
              'candidates', v_vietqr_candidates,
              'paidAt', NULL
            );
          END IF;
        END IF;
      END IF;
    END IF;

    IF v_can_show_pay THEN
      SELECT s.bank_note INTO v_bank_note
      FROM ludy_crm.quote_setting s
      WHERE s.org_id = v_org;
    END IF;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_bk.deposit_status,
      'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
      'currency', v_bk.deposit_currency,
      'paymentCode', v_bk.deposit_payment_code,
      'expiresAt', CASE WHEN v_bk.deposit_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasPartialCollection', v_has_partial,
      'bankNote', v_bank_note,
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_bk.status,
    'refusal', v_bk.refusal,
    'startsAt', v_bk.starts_at,
    'endsAt', v_bk.ends_at,
    'timeZone', v_bk.time_zone,
    'deposit', v_deposit
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_status(text, text, bytea) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_status(text, text, bytea) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_status(text, text, bytea) TO ludy_app;

-- migration-lint: cross-module #12388 audited ludy_crm.booking_manage_view resolves VND-only Finance bank account / Tingee collection when org_app_on(org_id, 'finance')
CREATE OR REPLACE FUNCTION ludy_crm.booking_manage_view(p_org text, p_type text, p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_booking_id uuid;
  v_token_revision integer;
  v_bk ludy_crm.booking;
  v_tenant ludy_kernel.tenant;
  v_type ludy_crm.event_type;
  v_finance_on boolean := false;
  v_default_entity_id uuid := NULL;
  v_has_partial boolean := false;
  v_can_show_pay boolean := false;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  SELECT f.org_id, f.booking_id, f.token_revision
  INTO v_org, v_booking_id, v_token_revision
  FROM ludy_crm.booking_manage_find(p_org, p_type, p_token) f;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT bk.* INTO v_bk FROM ludy_crm.booking bk WHERE bk.org_id = v_org AND bk.id = v_booking_id;
  SELECT t.* INTO v_tenant FROM ludy_kernel.tenant t WHERE t.org_id = v_org;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_bk.event_type_id;
  IF v_bk.id IS NULL OR v_tenant.org_id IS NULL OR v_type.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_bk.deposit_status <> 'none' THEN
    v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');
    IF v_finance_on THEN
      SELECT e.id INTO v_default_entity_id
      FROM ludy_kernel.legal_entity e
      WHERE e.org_id = v_org
      ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
      LIMIT 1;

      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.payment_collection_intent i
        WHERE i.org_id = v_org
          AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
          AND i.provider = 'tingee'
          AND i.reference_kind = 'deposit'
          AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
          AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
      ) INTO v_has_partial;

      IF NOT v_has_partial AND v_bk.deposit_payment_code IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_finance.bank_line bl
          WHERE bl.org_id = v_org
            AND (v_default_entity_id IS NULL OR bl.legal_entity_id = v_default_entity_id)
            AND pg_catalog.left(bl.bank_account, 4) <> '1122'
            AND bl.amount > 0
            AND bl.value_date >= (v_bk.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            AND pg_catalog.upper(COALESCE(bl.description, '') || ' ' || COALESCE(bl.bank_ref, '')) ~ ('(^|[^A-Z0-9])' || v_bk.deposit_payment_code || '([^A-Z0-9]|$)')
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM bl.id)
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM bl.id)
        ) INTO v_has_partial;
      END IF;
    END IF;

    v_can_show_pay :=
      v_bk.status = 'awaiting_deposit'
      AND v_bk.deposit_status = 'pending'
      AND NOT v_has_partial
      AND v_bk.deposit_expires_at IS NOT NULL
      AND v_bk.deposit_expires_at > pg_catalog.now();

    IF v_finance_on THEN
      SELECT pg_catalog.jsonb_build_object(
        'provider', i.provider,
        'status', i.status,
        'amount', pg_catalog.trim_scale(i.amount)::text,
        'currency', i.currency,
        'paymentUrl', CASE WHEN i.status = 'pending' AND i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
        'qrData', CASE WHEN i.status = 'pending' THEN i.qr_data ELSE NULL END,
        'virtualAccountNumber', CASE WHEN i.status = 'pending' THEN i.virtual_account_number ELSE NULL END,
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
      WHERE i.org_id = v_org
        AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
        AND i.provider = 'tingee'
        AND i.reference_kind = 'deposit'
        AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
        AND i.amount = v_bk.deposit_amount
        AND i.currency = v_bk.deposit_currency
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
        AND (
          i.status = 'paid'
          OR (
            i.status = 'pending'
            AND v_can_show_pay
            AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
          )
        )
      ORDER BY (i.status = 'paid') DESC, i.created_at DESC
      LIMIT 1;

      IF v_bk.deposit_currency = 'VND' AND v_bk.deposit_payment_code IS NOT NULL THEN
        IF v_bk.deposit_status = 'paid' THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', v_bk.deposit_payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(v_bk.deposit_paid_amount, v_bk.deposit_amount))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
              THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          );
        ELSIF v_can_show_pay THEN
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
          INTO v_vietqr_candidates
          FROM (
            SELECT b.bank_code, b.account_number
            FROM ludy_finance.bank_account_number b
            WHERE b.org_id = v_org
              AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
              AND b.bank_code IS NOT NULL
              AND pg_catalog.left(b.bank_account, 4) <> '1122'
            ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
            LIMIT 10
          ) c;
          IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
            v_vietqr := pg_catalog.jsonb_build_object(
              'status', 'pending',
              'transferCode', v_bk.deposit_payment_code,
              'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
              'currency', 'VND',
              'candidates', v_vietqr_candidates,
              'paidAt', NULL
            );
          END IF;
        END IF;
      END IF;
    END IF;

    IF v_can_show_pay THEN
      SELECT s.bank_note INTO v_bank_note
      FROM ludy_crm.quote_setting s
      WHERE s.org_id = v_org;
    END IF;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_bk.deposit_status,
      'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
      'currency', v_bk.deposit_currency,
      'paymentCode', v_bk.deposit_payment_code,
      'expiresAt', CASE WHEN v_bk.deposit_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasPartialCollection', v_has_partial,
      'bankNote', v_bank_note,
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_tenant.name,
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug,
      'title', v_type.title,
      'durationMin', v_type.duration_min,
      'locationKind', v_type.location_kind,
      'active', v_type.active
    ),
    'status', v_bk.status,
    'startsAt', v_bk.starts_at,
    'endsAt', v_bk.ends_at,
    'timeZone', v_bk.time_zone,
    'usable', v_token_revision = v_bk.revision AND v_bk.status = 'confirmed' AND v_bk.starts_at > pg_catalog.now(),
    'requestId', v_bk.manage_request_id,
    'outcome', v_bk.manage_outcome,
    'deposit', v_deposit
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_manage_view(text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_manage_view(text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_manage_view(text, text, text) TO ludy_app;

-- Extend manage token minting to awaiting_deposit bookings so deposit reminder emails can link
-- directly to /-/b/<org>/<type>#m=<token> to view the VietQR hold panel. Because confirm_deposit
-- increments revision and booking_manage_view keeps usable = (status = 'confirmed' AND revision match),
-- pre-confirmation reminder links remain view-only once confirmed.
CREATE OR REPLACE FUNCTION ludy_crm.booking_manage_token(p_booking uuid)
RETURNS text LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_revision integer;
BEGIN
  SELECT bk.revision INTO v_revision
  FROM ludy_crm.booking bk
  WHERE bk.org_id = ludy_kernel.ctx_org_id()
    AND bk.id = p_booking
    AND bk.status IN ('confirmed', 'awaiting_deposit');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  RETURN pg_catalog.replace(p_booking::text, '-', '') OPERATOR(pg_catalog.||) '.' OPERATOR(pg_catalog.||) v_revision::text
    OPERATOR(pg_catalog.||) '.' OPERATOR(pg_catalog.||) ludy_crm.booking_manage_mac(p_booking, v_revision);
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_manage_token(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_manage_token(uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_manage_token(uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 5. Worker-only expiry sweep definer and pg-boss queue
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_crm.booking_deposit_hold_orgs(p_now timestamptz, p_after uuid, p_limit integer)
RETURNS TABLE (org_id uuid) LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now timestamptz := COALESCE(p_now, pg_catalog.now());
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT t.org_id
  FROM ludy_kernel.tenant t
  WHERE t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'crm')
    AND (p_after IS NULL OR t.org_id > p_after)
    AND EXISTS (
      SELECT 1
      FROM ludy_crm.booking b
      WHERE b.org_id = t.org_id
        AND b.status = 'awaiting_deposit'
        AND b.deposit_status = 'pending'
        AND b.deposit_expires_at <= v_now
    )
  ORDER BY t.org_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

REVOKE ALL ON FUNCTION ludy_crm.booking_deposit_hold_orgs(timestamptz, uuid, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_deposit_hold_orgs(timestamptz, uuid, integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.booking_deposit_hold_orgs(timestamptz, uuid, integer) TO ludy_worker;

SELECT ludy_jobs.create_queue('crm-booking-deposit-expire', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
