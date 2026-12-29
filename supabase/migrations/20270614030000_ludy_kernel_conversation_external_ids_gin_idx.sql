-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Non-blocking partial GIN index for secondary external message ID lookup on multi-part outbound replies (#13812).

CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_external_ids_gin_idx
  ON ludy_kernel.conversation_message USING gin (external_message_ids)
  WHERE pg_catalog.cardinality(external_message_ids) > 0;
