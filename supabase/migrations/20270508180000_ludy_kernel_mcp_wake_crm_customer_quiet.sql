-- SPDX-License-Identifier: AGPL-3.0-only
-- Quiet past customer check-in wake rule for Dy (#6831; epic #3857, #3862; ADR-0051 decision 13):
-- one line event type in the catalog of 20270119160000, in Engage's namespace under `ludy.engage.write`,
-- the scope of the conversation reply proposal (`ludy_propose_conversation_reply`).
-- Ids, channel enum and the day of last contact only: never a customer's name, email, deal title or message
-- (the coworker reads the deal and thread back via MCP tools as tainted data and proposes a one-to-one reply
-- that a person approves before it is sent).
--   engage.customer_quiet   a customer with a won deal and no contact for 60+ days, with an email or Telegram thread and no opt-out
--                           fields: party_id, deal_id, conversation_id, channel, last_contact_on
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.customer_quiet', 'ludy.engage.write',
   '{"party_id": "id", "deal_id": "id", "conversation_id": "id", "channel": ["email", "telegram"], "last_contact_on": "date"}'::jsonb,
   'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
