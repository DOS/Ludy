-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 23 (S23-2, #8479): 1-click contract addendum eSign bridge & auto-sync into payroll_employment.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.contract_addendum
  ADD COLUMN IF NOT EXISTS sign_envelope_id uuid NULL,
  ADD COLUMN IF NOT EXISTS signed_pdf_file_id uuid NULL,
  ADD COLUMN IF NOT EXISTS esign_status text NULL,
  ADD COLUMN IF NOT EXISTS synced_employment_id uuid NULL,
  ADD COLUMN IF NOT EXISTS synced_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.contract_addendum'::pg_catalog.regclass
       AND conname = 'contract_addendum_esign_status_ck'
  ) THEN
    ALTER TABLE ludy_hr.contract_addendum
      ADD CONSTRAINT contract_addendum_esign_status_ck
      CHECK (esign_status IS NULL OR esign_status IN ('pending_sign', 'completed', 'declined', 'voided', 'expired'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.contract_addendum'::pg_catalog.regclass
       AND conname = 'contract_addendum_synced_ck'
  ) THEN
    ALTER TABLE ludy_hr.contract_addendum
      ADD CONSTRAINT contract_addendum_synced_ck
      CHECK (synced_employment_id IS NULL OR (status = 'issued' AND esign_status = 'completed' AND synced_at IS NOT NULL));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.contract_addendum'::pg_catalog.regclass
       AND conname = 'contract_addendum_synced_employment_fk'
  ) THEN
    ALTER TABLE ludy_hr.contract_addendum
      ADD CONSTRAINT contract_addendum_synced_employment_fk
      FOREIGN KEY (org_id, synced_employment_id)
      REFERENCES ludy_hr.payroll_employment (org_id, id);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS contract_addendum_esign_pending_idx
  ON ludy_hr.contract_addendum (org_id, esign_status, sign_envelope_id)
  WHERE sign_envelope_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS contract_addendum_synced_employment_idx
  ON ludy_hr.contract_addendum (org_id, synced_employment_id);

GRANT UPDATE (
  sign_envelope_id,
  signed_pdf_file_id,
  esign_status,
  synced_employment_id,
  synced_at
) ON TABLE ludy_hr.contract_addendum TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.contract_addendum_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.employment_id IS DISTINCT FROM OLD.employment_id
     OR NEW.addendum_number IS DISTINCT FROM OLD.addendum_number
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ADDENDUM_IMMUTABLE_COLUMN' USING ERRCODE = 'check_violation';
  END IF;

  -- Allow no-op updated_at sweeps regardless of status so RLS matrix and touch updates behave cleanly.
  IF NEW.effective_on IS NOT DISTINCT FROM OLD.effective_on
     AND NEW.change_summary IS NOT DISTINCT FROM OLD.change_summary
     AND NEW.previous_pay_rate IS NOT DISTINCT FROM OLD.previous_pay_rate
     AND NEW.new_pay_rate IS NOT DISTINCT FROM OLD.new_pay_rate
     AND NEW.previous_title IS NOT DISTINCT FROM OLD.previous_title
     AND NEW.new_title IS NOT DISTINCT FROM OLD.new_title
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at
     AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
     AND NEW.void_reason IS NOT DISTINCT FROM OLD.void_reason
     AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
     AND NEW.signed_pdf_file_id IS NOT DISTINCT FROM OLD.signed_pdf_file_id
     AND NEW.esign_status IS NOT DISTINCT FROM OLD.esign_status
     AND NEW.synced_employment_id IS NOT DISTINCT FROM OLD.synced_employment_id
     AND NEW.synced_at IS NOT DISTINCT FROM OLD.synced_at THEN
    RETURN NEW;
  END IF;

  -- Allow PDPL erasure (hr.payroll.employee.erase) ONLY for exact redaction after employee.erased_at is set.
  IF EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id
       AND e.erased_at IS NOT NULL
  ) THEN
    IF NEW.effective_on IS NOT DISTINCT FROM OLD.effective_on
       AND NEW.previous_pay_rate IS NOT DISTINCT FROM OLD.previous_pay_rate
       AND NEW.new_pay_rate IS NOT DISTINCT FROM OLD.new_pay_rate
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.issued_at IS NOT DISTINCT FROM OLD.issued_at
       AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
       AND NEW.sign_envelope_id IS NOT DISTINCT FROM OLD.sign_envelope_id
       AND NEW.signed_pdf_file_id IS NOT DISTINCT FROM OLD.signed_pdf_file_id
       AND NEW.esign_status IS NOT DISTINCT FROM OLD.esign_status
       AND NEW.synced_employment_id IS NOT DISTINCT FROM OLD.synced_employment_id
       AND NEW.synced_at IS NOT DISTINCT FROM OLD.synced_at
       AND NEW.change_summary = '[erased]'
       AND NEW.previous_title IS NULL
       AND NEW.new_title IS NULL
       AND NEW.void_reason IS NULL
       AND (
         OLD.change_summary <> '[erased]'
         OR OLD.previous_title IS NOT NULL
         OR OLD.new_title IS NOT NULL
         OR OLD.void_reason IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ADDENDUM_ERASE_IMMUTABLE' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'voided' THEN
    RAISE EXCEPTION 'HR_ADDENDUM_VOIDED' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status = 'draft' THEN
    IF NEW.sign_envelope_id IS NOT NULL
       OR NEW.signed_pdf_file_id IS NOT NULL
       OR NEW.esign_status IS NOT NULL
       OR NEW.synced_employment_id IS NOT NULL
       OR NEW.synced_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'issued' THEN
    IF NEW.effective_on IS DISTINCT FROM OLD.effective_on
       OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
       OR NEW.previous_pay_rate IS DISTINCT FROM OLD.previous_pay_rate
       OR NEW.new_pay_rate IS DISTINCT FROM OLD.new_pay_rate
       OR NEW.previous_title IS DISTINCT FROM OLD.previous_title
       OR NEW.new_title IS DISTINCT FROM OLD.new_title
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
      RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.status = 'voided' THEN
      IF OLD.synced_employment_id IS NOT NULL THEN
        RAISE EXCEPTION 'HR_ADDENDUM_SYNCED_IMMUTABLE' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.sign_envelope_id IS DISTINCT FROM OLD.sign_envelope_id
         OR NEW.signed_pdf_file_id IS DISTINCT FROM OLD.signed_pdf_file_id
         OR NEW.esign_status IS DISTINCT FROM OLD.esign_status
         OR NEW.synced_employment_id IS DISTINCT FROM OLD.synced_employment_id
         OR NEW.synced_at IS DISTINCT FROM OLD.synced_at THEN
        RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;

    IF NEW.status <> 'issued'
       OR NEW.voided_at IS DISTINCT FROM OLD.voided_at
       OR NEW.void_reason IS DISTINCT FROM OLD.void_reason THEN
      RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;

    IF OLD.synced_employment_id IS NOT NULL THEN
      IF NEW.sign_envelope_id IS DISTINCT FROM OLD.sign_envelope_id
         OR NEW.signed_pdf_file_id IS DISTINCT FROM OLD.signed_pdf_file_id
         OR NEW.esign_status IS DISTINCT FROM OLD.esign_status
         OR NEW.synced_employment_id IS DISTINCT FROM OLD.synced_employment_id
         OR NEW.synced_at IS DISTINCT FROM OLD.synced_at THEN
        RAISE EXCEPTION 'HR_ADDENDUM_SYNCED_IMMUTABLE' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END IF;

    IF NEW.sign_envelope_id IS NULL THEN
      IF NEW.signed_pdf_file_id IS NOT NULL
         OR NEW.esign_status IS NOT NULL
         OR NEW.synced_employment_id IS NOT NULL
         OR NEW.synced_at IS NOT NULL THEN
        RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.sign_envelope_id IS DISTINCT FROM OLD.sign_envelope_id THEN
      IF OLD.sign_envelope_id IS NOT NULL
         AND (OLD.esign_status IS NULL OR OLD.esign_status NOT IN ('declined', 'voided', 'expired')) THEN
        RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
      END IF;
    END IF;

    IF OLD.esign_status = 'completed' AND NEW.esign_status IS DISTINCT FROM 'completed' THEN
      RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;

    IF (NEW.synced_employment_id IS NOT NULL OR NEW.synced_at IS NOT NULL)
       AND (NEW.esign_status IS DISTINCT FROM 'completed' OR NEW.synced_employment_id IS NULL OR NEW.synced_at IS NULL) THEN
      RAISE EXCEPTION 'HR_ADDENDUM_ISSUED_IMMUTABLE' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
