-- SPDX-License-Identifier: AGPL-3.0-only
-- Uy AI Ads Autopilot Slice 2 (#13467, Epic #13363, docs/plan/ads-autopilot.md):
-- Add two nullable internal JSONB columns on existing ludy_ads tables (no new table required):
--   1. ludy_ads.ad_flag_setting.optimization_guardrails: org-configurable CPA/ROAS & creative-fatigue
--      thresholds (NULL = Vietnam OPC/SME zero-setup defaults). Inherits owner/admin/system write RLS.
--   2. ludy_ads.ad_account.optimization_snapshot: idempotently persisted evaluation snapshot of
--      CPA/ROAS performance, creative fatigue signals, and 1-tap VND optimization proposals written
--      exclusively via Runtime.execute() (Owner Decision A2: zero auto-spend or live ad mutation).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.ad_flag_setting
  ADD COLUMN IF NOT EXISTS optimization_guardrails jsonb
    CHECK (optimization_guardrails IS NULL OR pg_catalog.jsonb_typeof(optimization_guardrails) = 'object');

GRANT UPDATE (optimization_guardrails) ON ludy_ads.ad_flag_setting TO ludy_tenant;

ALTER TABLE ludy_ads.ad_account
  ADD COLUMN IF NOT EXISTS optimization_snapshot jsonb
    CHECK (optimization_snapshot IS NULL OR pg_catalog.jsonb_typeof(optimization_snapshot) = 'object');

GRANT UPDATE (optimization_snapshot) ON ludy_ads.ad_account TO ludy_tenant;
