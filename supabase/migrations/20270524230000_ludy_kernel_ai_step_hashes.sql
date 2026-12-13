-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel: prompt and toolset SHA-256 hash columns on ludy_kernel.ai_step (issue #7301, follow-up of #7279).
-- Idempotent forward migration; hashes only (lowercase 64-char hex SHA-256), never prompt or tool text.
-- Column privacy check posted on DOS/Ludy#7301 before this migration.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.ai_step
  ADD COLUMN IF NOT EXISTS prompt_hash text,
  ADD COLUMN IF NOT EXISTS toolset_hash text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.ai_step'::pg_catalog.regclass
      AND conname = 'ai_step_prompt_hash_check'
  ) THEN
    ALTER TABLE ludy_kernel.ai_step
      ADD CONSTRAINT ai_step_prompt_hash_check
      CHECK (prompt_hash IS NULL OR prompt_hash ~ '^[0-9a-f]{64}$');
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.ai_step'::pg_catalog.regclass
      AND conname = 'ai_step_toolset_hash_check'
  ) THEN
    ALTER TABLE ludy_kernel.ai_step
      ADD CONSTRAINT ai_step_toolset_hash_check
      CHECK (toolset_hash IS NULL OR toolset_hash ~ '^[0-9a-f]{64}$');
  END IF;
END $$;
