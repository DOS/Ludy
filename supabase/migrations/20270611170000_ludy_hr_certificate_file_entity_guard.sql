-- SPDX-License-Identifier: AGPL-3.0-only
-- Enforce legal-entity pinning and PDPL erasure tombstone rejection for hr_evidence files attached to
-- ludy_hr.employee_certificate and ludy_hr.employee_document (#13285; Refs #13235, #13212).
-- Guarantees without SECURITY DEFINER or RLS bypass that an entity-pinned hr_evidence file can never be
-- attached to another legal entity (closing the le_scope RLS blind spot for uploader unattached preview).
-- Locks the ludy_kernel.file row FOR SHARE so concurrent employee erasure (which locks FOR UPDATE) and
-- attachment serialize cleanly without leaving an active record pointing to a tombstoned file.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- Partial index supporting the NOT EXISTS orphan check in hr.payroll.employee.erase (#13285).
CREATE INDEX IF NOT EXISTS employee_document_file_idx
  ON ludy_hr.employee_document (org_id, file_id)
  WHERE file_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_hr.employee_certificate_file_entity_guard()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_source text;
  v_upload_entity uuid;
  v_erased_at timestamptz;
BEGIN
  IF NEW.file_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id THEN
    RETURN NEW;
  END IF;

  SELECT f.source, f.upload_entity_id, f.erased_at
    INTO v_source, v_upload_entity, v_erased_at
    FROM ludy_kernel.file f
   WHERE f.org_id = NEW.org_id
     AND f.id = NEW.file_id
     FOR SHARE;

  IF FOUND AND v_source = 'hr_evidence' THEN
    IF v_erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_CERTIFICATE_FILE_ERASED' USING ERRCODE = '42501';
    END IF;
    IF v_upload_entity IS NOT NULL AND v_upload_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'HR_CERTIFICATE_FILE_ENTITY_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.employee_certificate_file_entity_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Named zz_hr_* so existing z_employee_certificate_write_guard and z_employee_document_write_guard run first alphabetically.
DROP TRIGGER IF EXISTS hr_certificate_file_entity_guard ON ludy_hr.employee_certificate;
DROP TRIGGER IF EXISTS zz_hr_certificate_file_entity_guard ON ludy_hr.employee_certificate;
CREATE TRIGGER zz_hr_certificate_file_entity_guard
  BEFORE INSERT OR UPDATE OF file_id, legal_entity_id ON ludy_hr.employee_certificate
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_certificate_file_entity_guard();
ALTER TABLE ludy_hr.employee_certificate ENABLE ALWAYS TRIGGER zz_hr_certificate_file_entity_guard;

DROP TRIGGER IF EXISTS hr_document_file_entity_guard ON ludy_hr.employee_document;
DROP TRIGGER IF EXISTS zz_hr_document_file_entity_guard ON ludy_hr.employee_document;
CREATE TRIGGER zz_hr_document_file_entity_guard
  BEFORE INSERT OR UPDATE OF file_id, legal_entity_id ON ludy_hr.employee_document
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_certificate_file_entity_guard();
ALTER TABLE ludy_hr.employee_document ENABLE ALWAYS TRIGGER zz_hr_document_file_entity_guard;
