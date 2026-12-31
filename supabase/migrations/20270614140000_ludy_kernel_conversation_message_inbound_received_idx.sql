-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#13725, follow-up of #13694 / PR #13712): partial index for inbound email turn lookups in
-- modules/crm/src/sales-week.ts (both the weekly window scan and the preceding inbound turn lookup), ordered by
-- (received_at DESC, seq DESC) to match the query's range predicate and ORDER BY without scanning a thread's history.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_inbound_received_idx ON ludy_kernel.conversation_message (org_id, conversation_id, received_at DESC, seq DESC) WHERE direction = 'in';
