-- SPDX-License-Identifier: AGPL-3.0-only
-- Server-side PostgreSQL event cache on ludy_kernel.member_coworker_thread (#13553):
--   * Adds cached_events (jsonb array, <= 200 events, <= 524,288 bytes) and cached_events_at (timestamptz)
--     so GET /api/orgs/:orgId/coworkers/:key/threads/:threadId/events serves cached threads in < 50ms
--     across cold browsers and devices while inheriting org_id PK, own_member_coworker_thread member-only
--     RLS, and org_purge automatically.
--   * Grants column-level UPDATE on (cached_events, cached_events_at) to ludy_tenant while preserving
--     immutability on ownership and external session binding columns.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.member_coworker_thread
  ADD COLUMN IF NOT EXISTS cached_events jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS cached_events_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.member_coworker_thread'::regclass
      AND conname = 'member_coworker_thread_cached_events_chk'
  ) THEN
    ALTER TABLE ludy_kernel.member_coworker_thread
      ADD CONSTRAINT member_coworker_thread_cached_events_chk
      CHECK (
        pg_catalog.jsonb_typeof(cached_events) = 'array'
        AND pg_catalog.jsonb_array_length(cached_events) <= 200
        AND pg_catalog.octet_length(cached_events::text) <= 524288
      ) NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.member_coworker_thread
    VALIDATE CONSTRAINT member_coworker_thread_cached_events_chk;
END $$;

GRANT UPDATE (cached_events, cached_events_at)
  ON ludy_kernel.member_coworker_thread TO ludy_tenant;
