-- SPDX-License-Identifier: AGPL-3.0-only
-- Expand Email drip sequence trigger kinds for CRM lifecycle events (tag_added, deal_won, deal_lost)
-- and manual/API enrollment (manual_api), plus strictly bounded trigger_config JSONB (#11817).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Add nullable trigger_config column and expand trigger_kind CHECK on ludy_email.sequence
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.sequence
  ADD COLUMN IF NOT EXISTS trigger_config jsonb;

ALTER TABLE ludy_email.sequence
  DROP CONSTRAINT IF EXISTS sequence_trigger_kind_check;

ALTER TABLE ludy_email.sequence
  DROP CONSTRAINT IF EXISTS sequence_trigger_kind_ck;

ALTER TABLE ludy_email.sequence
  ADD CONSTRAINT sequence_trigger_kind_ck
  CHECK (trigger_kind IN ('topic_subscribed', 'tag_added', 'deal_won', 'deal_lost', 'manual_api'));

ALTER TABLE ludy_email.sequence
  DROP CONSTRAINT IF EXISTS sequence_trigger_config_ck;

ALTER TABLE ludy_email.sequence
  ADD CONSTRAINT sequence_trigger_config_ck
  CHECK (
    (
      trigger_kind IN ('topic_subscribed', 'manual_api')
      AND trigger_config IS NULL
    )
    OR (
      trigger_kind = 'tag_added'
      AND trigger_config IS NOT NULL
      AND pg_catalog.jsonb_typeof(trigger_config) = 'object'
      AND pg_catalog.pg_column_size(trigger_config) <= 256
      AND trigger_config ? 'tag'
      AND (trigger_config - 'tag') = '{}'::jsonb
      AND pg_catalog.jsonb_typeof(trigger_config -> 'tag') = 'string'
      AND pg_catalog.char_length(trigger_config ->> 'tag') BETWEEN 1 AND 50
      AND (trigger_config ->> 'tag') = pg_catalog.btrim(trigger_config ->> 'tag')
      AND (trigger_config ->> 'tag') !~ '[[:cntrl:]]'
    )
    OR (
      trigger_kind IN ('deal_won', 'deal_lost')
      AND (
        trigger_config IS NULL
        OR (
          pg_catalog.jsonb_typeof(trigger_config) = 'object'
          AND pg_catalog.pg_column_size(trigger_config) <= 256
          AND trigger_config ? 'stageId'
          AND (trigger_config - 'stageId') = '{}'::jsonb
          AND pg_catalog.jsonb_typeof(trigger_config -> 'stageId') = 'string'
          AND (trigger_config ->> 'stageId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        )
      )
    )
  );

GRANT UPDATE (
  trigger_config
) ON TABLE ludy_email.sequence TO ludy_tenant;

-- Partial index for fast active CRM trigger lookup per org and trigger kind.
CREATE INDEX IF NOT EXISTS sequence_active_trigger_idx
  ON ludy_email.sequence (org_id, trigger_kind)
  WHERE status = 'active';
