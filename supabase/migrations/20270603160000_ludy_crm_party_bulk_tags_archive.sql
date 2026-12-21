-- SPDX-License-Identifier: AGPL-3.0-only
-- Contacts & Companies bulk actions (#11198):
-- Extends CRM-owned ludy_crm.party_profile with bounded tags and soft-archive metadata
-- without altering shared ludy_kernel.party or ludy_kernel.org_purge.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.party_profile
  ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}'::text[]
    CHECK (pg_catalog.coalesce(pg_catalog.array_length(tags, 1), 0) <= 50),
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS archived_by uuid;

CREATE INDEX IF NOT EXISTS party_profile_tags_gin_idx
  ON ludy_crm.party_profile USING gin (tags);

CREATE INDEX IF NOT EXISTS party_profile_archived_idx
  ON ludy_crm.party_profile (org_id, party_id)
  WHERE archived_at IS NOT NULL;

GRANT UPDATE (tags, archived_at, archived_by)
  ON ludy_crm.party_profile TO ludy_tenant;
