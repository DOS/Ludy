-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 27 (#8687): Enforce unique active 03/TNCN certificate references per org, legal entity, and tax year.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE UNIQUE INDEX IF NOT EXISTS pit_finalization_item_cert03_ref_uq
  ON ludy_hr.pit_finalization_item (org_id, legal_entity_id, tax_year, certificate_03_ref)
  WHERE certificate_03_issued = true
    AND certificate_03_ref IS NOT NULL
    AND erased_at IS NULL;
