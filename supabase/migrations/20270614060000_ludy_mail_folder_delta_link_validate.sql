-- SPDX-License-Identifier: AGPL-3.0-only
-- Validate folder_delta_link_ck added NOT VALID in 20270614050000_ludy_mail_folder_delta_link.sql
-- in a separate transaction so the ACCESS EXCLUSIVE lock from ADD COLUMN is released before scanning (#13917).
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.folder
  VALIDATE CONSTRAINT folder_delta_link_ck;
