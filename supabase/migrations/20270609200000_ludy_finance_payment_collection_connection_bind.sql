-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13072 (Refs #12908, #12947):
-- 1. Bind Tingee payment collection intents and virtual account assignments to their originating
--    ludy_kernel.channel_connection (org_id, id) with partial-column ON DELETE SET NULL (channel_connection_id)
--    so org_id is never nulled and dispatch_target fails closed when the bound connection is revoked.
-- 2. Track feed-removed bank_line IDs on ludy_finance.bank_feed_account so Plaid /transactions/sync
--    `removed` transactions dismiss strictly unmatched/unposted bank_line rows without mutating the
--    append-only ludy_finance.bank_line table.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Payment collection connection binding
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.payment_collection_intent
  ADD COLUMN IF NOT EXISTS channel_connection_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'payment_collection_intent_channel_connection_fk'
      AND conrelid = 'ludy_finance.payment_collection_intent'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.payment_collection_intent
      ADD CONSTRAINT payment_collection_intent_channel_connection_fk
      FOREIGN KEY (org_id, channel_connection_id)
      REFERENCES ludy_kernel.channel_connection (org_id, id)
      ON DELETE SET NULL (channel_connection_id) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_finance.payment_collection_intent
  VALIDATE CONSTRAINT payment_collection_intent_channel_connection_fk;

CREATE INDEX IF NOT EXISTS payment_collection_intent_org_connection_idx
  ON ludy_finance.payment_collection_intent (org_id, channel_connection_id);

ALTER TABLE ludy_finance.virtual_account_assignment
  ADD COLUMN IF NOT EXISTS channel_connection_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'virtual_account_assignment_channel_connection_fk'
      AND conrelid = 'ludy_finance.virtual_account_assignment'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_finance.virtual_account_assignment
      ADD CONSTRAINT virtual_account_assignment_channel_connection_fk
      FOREIGN KEY (org_id, channel_connection_id)
      REFERENCES ludy_kernel.channel_connection (org_id, id)
      ON DELETE SET NULL (channel_connection_id) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_finance.virtual_account_assignment
  VALIDATE CONSTRAINT virtual_account_assignment_channel_connection_fk;

CREATE INDEX IF NOT EXISTS virtual_account_assignment_org_connection_idx
  ON ludy_finance.virtual_account_assignment (org_id, channel_connection_id);

-- ---------------------------------------------------------------------------
-- 2. Bank feed removed bank_line tracking (preserves append-only bank_line)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.bank_feed_account
  ADD COLUMN IF NOT EXISTS removed_line_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

GRANT UPDATE (removed_line_ids) ON ludy_finance.bank_feed_account TO ludy_tenant;

CREATE INDEX IF NOT EXISTS bank_feed_account_org_entity_acct_idx
  ON ludy_finance.bank_feed_account (org_id, legal_entity_id, bank_account);
