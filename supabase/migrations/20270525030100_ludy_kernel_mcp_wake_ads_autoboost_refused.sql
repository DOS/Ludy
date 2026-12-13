-- SPDX-License-Identifier: AGPL-3.0-only
-- Automated Boost actionable refusal wake event for Uy (#8427; follow-up of #8423 / #8201; ADR-0051 decision 13):
--   ads.autoboost_refused   an automated Boost rule refused a qualifying post for its own actionable reason (`link_needed` or `missing_field`)
--   fields: rule_id, ad_account_id, post_id, reason (`link_needed`, `missing_field`), refused_on (Vietnam calendar day)
-- Ids, closed reason word, and Vietnam calendar day only: never post text, headlines, links, account names, or PII.
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files stay untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('ads.autoboost_refused', 'ludy.ads.draft',
   '{"rule_id": "id", "ad_account_id": "id", "post_id": "id", "reason": ["link_needed", "missing_field"], "refused_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
