-- SPDX-License-Identifier: AGPL-3.0-only
-- Validate message_reply_to_addresses_check added NOT VALID in 20270613200000_ludy_mail_message_reply_to.sql
-- in a separate transaction so the ACCESS EXCLUSIVE lock from ADD COLUMN is released before scanning (#13785).
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.message
  VALIDATE CONSTRAINT message_reply_to_addresses_check;
