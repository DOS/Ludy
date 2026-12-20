-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 39B S39B-1 (#10650, docs/plan/payroll.md section 39):
--   1. Create ludy_hr.staff_expense_policy (non-trip staff daily expense and petty-cash
--      policies per legal entity, optional work location, and VN SME category) with
--      owner/admin write RLS, owner/admin + active branch-manager + matching active linked
--      employee read RLS, sealed closed to mcp_* and member_vy, DELETE false.
--   2. Create ludy_hr.staff_expense_claim (non-trip staff daily expense and petty-cash
--      claims with NUMERIC(18, 2) money, receipt metadata, mutual-exclusion double-payout
--      CHECK constraints and write-guard trigger, anti-self-approval with sole-owner OPC
--      exception, branch-manager approval cap guard, and PDPL erasure redaction) sealed
--      closed to mcp_* and member_vy, DELETE false.
--   3. Restate ludy_kernel.org_purge(integer) to purge ludy_hr.staff_expense_claim and
--      ludy_hr.staff_expense_policy inside the ludy.org_purge GUC window in FK-safe order.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.staff_expense_policy
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.staff_expense_policy (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  work_location_id uuid NULL,
  category text NOT NULL CHECK (
    category IN (
      'transport_grab',
      'delivery_courier',
      'stationery_supplies',
      'client_hospitality',
      'branch_petty_cash',
      'utilities_other'
    )
  ),
  monthly_soft_cap_vnd numeric(18, 2) NULL CHECK (
    monthly_soft_cap_vnd IS NULL OR monthly_soft_cap_vnd > 0
  ),
  branch_manager_max_approve_vnd numeric(18, 2) NULL CHECK (
    branch_manager_max_approve_vnd IS NULL OR branch_manager_max_approve_vnd > 0
  ),
  vat_invoice_threshold_vnd numeric(18, 2) NOT NULL DEFAULT 200000 CHECK (
    vat_invoice_threshold_vnd >= 0
  ),
  require_receipt boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT staff_expense_policy_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT staff_expense_policy_location_fk FOREIGN KEY (org_id, legal_entity_id, work_location_id)
    REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS staff_expense_policy_active_scope_uq
  ON ludy_hr.staff_expense_policy (org_id, legal_entity_id, work_location_id, category)
  NULLS NOT DISTINCT
  WHERE active = true;

CREATE INDEX IF NOT EXISTS staff_expense_policy_entity_org_idx
  ON ludy_hr.staff_expense_policy (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS staff_expense_policy_org_location_idx
  ON ludy_hr.staff_expense_policy (org_id, legal_entity_id, work_location_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.staff_expense_policy;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.staff_expense_policy
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.staff_expense_policy ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.staff_expense_policy_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_loc_entity uuid;
  v_loc_archived timestamptz;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' AND ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_POLICY_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
    IF NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
       AND NEW.monthly_soft_cap_vnd IS NOT DISTINCT FROM OLD.monthly_soft_cap_vnd
       AND NEW.branch_manager_max_approve_vnd IS NOT DISTINCT FROM OLD.branch_manager_max_approve_vnd
       AND NEW.vat_invoice_threshold_vnd IS NOT DISTINCT FROM OLD.vat_invoice_threshold_vnd
       AND NEW.require_receipt IS NOT DISTINCT FROM OLD.require_receipt
       AND NEW.active IS NOT DISTINCT FROM OLD.active THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
       OR (NEW.active = true AND OLD.active = false)
     ) THEN
    SELECT wl.legal_entity_id, wl.archived_at
      INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id
       AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_POLICY_LOCATION_INVALID' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.staff_expense_policy_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.staff_expense_policy_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_staff_expense_policy_write_guard ON ludy_hr.staff_expense_policy;
CREATE TRIGGER z_staff_expense_policy_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.staff_expense_policy
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.staff_expense_policy_write_guard();
ALTER TABLE ludy_hr.staff_expense_policy ENABLE ALWAYS TRIGGER z_staff_expense_policy_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.staff_expense_policy_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER)
       = (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure)
     AND NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text
     AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     AND ludy_kernel.ctx_actor_type() = 'system'
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id AND t.status = 'offboarding') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_STAFF_EXPENSE_POLICY_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.staff_expense_policy_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.staff_expense_policy_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_staff_expense_policy_delete_guard ON ludy_hr.staff_expense_policy;
CREATE TRIGGER z_staff_expense_policy_delete_guard
  BEFORE DELETE ON ludy_hr.staff_expense_policy
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.staff_expense_policy_delete_guard();
ALTER TABLE ludy_hr.staff_expense_policy ENABLE ALWAYS TRIGGER z_staff_expense_policy_delete_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.staff_expense_policy;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.staff_expense_policy
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.staff_expense_policy ENABLE ALWAYS TRIGGER append_only_truncate;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.staff_expense_policy');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.staff_expense_policy');
REVOKE ALL ON TABLE ludy_hr.staff_expense_policy FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.staff_expense_policy FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.staff_expense_policy TO ludy_tenant;
GRANT UPDATE (
  work_location_id,
  monthly_soft_cap_vnd,
  branch_manager_max_approve_vnd,
  vat_invoice_threshold_vnd,
  require_receipt,
  active,
  updated_at
) ON TABLE ludy_hr.staff_expense_policy TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_policy_insert ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY staff_expense_policy_insert ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_policy_update ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY staff_expense_policy_update ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_policy_delete ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY staff_expense_policy_delete ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. ludy_hr.staff_expense_claim
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.staff_expense_claim (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  department_id uuid NULL,
  work_location_id uuid NULL,
  category text NOT NULL CHECK (
    category IN (
      'transport_grab',
      'delivery_courier',
      'stationery_supplies',
      'client_hospitality',
      'branch_petty_cash',
      'utilities_other'
    )
  ),
  expense_on date NOT NULL,
  amount numeric(18, 2) NOT NULL CHECK (amount > 0),
  vendor_name text NULL CHECK (
    vendor_name IS NULL
    OR pg_catalog.length(pg_catalog.btrim(vendor_name)) BETWEEN 1 AND 200
  ),
  invoice_number text NULL CHECK (
    invoice_number IS NULL
    OR pg_catalog.length(pg_catalog.btrim(invoice_number)) BETWEEN 1 AND 100
  ),
  has_vat_invoice boolean NOT NULL DEFAULT false,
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
  status text NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'submitted', 'approved', 'rejected', 'cancelled')
  ),
  settlement_mode text NULL CHECK (
    settlement_mode IS NULL
    OR settlement_mode IN ('payroll_reimbursement', 'finance_voucher')
  ),
  settlement_month text NULL CHECK (
    settlement_month IS NULL
    OR settlement_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
  ),
  payroll_run_id uuid NULL,
  finance_proposal_id uuid NULL,
  settled_at timestamptz NULL,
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
  CONSTRAINT staff_expense_claim_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT staff_expense_claim_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT staff_expense_claim_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT staff_expense_claim_location_fk FOREIGN KEY (org_id, legal_entity_id, work_location_id)
    REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id),
  CONSTRAINT staff_expense_claim_run_fk FOREIGN KEY (org_id, legal_entity_id, payroll_run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id),
  CONSTRAINT staff_expense_claim_proposal_fk FOREIGN KEY (org_id, finance_proposal_id)
    REFERENCES ludy_kernel.proposal (org_id, id),
  CONSTRAINT staff_expense_claim_receipt_ck CHECK (
    (receipt_sha256 IS NULL AND receipt_filename IS NULL AND receipt_mime_type IS NULL AND receipt_size_bytes IS NULL)
    OR (receipt_sha256 IS NOT NULL AND receipt_filename IS NOT NULL AND receipt_mime_type IS NOT NULL AND receipt_size_bytes IS NOT NULL)
  ),
  CONSTRAINT staff_expense_claim_no_double_payout_ck CHECK (
    NOT (payroll_run_id IS NOT NULL AND finance_proposal_id IS NOT NULL)
  ),
  CONSTRAINT staff_expense_claim_settlement_ck CHECK (
    (
      status <> 'approved'
      AND settlement_mode IS NULL
      AND settlement_month IS NULL
      AND payroll_run_id IS NULL
      AND finance_proposal_id IS NULL
      AND settled_at IS NULL
    )
    OR (
      status = 'approved'
      AND (
        (
          settlement_mode IS NULL
          AND settlement_month IS NULL
          AND payroll_run_id IS NULL
          AND finance_proposal_id IS NULL
          AND settled_at IS NULL
        )
        OR (
          settlement_mode = 'payroll_reimbursement'
          AND settlement_month IS NOT NULL
          AND finance_proposal_id IS NULL
          AND settled_at IS NOT NULL
        )
        OR (
          settlement_mode = 'finance_voucher'
          AND settlement_month IS NULL
          AND payroll_run_id IS NULL
          AND finance_proposal_id IS NOT NULL
          AND settled_at IS NOT NULL
        )
      )
    )
  )
);

CREATE INDEX IF NOT EXISTS staff_expense_claim_entity_org_idx
  ON ludy_hr.staff_expense_claim (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS staff_expense_claim_emp_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, employee_id, expense_on DESC);

CREATE INDEX IF NOT EXISTS staff_expense_claim_location_status_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, work_location_id, status, expense_on DESC);

CREATE INDEX IF NOT EXISTS staff_expense_claim_dept_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, department_id);

CREATE INDEX IF NOT EXISTS staff_expense_claim_run_fk_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, payroll_run_id);

CREATE INDEX IF NOT EXISTS staff_expense_claim_proposal_fk_idx
  ON ludy_hr.staff_expense_claim (org_id, finance_proposal_id);

CREATE INDEX IF NOT EXISTS staff_expense_claim_settle_month_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, settlement_month, status);

CREATE INDEX IF NOT EXISTS staff_expense_claim_receipt_sha_idx
  ON ludy_hr.staff_expense_claim (org_id, legal_entity_id, receipt_sha256)
  WHERE receipt_sha256 IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.staff_expense_claim;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.staff_expense_claim
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.staff_expense_claim ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.staff_expense_claim_write_guard()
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
  v_emp_status text;
  v_emp_erased_at timestamptz;
  v_emp_home_location_id uuid;
  v_emp_active_home_loc uuid;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
  v_dept_entity uuid;
  v_sole_owner boolean;
  v_is_self boolean;
  v_is_branch_mgr boolean;
  v_branch_cap numeric(18, 2);
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'user' OR NEW.org_id IS DISTINCT FROM v_org THEN
      RETURN NEW;
    END IF;
    SELECT m.role INTO v_role
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = v_org AND m.user_id = v_user;
    SELECT e.user_id, e.status, e.erased_at, e.home_location_id
      INTO v_emp_user_id, v_emp_status, v_emp_erased_at, v_emp_home_location_id
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.legal_entity_id = NEW.legal_entity_id
       AND e.id = NEW.employee_id;
    IF NOT FOUND OR v_emp_erased_at IS NOT NULL OR v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF v_emp_home_location_id IS NOT NULL THEN
      SELECT wl.id
        INTO v_emp_active_home_loc
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id
         AND wl.legal_entity_id = NEW.legal_entity_id
         AND wl.id = v_emp_home_location_id
         AND wl.archived_at IS NULL;
    END IF;
    IF COALESCE(v_role, '') NOT IN ('owner', 'admin')
       AND NEW.work_location_id IS DISTINCT FROM v_emp_active_home_loc THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.work_location_id IS NOT NULL THEN
      SELECT wl.legal_entity_id, wl.archived_at
        INTO v_loc_entity, v_loc_archived
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id
         AND wl.id = NEW.work_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
        RAISE EXCEPTION 'HR_STAFF_EXPENSE_LOCATION_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.department_id IS NOT NULL THEN
      SELECT d.legal_entity_id
        INTO v_dept_entity
        FROM ludy_hr.department d
       WHERE d.org_id = NEW.org_id
         AND d.id = NEW.department_id;
      IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
        RAISE EXCEPTION 'HR_STAFF_EXPENSE_DEPARTMENT_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'HR_STAFF_EXPENSE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_STAFF_EXPENSE_IMMUTABLE_COLUMN' USING ERRCODE = '42501';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
     AND NEW.category IS NOT DISTINCT FROM OLD.category
     AND NEW.expense_on IS NOT DISTINCT FROM OLD.expense_on
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.vendor_name IS NOT DISTINCT FROM OLD.vendor_name
     AND NEW.invoice_number IS NOT DISTINCT FROM OLD.invoice_number
     AND NEW.has_vat_invoice IS NOT DISTINCT FROM OLD.has_vat_invoice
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
     AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.status, e.erased_at, e.home_location_id
    INTO v_emp_user_id, v_emp_status, v_emp_erased_at, v_emp_home_location_id
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may redact free-text and receipt metadata after employee erasure.
  IF v_emp_erased_at IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
       AND NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.expense_on IS NOT DISTINCT FROM OLD.expense_on
       AND NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.has_vat_invoice IS NOT DISTINCT FROM OLD.has_vat_invoice
       AND NEW.ocr_suggested IS NOT DISTINCT FROM OLD.ocr_suggested
       AND NEW.settlement_mode IS NOT DISTINCT FROM OLD.settlement_mode
       AND NEW.settlement_month IS NOT DISTINCT FROM OLD.settlement_month
       AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
       AND NEW.finance_proposal_id IS NOT DISTINCT FROM OLD.finance_proposal_id
       AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at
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
    RAISE EXCEPTION 'HR_STAFF_EXPENSE_ERASE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'HR_STAFF_EXPENSE_TERMINAL_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Approved rows: only owner/admin may execute single-shot settlement or link/unlink a draft payroll run.
  IF OLD.status = 'approved' THEN
    IF v_role NOT IN ('owner', 'admin')
       OR NEW.status IS DISTINCT FROM 'approved'
       OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.has_vat_invoice IS DISTINCT FROM OLD.has_vat_invoice
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_APPROVED_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    -- Single-shot settlement from unsettled approved state.
    IF OLD.settlement_mode IS NULL AND NEW.settlement_mode IS NOT NULL THEN
      IF NEW.settlement_mode = 'payroll_reimbursement'
         AND NEW.settlement_month IS NOT NULL
         AND NEW.finance_proposal_id IS NULL
         AND NEW.settled_at IS NOT NULL
         AND (
           NEW.payroll_run_id IS NULL OR EXISTS (
             SELECT 1 FROM ludy_hr.payroll_run r
              WHERE r.org_id = OLD.org_id
                AND r.legal_entity_id = OLD.legal_entity_id
                AND r.id = NEW.payroll_run_id
                AND r.status = 'draft'
           )
         ) THEN
        RETURN NEW;
      END IF;
      IF NEW.settlement_mode = 'finance_voucher'
         AND NEW.settlement_month IS NULL
         AND NEW.payroll_run_id IS NULL
         AND NEW.finance_proposal_id IS NOT NULL
         AND NEW.settled_at IS NOT NULL THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_SETTLEMENT_INVALID' USING ERRCODE = '42501';
    END IF;

    -- Already settled via payroll_reimbursement: only draft payroll_run_id linking/unlinking is allowed.
    IF OLD.settlement_mode = 'payroll_reimbursement'
       AND NEW.settlement_mode = 'payroll_reimbursement'
       AND NEW.settlement_month IS NOT DISTINCT FROM OLD.settlement_month
       AND NEW.settled_at IS NOT DISTINCT FROM OLD.settled_at
       AND NEW.finance_proposal_id IS NULL
       AND (
         OLD.payroll_run_id IS NULL OR EXISTS (
           SELECT 1 FROM ludy_hr.payroll_run r
            WHERE r.org_id = OLD.org_id
              AND r.legal_entity_id = OLD.legal_entity_id
              AND r.id = OLD.payroll_run_id
              AND r.status = 'draft'
         )
       )
       AND (
         NEW.payroll_run_id IS NULL OR EXISTS (
           SELECT 1 FROM ludy_hr.payroll_run r
            WHERE r.org_id = OLD.org_id
              AND r.legal_entity_id = OLD.legal_entity_id
              AND r.id = NEW.payroll_run_id
              AND r.status = 'draft'
         )
       ) THEN
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'HR_STAFF_EXPENSE_SETTLEMENT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  v_is_self := ludy_hr.is_self_employee(v_org, OLD.employee_id);
  v_sole_owner := ludy_hr.is_sole_owner_org(v_org);
  v_is_branch_mgr := OLD.work_location_id IS NOT NULL
    AND ludy_hr.is_active_location_manager(v_org, OLD.work_location_id);

  -- Draft edit or submission: draft -> draft | submitted.
  IF OLD.status = 'draft' AND NEW.status IN ('draft', 'submitted') THEN
    IF NOT v_is_self AND v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_EDIT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'submitted' AND v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL
       OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_DRAFT_REVIEW_COLUMNS_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.work_location_id IS DISTINCT FROM OLD.work_location_id THEN
      IF v_emp_home_location_id IS NOT NULL THEN
        SELECT wl.id
          INTO v_emp_active_home_loc
          FROM ludy_hr.work_location wl
         WHERE wl.org_id = OLD.org_id
           AND wl.legal_entity_id = OLD.legal_entity_id
           AND wl.id = v_emp_home_location_id
           AND wl.archived_at IS NULL;
      END IF;
      IF v_role NOT IN ('owner', 'admin')
         AND NEW.work_location_id IS DISTINCT FROM v_emp_active_home_loc THEN
        RAISE EXCEPTION 'HR_STAFF_EXPENSE_BRANCH_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      IF NEW.work_location_id IS NOT NULL THEN
        SELECT wl.legal_entity_id, wl.archived_at
          INTO v_loc_entity, v_loc_archived
          FROM ludy_hr.work_location wl
         WHERE wl.org_id = OLD.org_id
           AND wl.id = NEW.work_location_id;
        IF NOT FOUND OR v_loc_entity IS DISTINCT FROM OLD.legal_entity_id OR v_loc_archived IS NOT NULL THEN
          RAISE EXCEPTION 'HR_STAFF_EXPENSE_LOCATION_INVALID' USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Cancellation: draft | submitted -> cancelled.
  IF NEW.status = 'cancelled' THEN
    IF OLD.status NOT IN ('draft', 'submitted') THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_CANCEL_INVALID' USING ERRCODE = '42501';
    END IF;
    IF NOT v_is_self AND v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_CANCEL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.has_vat_invoice IS DISTINCT FROM OLD.has_vat_invoice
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
       OR NEW.finance_proposal_id IS NOT NULL
       OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_CANCEL_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Approval: submitted -> approved (owner/admin OR active branch manager within branch cap;
  -- anti-self-approval except sole-owner 1-person OPC).
  IF OLD.status = 'submitted' AND NEW.status = 'approved' THEN
    IF v_role NOT IN ('owner', 'admin') AND NOT v_is_branch_mgr THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_APPROVE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF (v_user = v_emp_user_id OR v_user = OLD.created_by) AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.has_vat_invoice IS DISTINCT FROM OLD.has_vat_invoice
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_REVIEW_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user
       OR NEW.reviewed_at IS NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL
       OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_APPROVE_COLUMNS_INVALID' USING ERRCODE = '42501';
    END IF;

    -- Branch manager approval cap guard (branch policy -> LE policy -> default 2,000,000 VND).
    IF v_role NOT IN ('owner', 'admin') THEN
      SELECT p.branch_manager_max_approve_vnd
        INTO v_branch_cap
        FROM ludy_hr.staff_expense_policy p
       WHERE p.org_id = OLD.org_id
         AND p.legal_entity_id = OLD.legal_entity_id
         AND p.category = OLD.category
         AND p.active = true
         AND p.branch_manager_max_approve_vnd IS NOT NULL
         AND (p.work_location_id = OLD.work_location_id OR p.work_location_id IS NULL)
       ORDER BY (p.work_location_id IS NOT NULL) DESC
       LIMIT 1;
      v_branch_cap := COALESCE(v_branch_cap, 2000000.00::numeric(18, 2));
      IF OLD.amount > v_branch_cap THEN
        RAISE EXCEPTION 'HR_STAFF_EXPENSE_EXCEEDS_BRANCH_CAP' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Rejection: submitted -> rejected (owner/admin OR active branch manager).
  IF OLD.status = 'submitted' AND NEW.status = 'rejected' THEN
    IF v_role NOT IN ('owner', 'admin') AND NOT v_is_branch_mgr THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_REJECT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.expense_on IS DISTINCT FROM OLD.expense_on
       OR NEW.amount IS DISTINCT FROM OLD.amount
       OR NEW.vendor_name IS DISTINCT FROM OLD.vendor_name
       OR NEW.invoice_number IS DISTINCT FROM OLD.invoice_number
       OR NEW.has_vat_invoice IS DISTINCT FROM OLD.has_vat_invoice
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.receipt_filename IS DISTINCT FROM OLD.receipt_filename
       OR NEW.receipt_mime_type IS DISTINCT FROM OLD.receipt_mime_type
       OR NEW.receipt_size_bytes IS DISTINCT FROM OLD.receipt_size_bytes
       OR NEW.receipt_sha256 IS DISTINCT FROM OLD.receipt_sha256
       OR NEW.ocr_suggested IS DISTINCT FROM OLD.ocr_suggested THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_REVIEW_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user
       OR NEW.reviewed_at IS NULL
       OR NEW.settlement_mode IS NOT NULL
       OR NEW.settlement_month IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.finance_proposal_id IS NOT NULL
       OR NEW.settled_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_STAFF_EXPENSE_REJECT_COLUMNS_INVALID' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_STAFF_EXPENSE_DISALLOWED_TRANSITION % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.staff_expense_claim_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.staff_expense_claim_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_staff_expense_claim_write_guard ON ludy_hr.staff_expense_claim;
CREATE TRIGGER z_staff_expense_claim_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.staff_expense_claim
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.staff_expense_claim_write_guard();
ALTER TABLE ludy_hr.staff_expense_claim ENABLE ALWAYS TRIGGER z_staff_expense_claim_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.staff_expense_claim_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER)
       = (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_kernel.org_purge(integer)'::pg_catalog.regprocedure)
     AND NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text
     AND pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     AND ludy_kernel.ctx_actor_type() = 'system'
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id AND t.status = 'offboarding') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_STAFF_EXPENSE_CLAIM_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.staff_expense_claim_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.staff_expense_claim_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_staff_expense_claim_delete_guard ON ludy_hr.staff_expense_claim;
CREATE TRIGGER z_staff_expense_claim_delete_guard
  BEFORE DELETE ON ludy_hr.staff_expense_claim
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.staff_expense_claim_delete_guard();
ALTER TABLE ludy_hr.staff_expense_claim ENABLE ALWAYS TRIGGER z_staff_expense_claim_delete_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.staff_expense_claim;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.staff_expense_claim
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.staff_expense_claim ENABLE ALWAYS TRIGGER append_only_truncate;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.staff_expense_claim');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.staff_expense_claim');
REVOKE ALL ON TABLE ludy_hr.staff_expense_claim FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.staff_expense_claim FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.staff_expense_claim TO ludy_tenant;
GRANT UPDATE (
  work_location_id,
  category,
  expense_on,
  amount,
  vendor_name,
  invoice_number,
  has_vat_invoice,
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
  settled_at,
  reviewed_by,
  reviewed_at,
  decision_note,
  updated_at
) ON TABLE ludy_hr.staff_expense_claim TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_claim_select ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY staff_expense_claim_select ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (work_location_id IS NOT NULL AND status <> ''draft'' AND ludy_hr.is_active_location_manager(org_id, work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_claim_insert ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY staff_expense_claim_insert ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND status IN (''draft'', ''submitted'') '
    '  AND reviewed_by IS NULL '
    '  AND reviewed_at IS NULL '
    '  AND decision_note IS NULL '
    '  AND settlement_mode IS NULL '
    '  AND settlement_month IS NULL '
    '  AND payroll_run_id IS NULL '
    '  AND finance_proposal_id IS NULL '
    '  AND settled_at IS NULL '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '    OR ('
    '      ludy_hr.is_self_employee(org_id, employee_id)'
    '      AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e WHERE e.org_id = staff_expense_claim.org_id AND e.legal_entity_id = staff_expense_claim.legal_entity_id AND e.id = staff_expense_claim.employee_id AND e.erased_at IS NULL AND e.status = ''active'')'
    '    )'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_claim_update ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY staff_expense_claim_update ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status IN (''draft'', ''submitted'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '  OR (status = ''submitted'' AND work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(org_id, work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status IN (''draft'', ''submitted'', ''cancelled'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '  OR (status IN (''approved'', ''rejected'') AND work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(org_id, work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS staff_expense_claim_delete ON ludy_hr.staff_expense_claim';
  EXECUTE
    'CREATE POLICY staff_expense_claim_delete ON ludy_hr.staff_expense_claim AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  -- Defined after ludy_hr.staff_expense_claim exists so transferred employees can still read active policies for branches referenced by their own claims.
  EXECUTE 'DROP POLICY IF EXISTS staff_expense_policy_select ON ludy_hr.staff_expense_policy';
  EXECUTE
    'CREATE POLICY staff_expense_policy_select ON ludy_hr.staff_expense_policy AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (staff_expense_policy.active = true AND staff_expense_policy.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(staff_expense_policy.org_id, staff_expense_policy.work_location_id))'
    '  OR (staff_expense_policy.active = true AND staff_expense_policy.work_location_id IS NULL'
    '      AND EXISTS (SELECT 1 FROM ludy_hr.work_location wl'
    '                  WHERE wl.org_id = staff_expense_policy.org_id'
    '                    AND wl.legal_entity_id = staff_expense_policy.legal_entity_id'
    '                    AND wl.archived_at IS NULL'
    '                    AND ludy_hr.is_active_location_manager(wl.org_id, wl.id)))'
    '  OR (staff_expense_policy.active = true'
    '      AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = staff_expense_policy.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role = ''member'')'
    '      AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e'
    '                  WHERE e.org_id = staff_expense_policy.org_id'
    '                    AND e.legal_entity_id = staff_expense_policy.legal_entity_id'
    '                    AND e.user_id = (SELECT ludy_kernel.ctx_user_id())'
    '                    AND e.erased_at IS NULL'
    '                    AND e.status = ''active'''
    '                    AND (staff_expense_policy.work_location_id IS NULL'
    '                         OR e.home_location_id = staff_expense_policy.work_location_id'
    '                         OR EXISTS (SELECT 1 FROM ludy_hr.staff_expense_claim c'
    '                                    WHERE c.org_id = staff_expense_policy.org_id'
    '                                      AND c.employee_id = e.id'
    '                                      AND c.work_location_id = staff_expense_policy.work_location_id))))'
    '))';
END $$;

-- ============================================================================
-- 3. Restate ludy_kernel.org_purge(integer) to purge Stage 39B tables in FK-safe order
-- ============================================================================
-- migration-lint: cross-module #10650 org_purge restates the full cross-module table list from 20270603040000_ludy_notes_wiki_and_onboarding_packs.sql to delete ludy_hr.staff_expense_claim and ludy_hr.staff_expense_policy inside the ludy.org_purge GUC window ahead of ludy_hr.payroll_run, ludy_hr.payroll_employee, ludy_hr.work_location, ludy_hr.department, and ludy_kernel.proposal
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #10650 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10650 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10650 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10650 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
