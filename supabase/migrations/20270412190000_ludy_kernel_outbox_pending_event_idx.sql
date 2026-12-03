-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Index on ludy_kernel.outbox_pending (org_id, event_id) (#2331 item 6) built concurrently outside any transaction
-- so stale-hide checks verify whether a hide request's queued outbox event is still pending by exact index lookup
-- instead of scanning outbox_pending. Built-in btree only.
CREATE INDEX CONCURRENTLY IF NOT EXISTS outbox_pending_event_idx
  ON ludy_kernel.outbox_pending (org_id, event_id);
