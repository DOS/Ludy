-- SPDX-License-Identifier: AGPL-3.0-only
-- Track replaced/detached certificate file_id values on ludy_hr.employee_certificate so PDPL employee erasure
-- also tombstones orphaned hr_evidence files that were previously attached to the employee (#13423; Refs #13285, #13235).
-- Leaves ludy_kernel.file_erased_guard(), owner-only tombstone rules, and org_purge() untouched; no new tables.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.employee_certificate
  ADD COLUMN IF NOT EXISTS previous_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.employee_certificate'::regclass
       AND conname = 'employee_certificate_previous_file_ids_ck'
  ) THEN
    ALTER TABLE ludy_hr.employee_certificate
      ADD CONSTRAINT employee_certificate_previous_file_ids_ck
      CHECK (
        pg_catalog.array_position(previous_file_ids, NULL::uuid) IS NULL
        AND pg_catalog.cardinality(previous_file_ids) <= 500
      ) NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_hr.employee_certificate
  VALIDATE CONSTRAINT employee_certificate_previous_file_ids_ck;

CREATE OR REPLACE FUNCTION ludy_hr.employee_certificate_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_admin boolean := false;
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
      RAISE EXCEPTION 'HR_CERTIFICATE_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_CERTIFICATE_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.renewed_from_id IS DISTINCT FROM OLD.renewed_from_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Reject direct caller tampering with previous_file_ids; history is trigger-maintained only.
  IF NEW.previous_file_ids IS DISTINCT FROM OLD.previous_file_ids THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.category IS NOT DISTINCT FROM OLD.category
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.issuer IS NOT DISTINCT FROM OLD.issuer
     AND NEW.certificate_no IS NOT DISTINCT FROM OLD.certificate_no
     AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
     AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
     AND NEW.renewal_reminder_days IS NOT DISTINCT FROM OLD.renewal_reminder_days
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
     AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
     AND NEW.revoke_reason IS NOT DISTINCT FROM OLD.revoke_reason
     AND NEW.record_kind IS NOT DISTINCT FROM OLD.record_kind
     AND NEW.skill_area IS NOT DISTINCT FROM OLD.skill_area
     AND NEW.proficiency_level IS NOT DISTINCT FROM OLD.proficiency_level
     AND NEW.training_hours IS NOT DISTINCT FROM OLD.training_hours
     AND NEW.completion_status IS NOT DISTINCT FROM OLD.completion_status
     AND NEW.is_mandatory IS NOT DISTINCT FROM OLD.is_mandatory
     AND NEW.file_id IS NOT DISTINCT FROM OLD.file_id THEN
    -- Clear leftover previous_file_ids when an already-erased employee row is re-swept by erasure.
    IF pg_catalog.cardinality(OLD.previous_file_ids) > 0 AND NEW.file_id IS NULL THEN
      SELECT e.erased_at
        INTO v_emp_erased
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = OLD.org_id
         AND e.id = OLD.employee_id;
      IF v_emp_erased IS NOT NULL THEN
        NEW.previous_file_ids := '{}'::uuid[];
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.issued_on IS NOT DISTINCT FROM OLD.issued_on
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.renewal_reminder_days IS NOT DISTINCT FROM OLD.renewal_reminder_days
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.revoked_at IS NOT DISTINCT FROM OLD.revoked_at
       AND NEW.revoked_by IS NOT DISTINCT FROM OLD.revoked_by
       AND NEW.record_kind IS NOT DISTINCT FROM OLD.record_kind
       AND NEW.proficiency_level IS NOT DISTINCT FROM OLD.proficiency_level
       AND NEW.training_hours IS NOT DISTINCT FROM OLD.training_hours
       AND NEW.completion_status IS NOT DISTINCT FROM OLD.completion_status
       AND NEW.is_mandatory IS NOT DISTINCT FROM OLD.is_mandatory
       AND NEW.title IN (OLD.title, '[erased]')
       AND NEW.issuer IS NULL
       AND NEW.certificate_no IS NULL
       AND NEW.note IS NULL
       AND NEW.revoke_reason IS NULL
       AND NEW.skill_area IS NULL
       AND NEW.file_id IS NULL
       AND (
         OLD.title <> '[erased]'
         OR OLD.issuer IS NOT NULL
         OR OLD.certificate_no IS NOT NULL
         OR OLD.note IS NOT NULL
         OR OLD.revoke_reason IS NOT NULL
         OR OLD.skill_area IS NOT NULL
         OR OLD.file_id IS NOT NULL
         OR pg_catalog.cardinality(OLD.previous_file_ids) > 0
       ) THEN
      NEW.previous_file_ids := '{}'::uuid[];
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_CERTIFICATE_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status <> 'valid' THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_ALREADY_CLOSED' USING ERRCODE = '23514';
  END IF;

  IF NEW.status NOT IN ('valid', 'renewed', 'revoked') THEN
    RAISE EXCEPTION 'HR_CERTIFICATE_INVALID_TRANSITION' USING ERRCODE = '23514';
  END IF;

  -- Preserve replaced/detached file_id values so PDPL erasure tombstones orphaned hr_evidence files (#13423).
  IF OLD.file_id IS NOT NULL AND NEW.file_id IS DISTINCT FROM OLD.file_id THEN
    v_prev := COALESCE(OLD.previous_file_ids, '{}'::uuid[]);
    IF NOT (OLD.file_id = ANY (v_prev)) THEN
      IF pg_catalog.cardinality(v_prev) >= 500 THEN
        RAISE EXCEPTION 'HR_CERTIFICATE_FILE_HISTORY_LIMIT' USING ERRCODE = '23514';
      END IF;
      NEW.previous_file_ids := pg_catalog.array_append(v_prev, OLD.file_id);
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_certificate_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_employee_certificate_write_guard ON ludy_hr.employee_certificate;
CREATE TRIGGER z_employee_certificate_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_certificate
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_certificate_write_guard();
ALTER TABLE ludy_hr.employee_certificate ENABLE ALWAYS TRIGGER z_employee_certificate_write_guard;
