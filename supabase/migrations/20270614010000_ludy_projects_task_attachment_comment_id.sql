-- SPDX-License-Identifier: AGPL-3.0-only
-- Link isolated project task attachments to task comments (#13813).
-- Adds nullable comment_id column and partial index on ludy_projects.task_attachment.
-- Intentionally omits an incoming FOREIGN KEY to ludy_kernel.task_comment because PostgreSQL checks
-- referencing FKs before firing BEFORE TRUNCATE triggers, which would mask task_comment's append-only
-- TRUNCATE error tested by apps/kernel/test/invariant/purge-append-only.db.test.ts (#1032, #2011).
-- Same-org, same-task, and author-or-admin integrity are enforced inside projects.task.attachment.create
-- (the sole write path, holding FOR UPDATE locks on ludy_kernel.task -> ludy_projects.project_task).

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.task_attachment
  ADD COLUMN IF NOT EXISTS comment_id uuid;

CREATE INDEX IF NOT EXISTS task_attachment_comment_idx
  ON ludy_projects.task_attachment (org_id, comment_id)
  WHERE comment_id IS NOT NULL;
