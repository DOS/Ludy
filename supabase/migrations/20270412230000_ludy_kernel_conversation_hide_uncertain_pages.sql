-- SPDX-License-Identifier: AGPL-3.0-only
-- Tracks YouTube uncertain-comment pagination tokens across polls on channel_connection (#2331).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.channel_connection
  ADD COLUMN IF NOT EXISTS hide_uncertain_pages jsonb NOT NULL DEFAULT '{}'::jsonb;
GRANT UPDATE (hide_uncertain_pages) ON ludy_kernel.channel_connection TO ludy_tenant;
