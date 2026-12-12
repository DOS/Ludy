-- SPDX-License-Identifier: AGPL-3.0-only
-- Customer due-back reminder per booking type (#8179; plan docs/plan/crm.md section 12):
--   1. ludy_crm.event_type.due_back_days: optional nullable positive cadence (1 to 365 days) overriding
--      a customer's personal previous gap (and applying even after a single attended booking).
--   2. ludy_crm.booking.due_back_snoozed_until: optional nullable snooze timestamp on the customer's
--      latest attended booking so owners/admins can snooze a due-back item without a separate table.
--   3. booking_due_back_idx: composite partial index over verified confirmed bookings so the due-back
--      rule query reads indexed columns cleanly within the wake page limits.
-- Both tables already grant SELECT, INSERT, UPDATE to ludy_tenant and are covered by org_purge and
-- offboarding. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.event_type
  ADD COLUMN IF NOT EXISTS due_back_days integer;

ALTER TABLE ludy_crm.event_type
  DROP CONSTRAINT IF EXISTS event_type_due_back_days_check;
ALTER TABLE ludy_crm.event_type
  ADD CONSTRAINT event_type_due_back_days_check
  CHECK (due_back_days IS NULL OR (due_back_days >= 1 AND due_back_days <= 365));

ALTER TABLE ludy_crm.booking
  ADD COLUMN IF NOT EXISTS due_back_snoozed_until timestamptz;

CREATE INDEX IF NOT EXISTS booking_due_back_idx
  ON ludy_crm.booking (org_id, event_type_id, party_id, ends_at DESC)
  WHERE status = 'confirmed' AND party_id IS NOT NULL AND party_unverified = false;
