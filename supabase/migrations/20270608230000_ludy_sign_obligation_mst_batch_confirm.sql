-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 52A (Slice 179, #12960): structured counterparty_tax_code (10- or 13-digit Vietnamese MST,
-- normalized digits only) on ludy_sign.envelope_obligation for atomic batch confirm, Vault MST search,
-- and Audit Dossier CSV fallback.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_sign.envelope_obligation
  ADD COLUMN IF NOT EXISTS counterparty_tax_code text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND t.relname = 'envelope_obligation'
      AND c.conname = 'envelope_obligation_counterparty_tax_code_check'
  ) THEN
    ALTER TABLE ludy_sign.envelope_obligation
      ADD CONSTRAINT envelope_obligation_counterparty_tax_code_check
      CHECK (
        counterparty_tax_code IS NULL
        OR counterparty_tax_code ~ '^[0-9]{10}([0-9]{3})?$'
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS envelope_obligation_org_counterparty_tax_code_idx
  ON ludy_sign.envelope_obligation (org_id, counterparty_tax_code)
  WHERE counterparty_tax_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS envelope_obligation_org_proposed_idx
  ON ludy_sign.envelope_obligation (org_id, updated_at DESC, id)
  WHERE status = 'proposed';
