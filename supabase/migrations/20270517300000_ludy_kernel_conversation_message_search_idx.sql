-- SPDX-License-Identifier: AGPL-3.0-only
-- Inbox search without folding every message (#8202): kernel.conversation.list with a search text asked "does any message of this thread, folded, contain the text" by folding every body in the
-- org on every read (and the Inbox read the list again every few seconds). conversation_message_search_idx is a GIN index over the folded words of a body, the same search_vector the contacts'
-- and the finance search use, so the words of the typed text are found in the index and only those messages are then checked with the exact folded text. No stored column: the index
-- holds the expression, so no table rewrite and nothing for a writer to maintain.
-- ludy_kernel.conversation_message is not a hot table (the hot-table rule covers audit_event, the outbox and ludy_jobs). The build takes a lock that blocks writes to this table while it runs;
-- lock_timeout bounds the wait for that lock, not the build. Idempotent.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS conversation_message_search_idx
  ON ludy_kernel.conversation_message USING gin (ludy_kernel.search_vector(body));

ANALYZE ludy_kernel.conversation_message;
