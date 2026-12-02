-- SPDX-License-Identifier: AGPL-3.0-only
-- Cover refresh_next_at on active channel_connection rows scanned by ludy_kernel.channel_refresh_due (#5094, #4251).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS channel_connection_refresh_next_at_idx
  ON ludy_kernel.channel_connection (provider, expires_at)
  INCLUDE (refresh_next_at)
  WHERE status = 'active' AND expires_at IS NOT NULL;
