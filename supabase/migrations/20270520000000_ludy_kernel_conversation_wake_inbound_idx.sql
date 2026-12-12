-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#8202, P8): kernel.wake.conversations reads, per org and every five minutes per grant, the new threads whose last customer message is at or after a cut (and the ones with none), and
-- only for those runs its per-thread lateral read. The only index of that shape, conversation_new_inbound_idx, has no org_id, so each pass visited every new thread of the org. The same partial
-- predicate (status = 'new'), keyed by (org_id, last_inbound_at), serves both ranges (a >= range and IS NULL) of the two-branch read. Columns only, built-in btree: built CONCURRENTLY.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_wake_inbound_idx ON ludy_kernel.conversation (org_id, last_inbound_at) WHERE status = 'new';
