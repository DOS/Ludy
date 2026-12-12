-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#8202): the Inbox search looks through the newest messages of the org, newest first, and stops at a window (kernel.conversation.list with a search text). Every index on
-- ludy_kernel.conversation_message starts with (org_id, conversation_id ...) or (org_id, channel_connection_id), so an org-wide newest-first read sorted every message of the org first;
-- this one gives that order straight off the index and stops at the window. Columns only, built-in btree, so it is built CONCURRENTLY like conversation_message_recent_idx.
CREATE INDEX CONCURRENTLY IF NOT EXISTS conversation_message_org_recent_idx ON ludy_kernel.conversation_message (org_id, sent_at DESC, id DESC);
