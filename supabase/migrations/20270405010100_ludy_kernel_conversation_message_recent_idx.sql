-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#5264, follow-up of #4994 SG2): loadCustomerReplied (modules/crm/src/attention.ts) reads, for each thread of its page, the newest few messages
-- in the order sent_at DESC, seq DESC, id DESC. The only index on (org_id, conversation_id) is ordered by seq, so each lateral read sorted every message of
-- the thread first; this index gives that order straight off the index and stops at the message limit.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_recent_idx ON ludy_kernel.conversation_message (org_id, conversation_id, sent_at DESC, seq DESC, id DESC);
