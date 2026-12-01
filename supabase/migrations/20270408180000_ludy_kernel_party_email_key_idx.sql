-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Ludy kernel (#5264, follow-up of #4994 SG2): sign.signals.opened (modules/sign/src/signals.ts) matches a signer to a contact by
-- pg_catalog.lower(pg_catalog.btrim(email)) within the org, with p.email IS NOT NULL in the query. With no index on that expression each signer read
-- every party of the org; this partial expression index answers the match by lookup. Built-in btree, pg_catalog functions only.
CREATE INDEX CONCURRENTLY IF NOT EXISTS party_email_key_idx ON ludy_kernel.party (org_id, pg_catalog.lower(pg_catalog.btrim(email))) WHERE email IS NOT NULL;
