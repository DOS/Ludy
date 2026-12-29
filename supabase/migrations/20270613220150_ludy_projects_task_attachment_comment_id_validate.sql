-- SPDX-License-Identifier: AGPL-3.0-only
-- Validate task_attachment_comment_fk added NOT VALID in 20270613220100_ludy_projects_task_attachment_comment_id.sql
-- in a separate transaction so the ACCESS EXCLUSIVE lock from ADD COLUMN is released before scanning (#13813).
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.task_attachment
  VALIDATE CONSTRAINT task_attachment_comment_fk;
