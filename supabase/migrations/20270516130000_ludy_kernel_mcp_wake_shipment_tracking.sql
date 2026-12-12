-- SPDX-License-Identifier: AGPL-3.0-only
-- GHN shipment tracking wake events for Dy (#8176; ADR-0051 decision 13; owner decision 2026-12-12):
--   engage.shipment_update  a GHN shipment reached a new tracking status   fields: order_id, shipment_id, status (closed enum), on (Vietnam day)
--   engage.order_unshipped  a confirmed sales order has no shipment >24h   fields: order_id, confirmed_on (Vietnam day)
-- Ids, Vietnam days, and closed enum words only: never customer names, addresses, tracking codes, or notes.
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files stay untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.shipment_update', 'ludy.engage.write',
   '{"order_id": "id", "shipment_id": "id", "status": ["picking", "in_transit", "delivering", "delivery_failed", "delivered", "returning", "returned", "cancelled", "lost"], "on": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('engage.order_unshipped', 'ludy.engage.write',
   '{"order_id": "id", "confirmed_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
