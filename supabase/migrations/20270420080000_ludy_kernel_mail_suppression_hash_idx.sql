-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Index all mail_suppression rows (live and lifted) by (org_id, to_hash, created_at DESC) outside a
-- transaction so opt_in_token_put and signup_form_confirm check post-request suppressions without scanning (#6327).
CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_suppression_org_hash_idx
  ON ludy_kernel.mail_suppression (org_id, to_hash, created_at DESC);
