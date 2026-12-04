-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5449, Stage 7E follow-ups):
-- 1. Record `disputed_by` on `ludy_hr.payslip_receipt` so four-eyes dispute resolution cannot be bypassed by unlinking/relinking `payroll_employee.user_id`.
-- 2. Defense-in-depth BEFORE INSERT guards on `ludy_hr.payslip_receipt` (status = 'published', lifecycle columns NULL)
--    and `ludy_hr.policy_acknowledgement` (status = 'pending', acknowledged_at IS NULL).
-- 3. CHECK constraint on `ludy_hr.policy_acknowledgement` tying `acknowledged_at IS NOT NULL` to `status = 'acknowledged'`.
-- 4. Four-eyes DB guard in `ludy_hr.payslip_receipt_write_guard()` preventing an owner/admin from resolving their own dispute.
-- 5. Drop redundant index `ludy_hr.payslip_receipt_entity_org_idx` (covered by `payslip_receipt_run_fk_idx`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Track disputing user identity on `ludy_hr.payslip_receipt` for four-eyes enforcement across relinks.
ALTER TABLE ludy_hr.payslip_receipt
  ADD COLUMN IF NOT EXISTS disputed_by uuid NULL;

GRANT UPDATE (disputed_by) ON TABLE ludy_hr.payslip_receipt TO ludy_tenant;

-- 2. BEFORE INSERT initial-state guard on `ludy_hr.payslip_receipt`.
CREATE OR REPLACE FUNCTION ludy_hr.payslip_receipt_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'published'
     OR NEW.viewed_at IS NOT NULL
     OR NEW.confirmed_at IS NOT NULL
     OR NEW.disputed_at IS NOT NULL
     OR NEW.disputed_by IS NOT NULL
     OR NEW.dispute_reason IS NOT NULL
     OR NEW.resolved_by IS NOT NULL
     OR NEW.resolved_at IS NOT NULL
     OR NEW.resolution_note IS NOT NULL THEN
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_INITIAL_STATE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_receipt_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_payslip_receipt_insert_guard ON ludy_hr.payslip_receipt;
CREATE TRIGGER z_payslip_receipt_insert_guard
  BEFORE INSERT ON ludy_hr.payslip_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payslip_receipt_insert_guard();
ALTER TABLE ludy_hr.payslip_receipt ENABLE ALWAYS TRIGGER z_payslip_receipt_insert_guard;

-- 3. BEFORE INSERT initial-state guard and status/acknowledged_at CHECK on `ludy_hr.policy_acknowledgement`.
CREATE OR REPLACE FUNCTION ludy_hr.policy_acknowledgement_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' OR NEW.acknowledged_at IS NOT NULL THEN
    RAISE EXCEPTION 'HR_POLICY_ACK_INVALID_INITIAL_STATE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.policy_acknowledgement_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_policy_acknowledgement_insert_guard ON ludy_hr.policy_acknowledgement;
CREATE TRIGGER z_policy_acknowledgement_insert_guard
  BEFORE INSERT ON ludy_hr.policy_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.policy_acknowledgement_insert_guard();
ALTER TABLE ludy_hr.policy_acknowledgement ENABLE ALWAYS TRIGGER z_policy_acknowledgement_insert_guard;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'policy_acknowledgement_status_ack_at_chk'
       AND conrelid = 'ludy_hr.policy_acknowledgement'::regclass
  ) THEN
    ALTER TABLE ludy_hr.policy_acknowledgement
      ADD CONSTRAINT policy_acknowledgement_status_ack_at_chk
      CHECK (
        (status = 'pending' AND acknowledged_at IS NULL)
        OR (status = 'acknowledged' AND acknowledged_at IS NOT NULL)
      );
  END IF;
END $$;

-- 4. Four-eyes DB guard on `ludy_hr.payslip_receipt_write_guard()`: prevent owner/admin from resolving their own dispute.
CREATE OR REPLACE FUNCTION ludy_hr.payslip_receipt_write_guard()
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
  v_is_self boolean := false;
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.published_by IS DISTINCT FROM OLD.published_by
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.viewed_at IS NOT DISTINCT FROM OLD.viewed_at
     AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
     AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
     AND NEW.disputed_by IS NOT DISTINCT FROM OLD.disputed_by
     AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
     AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
     AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
     AND NEW.resolution_note IS NOT DISTINCT FROM OLD.resolution_note THEN
    IF v_is_admin THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_NOOP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may scrub dispute_reason / resolution_note after employee erasure.
  IF v_emp_erased IS NOT NULL THEN
    IF v_is_admin
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.viewed_at IS NOT DISTINCT FROM OLD.viewed_at
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.disputed_by IS NOT DISTINCT FROM OLD.disputed_by
       AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
       AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
       AND NEW.dispute_reason IS NULL
       AND NEW.resolution_note IS NULL
       AND (OLD.dispute_reason IS NOT NULL OR OLD.resolution_note IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  v_is_self := ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id);

  -- Staff actions on their own receipt: published -> viewed -> confirmed | disputed.
  IF OLD.status = 'published' AND NEW.status = 'viewed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.confirmed_at IS NOT NULL
       OR NEW.disputed_at IS NOT NULL
       OR NEW.disputed_by IS NOT NULL
       OR NEW.dispute_reason IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_VIEWED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('published', 'viewed') AND NEW.status = 'confirmed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.confirmed_at IS NULL
       OR NEW.disputed_at IS NOT NULL
       OR NEW.disputed_by IS NOT NULL
       OR NEW.dispute_reason IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_CONFIRM' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('published', 'viewed') AND NEW.status = 'disputed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.disputed_at IS NULL
       OR NEW.disputed_by IS DISTINCT FROM v_user
       OR NEW.dispute_reason IS NULL
       OR NEW.confirmed_at IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_DISPUTE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Admin/owner dispute resolution: disputed -> confirmed (four-eyes: cannot resolve own dispute, even after relink).
  IF OLD.status = 'disputed' AND NEW.status = 'confirmed' THEN
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_ADMIN_RESOLVE_ONLY' USING ERRCODE = '42501';
    END IF;
    IF v_is_self OR OLD.disputed_by IS NOT DISTINCT FROM v_user THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_RESOLVE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.disputed_at IS DISTINCT FROM OLD.disputed_at
       OR NEW.disputed_by IS DISTINCT FROM OLD.disputed_by
       OR NEW.dispute_reason IS DISTINCT FROM OLD.dispute_reason
       OR NEW.resolved_by IS DISTINCT FROM v_user
       OR NEW.resolved_at IS NULL
       OR NEW.confirmed_at IS NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_RESOLVE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_receipt_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- 5. Drop redundant index (covered by `payslip_receipt_run_fk_idx (org_id, legal_entity_id, run_id)`).
DROP INDEX IF EXISTS ludy_hr.payslip_receipt_entity_org_idx;
