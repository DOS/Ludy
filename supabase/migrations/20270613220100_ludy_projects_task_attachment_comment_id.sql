-- SPDX-License-Identifier: AGPL-3.0-only
-- Link isolated project task attachments to task comments (#13813).
-- Adds nullable comment_id FK (NOT VALID, validated in 20270613220150_ludy_projects_task_attachment_comment_id_validate.sql)
-- and partial index on ludy_projects.task_attachment.
-- Composite FK enforces same org_id and uses ON DELETE SET NULL (comment_id) because
-- org_purge deletes ludy_kernel.task_comment before collecting/deleting ludy_projects.task_attachment.
-- projects.task.attachment.create also enforces matching task_id and comment author or org owner/admin.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.task_attachment
  ADD COLUMN IF NOT EXISTS comment_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
     WHERE c.conname = 'task_attachment_comment_fk'
       AND c.conrelid = 'ludy_projects.task_attachment'::regclass
  ) THEN
    ALTER TABLE ludy_projects.task_attachment
      ADD CONSTRAINT task_attachment_comment_fk
      FOREIGN KEY (org_id, comment_id)
      REFERENCES ludy_kernel.task_comment (org_id, id)
      ON DELETE SET NULL (comment_id)
      NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS task_attachment_comment_idx
  ON ludy_projects.task_attachment (org_id, comment_id)
  WHERE comment_id IS NOT NULL;
