-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Build partial indexes over unconsumed ludy_email.opt_in_token rows outside a transaction (#6327).
CREATE INDEX CONCURRENTLY IF NOT EXISTS opt_in_token_pending_lookup_idx
  ON ludy_email.opt_in_token (org_id, contact_point_id, topic_id)
  WHERE consumed_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS opt_in_token_pending_to_hash_idx
  ON ludy_email.opt_in_token (org_id, to_hash)
  WHERE consumed_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS opt_in_token_pending_null_hash_idx
  ON ludy_email.opt_in_token (org_id, expires_at)
  WHERE consumed_at IS NULL AND to_hash IS NULL;
