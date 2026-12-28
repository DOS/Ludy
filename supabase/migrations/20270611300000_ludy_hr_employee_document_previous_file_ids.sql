-- SPDX-License-Identifier: AGPL-3.0-only
-- Track replaced/detached document file_id values on ludy_hr.employee_document so PDPL employee erasure
-- also tombstones orphaned hr_evidence files that were previously attached to the employee (#13448; Refs #13423, #13442).
-- Leaves ludy_kernel.file_erased_guard(), owner-only tombstone rules, and org_purge() untouched; no new tables.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_document
  ADD COLUMN IF NOT EXISTS previous_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_document'::regclass
       AND conname = 'employee_document_previous_file_ids_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_document
      ADD CONSTRAINT employee_document_previous_file_ids_ck
      CHECK (
        pg_catalog.array_position(previous_file_ids, NULL::uuid) IS NULL
        AND pg_catalog.cardinality(previous_file_ids) <= 500
      ) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_hr.employee_document
  VALIDATE CONSTRAINT employee_document_previous_file_ids_ck;

CREATE OR REPLACE FUNCTION ludy_hr.employee_document_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_status text;
  v_emp_erased timestamptz;
  v_prev uuid[];
BEGIN
  -- Always initialize previous_file_ids empty on INSERT; history is trigger-maintained only.
  IF TG_OP = 'INSERT' THEN
    NEW.previous_file_ids := '{}'::uuid[];
    RETURN NEW;
  END IF;

  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_DOCUMENT_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT m.role
      INTO v_role
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_DOCUMENT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Reject direct caller tampering with previous_file_ids; history is trigger-maintained only.
  IF NEW.previous_file_ids IS DISTINCT FROM OLD.previous_file_ids THEN
    RAISE EXCEPTION 'HR_DOCUMENT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.document_kind IS NOT DISTINCT FROM OLD.document_kind
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id
     AND NEW.issuer IS NOT DISTINCT FROM OLD.issuer
     AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
     AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.notes IS NOT DISTINCT FROM OLD.notes
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.erased_at IS NOT DISTINCT FROM OLD.erased_at THEN
    RETURN NEW;
  END IF;

  IF OLD.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  SELECT e.status, e.erased_at
    INTO v_emp_status, v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF (v_actor IS NULL OR v_role IN ('owner', 'admin'))
       AND NEW.erased_at IS NOT NULL
       AND NEW.status = 'revoked'
       AND NEW.title = '[Đã xóa PDPL]'
       AND NEW.file_id IS NULL
       AND NEW.issuer IS NULL
       AND NEW.notes IS NULL
       AND NEW.document_kind IS NOT DISTINCT FROM OLD.document_kind
       AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at THEN
      NEW.previous_file_ids := '{}'::uuid[];
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF NEW.erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_DOCUMENT_ERASE_REQUIRES_EMPLOYEE_ERASE' USING ERRCODE = '23514';
  END IF;

  IF v_actor IS NULL OR v_role IN ('owner', 'admin') THEN
    NULL;
  ELSIF v_role = 'member' AND ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
    IF v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_DOCUMENT_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF OLD.status <> 'pending_review'
       OR NEW.status NOT IN ('pending_review', 'revoked')
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  ELSE
    RAISE EXCEPTION 'HR_DOCUMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Preserve replaced/detached file_id values so PDPL erasure tombstones orphaned hr_evidence files (#13448).
  IF OLD.file_id IS NOT NULL AND NEW.file_id IS DISTINCT FROM OLD.file_id THEN
    v_prev := COALESCE(OLD.previous_file_ids, '{}'::uuid[]);
    IF NOT (OLD.file_id = ANY (v_prev)) THEN
      IF pg_catalog.cardinality(v_prev) >= 500 THEN
        RAISE EXCEPTION 'HR_DOCUMENT_FILE_HISTORY_LIMIT' USING ERRCODE = '23514';
      END IF;
      NEW.previous_file_ids := pg_catalog.array_append(v_prev, OLD.file_id);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_document_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_document_write_guard ON ludy_hr.employee_document;
CREATE TRIGGER z_employee_document_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_document
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_document_write_guard();
ALTER TABLE ludy_hr.employee_document ENABLE ALWAYS TRIGGER z_employee_document_write_guard;
