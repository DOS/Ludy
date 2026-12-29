-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Mail keeps the Reply-To addresses of an email (#13785, Refs #13355), so an answer to a contact form or a
-- marketplace email reaches the person and not the noreply sender. Same shape as to_addresses: a JSON array of
-- {"email", "name"}. The constant default rewrites no row. Emails stored before this keep an empty list, which means
-- "answer the sender". The table's grants, RLS policies and triggers cover the new column. Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.message
  ADD COLUMN IF NOT EXISTS reply_to_addresses jsonb NOT NULL DEFAULT '[]'::jsonb;
