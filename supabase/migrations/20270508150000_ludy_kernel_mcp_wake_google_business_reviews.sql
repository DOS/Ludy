-- SPDX-License-Identifier: AGPL-3.0-only
-- Google Maps reviews wake rule for Dy (#6827; epic #3857, #3862; ADR-0051 decision 13): one line event type in the catalog of 20270119160000,
-- in Engage's namespace under `ludy.engage.write`, the scope of the conversation reply proposal. Ids and days only: never a reviewer's name,
-- star rating text or review body (the coworker reads the detail back through `ludy_conversation_get` as tainted data and proposes a reply via
-- `ludy_conversation_reply`).
--   engage.review_new   a Google Maps review arrived in the last day and nobody has answered   fields: conversation_id, since
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.review_new', 'ludy.engage.write',
   '{"conversation_id": "id", "since": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
