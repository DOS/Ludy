-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Non-blocking partial index supporting ON DELETE SET NULL (auto_reply_rule_id) on conversation_message (#12306, Wave E4).

CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_auto_reply_rule_fk_idx
  ON ludy_kernel.conversation_message (org_id, auto_reply_rule_id)
  WHERE auto_reply_rule_id IS NOT NULL;
