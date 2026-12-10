-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 42 (#7965, Refs #3318, #3319): deterministic VND monetary threshold
-- pre-send owner/director approval settings on ludy_sign.reminder_settings.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.reminder_settings
  ADD COLUMN IF NOT EXISTS approval_threshold_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS approval_threshold_vnd numeric(18,0) NULL CHECK (approval_threshold_vnd IS NULL OR approval_threshold_vnd > 0);
