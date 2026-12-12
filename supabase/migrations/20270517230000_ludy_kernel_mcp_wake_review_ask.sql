-- SPDX-License-Identifier: AGPL-3.0-only
-- Google review ask wake event for Dy (#8180; extends #6827; ADR-0051 decision 13; owner decision 2026-12-12):
--   engage.review_ask_due  customer eligible for a Google review ask 3 days after full order delivery or 1 day after an attended booking ends
--   fields: party_id, conversation_id, source (closed enum: order | booking), source_id, on (Vietnam day)
-- Ids, Vietnam day, and closed source enum only: never customer names, review links, messages, ratings, or sentiment.
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal.
-- Idempotent (insert on conflict do nothing); applied files stay untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.review_ask_due', 'ludy.engage.write',
   '{"party_id": "id", "conversation_id": "id", "source": ["order", "booking"], "source_id": "id", "on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;
