-- SPDX-License-Identifier: AGPL-3.0-only
-- Task comment @mentions (#13813).
-- Adds mentioned_user_ids to append-only ludy_kernel.task_comment (capped at 20 UUIDs, no NULLs, default '{}').
-- Added NOT VALID here and validated in 20270613220050_ludy_kernel_task_comment_mentions_validate.sql.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.task_comment
  ADD COLUMN IF NOT EXISTS mentioned_user_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conname = 'task_comment_mentioned_user_ids_cap'
       AND c.conrelid = 'ludy_kernel.task_comment'::regclass
  ) THEN
    ALTER TABLE ludy_kernel.task_comment
      ADD CONSTRAINT task_comment_mentioned_user_ids_cap
      CHECK (
        pg_catalog.cardinality(mentioned_user_ids) <= 20
        AND pg_catalog.array_position(mentioned_user_ids, NULL) IS NULL
      ) NOT VALID;
  END IF;
END $$;
