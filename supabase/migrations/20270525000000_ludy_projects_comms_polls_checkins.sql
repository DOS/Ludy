-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 18D Slice 1 (Refs #8655, #8654): Project Comms Quick Polls & Async Check-ins
-- Adds nullable bounded poll and checkin JSONB columns, mutual-exclusion / scheduled-draft
-- CHECK constraints, and partial indexes on ludy_projects.project_comms_message.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_comms_message
  ADD COLUMN IF NOT EXISTS poll jsonb,
  ADD COLUMN IF NOT EXISTS checkin jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'ludy_projects'
       AND c.relname = 'project_comms_message'
       AND con.conname = 'project_comms_message_poll_check'
  ) THEN
    ALTER TABLE ludy_projects.project_comms_message
      ADD CONSTRAINT project_comms_message_poll_check
      CHECK (
        poll IS NULL
        OR (pg_catalog.jsonb_typeof(poll) = 'object' AND pg_catalog.octet_length(poll::text) <= 32768)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'ludy_projects'
       AND c.relname = 'project_comms_message'
       AND con.conname = 'project_comms_message_checkin_check'
  ) THEN
    ALTER TABLE ludy_projects.project_comms_message
      ADD CONSTRAINT project_comms_message_checkin_check
      CHECK (
        checkin IS NULL
        OR (pg_catalog.jsonb_typeof(checkin) = 'object' AND pg_catalog.octet_length(checkin::text) <= 16384)
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint con
      JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'ludy_projects'
       AND c.relname = 'project_comms_message'
       AND con.conname = 'project_comms_message_structured_exclusive_check'
  ) THEN
    ALTER TABLE ludy_projects.project_comms_message
      ADD CONSTRAINT project_comms_message_structured_exclusive_check
      CHECK (
        (poll IS NULL OR checkin IS NULL)
        AND (scheduled_for IS NULL OR (poll IS NULL AND checkin IS NULL))
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_project_comms_message_poll
  ON ludy_projects.project_comms_message (org_id, project_id, created_at DESC, id DESC)
  WHERE poll IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_project_comms_message_checkin
  ON ludy_projects.project_comms_message (org_id, project_id, created_at DESC, id DESC)
  WHERE checkin IS NOT NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_project_comms_message_linked_task
  ON ludy_projects.project_comms_message (org_id, project_id, linked_task_id)
  WHERE linked_task_id IS NOT NULL AND deleted_at IS NULL;
