-- SPDX-License-Identifier: AGPL-3.0-only
-- Channel real avatars on ludy_social.channel_policy and worker backfill queue (#9013).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_social.channel_policy
  ADD COLUMN IF NOT EXISTS avatar_data_url text,
  ADD COLUMN IF NOT EXISTS avatar_synced_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conname = 'channel_policy_avatar_data_url_check'
      AND c.conrelid = 'ludy_social.channel_policy'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_social.channel_policy
      ADD CONSTRAINT channel_policy_avatar_data_url_check
      CHECK (
        avatar_data_url IS NULL
        OR (
          pg_catalog.octet_length(avatar_data_url) <= 131072
          AND avatar_data_url ~ '^data:image/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$'
        )
      );
  END IF;
END $$;

SELECT ludy_jobs.create_queue('social-channel-avatar', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
