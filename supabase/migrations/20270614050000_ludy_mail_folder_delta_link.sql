-- SPDX-License-Identifier: AGPL-3.0-only
-- Store per-folder Microsoft Graph deltaLink / nextLink on ludy_mail.folder (#13917, Refs #13355, ADR-0071)
-- so mailboxes with many custom folders never hit the 64K mailbox sync_cursor limit or evict folder sync state.
-- Mirrors imap_uidvalidity / imap_uidnext / imap_highestmodseq; never exposed in client folder DTOs or exports.
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.folder
  ADD COLUMN IF NOT EXISTS delta_link text;

-- Validation runs in 20270614060000_ludy_mail_folder_delta_link_validate.sql so the ACCESS EXCLUSIVE
-- lock from ADD COLUMN is released before scanning existing rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_mail.folder'::pg_catalog.regclass
      AND conname = 'folder_delta_link_ck'
  ) THEN
    ALTER TABLE ludy_mail.folder
      ADD CONSTRAINT folder_delta_link_ck
      CHECK (delta_link IS NULL OR pg_catalog.char_length(delta_link) <= 8192) NOT VALID;
  END IF;
END $$;
