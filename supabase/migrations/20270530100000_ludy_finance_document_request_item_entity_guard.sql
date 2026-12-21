-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Finance Wave 4B (#9562, Refs #9415): enforce strict legal-entity ownership on
-- ludy_finance.document_request and ludy_finance.document_request_item so a
-- bank_line from legal entity B can never be attached to a document_request
-- belonging to legal entity A (even via raw SQL or restricted-scope callers
-- where FK checks bypass RLS).
SET LOCAL lock_timeout = '2s';

-- Safely waive any pre-existing active cross-entity items so they cannot keep
-- another legal entity's bank_line locked under document_request_item_active_line_uq.
UPDATE ludy_finance.document_request_item i
   SET status = 'waived',
       resolved_at = COALESCE(i.resolved_at, pg_catalog.now())
  FROM ludy_finance.document_request r,
       ludy_finance.bank_line bl
 WHERE i.org_id = r.org_id
   AND i.request_id = r.id
   AND bl.org_id = i.org_id
   AND bl.id = i.bank_line_id
   AND i.status IN ('pending', 'received')
   AND (bl.legal_entity_id IS DISTINCT FROM r.legal_entity_id
        OR i.legal_entity_id IS DISTINCT FROM r.legal_entity_id);

CREATE OR REPLACE FUNCTION ludy_finance.document_request_entity_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id THEN
    RAISE EXCEPTION 'DOCUMENT_REQUEST_ENTITY_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.document_request_entity_immutable() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_document_request_entity_immutable ON ludy_finance.document_request;
CREATE TRIGGER c_document_request_entity_immutable
  BEFORE UPDATE OF legal_entity_id ON ludy_finance.document_request
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.document_request_entity_immutable();

ALTER TABLE ludy_finance.document_request ENABLE ALWAYS TRIGGER c_document_request_entity_immutable;

-- AFTER trigger so PostgreSQL RLS WITH CHECK policies run first and preserve
-- 42501 denials for out-of-org and out-of-le_scope inserts, while enforcing
-- bank_line.legal_entity_id = document_request.legal_entity_id on INSERT or
-- updates to ownership/reference columns (never blocking status updates).
CREATE OR REPLACE FUNCTION ludy_finance.document_request_item_entity_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_request_le uuid;
  v_bank_line_le uuid;
BEGIN
  SELECT r.legal_entity_id
    INTO v_request_le
    FROM ludy_finance.document_request r
   WHERE r.org_id = NEW.org_id
     AND r.id = NEW.request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'DOCUMENT_REQUEST_NOT_FOUND' USING ERRCODE = '23503';
  END IF;

  IF NEW.legal_entity_id IS DISTINCT FROM v_request_le THEN
    RAISE EXCEPTION 'DOCUMENT_REQUEST_ENTITY_MISMATCH' USING ERRCODE = '23514';
  END IF;

  SELECT bl.legal_entity_id
    INTO v_bank_line_le
    FROM ludy_finance.bank_line bl
   WHERE bl.org_id = NEW.org_id
     AND bl.id = NEW.bank_line_id;

  IF NOT FOUND OR v_bank_line_le IS DISTINCT FROM v_request_le THEN
    RAISE EXCEPTION 'DOCUMENT_REQUEST_BANK_LINE_ENTITY_MISMATCH' USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.document_request_item_entity_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_document_request_item_entity_guard ON ludy_finance.document_request_item;
CREATE TRIGGER c_document_request_item_entity_guard
  AFTER INSERT OR UPDATE OF org_id, legal_entity_id, request_id, bank_line_id ON ludy_finance.document_request_item
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.document_request_item_entity_guard();

ALTER TABLE ludy_finance.document_request_item ENABLE ALWAYS TRIGGER c_document_request_item_entity_guard;
