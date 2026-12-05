-- SPDX-License-Identifier: AGPL-3.0-only
-- Email's wake rules for Uy (#6441, scope 3 of the issue; epic #3857, #3862; ADR-0051 decision 13): two more line event types in the catalog of 20270119160000, in Engage's namespace under `ludy.engage.write`,
-- the scope of the Email send proposal. Ids and days only: never a campaign's name or subject, a recipient or a count (the coworker reads the detail back through `ludy_email_campaigns` and
-- `ludy_email_campaign_results`).
--   engage.email_campaign_sent       a campaign finished sending in the last week            fields: campaign_id, sent_on
--   engage.email_marketing_paused    the org's marketing guard paused all campaigns         fields: subject_id (the org's own id), paused_on
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal. The key checks of 20270122200000 already take the `engage_` prefix.
-- Idempotent (insert on conflict do nothing); applied files untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.email_campaign_sent', 'ludy.engage.write',
   '{"campaign_id": "id", "sent_on": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('engage.email_marketing_paused', 'ludy.engage.write',
   '{"subject_id": "id", "paused_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
