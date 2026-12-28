-- SPDX-License-Identifier: AGPL-3.0-only
-- Dy AI CSKH & Sales Automation Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
-- Add nullable internal JSONB triage metadata column `dy_triage` on `ludy_kernel.conversation`
-- to persist automatic safe internal lead intent, lead fit score (0-100), non-PII rationale,
-- and internal triage tags via Runtime.execute() (Owner Decision A2: zero outbound auto-send).
-- Kept separate from human-applied `intent`/`intent_set_by`/`intent_set_at` so
-- `ludy_kernel.conversation_intent_guard()` stays completely untouched.

ALTER TABLE ludy_kernel.conversation
  ADD COLUMN IF NOT EXISTS dy_triage jsonb
    CHECK (dy_triage IS NULL OR pg_catalog.jsonb_typeof(dy_triage) = 'object');

GRANT UPDATE (dy_triage) ON ludy_kernel.conversation TO ludy_tenant;
