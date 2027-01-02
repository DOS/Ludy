-- SPDX-License-Identifier: AGPL-3.0-only
-- Track exact maintenance transition timestamp on ludy_projects.project_equipment_assets
-- so editing metadata (name, vendor, notes) on an asset in maintenance does not reset
-- daysInMaintenance in the Projects Equipment Advisor (Refs #12992).
-- Idempotent metadata-only nullable column; existing table grants and RLS policies cover it.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_projects.project_equipment_assets
  ADD COLUMN IF NOT EXISTS maintenance_started_at timestamptz;

UPDATE ludy_projects.project_equipment_assets
   SET maintenance_started_at = updated_at
 WHERE status = 'maintenance'
   AND maintenance_started_at IS NULL;
