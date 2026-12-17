-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy CRM (#9313): partial btree index on ludy_kernel.outbox_event for crm.dy_bundle.generate_requested so
-- crm.dy_bundle.evaluate, crm.dy_bundle.queue_generate, and crm.dy_bundle.generate_source probe recent in-flight
-- generation events per org without scanning the hot outbox table. Built-in btree only, CONCURRENTLY.
CREATE INDEX CONCURRENTLY IF NOT EXISTS outbox_event_dy_bundle_gen_idx
  ON ludy_kernel.outbox_event (org_id, created_at DESC)
  WHERE type = 'crm.dy_bundle.generate_requested';
