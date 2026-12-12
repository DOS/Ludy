-- SPDX-License-Identifier: AGPL-3.0-only
-- Customer due-back wake event for Dy (#8179; ADR-0051 decision 13; owner decision 2026-12-12):
--   engage.customer_due_back  customer due back for a booking event type (personal gap + 7 days or event_type.due_back_days)
--   fields: party_id, event_type_id, last_booking_id, due_on (Vietnam calendar day)
-- Ids and Vietnam calendar day only: never customer names, contact details, booking notes, or event type titles.
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files stay untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.customer_due_back', 'ludy.engage.write',
   '{"party_id": "id", "event_type_id": "id", "last_booking_id": "id", "due_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
