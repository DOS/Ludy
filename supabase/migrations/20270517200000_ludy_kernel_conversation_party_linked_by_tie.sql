-- SPDX-License-Identifier: AGPL-3.0-only
-- A thread's mark and its customer go together (#8221, after #8188): party_linked_by is null exactly when party_id is null. The stamp trigger already keeps it so; this adds the check as a
-- second line, so a path that skips the trigger's logic cannot leave a customer without a mark (which would read as no-one's link) or a mark without a customer.
-- The check is added NOT VALID here (a catalog change that takes only a brief lock) and validated in the next file (the _tie_validate migration), which scans the table.
-- Before the check, any row that already breaks the pairing is repaired the way the trigger would: a customer with no mark fails closed as 'grant', a mark with no customer is cleared.
-- Idempotent: a second run finds nothing to repair and the constraint exists.
SET LOCAL lock_timeout = '2s';

UPDATE ludy_kernel.conversation
   SET party_linked_by = 'grant'
 WHERE party_id IS NOT NULL AND party_linked_by IS NULL;

UPDATE ludy_kernel.conversation
   SET party_linked_by = NULL
 WHERE party_id IS NULL AND party_linked_by IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'conversation_party_linked_by_tie_ck' AND conrelid = 'ludy_kernel.conversation'::regclass) THEN
    ALTER TABLE ludy_kernel.conversation
      ADD CONSTRAINT conversation_party_linked_by_tie_ck CHECK ((party_id IS NULL) = (party_linked_by IS NULL)) NOT VALID;
  END IF;
END
$$;
