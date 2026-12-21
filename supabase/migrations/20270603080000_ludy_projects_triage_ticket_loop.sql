-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 35B S1 (#10805): Engage Inbox (Zalo OA / Messenger) & Email <-> Project Triage 2-Way Ticket Loop Backend.
-- Adds strictly non-PII channel, message-anchor, SLA, and client-notification tracking columns on
-- ludy_projects.project_triage_item, backfills existing rows, keeps public intake inserts stamped as 'portal',
-- and adds 3 targeted indexes. Never stores contact names on project_triage_item (hydrated live under caller RLS).

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_triage_item
  ADD COLUMN IF NOT EXISTS source_channel text NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS source_message_id uuid,
  ADD COLUMN IF NOT EXISTS sla_due_at timestamptz,
  ADD COLUMN IF NOT EXISTS client_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS client_notified_by uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'project_triage_item_source_channel_ck'
      AND conrelid = 'ludy_projects.project_triage_item'::regclass
  ) THEN
    ALTER TABLE ludy_projects.project_triage_item
      ADD CONSTRAINT project_triage_item_source_channel_ck
      CHECK (source_channel IN ('zalo', 'messenger', 'email', 'whatsapp', 'portal', 'manual', 'other'));
  END IF;
END
$$;

-- Backfill existing rows from source_type and (for kernel.conversation) channel_connection.provider.
UPDATE ludy_projects.project_triage_item AS pti
SET source_channel = CASE
  WHEN pti.source_type = 'projects.intake_form' THEN 'portal'
  WHEN pti.source_type = 'manual' THEN 'manual'
  WHEN pti.source_type = 'kernel.conversation' THEN COALESCE(
    (
      SELECT CASE cc.provider
        WHEN 'zalo_oa' THEN 'zalo'
        WHEN 'facebook_page' THEN 'messenger'
        WHEN 'email' THEN 'email'
        WHEN 'whatsapp' THEN 'whatsapp'
        ELSE 'other'
      END
      FROM ludy_kernel.conversation AS c
      JOIN ludy_kernel.channel_connection AS cc
        ON cc.org_id = c.org_id
       AND cc.id = c.channel_connection_id
      WHERE c.org_id = pti.org_id
        AND c.id = pti.source_id
      LIMIT 1
    ),
    'other'
  )
  ELSE 'other'
END
WHERE pti.source_channel = 'manual'
  AND pti.source_type <> 'manual';

-- Stamp 'portal' automatically when public intake form submissions insert with the default source_channel.
CREATE OR REPLACE FUNCTION ludy_projects.project_triage_item_default_channel_tr()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.source_type = 'projects.intake_form' AND NEW.source_channel = 'manual' THEN
    NEW.source_channel := 'portal';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_projects.project_triage_item_default_channel_tr()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_triage_item_default_channel ON ludy_projects.project_triage_item;
CREATE TRIGGER project_triage_item_default_channel
  BEFORE INSERT ON ludy_projects.project_triage_item
  FOR EACH ROW
  EXECUTE FUNCTION ludy_projects.project_triage_item_default_channel_tr();

-- Targeted indexes on non-hot ludy_projects.project_triage_item for conversation badge lookups,
-- channel/status inbox filtering, and ready-to-notify Today alerts.
CREATE INDEX IF NOT EXISTS idx_project_triage_item_conversation
  ON ludy_projects.project_triage_item (org_id, source_type, source_id, created_at DESC)
  WHERE source_type = 'kernel.conversation' AND source_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_project_triage_item_channel_status
  ON ludy_projects.project_triage_item (org_id, project_id, source_channel, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_project_triage_item_client_notify_pending
  ON ludy_projects.project_triage_item (org_id, project_id, created_at DESC, id DESC)
  WHERE source_type = 'kernel.conversation'
    AND client_notified_at IS NULL
    AND (accepted_task_id IS NOT NULL OR merged_into_task_id IS NOT NULL);
