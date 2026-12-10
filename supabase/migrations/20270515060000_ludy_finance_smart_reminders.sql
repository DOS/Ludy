-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 63b (#7985, Refs #7890): 3-stage smart payment reminders (pre_due_3d, due, overdue)
-- and cross-channel (Email + Zalo OA) reminder delivery log. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_finance.collection_setting with 3-stage & default channel defaults
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.collection_setting
  ADD COLUMN IF NOT EXISTS pre_due_days integer NOT NULL DEFAULT 3 CHECK (pre_due_days BETWEEN 1 AND 14),
  ADD COLUMN IF NOT EXISTS enable_pre_due boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS enable_due_day boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS default_channel text NOT NULL DEFAULT 'email' CHECK (default_channel IN ('email', 'zalo_oa'));

GRANT UPDATE (pre_due_days, enable_pre_due, enable_due_day, default_channel)
  ON ludy_finance.collection_setting TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Cross-channel (Email + Zalo OA) 3-stage payment reminder delivery log
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_finance.payment_reminder_log (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  party_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'zalo_oa')),
  stage text NOT NULL CHECK (stage IN ('pre_due_3d', 'due', 'overdue')),
  notice_level smallint CHECK (notice_level IS NULL OR notice_level BETWEEN 1 AND 3),
  invoice_count integer NOT NULL CHECK (invoice_count >= 1),
  total numeric NOT NULL CHECK (total >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  memo text,
  mail_message_id uuid,
  external_message_id text,
  status text NOT NULL CHECK (status IN ('queued', 'sent', 'suppressed', 'failed')),
  sent_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT payment_reminder_log_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT payment_reminder_log_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE,
  CONSTRAINT payment_reminder_log_member_fk FOREIGN KEY (org_id, sent_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (sent_by)
);

CREATE INDEX IF NOT EXISTS payment_reminder_log_entity_party_idx
  ON ludy_finance.payment_reminder_log (org_id, legal_entity_id, party_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payment_reminder_log_entity_idx
  ON ludy_finance.payment_reminder_log (legal_entity_id, org_id);
CREATE INDEX IF NOT EXISTS payment_reminder_log_party_idx
  ON ludy_finance.payment_reminder_log (org_id, party_id);
CREATE INDEX IF NOT EXISTS payment_reminder_log_sent_by_idx
  ON ludy_finance.payment_reminder_log (org_id, sent_by);

SELECT ludy_kernel.apply_tenant_rls('ludy_finance.payment_reminder_log');
REVOKE ALL ON TABLE ludy_finance.payment_reminder_log FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_finance.payment_reminder_log TO ludy_tenant;
GRANT UPDATE (status, external_message_id) ON TABLE ludy_finance.payment_reminder_log TO ludy_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_finance.payment_reminder_log;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE OF legal_entity_id ON ludy_finance.payment_reminder_log
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.legal_entity_fill();
ALTER TABLE ludy_finance.payment_reminder_log ENABLE ALWAYS TRIGGER b_legal_entity;

DROP POLICY IF EXISTS le_scope ON ludy_finance.payment_reminder_log;
CREATE POLICY le_scope ON ludy_finance.payment_reminder_log AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));
