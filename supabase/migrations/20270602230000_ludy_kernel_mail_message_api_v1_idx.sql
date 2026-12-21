-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Issue #10369: non-blocking partial index on ludy_kernel.mail_message supporting
-- bounded 30-day counts and recent status queries in ludy_email.mcp_api_v1_messages.
CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_message_api_v1_created_idx
  ON ludy_kernel.mail_message (org_id, created_at DESC, id DESC)
  WHERE source = 'email.api_v1';
