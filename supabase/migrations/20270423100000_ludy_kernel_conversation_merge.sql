-- SPDX-License-Identifier: AGPL-3.0-only
-- The columns kernel.conversation.merge moves when it folds one thread of a connection into another (#3139): a message
-- takes the other thread's id and the next seq numbers, a note follows its thread, and a private-reply thread keeps its
-- parent. Nothing else changes grants: a merge is a system command, and the tenant roles still cannot move a row between orgs
-- (org_id stays outside the grant, and the composite foreign keys hold the connection and kind the same).
SET LOCAL lock_timeout = '2s';

GRANT UPDATE (conversation_id, seq) ON ludy_kernel.conversation_message TO ludy_tenant;
GRANT UPDATE (conversation_id) ON ludy_kernel.conversation_note TO ludy_tenant;
GRANT UPDATE (parent_conversation_id) ON ludy_kernel.conversation TO ludy_tenant;
