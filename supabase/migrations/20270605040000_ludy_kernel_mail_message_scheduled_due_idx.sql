-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Issue #11819: non-blocking partial index on ludy_kernel.mail_message for due scheduled dispatch.
CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_message_scheduled_due_idx
  ON ludy_kernel.mail_message (scheduled_at)
  WHERE status = 'scheduled';
