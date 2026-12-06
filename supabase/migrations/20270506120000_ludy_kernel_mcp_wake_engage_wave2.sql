-- SPDX-License-Identifier: AGPL-3.0-only
-- Wake wave 2 for Dy and Uy (#6818; epic #3857; ADR-0051 decision 13): five more line event types in the catalog of 20270119160000, each in its line's namespace under that line's write scope. Ids, days and enum
-- words only: never a deal's title, a quote's number, a customer, a post's text, a channel's name or an error message (the coworker reads the item back through its existing tools).
--   engage.quote_viewed     a sent quote a customer opened (the first opening)                         fields: quote_id, deal_id, viewed_on
--   engage.deal_stale       a deal whose follow-up the CRM raised because it went quiet or passed its close   fields: deal_id, next_step_id, reason (no_activity, past_close), since
--   engage.channel_broken   a Social or messaging channel whose sign-in expired or broke              fields: connection_id, status (expired, error), since
--   social.post_failed      a post a channel failed to publish                                          fields: post_id, variant_id, failed_on
--   social.queue_low        a queue that ran low and told the team                                      fields: queue_id, alerted_on
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal. The key checks of 20270122200000 already take the engage_ and social_ prefixes.
-- Idempotent (insert on conflict do nothing); applied files untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.quote_viewed', 'ludy.engage.write',
   '{"quote_id": "id", "deal_id": "id", "viewed_on": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('engage.deal_stale', 'ludy.engage.write',
   '{"deal_id": "id", "next_step_id": "id", "reason": ["no_activity", "past_close"], "since": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('engage.channel_broken', 'ludy.engage.write',
   '{"connection_id": "id", "status": ["expired", "error"], "since": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('social.post_failed', 'ludy.social.draft',
   '{"post_id": "id", "variant_id": "id", "failed_on": "date"}'::jsonb, 'ADR-0051 decision 13'),
  ('social.queue_low', 'ludy.social.draft',
   '{"queue_id": "id", "alerted_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
