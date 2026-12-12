-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy CRM: link auto-opened lead deals to their source conversation for idempotent creation (issue #8175).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_crm.deal ADD COLUMN IF NOT EXISTS source_conversation_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'deal_source_conversation_fk'
      AND conrelid = 'ludy_crm.deal'::regclass
  ) THEN
    ALTER TABLE ludy_crm.deal
      ADD CONSTRAINT deal_source_conversation_fk
      FOREIGN KEY (org_id, source_conversation_id)
      REFERENCES ludy_kernel.conversation (org_id, id)
      ON DELETE SET NULL (source_conversation_id) NOT VALID;
  END IF;
  ALTER TABLE ludy_crm.deal VALIDATE CONSTRAINT deal_source_conversation_fk;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS deal_source_conversation_uq
  ON ludy_crm.deal (org_id, source_conversation_id)
  WHERE source_conversation_id IS NOT NULL;
