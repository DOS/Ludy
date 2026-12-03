-- ludy:concurrent-index
-- SPDX-License-Identifier: AGPL-3.0-only
-- Speeds up YouTube history polls checking and rotating hide_uncertain comments without scanning conversation_message (#2331).
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_hide_uncertain_idx
  ON ludy_kernel.conversation_message (org_id, channel_connection_id, id)
  WHERE hide_uncertain = true AND NOT hide_uncheckable AND kind = 'comment_thread' AND direction = 'in' AND external_message_id IS NOT NULL;
