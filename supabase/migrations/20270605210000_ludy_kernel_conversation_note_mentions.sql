-- SPDX-License-Identifier: AGPL-3.0-only
-- Front-style internal note @mentions (#12218, Phase B2):
-- Adds bounded `mentioned_user_ids uuid[] NOT NULL DEFAULT '{}'` to `ludy_kernel.conversation_note`
-- while preserving note immutability (REVOKE UPDATE stays in force) and avoiding any new SECURITY DEFINER surface.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.conversation_note
  ADD COLUMN IF NOT EXISTS mentioned_user_ids uuid[] NOT NULL DEFAULT '{}';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.conversation_note'::regclass
      AND conname = 'conversation_note_mentioned_user_ids_ck'
  ) THEN
    ALTER TABLE ludy_kernel.conversation_note
      ADD CONSTRAINT conversation_note_mentioned_user_ids_ck
      CHECK (
        pg_catalog.cardinality(mentioned_user_ids) <= 20
        AND pg_catalog.array_position(mentioned_user_ids, NULL) IS NULL
      ) NOT VALID;
  END IF;
  ALTER TABLE ludy_kernel.conversation_note
    VALIDATE CONSTRAINT conversation_note_mentioned_user_ids_ck;
END $$;
