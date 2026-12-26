-- SPDX-License-Identifier: AGPL-3.0-only
-- Widen ludy_finance.payment_collection_intent.reference_kind to admit 'sales_order'
-- for Sales Order VietQR & Tingee dynamic payment collection links (Issue #12303, Wave E1).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a
      ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'ludy_finance.payment_collection_intent'::pg_catalog.regclass
      AND c.contype = 'c'
      AND a.attname = 'reference_kind'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_finance.payment_collection_intent DROP CONSTRAINT %I', v_conname);
  END LOOP;

  ALTER TABLE ludy_finance.payment_collection_intent
    ADD CONSTRAINT payment_collection_intent_reference_kind_check
    CHECK (reference_kind IN ('invoice', 'quote', 'sales_order', 'deposit', 'manual')) NOT VALID;
  ALTER TABLE ludy_finance.payment_collection_intent
    VALIDATE CONSTRAINT payment_collection_intent_reference_kind_check;
END $$;
