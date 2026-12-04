-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 10B (#6406, S10-2): Salary advance statutory cap guard (Labor Code 2019 Art. 101 / Decree 145/2020),
-- configurable org cap policy, and multi-run installment offset schedule (`ludy_hr.salary_advance_installment`).

SET LOCAL lock_timeout = '2s';

-- 1. Extend ludy_hr.salary_advance_request with multi-month installment & cap audit metadata.
ALTER TABLE ludy_hr.salary_advance_request
  ADD COLUMN IF NOT EXISTS installment_months integer NOT NULL DEFAULT 1
    CHECK (installment_months BETWEEN 1 AND 12),
  ADD COLUMN IF NOT EXISTS advance_reason_kind text NOT NULL DEFAULT 'general'
    CHECK (advance_reason_kind IN ('general', 'civic_duty')),
  ADD COLUMN IF NOT EXISTS cap_policy_percent numeric(5, 2)
    CHECK (cap_policy_percent IS NULL OR (cap_policy_percent > 0 AND cap_policy_percent <= 100)),
  ADD COLUMN IF NOT EXISTS cap_warning boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS cap_override_note text
    CHECK (cap_override_note IS NULL OR pg_catalog.length(cap_override_note) <= 500);

GRANT UPDATE (cap_override_note) ON ludy_hr.salary_advance_request TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.salary_advance_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_user_id uuid;
  v_emp_erased_at timestamptz;
  v_mgr_id uuid;
  v_dept_archived_at timestamptz;
  v_sole_owner boolean;
  v_is_self_or_creator boolean;
  v_has_active_non_self_mgr boolean := false;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'salary_advance_request: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  -- Allow PDPL erasure to clear free-text PII after employee.erased_at is set.
  IF v_role IN ('owner', 'admin')
     AND NEW.status = OLD.status
     AND NEW.reason IS NULL
     AND NEW.decision_note IS NULL
     AND NEW.cap_override_note IS NULL
     AND (OLD.reason IS NOT NULL OR OLD.decision_note IS NOT NULL OR OLD.cap_override_note IS NOT NULL)
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.month IS NOT DISTINCT FROM OLD.month
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.installment_months IS NOT DISTINCT FROM OLD.installment_months
     AND NEW.advance_reason_kind IS NOT DISTINCT FROM OLD.advance_reason_kind
     AND NEW.cap_policy_percent IS NOT DISTINCT FROM OLD.cap_policy_percent
     AND NEW.cap_warning IS NOT DISTINCT FROM OLD.cap_warning
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.month IS DISTINCT FROM OLD.month
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.installment_months IS DISTINCT FROM OLD.installment_months
     OR NEW.advance_reason_kind IS DISTINCT FROM OLD.advance_reason_kind
     OR NEW.cap_policy_percent IS DISTINCT FROM OLD.cap_policy_percent
     OR NEW.cap_warning IS DISTINCT FROM OLD.cap_warning
     OR NEW.cap_override_note IS DISTINCT FROM OLD.cap_override_note
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'salary_advance_request: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  -- Terminal states (rejected / cancelled) are frozen except updated_at-only no-ops by owner/admin.
  IF OLD.status IN ('rejected', 'cancelled') THEN
    IF NEW.status = OLD.status
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'salary_advance_request: terminal request cannot be modified' USING ERRCODE = '42501';
  END IF;

  -- Approved requests are frozen except linking/unlinking payroll_run_id to a draft run by owner/admin.
  IF OLD.status = 'approved' THEN
    IF NEW.status = 'approved'
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      IF NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id THEN
        RETURN NEW;
      END IF;
      IF v_role IN ('owner', 'admin')
         AND (
           OLD.payroll_run_id IS NULL OR EXISTS (
             SELECT 1 FROM ludy_hr.payroll_run r
              WHERE r.org_id = OLD.org_id AND r.legal_entity_id = OLD.legal_entity_id
                AND r.id = OLD.payroll_run_id AND r.status = 'draft'
           )
         )
         AND (
           NEW.payroll_run_id IS NULL OR EXISTS (
             SELECT 1 FROM ludy_hr.payroll_run r
              WHERE r.org_id = OLD.org_id AND r.legal_entity_id = OLD.legal_entity_id
                AND r.id = NEW.payroll_run_id AND r.status = 'draft'
           )
         ) THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'salary_advance_request: approved request cannot change status or decision' USING ERRCODE = '42501';
  END IF;

  -- No-op timestamp touch on pending rows (e.g. RLS matrix probe).
  IF NEW.status = OLD.status
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;

  IF v_emp_erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'salary_advance_request: erased employee request cannot transition' USING ERRCODE = '42501';
  END IF;

  IF OLD.department_id IS NOT NULL THEN
    SELECT d.manager_user_id, d.archived_at INTO v_mgr_id, v_dept_archived_at
      FROM ludy_hr.department d
     WHERE d.org_id = v_org AND d.id = OLD.department_id;
    IF FOUND
       AND v_dept_archived_at IS NULL
       AND v_mgr_id IS NOT NULL
       AND v_mgr_id IS DISTINCT FROM v_emp_user_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = v_org AND m.user_id = v_mgr_id AND m.role IN ('owner', 'admin', 'member')
       ) THEN
      v_has_active_non_self_mgr := true;
    END IF;
  END IF;

  v_sole_owner := ludy_hr.is_sole_owner_org(v_org);
  v_is_self_or_creator := (v_user = v_emp_user_id OR v_user = OLD.created_by);

  IF NEW.payroll_run_id IS NOT NULL THEN
    RAISE EXCEPTION 'salary_advance_request: only approved requests can link payroll_run_id' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF OLD.status NOT IN ('pending_l1', 'pending_final') THEN
      RAISE EXCEPTION 'salary_advance_request: invalid cancel transition' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.final_acted_by IS DISTINCT FROM OLD.final_acted_by
       OR NEW.final_acted_at IS DISTINCT FROM OLD.final_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
      RAISE EXCEPTION 'salary_advance_request: cancel cannot alter approval fields' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR (v_user = v_emp_user_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'salary_advance_request: caller cannot cancel request' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'pending_final' AND OLD.status = 'pending_l1' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
       OR NEW.l1_acted_at IS NULL
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL THEN
      RAISE EXCEPTION 'salary_advance_request: invalid L1 transition columns' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'salary_advance_request: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_has_active_non_self_mgr THEN
      IF v_mgr_id IS DISTINCT FROM v_user THEN
        RAISE EXCEPTION 'salary_advance_request: only active department manager can L1 approve' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'salary_advance_request: L1 approval requires active department manager or admin fallback' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' THEN
    IF OLD.status <> 'pending_final' THEN
      RAISE EXCEPTION 'salary_advance_request: final approval requires pending_final' USING ERRCODE = '42501';
    END IF;
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'salary_advance_request: final approval requires owner or admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'salary_advance_request: L1 fields cannot change during final approval' USING ERRCODE = '42501';
    END IF;
    IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
      RAISE EXCEPTION 'salary_advance_request: final_acted_by must match caller' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'salary_advance_request: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'rejected' THEN
    IF OLD.status NOT IN ('pending_l1', 'pending_final') THEN
      RAISE EXCEPTION 'salary_advance_request: invalid reject transition' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
         OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
        RAISE EXCEPTION 'salary_advance_request: reject cannot alter L1 fields' USING ERRCODE = '42501';
      END IF;
      IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
        RAISE EXCEPTION 'salary_advance_request: reject final_acted_by must match caller' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status = 'pending_l1' AND v_has_active_non_self_mgr AND v_mgr_id = v_user AND NOT v_is_self_or_creator THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
         OR NEW.l1_acted_at IS NULL
         OR NEW.final_acted_by IS NOT NULL
         OR NEW.final_acted_at IS NOT NULL THEN
        RAISE EXCEPTION 'salary_advance_request: L1 reject must stamp l1_approver_user_id' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'salary_advance_request: caller cannot reject request' USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'salary_advance_request: disallowed status transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END $$;

-- 3. Multi-run salary advance installment offset schedule (<= 1 installment per month per request).
CREATE TABLE IF NOT EXISTS ludy_hr.salary_advance_installment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  request_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  installment_no integer NOT NULL CHECK (installment_no BETWEEN 1 AND 12),
  month text NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'deducted', 'cancelled')),
  payroll_run_id uuid,
  note text CHECK (note IS NULL OR pg_catalog.length(note) <= 500),
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT salary_advance_installment_entity_fk FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT salary_advance_installment_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id) REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT salary_advance_installment_request_fk FOREIGN KEY (org_id, request_id) REFERENCES ludy_hr.salary_advance_request (org_id, id) ON DELETE CASCADE,
  CONSTRAINT salary_advance_installment_payroll_run_fk FOREIGN KEY (org_id, legal_entity_id, payroll_run_id) REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id),
  CONSTRAINT salary_advance_installment_req_no_uq UNIQUE (org_id, request_id, installment_no),
  CONSTRAINT salary_advance_installment_req_month_uq UNIQUE (org_id, request_id, month)
);

CREATE INDEX IF NOT EXISTS salary_advance_installment_emp_month_idx
  ON ludy_hr.salary_advance_installment (org_id, legal_entity_id, employee_id, month, status);
CREATE INDEX IF NOT EXISTS salary_advance_installment_run_idx
  ON ludy_hr.salary_advance_installment (org_id, legal_entity_id, payroll_run_id) WHERE payroll_run_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.salary_advance_installment;
CREATE TRIGGER b_legal_entity BEFORE INSERT OR UPDATE ON ludy_hr.salary_advance_installment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.salary_advance_installment ENABLE ALWAYS TRIGGER b_legal_entity;

DROP TRIGGER IF EXISTS c_stage6b_insert_guard ON ludy_hr.salary_advance_installment;
CREATE TRIGGER c_stage6b_insert_guard AFTER INSERT ON ludy_hr.salary_advance_installment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.stage6b_insert_guard();
ALTER TABLE ludy_hr.salary_advance_installment ENABLE ALWAYS TRIGGER c_stage6b_insert_guard;

CREATE OR REPLACE FUNCTION ludy_hr.salary_advance_installment_insert_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_req_emp uuid;
  v_req_le uuid;
  v_req_status text;
  v_req_months integer;
  v_req_amount numeric(14, 2);
  v_scheduled_total numeric(14, 2);
BEGIN
  SELECT r.employee_id, r.legal_entity_id, r.status, r.installment_months, r.amount
    INTO v_req_emp, v_req_le, v_req_status, v_req_months, v_req_amount
    FROM ludy_hr.salary_advance_request r
   WHERE r.org_id = NEW.org_id AND r.id = NEW.request_id;
  IF NOT FOUND OR v_req_emp IS DISTINCT FROM NEW.employee_id OR v_req_le IS DISTINCT FROM NEW.legal_entity_id THEN
    RAISE EXCEPTION 'salary_advance_installment: parent request mismatch' USING ERRCODE = '42501';
  END IF;
  IF v_req_status NOT IN ('pending_l1', 'pending_final') THEN
    RAISE EXCEPTION 'salary_advance_installment: parent request must be pending before inserting installments' USING ERRCODE = '42501';
  END IF;
  IF NEW.installment_no < 1 OR NEW.installment_no > v_req_months THEN
    RAISE EXCEPTION 'salary_advance_installment: installment_no exceeds parent installment_months' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM 'scheduled' OR NEW.payroll_run_id IS NOT NULL THEN
    RAISE EXCEPTION 'salary_advance_installment: new installment must be unlinked scheduled' USING ERRCODE = '42501';
  END IF;
  IF NEW.amount > v_req_amount THEN
    RAISE EXCEPTION 'salary_advance_installment: amount exceeds parent request amount' USING ERRCODE = '42501';
  END IF;
  SELECT COALESCE(SUM(i.amount), 0)
    INTO v_scheduled_total
    FROM ludy_hr.salary_advance_installment i
   WHERE i.org_id = NEW.org_id
     AND i.request_id = NEW.request_id
     AND i.status <> 'cancelled';
  IF v_scheduled_total > v_req_amount THEN
    RAISE EXCEPTION 'salary_advance_installment: total scheduled installments exceed parent request amount' USING ERRCODE = '42501';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.salary_advance_installment_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS d_installment_insert_guard ON ludy_hr.salary_advance_installment;
CREATE TRIGGER d_installment_insert_guard AFTER INSERT ON ludy_hr.salary_advance_installment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.salary_advance_installment_insert_guard();
ALTER TABLE ludy_hr.salary_advance_installment ENABLE ALWAYS TRIGGER d_installment_insert_guard;

CREATE OR REPLACE FUNCTION ludy_hr.salary_advance_installment_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_emp_user_id uuid;
  v_emp_erased_at timestamptz;
  v_req_dept_id uuid;
  v_req_status text;
  v_run_status text;
  v_has_active_non_self_mgr boolean := false;
BEGIN
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'salary_advance_installment: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  -- Allow PDPL erasure to clear free-text note after employee.erased_at is set.
  IF v_role IN ('owner', 'admin')
     AND NEW.status = OLD.status
     AND NEW.note IS NULL
     AND OLD.note IS NOT NULL
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.id IS NOT DISTINCT FROM OLD.id
     AND NEW.legal_entity_id IS NOT DISTINCT FROM OLD.legal_entity_id
     AND NEW.request_id IS NOT DISTINCT FROM OLD.request_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.installment_no IS NOT DISTINCT FROM OLD.installment_no
     AND NEW.month IS NOT DISTINCT FROM OLD.month
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.request_id IS DISTINCT FROM OLD.request_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.installment_no IS DISTINCT FROM OLD.installment_no
     OR NEW.month IS DISTINCT FROM OLD.month
     OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'salary_advance_installment: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  -- No-op touch (e.g. RLS matrix probe).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.note IS NOT DISTINCT FROM OLD.note THEN
    RETURN NEW;
  END IF;

  -- Finalized (deducted) or cancelled installments are immutable.
  IF OLD.status IN ('deducted', 'cancelled') THEN
    RAISE EXCEPTION 'salary_advance_installment: terminal installment cannot change' USING ERRCODE = '42501';
  END IF;

  SELECT e.user_id, e.erased_at INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;
  IF v_emp_erased_at IS NOT NULL THEN
    RAISE EXCEPTION 'salary_advance_installment: erased employee installment cannot transition' USING ERRCODE = '42501';
  END IF;

  SELECT r.department_id, r.status INTO v_req_dept_id, v_req_status
    FROM ludy_hr.salary_advance_request r
   WHERE r.org_id = v_org AND r.id = OLD.request_id;

  IF NEW.status = 'cancelled' THEN
    IF v_req_status IS NULL OR v_req_status NOT IN ('rejected', 'cancelled') THEN
      RAISE EXCEPTION 'salary_advance_installment: HR_ADVANCE_INSTALLMENT_PARENT_ACTIVE' USING ERRCODE = '42501';
    END IF;
    IF NEW.payroll_run_id IS NOT NULL OR OLD.payroll_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'salary_advance_installment: cannot cancel linked installment' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR (v_user = v_emp_user_id) THEN
      RETURN NEW;
    END IF;
    IF v_req_dept_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_req_dept_id) THEN
      v_has_active_non_self_mgr := true;
    END IF;
    IF v_has_active_non_self_mgr THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'salary_advance_installment: caller cannot cancel installment' USING ERRCODE = '42501';
  END IF;

  IF v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'salary_advance_installment: only owner or admin can link or deduct installments' USING ERRCODE = '42501';
  END IF;

  IF v_req_status IS DISTINCT FROM 'approved' THEN
    RAISE EXCEPTION 'salary_advance_installment: parent request must be approved before linking or deducting' USING ERRCODE = '42501';
  END IF;

  IF OLD.payroll_run_id IS NOT NULL THEN
    SELECT pr.status INTO v_run_status
      FROM ludy_hr.payroll_run pr
     WHERE pr.org_id = v_org AND pr.legal_entity_id = OLD.legal_entity_id AND pr.id = OLD.payroll_run_id;
    IF v_run_status IS DISTINCT FROM 'draft' AND (NEW.payroll_run_id IS DISTINCT FROM OLD.payroll_run_id OR NEW.status <> 'deducted') THEN
      RAISE EXCEPTION 'salary_advance_installment: finalized payroll run installment cannot unlink' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status = 'deducted' THEN
    IF NEW.payroll_run_id IS NULL THEN
      RAISE EXCEPTION 'salary_advance_installment: deducted requires payroll_run_id' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'scheduled' THEN
    IF NEW.payroll_run_id IS NOT NULL THEN
      SELECT pr.status INTO v_run_status
        FROM ludy_hr.payroll_run pr
       WHERE pr.org_id = v_org AND pr.legal_entity_id = OLD.legal_entity_id AND pr.id = NEW.payroll_run_id;
      IF v_run_status IS DISTINCT FROM 'draft' THEN
        RAISE EXCEPTION 'salary_advance_installment: can only link scheduled installment to a draft payroll run' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'salary_advance_installment: disallowed status transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_hr.salary_advance_installment_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS salary_advance_installment_update_guard ON ludy_hr.salary_advance_installment;
CREATE TRIGGER salary_advance_installment_update_guard BEFORE UPDATE ON ludy_hr.salary_advance_installment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.salary_advance_installment_update_guard();
ALTER TABLE ludy_hr.salary_advance_installment ENABLE ALWAYS TRIGGER salary_advance_installment_update_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.salary_advance_installment');
REVOKE DELETE, UPDATE ON ludy_hr.salary_advance_installment FROM ludy_tenant;
GRANT UPDATE (
  status,
  payroll_run_id,
  note,
  updated_at
) ON ludy_hr.salary_advance_installment TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_hr.salary_advance_installment;
CREATE POLICY le_scope ON ludy_hr.salary_advance_installment AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS salary_advance_installment_select ON ludy_hr.salary_advance_installment;
CREATE POLICY salary_advance_installment_select ON ludy_hr.salary_advance_installment AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = salary_advance_installment.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
      OR EXISTS (
        SELECT 1 FROM ludy_hr.salary_advance_request r
         WHERE r.org_id = salary_advance_installment.org_id
           AND r.id = salary_advance_installment.request_id
           AND r.department_id IS NOT NULL
           AND ludy_hr.is_active_dept_manager(r.org_id, r.department_id)
      )
    )
  );

DROP POLICY IF EXISTS salary_advance_installment_insert ON ludy_hr.salary_advance_installment;
CREATE POLICY salary_advance_installment_insert ON ludy_hr.salary_advance_installment AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND created_by IS NOT NULL
    AND created_by = (SELECT ludy_kernel.ctx_user_id())
    AND status = 'scheduled'
    AND payroll_run_id IS NULL
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = salary_advance_installment.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
    )
    AND EXISTS (
      SELECT 1 FROM ludy_hr.salary_advance_request r
       WHERE r.org_id = salary_advance_installment.org_id
         AND r.id = salary_advance_installment.request_id
         AND r.employee_id = salary_advance_installment.employee_id
    )
  );

DROP POLICY IF EXISTS salary_advance_installment_update ON ludy_hr.salary_advance_installment;
CREATE POLICY salary_advance_installment_update ON ludy_hr.salary_advance_installment AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = salary_advance_installment.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
      OR EXISTS (
        SELECT 1 FROM ludy_hr.salary_advance_request r
         WHERE r.org_id = salary_advance_installment.org_id
           AND r.id = salary_advance_installment.request_id
           AND r.department_id IS NOT NULL
           AND ludy_hr.is_active_dept_manager(r.org_id, r.department_id)
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = salary_advance_installment.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
      OR EXISTS (
        SELECT 1 FROM ludy_hr.salary_advance_request r
         WHERE r.org_id = salary_advance_installment.org_id
           AND r.id = salary_advance_installment.request_id
           AND r.department_id IS NOT NULL
           AND ludy_hr.is_active_dept_manager(r.org_id, r.department_id)
      )
    )
  );

DROP POLICY IF EXISTS salary_advance_installment_delete ON ludy_hr.salary_advance_installment;
CREATE POLICY salary_advance_installment_delete ON ludy_hr.salary_advance_installment AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (false);

-- 4. Trigger-maintained employment term snapshot on ludy_hr.payroll_employee so linked members can preview and cap-check
--    their own advance basis under existing payroll_employee self-SELECT RLS without weakening payroll_employment RLS
--    or adding any new ludy_app-executable SECURITY DEFINER function.
ALTER TABLE ludy_hr.payroll_employee
  ADD COLUMN IF NOT EXISTS advance_terms_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION ludy_hr.sync_employee_advance_terms_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_emp uuid;
  v_terms jsonb;
BEGIN
  IF TG_OP = 'DELETE' AND NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN NULL;
  END IF;
  v_org := COALESCE(NEW.org_id, OLD.org_id);
  v_emp := COALESCE(NEW.employee_id, OLD.employee_id);
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', t.id,
        'effective_from', pg_catalog.to_char(t.effective_from, 'YYYY-MM-DD'),
        'contract_type', t.contract_type,
        'region', t.region,
        'base_wage', t.base_wage::text,
        'pay_basis', COALESCE(t.pay_basis, 'monthly'),
        'hourly_rate', t.hourly_rate::text,
        'piece_rate', t.piece_rate::text,
        'scheduled_hours_per_day', COALESCE(t.scheduled_hours_per_day, 8)::text,
        'tax_resident', COALESCE(t.tax_resident, true),
        'term_months', t.term_months
      )
      ORDER BY t.effective_from ASC, t.created_at ASC, t.id ASC
    ),
    '[]'::jsonb
  )
    INTO v_terms
    FROM ludy_hr.payroll_employment t
   WHERE t.org_id = v_org AND t.employee_id = v_emp;

  UPDATE ludy_hr.payroll_employee e
     SET advance_terms_snapshot = v_terms
   WHERE e.org_id = v_org
     AND e.id = v_emp
     AND e.erased_at IS NULL;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.sync_employee_advance_terms_snapshot() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_sync_advance_terms_snapshot ON ludy_hr.payroll_employment;
CREATE TRIGGER c_sync_advance_terms_snapshot
  AFTER INSERT OR UPDATE OR DELETE ON ludy_hr.payroll_employment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.sync_employee_advance_terms_snapshot();
ALTER TABLE ludy_hr.payroll_employment ENABLE ALWAYS TRIGGER c_sync_advance_terms_snapshot;

CREATE OR REPLACE FUNCTION ludy_hr.clear_employee_advance_terms_on_erase()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.erased_at IS NOT NULL THEN
    NEW.advance_terms_snapshot := '[]'::jsonb;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.clear_employee_advance_terms_on_erase() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_clear_advance_terms_on_erase ON ludy_hr.payroll_employee;
CREATE TRIGGER c_clear_advance_terms_on_erase
  BEFORE UPDATE OF erased_at ON ludy_hr.payroll_employee
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.clear_employee_advance_terms_on_erase();
ALTER TABLE ludy_hr.payroll_employee ENABLE ALWAYS TRIGGER c_clear_advance_terms_on_erase;

UPDATE ludy_hr.payroll_employee e
   SET advance_terms_snapshot = COALESCE(
     (
       SELECT pg_catalog.jsonb_agg(
         pg_catalog.jsonb_build_object(
           'id', t.id,
           'effective_from', pg_catalog.to_char(t.effective_from, 'YYYY-MM-DD'),
           'contract_type', t.contract_type,
           'region', t.region,
           'base_wage', t.base_wage::text,
           'pay_basis', COALESCE(t.pay_basis, 'monthly'),
           'hourly_rate', t.hourly_rate::text,
           'piece_rate', t.piece_rate::text,
           'scheduled_hours_per_day', COALESCE(t.scheduled_hours_per_day, 8)::text,
           'tax_resident', COALESCE(t.tax_resident, true),
           'term_months', t.term_months
         )
         ORDER BY t.effective_from ASC, t.created_at ASC, t.id ASC
       )
       FROM ludy_hr.payroll_employment t
      WHERE t.org_id = e.org_id AND t.employee_id = e.id
     ),
     '[]'::jsonb
   )
 WHERE e.erased_at IS NULL;
