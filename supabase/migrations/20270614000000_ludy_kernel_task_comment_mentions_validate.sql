-- SPDX-License-Identifier: AGPL-3.0-only
-- Validate task_comment_mentioned_user_ids_cap added NOT VALID in 20270613230000_ludy_kernel_task_comment_mentions.sql
-- in a separate transaction so the ACCESS EXCLUSIVE lock from ADD COLUMN is released before scanning (#13813).
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.task_comment
  VALIDATE CONSTRAINT task_comment_mentioned_user_ids_cap;
