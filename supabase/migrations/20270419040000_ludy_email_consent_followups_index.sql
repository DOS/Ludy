-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Build partial index over unconsumed ludy_email.opt_in_token rows outside a transaction (#6327).
CREATE INDEX CONCURRENTLY IF NOT EXISTS opt_in_token_pending_lookup_idx
  ON ludy_email.opt_in_token (org_id, contact_point_id, topic_id)
  WHERE consumed_at IS NULL;
