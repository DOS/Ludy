-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 46 (#8019, Refs #3318, #3319): custom Zalo/Email reminder message templates
-- per contract category stored on ludy_sign.reminder_settings.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.reminder_settings
  ADD COLUMN IF NOT EXISTS reminder_templates_json jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(reminder_templates_json) = 'object');
