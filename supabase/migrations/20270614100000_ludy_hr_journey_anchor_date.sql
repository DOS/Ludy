-- SPDX-License-Identifier: AGPL-3.0-only
-- Persist custom anchor_date on ludy_hr.employee_journey_item (Refs #13749, #13685).
-- Nullable date column; NULL means re-reads fall back to the default anchor date
-- (earliest employment effective_from for onboarding, ended_on for exit).
-- Existing RLS policies (le_scope, mcp_sealed_closed, member_vy_sealed_closed,
-- employee_journey_item_select/insert/update/delete) and table-level SELECT/INSERT/DELETE
-- grants cover the new column; ludy_tenant has no UPDATE grant on anchor_date.
-- Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_journey_item
  ADD COLUMN IF NOT EXISTS anchor_date date NULL;
