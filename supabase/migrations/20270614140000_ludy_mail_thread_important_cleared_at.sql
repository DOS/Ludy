-- SPDX-License-Identifier: AGPL-3.0-only
-- Track when a member manually clears ludy_mail.thread.is_important (Refs #14074)
-- so in-flight or retried AI triage cannot restore a cleared Important flag.
-- Idempotent metadata-only nullable column; existing table grants and RLS policies cover it.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_mail.thread
  ADD COLUMN IF NOT EXISTS is_important_cleared_at timestamptz;
