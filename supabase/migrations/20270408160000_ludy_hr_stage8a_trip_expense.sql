-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5420, Stage 8A / B1): post-trip expense reimbursement (`ludy_hr.business_trip_expense`)
-- extending Stage 6B `ludy_hr.business_trip_request` with receipt metadata, 2-mode reimbursement
-- settlement (payroll or finance voucher), strict tenant + `le_scope` + `is_self_employee` RLS,
-- and PDPL erasure / `org_purge` guards.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- Ensure composite unique key on parent `ludy_hr.business_trip_request` so expense rows bind
-- `(org_id, legal_entity_id, employee_id, trip_request_id)` at the database level.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.business_trip_request'::regclass
       AND conname = 'business_trip_request_org_entity_emp_id_uq'
  ) THEN
    ALTER TABLE ludy_hr.business_trip_request
      ADD CONSTRAINT business_trip_request_org_entity_emp_id_uq
      UNIQUE (org_id, legal_entity_id, employee_id, id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS ludy_hr.business_trip_expense (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  trip_request_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  department_id uuid NULL,
  category text NOT NULL CHECK (category IN ('transport', 'lodging', 'meal', 'client_hospitality', 'other')),
  expense_on date NOT NULL,
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  vendor_name text NULL CHECK (
    vendor_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(vendor_name)) BETWEEN 1 AND 200
  ),
  invoice_number text NULL CHECK (
    invoice_number IS NULL
    OR pg_catalog.length(pg_catalog.btrim(invoice_number)) BETWEEN 1 AND 100
  ),
  description text NULL CHECK (
    description IS NULL
    OR pg_catalog.length(pg_catalog.btrim(description)) BETWEEN 1 AND 1000
  ),
  receipt_filename text NULL CHECK (
    receipt_filename IS NULL
    OR pg_catalog.length(pg_catalog.btrim(receipt_filename)) BETWEEN 1 AND 255
  ),
  receipt_mime_type text NULL CHECK (
    receipt_mime_type IS NULL
    OR receipt_mime_type IN ('application/pdf', 'image/png', 'image/jpeg', 'image/webp')
  ),
  receipt_size_bytes integer NULL CHECK (
    receipt_size_bytes IS NULL
    OR (receipt_size_bytes > 0 AND receipt_size_bytes <= 5242880)
  ),
  receipt_sha256 text NULL CHECK (
    receipt_sha256 IS NULL
    OR receipt_sha256 ~ '^[0-9a-f]{64}$'
  ),
  ocr_suggested boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'rejected', 'cancelled')),
  settlement_mode text NULL CHECK (settlement_mode IS NULL OR settlement_mode IN ('payroll', 'voucher')),
  settlement_month text NULL CHECK (
    settlement_month IS NULL
    OR settlement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
  ),
  payroll_run_id uuid NULL,
  finance_proposal_id uuid NULL,
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  decision_note text NULL CHECK (
    decision_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT business_trip_expense_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT business_trip_expense_trip_fk FOREIGN KEY (org_id, legal_entity_id, employee_id, trip_request_id)
    REFERENCES ludy_hr.business_trip_request (org_id, legal_entity_id, employee_id, id),
  CONSTRAINT business_trip_expense_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT business_trip_expense_department_fk FOREIGN KEY (org_id, department_id)
    REFERENCES ludy_hr.department (org_id, id) ON DELETE SET NULL,
  CONSTRAINT business_trip_expense_run_fk FOREIGN KEY (org_id, legal_entity_id, payroll_run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id) ON DELETE SET NULL,
  CONSTRAINT business_trip_expense_proposal_fk FOREIGN KEY (org_id, finance_proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id) ON DELETE SET NULL,
  CONSTRAINT business_trip_expense_receipt_ck CHECK (
    (receipt_sha256 IS NULL AND receipt_filename IS NULL AND receipt_mime_type IS NULL AND receipt_size_bytes IS NULL)
    OR (receipt_sha256 IS NOT NULL AND receipt_filename IS NOT NULL AND receipt_mime_type IS NOT NULL AND receipt_size_bytes IS NOT NULL)
  ),
  CONSTRAINT business_trip_expense_settlement_ck CHECK (
    (status <> 'approved' AND settlement_mode IS NULL AND settlement_month IS NULL AND payroll_run_id IS NULL AND finance_proposal_id IS NULL)
    OR (
      status = 'approved'
      AND (
        (settlement_mode = 'payroll' AND settlement_month IS NOT NULL AND finance_proposal_id IS NULL)
        OR (settlement_mode = 'voucher' AND settlement_month IS NULL AND payroll_run_id IS NULL AND finance_proposal_id IS NOT NULL)
      )
    )
  )
);

CREATE INDEX IF NOT EXISTS business_trip_expense_entity_org_idx
  ON ludy_hr.business_trip_expense (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS business_trip_expense_trip_fk_idx
  ON ludy_hr.business_trip_expense (org_id, legal_entity_id, employee_id, trip_request_id);

CREATE INDEX IF NOT EXISTS business_trip_expense_trip_status_idx
  ON ludy_hr.business_trip_expense (org_id, trip_request_id, status, expense_on DESC);

CREATE INDEX IF NOT EXISTS business_trip_expense_emp_idx
  ON ludy_hr.business_trip_expense (org_id, legal_entity_id, employee_id, expense_on DESC);

CREATE INDEX IF NOT EXISTS business_trip_expense_dept_idx
  ON ludy_hr.business_trip_expense (org_id, department_id, status);

CREATE INDEX IF NOT EXISTS business_trip_expense_run_fk_idx
  ON ludy_hr.business_trip_expense (org_id, legal_entity_id, payroll_run_id);

CREATE INDEX IF NOT EXISTS business_trip_expense_proposal_fk_idx
  ON ludy_hr.business_trip_expense (org_id, finance_proposal_id);

CREATE INDEX IF NOT EXISTS business_trip_expense_settle_month_idx
  ON ludy_hr.business_trip_expense (org_id, legal_entity_id, settlement_month, status);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.business_trip_expense;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.business_trip_expense
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.business_trip_expense ENABLE ALWAYS TRIGGER b_legal_entity;

-- Narrow display-name reader for L1 managers and admins inspecting trip expenses in scope.
CREATE OR REPLACE FUNCTION ludy_hr.business_trip_expense_employee_name(
  p_org_id uuid,
  p_expense_id uuid
)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_expense_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN NULL;
  END IF;
  SELECT x.employee_id, x.department_id, x.legal_entity_id
    INTO v_emp_id, v_dept_id, v_le_id
    FROM ludy_hr.business_trip_expense x
   WHERE x.org_id = v_org AND x.id = p_expense_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF (
    '*' = ANY (v_le_scope)
    OR v_le_id::text = ANY (v_le_scope)
  ) IS NOT TRUE THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_dept_id))
    ) IS NOT TRUE THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_employee_name(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_employee_name(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.business_trip_expense_employee_name(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.business_trip_expense_write_guard()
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
  v_emp_user_id uuid;
  v_emp_erased_at timestamptz;
  v_sole_owner boolean;
  v_is_self boolean;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'business_trip_expense: a user context is required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.trip_request_id IS DISTINCT FROM OLD.trip_request_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'business_trip_expense: immutable fields cannot change' USING ERRCODE = '42501';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.category IS NOT DISTINCT FROM OLD.category
     AND NEW.expense_on IS NOT DISTINCT FROM OLD.expense_on
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.vendor_name IS NOT DISTINCT FROM OLD.vendor_name
     AND NEW.invoice_number IS NOT DISTINCT FROM OLD.invoice_number
     AND NEW.description IS NOT DISTINCT FROM OLD.description
     AND NEW.receipt_filename IS NOT DISTINCT FROM OLD.receipt_filename
     AND NEW.receipt_mime_type IS NOT DISTINCT FROM OLD.receipt_mime_type
     AND NEW.receipt_size_bytes IS NOT DISTINCT FROM OLD.receipt_size_bytes
     AND NEW.receipt_sha256 IS NOT DISTINCT FROM OLD.receipt_sha256
     AND NEW.ocr_suggested IS NOT DISTINCT FROM OLD.ocr_suggested
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.settlement_mode IS NOT DISTINCT FROM OLD.settlement_mode
     AND NEW.settlement_month IS NOT DISTINCT FROM OLD.settlement_month
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.finance_proposal_id IS NOT DISTINCT FROM OLD.finance_proposal_id
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at
    INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may scrub free-text and receipt metadata after employee erasure.
  IF v_emp_erased_at IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.expense_on IS NOT DISTINCT FROM OLD.expense_on
       AND NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.ocr_suggested IS NOT DISTINCT FROM OLD.ocr_suggested
       AND NEW.settlement_mode IS NOT DISTINCT FROM OLD.settlement_mode
       AND NEW.settlement_month IS NOT DISTINCT FROM OLD.settlement_month
       AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
       AND NEW.finance_proposal_id IS NOT DISTINCT FROM OLD.finance_proposal_id
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.vendor_name IS NULL
       AND NEW.invoice_number IS NULL
       AND NEW.description IS NULL
       AND NEW.receipt_filename IS NULL
       AND NEW.receipt_mime_type IS NULL
       AND NEW.receipt_size_bytes IS NULL
       AND NEW.receipt_sha256 IS NULL
       AND NEW.decision_note IS NULL
       AND (
         OLD.vendor_name IS NOT NULL
         OR OLD.invoice_number IS NOT NULL
         OR OLD.description IS NOT NULL
         OR OLD.receipt_filename IS NOT NULL
         OR OLD.receipt_mime_type IS NOT NULL
         OR OLD.receipt_size_bytes IS NOT NULL
         OR OLD.receipt_sha256 IS NOT NULL
         OR OLD.decision_note IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'business_trip_expense: erased employee expense cannot transition' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'business_trip_expense: terminal expense cannot be modified' USING ERRCODE = '42501';
  END IF;

  -- Approved rows are frozen except linking/unlinking payroll_run_id to a draft payroll run by owner/admin.
  IF OLD.status = 'approved' THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status = 'approved'
       AND NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.expense_on IS NOT DISTINCT FROM OLD.expense_on
       AND NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.vendor_name IS NOT DISTINCT FROM OLD.vendor_name
       AND NEW.invoice_number IS NOT DISTINCT FROM OLD.invoice_number
       AND NEW.description IS NOT DISTINCT FROM OLD.description
       AND NEW.receipt_filename IS NOT DISTINCT FROM OLD.receipt_filename
       AND NEW.receipt_mime_type IS NOT DISTINCT FROM OLD.receipt_mime_type
       AND NEW.receipt_size_bytes IS NOT DISTINCT FROM OLD.receipt_size_bytes
       AND NEW.receipt_sha256 IS NOT DISTINCT FROM OLD.receipt_sha256
       AND NEW.ocr_suggested IS NOT DISTINCT FROM OLD.ocr_suggested
       AND NEW.settlement_mode = 'payroll'
       AND OLD.settlement_mode = 'payroll'
       AND NEW.settlement_month IS NOT DISTINCT FROM OLD.settlement_month
       AND NEW.finance_proposal_id IS NULL
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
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
    RAISE EXCEPTION 'business_trip_expense: approved expense cannot change decision or line details' USING ERRCODE = '42501';
  END IF;

  v_is_self := ludy_hr.is_self_employee(v_org, OLD.employee_id);
  v_sole_owner := ludy_hr.is_sole_owner_org(v_org);

  -- Draft edits or submission: draft -> draft | submitted.
  IF OLD.status = 'draft' AND NEW.status IN ('draft', 'submitted') THEN
    IF NOT v_is_self AND v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'business_trip_expense: caller cannot edit or submit draft' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL THEN
      RAISE EXCEPTION 'business_trip_expense: draft or submitted expense cannot stamp review columns' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Cancellation: draft | submitted -> cancelled.
  IF NEW.status = 'cancelled' THEN
    IF OLD.status NOT IN ('draft', 'submitted') THEN
      RAISE EXCEPTION 'business_trip_expense: invalid cancel transition' USING ERRCODE = '42501';
    END IF;
    IF NOT v_is_self AND v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'business_trip_expense: caller cannot cancel expense' USING ERRCODE = '42501';
    END IF;
    IF NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL THEN
      RAISE EXCEPTION 'business_trip_expense: cancel cannot alter expense details or review columns' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Approval: submitted -> approved (owner/admin only; four-eyes except sole-owner OPC).
  IF OLD.status = 'submitted' AND NEW.status = 'approved' THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'business_trip_expense: approval requires owner or admin' USING ERRCODE = '42501';
    END IF;
    IF (v_user = v_emp_user_id OR v_user = OLD.created_by) AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'business_trip_expense: self-approval forbidden' USING ERRCODE = '42501';
    END IF;
    IF NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested THEN
      RAISE EXCEPTION 'business_trip_expense: approval cannot alter submitted line details' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user OR NEW.reviewed_at IS NULL THEN
      RAISE EXCEPTION 'business_trip_expense: reviewed_by must match caller' USING ERRCODE = '42501';
    END IF;
    IF NEW.payroll_run_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_hr.payroll_run r
          WHERE r.org_id = OLD.org_id AND r.legal_entity_id = OLD.legal_entity_id
            AND r.id = NEW.payroll_run_id AND r.status = 'draft'
       ) THEN
      RAISE EXCEPTION 'business_trip_expense: payroll_run_id must reference a draft run' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Rejection: submitted -> rejected (owner/admin only).
  IF OLD.status = 'submitted' AND NEW.status = 'rejected' THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'business_trip_expense: rejection requires owner or admin' USING ERRCODE = '42501';
    END IF;
    IF NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested THEN
      RAISE EXCEPTION 'business_trip_expense: rejection cannot alter submitted line details' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user
       OR NEW.reviewed_at IS NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL THEN
      RAISE EXCEPTION 'business_trip_expense: invalid reject transition columns' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'business_trip_expense: disallowed status transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_business_trip_expense_write_guard ON ludy_hr.business_trip_expense;
CREATE TRIGGER z_business_trip_expense_write_guard
  BEFORE UPDATE ON ludy_hr.business_trip_expense
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.business_trip_expense_write_guard();
ALTER TABLE ludy_hr.business_trip_expense ENABLE ALWAYS TRIGGER z_business_trip_expense_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.business_trip_expense_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_BUSINESS_TRIP_EXPENSE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.business_trip_expense_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_business_trip_expense_delete_guard ON ludy_hr.business_trip_expense;
CREATE TRIGGER z_business_trip_expense_delete_guard
  BEFORE DELETE ON ludy_hr.business_trip_expense
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.business_trip_expense_delete_guard();
ALTER TABLE ludy_hr.business_trip_expense ENABLE ALWAYS TRIGGER z_business_trip_expense_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.business_trip_expense');
REVOKE ALL ON TABLE ludy_hr.business_trip_expense FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.business_trip_expense FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON TABLE ludy_hr.business_trip_expense TO ludy_tenant;
GRANT UPDATE (
  category,
  expense_on,
  amount,
  vendor_name,
  invoice_number,
  description,
  receipt_filename,
  receipt_mime_type,
  receipt_size_bytes,
  receipt_sha256,
  ocr_suggested,
  status,
  settlement_mode,
  settlement_month,
  payroll_run_id,
  finance_proposal_id,
  reviewed_by,
  reviewed_at,
  decision_note,
  updated_at
) ON TABLE ludy_hr.business_trip_expense TO ludy_tenant;

DROP POLICY IF EXISTS le_scope ON ludy_hr.business_trip_expense;
CREATE POLICY le_scope ON ludy_hr.business_trip_expense AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))
  WITH CHECK ('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]));

DROP POLICY IF EXISTS business_trip_expense_select ON ludy_hr.business_trip_expense;
CREATE POLICY business_trip_expense_select ON ludy_hr.business_trip_expense AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = business_trip_expense.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
      OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))
    )
  );

DROP POLICY IF EXISTS business_trip_expense_insert ON ludy_hr.business_trip_expense;
CREATE POLICY business_trip_expense_insert ON ludy_hr.business_trip_expense AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND created_by IS NOT NULL
    AND created_by = (SELECT ludy_kernel.ctx_user_id())
    AND status IN ('draft', 'submitted')
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND decision_note IS NULL
    AND settlement_mode IS NULL
    AND settlement_month IS NULL
    AND payroll_run_id IS NULL
    AND finance_proposal_id IS NULL
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = business_trip_expense.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
    )
  );

DROP POLICY IF EXISTS business_trip_expense_update ON ludy_hr.business_trip_expense;
CREATE POLICY business_trip_expense_update ON ludy_hr.business_trip_expense AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = business_trip_expense.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (
      EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member tm
         WHERE tm.org_id = business_trip_expense.org_id
           AND tm.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND tm.role IN ('owner', 'admin')
      )
      OR ludy_hr.is_self_employee(org_id, employee_id)
    )
  );

DROP POLICY IF EXISTS business_trip_expense_delete ON ludy_hr.business_trip_expense;
CREATE POLICY business_trip_expense_delete ON ludy_hr.business_trip_expense AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (false);
