-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #12306: validate NOT VALID constraints added on ludy_kernel.conversation_message in 20270606230000
-- in a separate transaction so only SHARE UPDATE EXCLUSIVE is held during table scans.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_message
  VALIDATE CONSTRAINT conversation_message_auto_reply_kind_ck;

ALTER TABLE ludy_kernel.conversation_message
  VALIDATE CONSTRAINT conversation_message_auto_reply_flag_ck;

ALTER TABLE ludy_kernel.conversation_message
  VALIDATE CONSTRAINT conversation_message_auto_reply_rule_fk;
