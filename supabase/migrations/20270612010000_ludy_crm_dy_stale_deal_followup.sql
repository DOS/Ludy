-- SPDX-License-Identifier: AGPL-3.0-only
-- Dy AI CSKH & Sales Automation Slice 2 (#13463, docs/plan/dy-cskh-sales-automation.md):
-- 1. Add nullable `dy_stale_followup_days` on `ludy_crm.deal_setting` (1..60, NULL defaults to 5 days
--    out of the box for OPC/SME use without altering existing `stale_days` 7..60 / default 14 rule #2381).
-- 2. Add nullable internal JSONB metadata column `dy_stale_triage` on `ludy_crm.deal` to persist
--    automatic safe internal stale-deal priority, internal tags, idle days, and activity watermark via
--    Runtime.execute() (Owner Decision A2: safe internal write; zero outbound auto-send).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal_setting
  ADD COLUMN IF NOT EXISTS dy_stale_followup_days smallint;
ALTER TABLE ludy_crm.deal_setting
  DROP CONSTRAINT IF EXISTS deal_setting_dy_stale_followup_days_check;
ALTER TABLE ludy_crm.deal_setting
  ADD CONSTRAINT deal_setting_dy_stale_followup_days_check
  CHECK (dy_stale_followup_days IS NULL OR (dy_stale_followup_days BETWEEN 1 AND 60));

GRANT UPDATE (dy_stale_followup_days) ON ludy_crm.deal_setting TO ludy_tenant;

ALTER TABLE ludy_crm.deal
  ADD COLUMN IF NOT EXISTS dy_stale_triage jsonb;
ALTER TABLE ludy_crm.deal
  DROP CONSTRAINT IF EXISTS deal_dy_stale_triage_check;
ALTER TABLE ludy_crm.deal
  ADD CONSTRAINT deal_dy_stale_triage_check
  CHECK (dy_stale_triage IS NULL OR pg_catalog.jsonb_typeof(dy_stale_triage) = 'object');

GRANT UPDATE (dy_stale_triage) ON ludy_crm.deal TO ludy_tenant;
