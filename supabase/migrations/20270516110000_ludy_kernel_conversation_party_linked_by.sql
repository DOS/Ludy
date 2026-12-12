-- SPDX-License-Identifier: AGPL-3.0-only
-- Who linked a thread to its customer (#8188). A connected AI app can link a thread by itself (kernel.mcp.conversation_link_contact, an R1 twin with no approval), and the
-- quote-acceptance citation check (crm.quote.accept_approved) trusted any party_id, so a stranger's message plus a steered coworker's link could pass it. The thread now
-- records who made the link, and the citation accepts only a link a person made.
--   1. conversation.party_linked_by: 'person' or 'grant' (a connected app), null exactly when party_id is null.
--   2. A trigger stamps it from the sealed context and never from what a statement says: in the engage write context every new or changed link is 'grant'. Outside it a command
--      names the value (a person's link: 'person'; an inherited link keeps its source's); a party set with no value fails closed as 'grant'; no party clears the mark.
--      It is named so that it fires after agent_write_guard (alphabetical), which therefore judges the statement the command wrote, not the stamp.
-- The check is added NOT VALID and the backfill of the old rows (with the validation and the bounded audit scan) is the next file (the _backfill migration), so this one holds its lock only for the
-- column, the grant and the trigger. Until that file runs a link of an old thread has no mark, which the citation refuses (only 'person' counts). Idempotent.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation ADD COLUMN IF NOT EXISTS party_linked_by text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'conversation_party_linked_by_ck' AND conrelid = 'ludy_kernel.conversation'::regclass) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_party_linked_by_ck CHECK (party_linked_by IS NULL OR party_linked_by IN ('person', 'grant')) NOT VALID;
  END IF;
END $$;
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
