-- SPDX-License-Identifier: AGPL-3.0-only
-- Occasion campaign pack wake for Uy (#8177; ADR-0051 decision 13; owner decision 2026-12-12): one more line event type in the catalog of 20270119160000, in Social's namespace under its write scope.
--   social.occasion_ahead   the day of an occasion of the pack (Tết, 8/3, 20/10, Black Friday) is three weeks away   fields: occasion (tet, women_day, vietnam_women_day, black_friday), on (the occasion's day)
-- The occasion word and the day only: never a name, a post's text or a number. The coworker reads the rest through ludy_social_occasions and its other Social tools.
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files stay untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('social.occasion_ahead', 'ludy.social.draft',
   '{"occasion": ["tet", "women_day", "vietnam_women_day", "black_friday"], "on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
