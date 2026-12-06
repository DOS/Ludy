-- SPDX-License-Identifier: AGPL-3.0-only
-- The wake for a decided proposal (#6817; epic #3857; ADR-0051 decisions 10 and 13): one more line event type in the catalog of 20270119160000, in Engage's namespace under `ludy.engage.write`, so a connected
-- coworker learns that a person approved, rejected or let expire a proposal it made. Ids, one outcome word and a day only: never the person's note, the title or the payload (the coworker reads the outcome and the
-- note back through `ludy_my_proposals`, where the note is cut at 500 characters and marked as tainted data).
--   engage.proposal_decided    a proposal this grant made was decided    fields: proposal_id, outcome (approved, rejected, expired), decided_on
-- The registry in code (LINE_WAKE_EVENTS in apps/kernel/src/mcp-wake-body.ts) holds the same; a test keeps the two equal. The key checks of 20270122200000 are for a sweep rule's items and do not apply: this event
-- is raised by the decision itself (outbox event `kernel.proposal.decided`), one delivery per proposal and grant.
-- The index serves the read of a grant's own proposals (`ludy_my_proposals`, newest first): `proposal_mcp_grant_pending_idx` covers pending rows only, so without this one the decided rows of one grant would be found
-- by a scan of the org's proposals. Partial on the MCP rows, a small part of the table.
-- Idempotent (insert on conflict do nothing, index if not exists); applied files untouched.
SET LOCAL lock_timeout = '2s';

INSERT INTO ludy_kernel.mcp_wake_event_type (type, scope, fields, adr) VALUES
  ('engage.proposal_decided', 'ludy.engage.write',
   '{"proposal_id": "id", "outcome": ["approved", "rejected", "expired"], "decided_on": "date"}'::jsonb, 'ADR-0051 decision 13')
ON CONFLICT (type) DO NOTHING;

CREATE INDEX IF NOT EXISTS proposal_mcp_grant_created_idx ON ludy_kernel.proposal (org_id, requested_by_grant, created_at DESC, id) WHERE requested_by_grant IS NOT NULL;
