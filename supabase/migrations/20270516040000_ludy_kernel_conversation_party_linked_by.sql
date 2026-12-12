-- SPDX-License-Identifier: AGPL-3.0-only
-- Who linked a thread to its customer (#8188). A connected AI app can link a thread by itself (kernel.mcp.conversation_link_contact, an R1 twin with no approval), and the
-- quote-acceptance citation check (crm.quote.accept_approved) trusted any party_id, so a stranger's message plus a steered coworker's link could pass it. The thread now
-- records who made the link, and the citation accepts only a link a person made.
--   1. conversation.party_linked_by: 'person' or 'grant' (a connected app), null exactly when party_id is null.
--   2. A trigger stamps it from the sealed context and never from what a statement says: in the engage write context every new or changed link is 'grant'. Outside it a command
--      names the value (a person's link: 'person'; an inherited link keeps its source's); a party set with no value fails closed as 'grant'; no party clears the mark.
--      It is named so that it fires after agent_write_guard (alphabetical), which therefore judges the statement the command wrote, not the stamp.
--   3. Backfill: an existing link stays 'person' unless the audit trail shows the MCP twin made it, on that thread or on a sibling of the same customer that passed it on. The audit scan
--      is bounded on occurred_at (audit_event is a hot table; the twin shipped with the engage write context, 2026-11-19). A person confirms such a link in the Inbox to make it theirs.
-- Idempotent: a second run finds nothing to change.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation ADD COLUMN IF NOT EXISTS party_linked_by text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'conversation_party_linked_by_ck' AND conrelid = 'ludy_kernel.conversation'::regclass) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_party_linked_by_ck CHECK (party_linked_by IS NULL OR party_linked_by IN ('person', 'grant')) NOT VALID;
  END IF;
END $$;
ALTER TABLE ludy_kernel.conversation VALIDATE CONSTRAINT conversation_party_linked_by_ck;

GRANT UPDATE (party_linked_by) ON ludy_kernel.conversation TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_kernel.conversation_party_linked_by_stamp() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.party_id IS NULL THEN
    NEW.party_linked_by := NULL;
    RETURN NEW;
  END IF;
  -- Nothing about the link changed (every other update of the thread, such as each new message): no question to ask, so the sealed-context check is not paid per message.
  IF TG_OP = 'UPDATE' AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id AND NEW.party_linked_by IS NOT DISTINCT FROM OLD.party_linked_by THEN
    RETURN NEW;
  END IF;
  IF ludy_kernel.ctx_mcp_engage_write() THEN
    -- The sealed context of a connected app: whatever it linked or changed is the app's, whatever the statement names.
    NEW.party_linked_by := 'grant';
  ELSIF NEW.party_linked_by IS NULL THEN
    -- A path that set a customer and did not say who made the link: not a person's until it says so. (A path that changes the customer of a thread that already has a mark
    -- and names no mark keeps the old one; every command that does this names the mark.)
    NEW.party_linked_by := 'grant';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_party_linked_by_stamp() FROM PUBLIC;

DROP TRIGGER IF EXISTS party_linked_by_stamp ON ludy_kernel.conversation;
CREATE TRIGGER party_linked_by_stamp BEFORE INSERT OR UPDATE ON ludy_kernel.conversation
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_party_linked_by_stamp();
-- Always on, whatever session_replication_role a session runs under (a replica session must not skip the stamp).
ALTER TABLE ludy_kernel.conversation ENABLE ALWAYS TRIGGER party_linked_by_stamp;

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
