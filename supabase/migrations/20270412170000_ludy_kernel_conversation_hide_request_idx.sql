-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Partial index on active comment hide requests (#2331 item 6) built concurrently outside any transaction so
-- conversation_message reads and writes are never blocked during rollout.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_hide_request_idx
  ON ludy_kernel.conversation_message (org_id, id)
  WHERE hide_request IS NOT NULL;
