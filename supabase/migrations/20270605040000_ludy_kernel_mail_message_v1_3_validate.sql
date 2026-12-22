-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #11819: validate NOT VALID CHECK constraints added on ludy_kernel.mail_message in 20270605000000
-- in a separate transaction so only SHARE UPDATE EXCLUSIVE is held during table scans.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.mail_message
  VALIDATE CONSTRAINT mail_message_status_check;

ALTER TABLE ludy_kernel.mail_message
  VALIDATE CONSTRAINT mail_message_scheduled_ck;

ALTER TABLE ludy_kernel.mail_message
  VALIDATE CONSTRAINT mail_message_tags_array_ck;
