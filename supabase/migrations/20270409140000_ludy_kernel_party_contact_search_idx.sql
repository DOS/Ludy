-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (CRM contact search index use, issue #2255):
--   party_contact_search_idx     GIN over search_vector(name, email, phone, tax_code) so contact text/prefix search
--                                uses an index instead of folding four columns on every row per keystroke.
--   party_phone_key_pattern_idx  partial B-tree with text_pattern_ops on (org_id, phone_key(phone)) so typed phone
--                                prefix lookups (phone_key(phone) LIKE '0912%') use an index too (party_phone_key_idx
--                                uses default text ops and serves equality only).
-- Built with built-in GIN/B-tree and existing IMMUTABLE ludy_kernel functions; ludy_kernel.party is not a hot table.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS party_contact_search_idx
  ON ludy_kernel.party USING gin (
    ludy_kernel.search_vector(name || ' ' || COALESCE(email, '') || ' ' || COALESCE(phone, '') || ' ' || COALESCE(tax_code, ''))
  );

CREATE INDEX IF NOT EXISTS party_phone_key_pattern_idx
  ON ludy_kernel.party (org_id, ludy_kernel.phone_key(phone) text_pattern_ops)
  WHERE phone IS NOT NULL;

ANALYZE ludy_kernel.party;
