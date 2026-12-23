-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 39C S39C-1 follow-up (#10976):
--   1. Add cancelled_by uuid NULL to ludy_hr.commission_statement_line with CHECK
--      (status = 'cancelled' OR cancelled_by IS NULL) and UPDATE column grant for ludy_tenant.
--   2. Update commission_statement_line_insert RLS policy and commission_statement_line_write_guard()
--      so draft -> cancelled transitions record cancelled_by = ctx_user_id(), non-cancelled
--      states reject non-null cancelled_by, and cancelled_by stays immutable once cancelled
--      (including across PDPL erasure scrubs).
--   3. Extend ludy_hr.commission_employee_unlink_guard() so linking/re-linking a payroll_employee
--      to a user also blocks any user recorded in cancelled_by on that employee's commission lines
--      in multi-approver orgs (matching reviewed_by semantics).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_hr.commission_statement_line
  ADD COLUMN IF NOT EXISTS cancelled_by uuid NULL;

-- Backfill cancelled_by for historical cancelled rows that have an unambiguous
-- successful hr.commission.statement.cancel audit event; keep NULL otherwise.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM ludy_hr.commission_statement_line
     WHERE status = 'cancelled'
       AND cancelled_by IS NULL
  ) THEN
    UPDATE ludy_hr.commission_statement_line l
       SET cancelled_by = src.actor_id
      FROM (
        SELECT a.org_id,
               a.target_id,
               pg_catalog.min(a.actor_id::text)::uuid AS actor_id
          FROM ludy_kernel.audit_event a
         WHERE a.command = 'hr.commission.statement.cancel'
           AND a.outcome = 'ok'
           AND a.actor_type = 'user'
           AND a.target_type = 'hr.commission_statement_line'
           AND a.actor_id IS NOT NULL
           AND a.target_id IS NOT NULL
           AND EXISTS (
             SELECT 1
               FROM ludy_hr.commission_statement_line c
              WHERE c.org_id = a.org_id
                AND c.id = a.target_id
                AND c.status = 'cancelled'
                AND c.cancelled_by IS NULL
           )
         GROUP BY a.org_id, a.target_id
        HAVING pg_catalog.count(DISTINCT a.actor_id) = 1
      ) src
     WHERE l.org_id = src.org_id
       AND l.id = src.target_id
       AND l.status = 'cancelled'
       AND l.cancelled_by IS NULL;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_hr'
       AND t.relname = 'commission_statement_line'
       AND c.conname = 'commission_statement_line_cancelled_by_ck'
  ) THEN
    ALTER TABLE ludy_hr.commission_statement_line
      ADD CONSTRAINT commission_statement_line_cancelled_by_ck
      CHECK (status = 'cancelled' OR cancelled_by IS NULL);
  END IF;
END $$;

GRANT UPDATE (cancelled_by) ON TABLE ludy_hr.commission_statement_line TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS commission_statement_line_insert ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY commission_statement_line_insert ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND status = ''draft'' '
    '  AND reviewed_by IS NULL '
    '  AND reviewed_at IS NULL '
    '  AND cancelled_by IS NULL '
    '  AND decision_note IS NULL '
    '  AND payroll_run_id IS NULL '
    '  AND synced_at IS NULL '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_statement_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.commission_statement_line_write_guard()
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
  v_emp_dept_id uuid;
  v_emp_status text;
  v_emp_erased_at timestamptz;
  v_plan_entity uuid;
  v_dept_entity uuid;
  v_src_entity uuid;
  v_src_emp uuid;
  v_src_kind text;
  v_src_status text;
  v_sole_owner boolean;
  v_is_dept_mgr boolean;
  v_has_other_l1_approver boolean;
  v_has_other_l1_rejecter boolean;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'user' OR NEW.org_id IS DISTINCT FROM v_org THEN
      RETURN NEW;
    END IF;
    SELECT e.user_id, e.status, e.erased_at
      INTO v_emp_user_id, v_emp_status, v_emp_erased_at
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.legal_entity_id = NEW.legal_entity_id
       AND e.id = NEW.employee_id;
    IF NOT FOUND OR v_emp_erased_at IS NOT NULL OR v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_COMMISSION_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF NEW.plan_id IS NOT NULL THEN
      SELECT p.legal_entity_id
        INTO v_plan_entity
        FROM ludy_hr.commission_plan p
       WHERE p.org_id = NEW.org_id
         AND p.id = NEW.plan_id;
      IF NOT FOUND OR v_plan_entity IS DISTINCT FROM NEW.legal_entity_id THEN
        RAISE EXCEPTION 'HR_COMMISSION_PLAN_ENTITY_MISMATCH' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.department_id IS NOT NULL THEN
      SELECT d.legal_entity_id
        INTO v_dept_entity
        FROM ludy_hr.department d
       WHERE d.org_id = NEW.org_id
         AND d.id = NEW.department_id;
      IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
        RAISE EXCEPTION 'HR_COMMISSION_DEPARTMENT_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.clawback_of_line_id IS NOT NULL THEN
      SELECT c.legal_entity_id, c.employee_id, c.line_kind, c.status
        INTO v_src_entity, v_src_emp, v_src_kind, v_src_status
        FROM ludy_hr.commission_statement_line c
       WHERE c.org_id = NEW.org_id
         AND c.id = NEW.clawback_of_line_id;
      IF NOT FOUND
         OR v_src_entity IS DISTINCT FROM NEW.legal_entity_id
         OR v_src_emp IS DISTINCT FROM NEW.employee_id
         OR v_src_kind IS DISTINCT FROM 'commission'
         OR v_src_status IS DISTINCT FROM 'approved' THEN
        RAISE EXCEPTION 'HR_COMMISSION_CLAWBACK_SOURCE_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL OR v_org IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'HR_COMMISSION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.period_month IS DISTINCT FROM OLD.period_month
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.line_kind IS DISTINCT FROM OLD.line_kind
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.source_order_id IS DISTINCT FROM OLD.source_order_id
     OR NEW.source_deal_id IS DISTINCT FROM OLD.source_deal_id
     OR NEW.clawback_of_line_id IS DISTINCT FROM OLD.clawback_of_line_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_COMMISSION_IMMUTABLE_COLUMN' USING ERRCODE = '42501';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.plan_id IS NOT DISTINCT FROM OLD.plan_id
     AND NEW.source_order_number IS NOT DISTINCT FROM OLD.source_order_number
     AND NEW.order_date IS NOT DISTINCT FROM OLD.order_date
     AND NEW.settlement_state IS NOT DISTINCT FROM OLD.settlement_state
     AND NEW.split_pct IS NOT DISTINCT FROM OLD.split_pct
     AND NEW.eligible_revenue_vnd IS NOT DISTINCT FROM OLD.eligible_revenue_vnd
     AND NEW.quota_target_vnd IS NOT DISTINCT FROM OLD.quota_target_vnd
     AND NEW.quota_attainment_pct IS NOT DISTINCT FROM OLD.quota_attainment_pct
     AND NEW.effective_rate_pct IS NOT DISTINCT FROM OLD.effective_rate_pct
     AND NEW.commission_amount_vnd IS NOT DISTINCT FROM OLD.commission_amount_vnd
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.synced_at IS NOT DISTINCT FROM OLD.synced_at THEN
    RETURN NEW;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  -- Lock the employee row FOR SHARE on draft decision transitions so a concurrent
  -- payroll_employee.user_id link/relink cannot race under READ COMMITTED with
  -- self-approval/self-cancel checks or with commission_employee_unlink_guard().
  IF OLD.status = 'draft' AND NEW.status IN ('cancelled', 'approved', 'rejected') THEN
    SELECT e.user_id, e.department_id, e.status, e.erased_at
      INTO v_emp_user_id, v_emp_dept_id, v_emp_status, v_emp_erased_at
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org AND e.id = OLD.employee_id
     FOR SHARE;
  ELSE
    SELECT e.user_id, e.department_id, e.status, e.erased_at
      INTO v_emp_user_id, v_emp_dept_id, v_emp_status, v_emp_erased_at
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_org AND e.id = OLD.employee_id;
  END IF;

  -- PDPL erasure scrub: only owner/admin may redact free-text notes and manual source_order_number
  -- after employee erasure while preserving accounting totals, actor ids, and payroll_run_id.
  IF v_emp_erased_at IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.plan_id IS NOT DISTINCT FROM OLD.plan_id
       AND NEW.order_date IS NOT DISTINCT FROM OLD.order_date
       AND NEW.settlement_state IS NOT DISTINCT FROM OLD.settlement_state
       AND NEW.split_pct IS NOT DISTINCT FROM OLD.split_pct
       AND NEW.eligible_revenue_vnd IS NOT DISTINCT FROM OLD.eligible_revenue_vnd
       AND NEW.quota_target_vnd IS NOT DISTINCT FROM OLD.quota_target_vnd
       AND NEW.quota_attainment_pct IS NOT DISTINCT FROM OLD.quota_attainment_pct
       AND NEW.effective_rate_pct IS NOT DISTINCT FROM OLD.effective_rate_pct
       AND NEW.commission_amount_vnd IS NOT DISTINCT FROM OLD.commission_amount_vnd
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by
       AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
       AND NEW.synced_at IS NOT DISTINCT FROM OLD.synced_at
       AND NEW.note IS NULL
       AND NEW.decision_note IS NULL
       AND (
         (OLD.source_kind = 'manual_batch' AND NEW.source_order_number IS NULL)
         OR (OLD.source_kind <> 'manual_batch' AND NEW.source_order_number IS NOT DISTINCT FROM OLD.source_order_number)
       )
       AND (
         OLD.note IS NOT NULL
         OR OLD.decision_note IS NOT NULL
         OR (OLD.source_kind = 'manual_batch' AND OLD.source_order_number IS NOT NULL)
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_COMMISSION_ERASE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'HR_COMMISSION_TERMINAL_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Approved lines: core financial fields are immutable; only owner/admin may stamp
  -- payroll_run_id + synced_at ONCE onto a draft payroll run. Once synced, immutable forever.
  IF OLD.status = 'approved' THEN
    IF v_role NOT IN ('owner', 'admin')
       OR NEW.status IS DISTINCT FROM 'approved'
       OR NEW.plan_id IS DISTINCT FROM OLD.plan_id
       OR NEW.source_order_number IS DISTINCT FROM OLD.source_order_number
       OR NEW.order_date IS DISTINCT FROM OLD.order_date
       OR NEW.settlement_state IS DISTINCT FROM OLD.settlement_state
       OR NEW.split_pct IS DISTINCT FROM OLD.split_pct
       OR NEW.eligible_revenue_vnd IS DISTINCT FROM OLD.eligible_revenue_vnd
       OR NEW.quota_target_vnd IS DISTINCT FROM OLD.quota_target_vnd
       OR NEW.quota_attainment_pct IS DISTINCT FROM OLD.quota_attainment_pct
       OR NEW.effective_rate_pct IS DISTINCT FROM OLD.effective_rate_pct
       OR NEW.commission_amount_vnd IS DISTINCT FROM OLD.commission_amount_vnd
       OR NEW.note IS DISTINCT FROM OLD.note
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       OR NEW.cancelled_by IS DISTINCT FROM OLD.cancelled_by THEN
      RAISE EXCEPTION 'HR_COMMISSION_APPROVED_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF OLD.synced_at IS NOT NULL OR OLD.payroll_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_SYNC_IMMUTABLE' USING ERRCODE = '42501';
    END IF;

    IF NEW.payroll_run_id IS NOT NULL AND NEW.synced_at IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM ludy_hr.payroll_run r
         WHERE r.org_id = OLD.org_id
           AND r.legal_entity_id = OLD.legal_entity_id
           AND r.id = NEW.payroll_run_id
           AND r.month = OLD.period_month
           AND r.status = 'draft'
      ) THEN
        RAISE EXCEPTION 'HR_RUN_NOT_DRAFT' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION 'HR_COMMISSION_SYNC_INVALID' USING ERRCODE = '42501';
  END IF;

  -- Draft -> draft edit: strictly owner/admin, review, cancel, and sync columns stay NULL.
  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_COMMISSION_EDIT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.cancelled_by IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.synced_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_DRAFT_REVIEW_COLUMNS_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id AND NEW.plan_id IS NOT NULL THEN
      SELECT p.legal_entity_id
        INTO v_plan_entity
        FROM ludy_hr.commission_plan p
       WHERE p.org_id = OLD.org_id
         AND p.id = NEW.plan_id;
      IF NOT FOUND OR v_plan_entity IS DISTINCT FROM OLD.legal_entity_id THEN
        RAISE EXCEPTION 'HR_COMMISSION_PLAN_ENTITY_MISMATCH' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  v_sole_owner := ludy_hr.is_sole_owner_org(v_org);

  v_has_other_l1_rejecter := OLD.department_id IS NOT NULL
    AND v_emp_dept_id IS NOT DISTINCT FROM OLD.department_id
    AND EXISTS (
      SELECT 1
        FROM ludy_hr.department d
        JOIN ludy_kernel.tenant_member m
          ON m.org_id = d.org_id
         AND m.user_id = d.manager_user_id
       WHERE d.org_id = v_org
         AND d.id = OLD.department_id
         AND d.archived_at IS NULL
         AND d.manager_user_id IS NOT NULL
         AND d.manager_user_id <> v_user
         AND d.manager_user_id IS DISTINCT FROM v_emp_user_id
         AND m.role IN ('owner', 'admin', 'member')
    );

  -- Draft -> cancelled: strictly owner/admin, core fields unchanged, review/sync NULL,
  -- cancelled_by must equal acting user.
  -- Beneficiary of an active employee cannot self-cancel their own draft line (e.g. clawback)
  -- when another eligible approver (owner/admin or L1 department manager) exists;
  -- PDPL erasure on ended employees remains permitted.
  IF OLD.status = 'draft' AND NEW.status = 'cancelled' THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_COMMISSION_CANCEL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_emp_status = 'active'
       AND v_user = v_emp_user_id
       AND NOT (v_sole_owner AND NOT v_has_other_l1_rejecter) THEN
      RAISE EXCEPTION 'HR_COMMISSION_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF OLD.line_kind = 'commission' AND v_emp_status = 'active' AND EXISTS (
      SELECT 1
        FROM ludy_hr.commission_statement_line later
       WHERE later.org_id = OLD.org_id
         AND later.legal_entity_id = OLD.legal_entity_id
         AND later.employee_id = OLD.employee_id
         AND later.period_month = OLD.period_month
         AND later.line_kind = 'commission'
         AND later.status IN ('draft', 'approved')
         AND later.id <> OLD.id
         AND (
           later.created_at > OLD.created_at
           OR (later.created_at = OLD.created_at AND later.id > OLD.id)
         )
    ) THEN
      RAISE EXCEPTION 'HR_COMMISSION_LATER_LINE_EXISTS' USING ERRCODE = '23514';
    END IF;
    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id
       OR NEW.source_order_number IS DISTINCT FROM OLD.source_order_number
       OR NEW.order_date IS DISTINCT FROM OLD.order_date
       OR NEW.settlement_state IS DISTINCT FROM OLD.settlement_state
       OR NEW.split_pct IS DISTINCT FROM OLD.split_pct
       OR NEW.eligible_revenue_vnd IS DISTINCT FROM OLD.eligible_revenue_vnd
       OR NEW.quota_target_vnd IS DISTINCT FROM OLD.quota_target_vnd
       OR NEW.quota_attainment_pct IS DISTINCT FROM OLD.quota_attainment_pct
       OR NEW.effective_rate_pct IS DISTINCT FROM OLD.effective_rate_pct
       OR NEW.commission_amount_vnd IS DISTINCT FROM OLD.commission_amount_vnd
       OR NEW.note IS DISTINCT FROM OLD.note
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.synced_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_CANCEL_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF NEW.cancelled_by IS DISTINCT FROM v_user THEN
      RAISE EXCEPTION 'HR_COMMISSION_CANCEL_COLUMNS_INVALID' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  v_is_dept_mgr := OLD.department_id IS NOT NULL
    AND v_emp_dept_id IS NOT DISTINCT FROM OLD.department_id
    AND ludy_hr.is_active_dept_manager(v_org, v_emp_dept_id);

  v_has_other_l1_approver := OLD.department_id IS NOT NULL
    AND v_emp_dept_id IS NOT DISTINCT FROM OLD.department_id
    AND EXISTS (
      SELECT 1
        FROM ludy_hr.department d
        JOIN ludy_kernel.tenant_member m
          ON m.org_id = d.org_id
         AND m.user_id = d.manager_user_id
       WHERE d.org_id = v_org
         AND d.id = OLD.department_id
         AND d.archived_at IS NULL
         AND d.manager_user_id IS NOT NULL
         AND d.manager_user_id <> v_user
         AND d.manager_user_id IS DISTINCT FROM v_emp_user_id
         AND d.manager_user_id IS DISTINCT FROM OLD.created_by
         AND m.role IN ('owner', 'admin', 'member')
    );

  -- Draft -> approved: owner/admin OR active L1 department manager; anti-self-approval except
  -- when no other eligible approver (owner/admin or L1 department manager) exists.
  IF OLD.status = 'draft' AND NEW.status = 'approved' THEN
    IF v_role NOT IN ('owner', 'admin') AND NOT v_is_dept_mgr THEN
      RAISE EXCEPTION 'HR_COMMISSION_APPROVE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_COMMISSION_EMPLOYEE_INACTIVE' USING ERRCODE = '42501';
    END IF;
    IF (v_user = v_emp_user_id OR OLD.created_by IS NULL OR v_user = OLD.created_by)
       AND NOT (v_sole_owner AND NOT v_has_other_l1_approver) THEN
      RAISE EXCEPTION 'HR_COMMISSION_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id
       OR NEW.source_order_number IS DISTINCT FROM OLD.source_order_number
       OR NEW.order_date IS DISTINCT FROM OLD.order_date
       OR NEW.settlement_state IS DISTINCT FROM OLD.settlement_state
       OR NEW.split_pct IS DISTINCT FROM OLD.split_pct
       OR NEW.eligible_revenue_vnd IS DISTINCT FROM OLD.eligible_revenue_vnd
       OR NEW.quota_target_vnd IS DISTINCT FROM OLD.quota_target_vnd
       OR NEW.quota_attainment_pct IS DISTINCT FROM OLD.quota_attainment_pct
       OR NEW.effective_rate_pct IS DISTINCT FROM OLD.effective_rate_pct
       OR NEW.commission_amount_vnd IS DISTINCT FROM OLD.commission_amount_vnd
       OR NEW.note IS DISTINCT FROM OLD.note THEN
      RAISE EXCEPTION 'HR_COMMISSION_REVIEW_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user
       OR NEW.reviewed_at IS NULL
       OR NEW.cancelled_by IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.synced_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_APPROVE_COLUMNS_INVALID' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Draft -> rejected: owner/admin OR active L1 department manager; beneficiary cannot self-reject
  -- when another eligible approver exists; reverse-order guard runs across all departments.
  IF OLD.status = 'draft' AND NEW.status = 'rejected' THEN
    IF v_role NOT IN ('owner', 'admin') AND NOT v_is_dept_mgr THEN
      RAISE EXCEPTION 'HR_COMMISSION_REJECT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_user = v_emp_user_id AND NOT (v_sole_owner AND NOT v_has_other_l1_rejecter) THEN
      RAISE EXCEPTION 'HR_COMMISSION_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF OLD.line_kind = 'commission' AND v_emp_status = 'active' AND EXISTS (
      SELECT 1
        FROM ludy_hr.commission_statement_line later
       WHERE later.org_id = OLD.org_id
         AND later.legal_entity_id = OLD.legal_entity_id
         AND later.employee_id = OLD.employee_id
         AND later.period_month = OLD.period_month
         AND later.line_kind = 'commission'
         AND later.status IN ('draft', 'approved')
         AND later.id <> OLD.id
         AND (
           later.created_at > OLD.created_at
           OR (later.created_at = OLD.created_at AND later.id > OLD.id)
         )
    ) THEN
      RAISE EXCEPTION 'HR_COMMISSION_LATER_LINE_EXISTS' USING ERRCODE = '23514';
    END IF;
    IF NEW.plan_id IS DISTINCT FROM OLD.plan_id
       OR NEW.source_order_number IS DISTINCT FROM OLD.source_order_number
       OR NEW.order_date IS DISTINCT FROM OLD.order_date
       OR NEW.settlement_state IS DISTINCT FROM OLD.settlement_state
       OR NEW.split_pct IS DISTINCT FROM OLD.split_pct
       OR NEW.eligible_revenue_vnd IS DISTINCT FROM OLD.eligible_revenue_vnd
       OR NEW.quota_target_vnd IS DISTINCT FROM OLD.quota_target_vnd
       OR NEW.quota_attainment_pct IS DISTINCT FROM OLD.quota_attainment_pct
       OR NEW.effective_rate_pct IS DISTINCT FROM OLD.effective_rate_pct
       OR NEW.commission_amount_vnd IS DISTINCT FROM OLD.commission_amount_vnd
       OR NEW.note IS DISTINCT FROM OLD.note THEN
      RAISE EXCEPTION 'HR_COMMISSION_REVIEW_IMMUTABLE_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS DISTINCT FROM v_user
       OR NEW.reviewed_at IS NULL
       OR NEW.cancelled_by IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL
       OR NEW.synced_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_REJECT_COLUMNS_INVALID' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_COMMISSION_DISALLOWED_TRANSITION % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.commission_statement_line_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.commission_statement_line_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- Prevent unlinking or reassigning payroll_employee.user_id to bypass anti-self-approval:
-- 1. No unlink/reassignment while any draft commission line exists for that employee.
-- 2. No unilateral self-unlink of an active employee when another eligible approver exists
--    (blocking the unlink-before-create bypass).
-- 3. No linking/re-linking an employee to a user who previously reviewed OR cancelled a
--    commission line for that employee when another eligible approver exists
--    (blocking unlink -> review/cancel -> relink).
-- System/migration writes and PDPL erasure remain permitted.
CREATE OR REPLACE FUNCTION ludy_hr.commission_employee_unlink_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text;
  v_user uuid;
  v_sole_owner boolean;
  v_has_other_l1 boolean;
BEGIN
  IF NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
    RETURN NEW;
  END IF;
  IF OLD.erased_at IS NOT NULL OR NEW.erased_at IS NOT NULL THEN
    RETURN NEW;
  END IF;

  v_actor := ludy_kernel.ctx_actor_type();
  IF v_actor IS NULL OR v_actor = 'system' THEN
    RETURN NEW;
  END IF;

  IF OLD.user_id IS NOT NULL AND EXISTS (
    SELECT 1
      FROM ludy_hr.commission_statement_line l
     WHERE l.org_id = OLD.org_id
       AND l.employee_id = OLD.id
       AND l.status = 'draft'
  ) THEN
    RAISE EXCEPTION 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' USING ERRCODE = '42501';
  END IF;

  v_user := ludy_kernel.ctx_user_id();
  v_sole_owner := ludy_hr.is_sole_owner_org(OLD.org_id);

  IF OLD.user_id IS NOT NULL AND OLD.user_id = v_user AND OLD.status = 'active' THEN
    v_has_other_l1 := OLD.department_id IS NOT NULL AND EXISTS (
      SELECT 1
        FROM ludy_hr.department d
        JOIN ludy_kernel.tenant_member m
          ON m.org_id = d.org_id
         AND m.user_id = d.manager_user_id
       WHERE d.org_id = OLD.org_id
         AND d.id = OLD.department_id
         AND d.archived_at IS NULL
         AND d.manager_user_id IS NOT NULL
         AND d.manager_user_id <> OLD.user_id
         AND m.role IN ('owner', 'admin', 'member')
    );
    IF NOT (v_sole_owner AND NOT v_has_other_l1) THEN
      RAISE EXCEPTION 'HR_COMMISSION_SELF_UNLINK_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.user_id IS NOT NULL THEN
    v_has_other_l1 := NEW.department_id IS NOT NULL AND EXISTS (
      SELECT 1
        FROM ludy_hr.department d
        JOIN ludy_kernel.tenant_member m
          ON m.org_id = d.org_id
         AND m.user_id = d.manager_user_id
       WHERE d.org_id = OLD.org_id
         AND d.id = NEW.department_id
         AND d.archived_at IS NULL
         AND d.manager_user_id IS NOT NULL
         AND d.manager_user_id <> NEW.user_id
         AND m.role IN ('owner', 'admin', 'member')
    );
    IF NOT (v_sole_owner AND NOT v_has_other_l1) AND EXISTS (
      SELECT 1
        FROM ludy_hr.commission_statement_line l
       WHERE l.org_id = OLD.org_id
         AND l.employee_id = OLD.id
         AND (l.reviewed_by = NEW.user_id OR l.cancelled_by = NEW.user_id)
    ) THEN
      RAISE EXCEPTION 'HR_COMMISSION_DRAFT_BLOCKS_UNLINK' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.commission_employee_unlink_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.commission_employee_unlink_guard() FROM %I', v_role);
  END LOOP;
END $$;
