-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Audit R6-1 (#9669, Refs #9673): add legal_entity_id, FK + index, b_legal_entity trigger,
-- RESTRICTIVE le_scope RLS policy, partial-payment tracking (paid_amount + 'partial' status),
-- and composite indexes for Tingee payment collection tables and document_request.
SET LOCAL lock_timeout = '2s';

-- 1. Add legal_entity_id to the three payment collection tables and backfill existing rows
--    from the org's default legal entity.
ALTER TABLE ludy_finance.payment_collection_intent
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid;

ALTER TABLE ludy_finance.virtual_account_assignment
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid;

ALTER TABLE ludy_finance.payment_collection_webhook_event
  ADD COLUMN IF NOT EXISTS legal_entity_id uuid;

UPDATE ludy_finance.payment_collection_intent t
   SET legal_entity_id = le.id
  FROM ludy_kernel.legal_entity le
 WHERE le.org_id = t.org_id
   AND le.is_default = true
   AND t.legal_entity_id IS NULL;

UPDATE ludy_finance.virtual_account_assignment t
   SET legal_entity_id = le.id
  FROM ludy_kernel.legal_entity le
 WHERE le.org_id = t.org_id
   AND le.is_default = true
   AND t.legal_entity_id IS NULL;

UPDATE ludy_finance.payment_collection_webhook_event t
   SET legal_entity_id = le.id
  FROM ludy_kernel.legal_entity le
 WHERE le.org_id = t.org_id
   AND le.is_default = true
   AND t.legal_entity_id IS NULL;

ALTER TABLE ludy_finance.payment_collection_intent
  ALTER COLUMN legal_entity_id SET NOT NULL;

ALTER TABLE ludy_finance.virtual_account_assignment
  ALTER COLUMN legal_entity_id SET NOT NULL;

ALTER TABLE ludy_finance.payment_collection_webhook_event
  ALTER COLUMN legal_entity_id SET NOT NULL;

-- 2. Partial-payment tracking on payment_collection_intent (paid_amount + 'partial' status).
ALTER TABLE ludy_finance.payment_collection_intent
  ADD COLUMN IF NOT EXISTS paid_amount numeric(19, 4) NOT NULL DEFAULT 0 CHECK (paid_amount >= 0);

UPDATE ludy_finance.payment_collection_intent
   SET paid_amount = amount
 WHERE status = 'paid'
   AND paid_amount = 0;

ALTER TABLE ludy_finance.payment_collection_intent
  DROP CONSTRAINT IF EXISTS payment_collection_intent_status_check;

ALTER TABLE ludy_finance.payment_collection_intent
  ADD CONSTRAINT payment_collection_intent_status_check
  CHECK (status IN ('pending', 'partial', 'paid', 'cancelled', 'expired'));

-- 3. Composite foreign keys to ludy_kernel.legal_entity (org_id, id) + non-partial FK indexes (G3).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'payment_collection_intent_le_fk'
      AND conrelid = 'ludy_finance.payment_collection_intent'::regclass
  ) THEN
    ALTER TABLE ludy_finance.payment_collection_intent
      ADD CONSTRAINT payment_collection_intent_le_fk
      FOREIGN KEY (org_id, legal_entity_id)
      REFERENCES ludy_kernel.legal_entity (org_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'virtual_account_assignment_le_fk'
      AND conrelid = 'ludy_finance.virtual_account_assignment'::regclass
  ) THEN
    ALTER TABLE ludy_finance.virtual_account_assignment
      ADD CONSTRAINT virtual_account_assignment_le_fk
      FOREIGN KEY (org_id, legal_entity_id)
      REFERENCES ludy_kernel.legal_entity (org_id, id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'payment_collection_webhook_event_le_fk'
      AND conrelid = 'ludy_finance.payment_collection_webhook_event'::regclass
  ) THEN
    ALTER TABLE ludy_finance.payment_collection_webhook_event
      ADD CONSTRAINT payment_collection_webhook_event_le_fk
      FOREIGN KEY (org_id, legal_entity_id)
      REFERENCES ludy_kernel.legal_entity (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS payment_collection_intent_org_le_idx
  ON ludy_finance.payment_collection_intent (org_id, legal_entity_id);

CREATE INDEX IF NOT EXISTS virtual_account_assignment_org_le_idx
  ON ludy_finance.virtual_account_assignment (org_id, legal_entity_id);

CREATE INDEX IF NOT EXISTS payment_collection_webhook_event_org_le_idx
  ON ludy_finance.payment_collection_webhook_event (org_id, legal_entity_id);

-- 4. b_legal_entity trigger (fills org default entity when omitted and enforces legal_entity_id
--    immutability on UPDATE for intents and VA assignments; webhook_event uses BEFORE INSERT only
--    so recordWebhookPayment can insert first for idempotent deduplication and then stamp the
--    resolved VA/intent legal_entity_id in the same transaction) and RESTRICTIVE le_scope RLS policy.
DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.payment_collection_intent;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.payment_collection_intent
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.payment_collection_intent ENABLE ALWAYS TRIGGER b_legal_entity;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.virtual_account_assignment;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.virtual_account_assignment
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.virtual_account_assignment ENABLE ALWAYS TRIGGER b_legal_entity;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.payment_collection_webhook_event;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_finance.payment_collection_webhook_event
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.payment_collection_webhook_event ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.payment_collection_intent;
CREATE POLICY le_scope ON ludy_finance.payment_collection_intent AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])));

DROP POLICY IF EXISTS le_scope ON ludy_finance.virtual_account_assignment;
CREATE POLICY le_scope ON ludy_finance.virtual_account_assignment AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])));

DROP POLICY IF EXISTS le_scope ON ludy_finance.payment_collection_webhook_event;
CREATE POLICY le_scope ON ludy_finance.payment_collection_webhook_event AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])));

-- 5. Composite indexes for webhook matching, list queries, and document_request listing.
CREATE INDEX IF NOT EXISTS payment_collection_intent_org_va_idx
  ON ludy_finance.payment_collection_intent (org_id, virtual_account_number);

CREATE INDEX IF NOT EXISTS payment_collection_intent_org_created_idx
  ON ludy_finance.payment_collection_intent (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS virtual_account_assignment_org_status_created_idx
  ON ludy_finance.virtual_account_assignment (org_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS document_request_org_le_created_idx
  ON ludy_finance.document_request (org_id, legal_entity_id, created_at DESC);
