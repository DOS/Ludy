-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfill of conversation.party_linked_by (#8188), after the party_linked_by migration added the column, the check and the stamp. Kept apart so the audit_event scan and the validation do not run under the
-- lock the column took.
--   1. The check is validated (every old row is null, so it passes).
--   2. An existing link stays 'person' unless the audit trail shows the MCP twin made it, on that thread or on a sibling of the same customer that took it in the twin's cascade. The audit scan is bounded
--      on occurred_at (audit_event is a hot table; the twin shipped with the engage write context, 2026-11-19). A person confirms such a link in the Inbox to make it theirs.
-- Idempotent: a second run finds nothing to change.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_party_linked_by_ck;

-- Backfill (bounded on occurred_at). The twin's audit rows name the thread (target_id) and the customer (detail.party_id); a sibling thread of the same customer that took the link in the
-- twin's cascade has no row of its own, so it is matched by identity, kind and customer.
WITH grant_links AS MATERIALIZED (
  SELECT a.org_id, a.target_id, a.detail ->> 'party_id' AS party_id
  FROM ludy_kernel.audit_event a
  WHERE a.occurred_at >= '2026-11-19'
    AND a.command = 'kernel.mcp.conversation_link_contact'
    AND a.outcome = 'ok'
    AND a.target_id IS NOT NULL
), grant_threads AS MATERIALIZED (
  SELECT g.org_id, g.target_id AS conversation_id, g.party_id, c.identity_id, c.kind
  FROM grant_links g
  JOIN ludy_kernel.conversation c ON c.org_id = g.org_id AND c.id = g.target_id
)
UPDATE ludy_kernel.conversation c
SET party_linked_by = CASE
  WHEN EXISTS (
    SELECT 1 FROM grant_threads g
    WHERE g.org_id = c.org_id
      AND (g.conversation_id = c.id
           OR (g.identity_id IS NOT NULL AND g.identity_id = c.identity_id AND g.kind = c.kind AND pg_catalog.lower(g.party_id) = pg_catalog.lower(c.party_id::text) AND NOT c.sender_unverified))
  ) THEN 'grant'
  ELSE 'person'
END
WHERE c.party_id IS NOT NULL AND c.party_linked_by IS NULL;
