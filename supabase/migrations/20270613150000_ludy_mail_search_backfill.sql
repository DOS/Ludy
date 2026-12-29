-- SPDX-License-Identifier: AGPL-3.0-only
-- Index the emails stored before 20270613140000_ludy_mail_search_fold.sql for search without accents and by recipient
-- (#13745, Refs #13355). A file of its own: the UPDATE locks only the rows it rewrites, so new emails and new drafts
-- are still written while it runs; a change to an email already stored waits until it commits.
-- Idempotent. search_tsv is not in the trigger's column list, so nothing is computed twice.
SET LOCAL lock_timeout = '2s';

UPDATE ludy_mail.message
   SET search_tsv = ludy_mail.message_search_vector(
         subject, from_address, from_name, to_addresses, cc_addresses, body_text
       );
