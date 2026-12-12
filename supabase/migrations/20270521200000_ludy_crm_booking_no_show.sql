-- SPDX-License-Identifier: AGPL-3.0-only
-- Booking no-show status, 24h undo guard, and rebook invite metadata (#8185):
--   1. Extend ludy_crm.booking with `no_show` status and internal metadata columns (`no_show_at`, `no_show_by`, `rebook_invited_at`, `rebook_invited_by`).
--   2. Add SECURITY INVOKER trigger `ludy_crm.booking_no_show_guard()` enforcing confirmed -> no_show (only after ends_at), 24h undo no_show -> confirmed,
--      refusal of cancelled -> no_show, and user / grantor attribution via `ludy_kernel.ctx_mcp_engage_write()`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.booking
  ADD COLUMN IF NOT EXISTS no_show_at timestamptz,
  ADD COLUMN IF NOT EXISTS no_show_by uuid,
  ADD COLUMN IF NOT EXISTS rebook_invited_at timestamptz,
  ADD COLUMN IF NOT EXISTS rebook_invited_by uuid;

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_status_check;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_status_check CHECK (status IN ('pending', 'confirmed', 'refused', 'cancelled', 'no_show'));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_confirmed_event;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_confirmed_event CHECK ((status IN ('confirmed', 'cancelled', 'no_show')) = (calendar_event_id IS NOT NULL));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_no_show_meta;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_no_show_meta CHECK ((status = 'no_show') = (no_show_at IS NOT NULL) AND (status = 'no_show') = (no_show_by IS NOT NULL));

ALTER TABLE ludy_crm.booking DROP CONSTRAINT IF EXISTS booking_rebook_invite_meta;
ALTER TABLE ludy_crm.booking
  ADD CONSTRAINT booking_rebook_invite_meta CHECK ((rebook_invited_at IS NOT NULL) = (rebook_invited_by IS NOT NULL));

CREATE INDEX IF NOT EXISTS booking_no_show_wake_idx
  ON ludy_crm.booking (org_id, no_show_at DESC, id)
  WHERE status = 'no_show';

-- Guard trigger for booking no_show transitions (SECURITY INVOKER, pinned search_path, REVOKE ALL FROM PUBLIC).
-- Note: uses ludy_kernel.ctx_mcp_engage_write() with no quoted context-kind literals in the body.
CREATE OR REPLACE FUNCTION ludy_crm.booking_no_show_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_expected_by uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'no_show' OR NEW.no_show_at IS NOT NULL OR NEW.no_show_by IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a booking cannot start as no_show';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.status, NEW.no_show_at, NEW.no_show_by) IS NOT DISTINCT FROM (OLD.status, OLD.no_show_at, OLD.no_show_by) THEN
    RETURN NEW;
  END IF;

  IF OLD.status <> 'no_show' AND NEW.status <> 'no_show'
     AND NEW.no_show_at IS NOT DISTINCT FROM OLD.no_show_at
     AND NEW.no_show_by IS NOT DISTINCT FROM OLD.no_show_by THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user' THEN
    v_expected_by := ludy_kernel.ctx_user_id();
  ELSIF ludy_kernel.ctx_mcp_engage_write() THEN
    v_expected_by := (ludy_kernel.ctx_verified() ->> 'grantor')::uuid;
  ELSIF v_actor IS NULL THEN
    RETURN NEW;
  ELSE
    RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only a person or authorized engage app marks booking no_show';
  END IF;

  IF OLD.status = 'confirmed' AND NEW.status = 'no_show' THEN
    IF OLD.calendar_event_id IS NULL THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'booking has no calendar event';
    END IF;
    IF OLD.ends_at > pg_catalog.now() THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'booking has not ended';
    END IF;
    IF NEW.no_show_at IS NULL
       OR NEW.no_show_at < pg_catalog.now() - interval '5 minutes'
       OR NEW.no_show_at > pg_catalog.now() + interval '5 minutes'
       OR v_expected_by IS NULL
       OR NEW.no_show_by IS DISTINCT FROM v_expected_by THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'no_show timestamp and attribution must match current time and actor or grantor';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'no_show' AND NEW.status = 'confirmed' THEN
    IF OLD.no_show_at IS NULL OR pg_catalog.now() - OLD.no_show_at > interval '24 hours' THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'no_show undo window of 24 hours has passed';
    END IF;
    IF NEW.no_show_at IS NOT NULL OR NEW.no_show_by IS NOT NULL THEN
      RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'undoing no_show must clear no_show_at and no_show_by';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'BOOKING_NO_SHOW_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'invalid booking no_show transition';
END $$;
REVOKE ALL ON FUNCTION ludy_crm.booking_no_show_guard() FROM PUBLIC;

DROP TRIGGER IF EXISTS booking_no_show_guard ON ludy_crm.booking;
CREATE TRIGGER booking_no_show_guard
  BEFORE INSERT OR UPDATE OF status, no_show_at, no_show_by ON ludy_crm.booking
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.booking_no_show_guard();
