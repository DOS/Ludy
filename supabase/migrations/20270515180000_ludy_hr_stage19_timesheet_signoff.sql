-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#8005, Stage 19 S19-1): Monthly timesheet review periods (`ludy_hr.timesheet_period`)
-- and deterministic employee confirmation/dispute snapshots (`ludy_hr.timesheet_confirmation`),
-- with le_scope, mcp_sealed_closed, member_vy_sealed_closed, column-restricted grants,
-- guard trigger, and verbatim ludy_kernel.org_purge restatement.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.timesheet_period
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.timesheet_period (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  month text NOT NULL CHECK (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'locked')),
  deadline_at timestamptz NULL,
  published_at timestamptz NULL,
  published_by uuid NULL,
  locked_at timestamptz NULL,
  locked_by uuid NULL,
  lock_note text NULL CHECK (lock_note IS NULL OR pg_catalog.char_length(lock_note) <= 500),
  reopened_at timestamptz NULL,
  reopened_by uuid NULL,
  reopen_reason text NULL CHECK (reopen_reason IS NULL OR pg_catalog.char_length(reopen_reason) <= 500),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT timesheet_period_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT timesheet_period_entity_month_uq UNIQUE (org_id, legal_entity_id, month),
  CONSTRAINT timesheet_period_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS timesheet_period_entity_org_idx
  ON ludy_hr.timesheet_period (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS timesheet_period_entity_status_month_idx
  ON ludy_hr.timesheet_period (org_id, legal_entity_id, status, month);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.timesheet_period;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.timesheet_period
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.timesheet_period ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.timesheet_period');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.timesheet_period');
REVOKE ALL ON TABLE ludy_hr.timesheet_period FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.timesheet_period FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.timesheet_period TO ludy_tenant;
GRANT UPDATE (
  status,
  deadline_at,
  published_at,
  published_by,
  locked_at,
  locked_by,
  lock_note,
  reopened_at,
  reopened_by,
  reopen_reason,
  updated_at
) ON TABLE ludy_hr.timesheet_period TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.timesheet_period AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.timesheet_period AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.timesheet_period AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_period_select ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY timesheet_period_select ON ludy_hr.timesheet_period AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_period.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status IN (''published'', ''locked'') AND ludy_hr.is_active_linked_employee(timesheet_period.org_id, timesheet_period.legal_entity_id))'
    '  OR ludy_hr.has_managed_department(timesheet_period.org_id, timesheet_period.legal_entity_id)'
    '  OR EXISTS ('
    '    SELECT 1 FROM ludy_hr.department d'
    '     WHERE d.org_id = timesheet_period.org_id'
    '       AND d.legal_entity_id = timesheet_period.legal_entity_id'
    '       AND d.archived_at IS NULL'
    '       AND ludy_hr.is_active_operational_l1_delegate(timesheet_period.org_id, d.id)'
    '  )'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_period_insert ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY timesheet_period_insert ON ludy_hr.timesheet_period AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND '
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_period.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_period_update ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY timesheet_period_update ON ludy_hr.timesheet_period AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND '
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_period.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND '
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_period.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_period_delete ON ludy_hr.timesheet_period';
  EXECUTE
    'CREATE POLICY timesheet_period_delete ON ludy_hr.timesheet_period AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. ludy_hr.timesheet_confirmation
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.timesheet_confirmation (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  department_id uuid NULL,
  standard_days numeric(6,2) NOT NULL DEFAULT 0 CHECK (standard_days >= 0),
  worked_days numeric(6,2) NOT NULL DEFAULT 0 CHECK (worked_days >= 0),
  worked_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (worked_hours >= 0),
  paid_leave_days numeric(6,2) NOT NULL DEFAULT 0 CHECK (paid_leave_days >= 0),
  unpaid_days numeric(6,2) NOT NULL DEFAULT 0 CHECK (unpaid_days >= 0),
  ot_weekday_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (ot_weekday_hours >= 0),
  ot_weekend_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (ot_weekend_hours >= 0),
  ot_holiday_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (ot_holiday_hours >= 0),
  night_hours numeric(8,2) NOT NULL DEFAULT 0 CHECK (night_hours >= 0),
  late_count integer NOT NULL DEFAULT 0 CHECK (late_count >= 0),
  early_leave_count integer NOT NULL DEFAULT 0 CHECK (early_leave_count >= 0),
  missing_checkout_count integer NOT NULL DEFAULT 0 CHECK (missing_checkout_count >= 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'disputed', 'resolved')),
  confirmed_at timestamptz NULL,
  confirmed_by uuid NULL,
  disputed_at timestamptz NULL,
  dispute_reason text NULL CHECK (dispute_reason IS NULL OR pg_catalog.char_length(dispute_reason) <= 500),
  correction_id uuid NULL,
  resolved_at timestamptz NULL,
  resolved_by uuid NULL,
  resolution_note text NULL CHECK (resolution_note IS NULL OR pg_catalog.char_length(resolution_note) <= 500),
  snapshot_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT timesheet_confirmation_period_emp_uq UNIQUE (org_id, period_id, employee_id),
  CONSTRAINT timesheet_confirmation_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT timesheet_confirmation_period_fk FOREIGN KEY (org_id, legal_entity_id, period_id)
    REFERENCES ludy_hr.timesheet_period (org_id, legal_entity_id, id) ON DELETE CASCADE,
  CONSTRAINT timesheet_confirmation_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id) ON DELETE RESTRICT,
  CONSTRAINT timesheet_confirmation_department_fk FOREIGN KEY (org_id, department_id)
    REFERENCES ludy_hr.department (org_id, id) ON DELETE SET NULL (department_id),
  CONSTRAINT timesheet_confirmation_correction_fk FOREIGN KEY (org_id, correction_id)
    REFERENCES ludy_hr.attendance_correction_request (org_id, id) ON DELETE SET NULL (correction_id)
);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_period_status_idx
  ON ludy_hr.timesheet_confirmation (org_id, period_id, status);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_emp_created_idx
  ON ludy_hr.timesheet_confirmation (org_id, employee_id, created_at DESC);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_entity_period_idx
  ON ludy_hr.timesheet_confirmation (org_id, legal_entity_id, period_id);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_entity_emp_idx
  ON ludy_hr.timesheet_confirmation (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_dept_idx
  ON ludy_hr.timesheet_confirmation (org_id, department_id);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_entity_org_idx
  ON ludy_hr.timesheet_confirmation (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS timesheet_confirmation_correction_idx
  ON ludy_hr.timesheet_confirmation (org_id, correction_id)
  WHERE correction_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.timesheet_confirmation;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.timesheet_confirmation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.timesheet_confirmation ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.timesheet_confirmation_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_owner boolean := false;
  v_is_admin boolean := false;
  v_is_l1 boolean := false;
  v_staff boolean := false;
  v_period_status text;
  v_emp_status text;
  v_emp_erased timestamptz;
  v_dept_entity uuid;
  v_corr_entity uuid;
  v_corr_emp uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Allow PostgreSQL FK ON DELETE SET NULL(department_id) when a department row is deleted.
    IF OLD.department_id IS NOT NULL
       AND NEW.department_id IS NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.period_id = OLD.period_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.standard_days = OLD.standard_days
       AND NEW.worked_days = OLD.worked_days
       AND NEW.worked_hours = OLD.worked_hours
       AND NEW.paid_leave_days = OLD.paid_leave_days
       AND NEW.unpaid_days = OLD.unpaid_days
       AND NEW.ot_weekday_hours = OLD.ot_weekday_hours
       AND NEW.ot_weekend_hours = OLD.ot_weekend_hours
       AND NEW.ot_holiday_hours = OLD.ot_holiday_hours
       AND NEW.night_hours = OLD.night_hours
       AND NEW.late_count = OLD.late_count
       AND NEW.early_leave_count = OLD.early_leave_count
       AND NEW.missing_checkout_count = OLD.missing_checkout_count
       AND NEW.status = OLD.status
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
       AND NEW.correction_id IS NOT DISTINCT FROM OLD.correction_id
       AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
       AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
       AND NEW.resolution_note IS NOT DISTINCT FROM OLD.resolution_note
       AND NEW.snapshot_at = OLD.snapshot_at
       AND NEW.created_at = OLD.created_at
       AND NEW.updated_at >= OLD.updated_at
       AND NOT EXISTS (SELECT 1 FROM ludy_hr.department d WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id) THEN
      RETURN NEW;
    END IF;

    -- Allow PostgreSQL FK ON DELETE SET NULL(correction_id) when a correction request is deleted.
    IF OLD.correction_id IS NOT NULL
       AND NEW.correction_id IS NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.period_id = OLD.period_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
       AND NEW.standard_days = OLD.standard_days
       AND NEW.worked_days = OLD.worked_days
       AND NEW.worked_hours = OLD.worked_hours
       AND NEW.paid_leave_days = OLD.paid_leave_days
       AND NEW.unpaid_days = OLD.unpaid_days
       AND NEW.ot_weekday_hours = OLD.ot_weekday_hours
       AND NEW.ot_weekend_hours = OLD.ot_weekend_hours
       AND NEW.ot_holiday_hours = OLD.ot_holiday_hours
       AND NEW.night_hours = OLD.night_hours
       AND NEW.late_count = OLD.late_count
       AND NEW.early_leave_count = OLD.early_leave_count
       AND NEW.missing_checkout_count = OLD.missing_checkout_count
       AND NEW.status = OLD.status
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
       AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
       AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
       AND NEW.resolution_note IS NOT DISTINCT FROM OLD.resolution_note
       AND NEW.snapshot_at = OLD.snapshot_at
       AND NEW.created_at = OLD.created_at
       AND NEW.updated_at >= OLD.updated_at
       AND NOT EXISTS (SELECT 1 FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = OLD.org_id AND acr.id = OLD.correction_id) THEN
      RETURN NEW;
    END IF;
  END IF;

  -- Enforce same-org and same-legal-entity invariants for period, employee, department, and correction.
  SELECT p.status INTO v_period_status
    FROM ludy_hr.timesheet_period p
   WHERE p.org_id = NEW.org_id
     AND p.legal_entity_id = NEW.legal_entity_id
     AND p.id = NEW.period_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HR_TIMESHEET_PERIOD_ENTITY_MISMATCH' USING ERRCODE = '23514';
  END IF;

  SELECT e.status, e.erased_at INTO v_emp_status, v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = NEW.org_id
     AND e.legal_entity_id = NEW.legal_entity_id
     AND e.id = NEW.employee_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HR_TIMESHEET_EMPLOYEE_ENTITY_MISMATCH' USING ERRCODE = '23514';
  END IF;

  IF NEW.department_id IS NOT NULL THEN
    SELECT d.legal_entity_id INTO v_dept_entity
      FROM ludy_hr.department d
     WHERE d.org_id = NEW.org_id
       AND d.id = NEW.department_id;
    IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'HR_TIMESHEET_DEPARTMENT_ENTITY_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.correction_id IS NOT NULL THEN
    SELECT acr.legal_entity_id, acr.employee_id INTO v_corr_entity, v_corr_emp
      FROM ludy_hr.attendance_correction_request acr
     WHERE acr.org_id = NEW.org_id
       AND acr.id = NEW.correction_id;
    IF NOT FOUND OR v_corr_entity IS DISTINCT FROM NEW.legal_entity_id OR v_corr_emp IS DISTINCT FROM NEW.employee_id THEN
      RAISE EXCEPTION 'HR_TIMESHEET_CORRECTION_MISMATCH' USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Allow privileged superuser / table-owner test setup on INSERT when no tenant actor context is active.
  IF v_actor IS NULL AND TG_OP = 'INSERT' THEN
    SELECT r.rolsuper
           OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
      INTO v_staff
      FROM pg_catalog.pg_roles r
     WHERE r.rolname = SESSION_USER;
    IF COALESCE(v_staff, false) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM NEW.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(bool_or(m.role = 'owner'), false),
         COALESCE(bool_or(m.role = 'admin'), false)
    INTO v_is_owner, v_is_admin
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = NEW.org_id
     AND m.user_id = v_user;

  IF TG_OP = 'INSERT' THEN
    IF NOT (v_is_owner OR v_is_admin) THEN
      RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_INSERT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_emp_erased IS NOT NULL THEN
      RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_ERASED_EMPLOYEE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.period_id IS DISTINCT FROM OLD.period_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- PDPL erasure scrub: only owner may clear dispute_reason / resolution_note once employee is erased.
  IF v_emp_erased IS NOT NULL THEN
    IF v_is_owner
       AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
       AND NEW.standard_days = OLD.standard_days
       AND NEW.worked_days = OLD.worked_days
       AND NEW.worked_hours = OLD.worked_hours
       AND NEW.paid_leave_days = OLD.paid_leave_days
       AND NEW.unpaid_days = OLD.unpaid_days
       AND NEW.ot_weekday_hours = OLD.ot_weekday_hours
       AND NEW.ot_weekend_hours = OLD.ot_weekend_hours
       AND NEW.ot_holiday_hours = OLD.ot_holiday_hours
       AND NEW.night_hours = OLD.night_hours
       AND NEW.late_count = OLD.late_count
       AND NEW.early_leave_count = OLD.early_leave_count
       AND NEW.missing_checkout_count = OLD.missing_checkout_count
       AND NEW.status = OLD.status
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.correction_id IS NOT DISTINCT FROM OLD.correction_id
       AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
       AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
       AND NEW.snapshot_at = OLD.snapshot_at
       AND NEW.dispute_reason IS NULL
       AND NEW.resolution_note IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_ERASED_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF v_is_owner OR v_is_admin THEN
    -- While locked, only allow a no-op metadata touch (e.g. updated_at = updated_at).
    IF v_period_status = 'locked' THEN
      IF NEW.department_id IS NOT DISTINCT FROM OLD.department_id
         AND NEW.standard_days = OLD.standard_days
         AND NEW.worked_days = OLD.worked_days
         AND NEW.worked_hours = OLD.worked_hours
         AND NEW.paid_leave_days = OLD.paid_leave_days
         AND NEW.unpaid_days = OLD.unpaid_days
         AND NEW.ot_weekday_hours = OLD.ot_weekday_hours
         AND NEW.ot_weekend_hours = OLD.ot_weekend_hours
         AND NEW.ot_holiday_hours = OLD.ot_holiday_hours
         AND NEW.night_hours = OLD.night_hours
         AND NEW.late_count = OLD.late_count
         AND NEW.early_leave_count = OLD.early_leave_count
         AND NEW.missing_checkout_count = OLD.missing_checkout_count
         AND NEW.status = OLD.status
         AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
         AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by
         AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
         AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
         AND NEW.correction_id IS NOT DISTINCT FROM OLD.correction_id
         AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
         AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
         AND NEW.resolution_note IS NOT DISTINCT FROM OLD.resolution_note
         AND NEW.snapshot_at = OLD.snapshot_at THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'HR_TIMESHEET_PERIOD_LOCKED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Non-owner/non-admin updates require an open ('published') period and active non-erased employee.
  IF v_period_status IS DISTINCT FROM 'published' THEN
    RAISE EXCEPTION 'HR_TIMESHEET_PERIOD_NOT_PUBLISHED' USING ERRCODE = '23514';
  END IF;
  IF v_emp_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'HR_TIMESHEET_EMPLOYEE_INACTIVE' USING ERRCODE = '23514';
  END IF;

  -- Active L1 department manager or operational L1 delegate resolving a subordinate's dispute.
  v_is_l1 := NEW.department_id IS NOT NULL
    AND OLD.department_id IS NOT DISTINCT FROM NEW.department_id
    AND NOT ludy_hr.is_self_employee(NEW.org_id, NEW.employee_id)
    AND (
      ludy_hr.is_active_dept_manager(NEW.org_id, NEW.department_id)
      OR ludy_hr.is_active_operational_l1_delegate(NEW.org_id, NEW.department_id)
    );

  IF v_is_l1 AND OLD.status = 'disputed' AND NEW.status IN ('pending', 'resolved') THEN
    IF NEW.standard_days = OLD.standard_days
       AND NEW.worked_days = OLD.worked_days
       AND NEW.worked_hours = OLD.worked_hours
       AND NEW.paid_leave_days = OLD.paid_leave_days
       AND NEW.unpaid_days = OLD.unpaid_days
       AND NEW.ot_weekday_hours = OLD.ot_weekday_hours
       AND NEW.ot_weekend_hours = OLD.ot_weekend_hours
       AND NEW.ot_holiday_hours = OLD.ot_holiday_hours
       AND NEW.night_hours = OLD.night_hours
       AND NEW.late_count = OLD.late_count
       AND NEW.early_leave_count = OLD.early_leave_count
       AND NEW.missing_checkout_count = OLD.missing_checkout_count
       AND NEW.snapshot_at = OLD.snapshot_at
       AND (
         (NEW.status = 'pending' AND NEW.confirmed_at IS NULL AND NEW.confirmed_by IS NULL)
         OR (NEW.status = 'resolved' AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by)
       )
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
       AND NEW.correction_id IS NOT DISTINCT FROM OLD.correction_id
       AND NEW.resolved_at IS NOT NULL
       AND NEW.resolved_by = v_user
       AND NEW.resolution_note IS NOT NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_TIMESHEET_DISPUTE_RESOLVE_INVALID' USING ERRCODE = '23514';
  END IF;

  -- Self-employee confirmation/dispute path: strictly blocks snapshot, department, and resolution columns.
  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'HR_TIMESHEET_CONFIRMATION_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.standard_days IS DISTINCT FROM OLD.standard_days
     OR NEW.worked_days IS DISTINCT FROM OLD.worked_days
     OR NEW.worked_hours IS DISTINCT FROM OLD.worked_hours
     OR NEW.paid_leave_days IS DISTINCT FROM OLD.paid_leave_days
     OR NEW.unpaid_days IS DISTINCT FROM OLD.unpaid_days
     OR NEW.ot_weekday_hours IS DISTINCT FROM OLD.ot_weekday_hours
     OR NEW.ot_weekend_hours IS DISTINCT FROM OLD.ot_weekend_hours
     OR NEW.ot_holiday_hours IS DISTINCT FROM OLD.ot_holiday_hours
     OR NEW.night_hours IS DISTINCT FROM OLD.night_hours
     OR NEW.late_count IS DISTINCT FROM OLD.late_count
     OR NEW.early_leave_count IS DISTINCT FROM OLD.early_leave_count
     OR NEW.missing_checkout_count IS DISTINCT FROM OLD.missing_checkout_count
     OR NEW.snapshot_at IS DISTINCT FROM OLD.snapshot_at
     OR NEW.resolved_at IS DISTINCT FROM OLD.resolved_at
     OR NEW.resolved_by IS DISTINCT FROM OLD.resolved_by
     OR NEW.resolution_note IS DISTINCT FROM OLD.resolution_note THEN
    RAISE EXCEPTION 'HR_TIMESHEET_SNAPSHOT_IMMUTABLE_FOR_EMPLOYEE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('pending', 'resolved') AND NEW.status = 'confirmed' THEN
    IF NEW.confirmed_at IS NOT NULL
       AND NEW.confirmed_by = v_user
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
       AND NEW.correction_id IS NOT DISTINCT FROM OLD.correction_id THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_TIMESHEET_CONFIRM_INVALID' USING ERRCODE = '23514';
  END IF;

  IF OLD.status IN ('pending', 'resolved') AND NEW.status = 'disputed' THEN
    IF NEW.disputed_at IS NOT NULL
       AND NEW.dispute_reason IS NOT NULL
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.confirmed_by IS NOT DISTINCT FROM OLD.confirmed_by THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_TIMESHEET_DISPUTE_INVALID' USING ERRCODE = '23514';
  END IF;

  RAISE EXCEPTION 'HR_TIMESHEET_TRANSITION_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_hr.timesheet_confirmation_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_timesheet_confirmation_guard ON ludy_hr.timesheet_confirmation;
CREATE TRIGGER z_timesheet_confirmation_guard
  BEFORE UPDATE ON ludy_hr.timesheet_confirmation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.timesheet_confirmation_guard();
ALTER TABLE ludy_hr.timesheet_confirmation ENABLE ALWAYS TRIGGER z_timesheet_confirmation_guard;

DROP TRIGGER IF EXISTS z_timesheet_confirmation_insert_guard ON ludy_hr.timesheet_confirmation;
CREATE TRIGGER z_timesheet_confirmation_insert_guard
  AFTER INSERT ON ludy_hr.timesheet_confirmation
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.timesheet_confirmation_guard();
ALTER TABLE ludy_hr.timesheet_confirmation ENABLE ALWAYS TRIGGER z_timesheet_confirmation_insert_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.timesheet_confirmation');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.timesheet_confirmation');
REVOKE ALL ON TABLE ludy_hr.timesheet_confirmation FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.timesheet_confirmation FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.timesheet_confirmation TO ludy_tenant;
GRANT UPDATE (
  department_id,
  standard_days,
  worked_days,
  worked_hours,
  paid_leave_days,
  unpaid_days,
  ot_weekday_hours,
  ot_weekend_hours,
  ot_holiday_hours,
  night_hours,
  late_count,
  early_leave_count,
  missing_checkout_count,
  status,
  confirmed_at,
  confirmed_by,
  disputed_at,
  dispute_reason,
  correction_id,
  resolved_at,
  resolved_by,
  resolution_note,
  snapshot_at,
  updated_at
) ON TABLE ludy_hr.timesheet_confirmation TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_confirmation_select ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY timesheet_confirmation_select ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_confirmation.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(timesheet_confirmation.org_id, timesheet_confirmation.department_id) OR ludy_hr.is_active_operational_l1_delegate(timesheet_confirmation.org_id, timesheet_confirmation.department_id)))'
    '  OR (ludy_hr.is_self_employee(timesheet_confirmation.org_id, timesheet_confirmation.employee_id) AND EXISTS ('
    '    SELECT 1 FROM ludy_hr.timesheet_period p'
    '     WHERE p.org_id = timesheet_confirmation.org_id'
    '       AND p.legal_entity_id = timesheet_confirmation.legal_entity_id'
    '       AND p.id = timesheet_confirmation.period_id'
    '       AND p.status IN (''published'', ''locked'')'
    '  ))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_confirmation_insert ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY timesheet_confirmation_insert ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND '
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_confirmation.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_confirmation_update ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY timesheet_confirmation_update ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_confirmation.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(timesheet_confirmation.org_id, timesheet_confirmation.department_id) OR ludy_hr.is_active_operational_l1_delegate(timesheet_confirmation.org_id, timesheet_confirmation.department_id)))'
    '  OR ludy_hr.is_active_self_employee(timesheet_confirmation.org_id, timesheet_confirmation.employee_id)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = timesheet_confirmation.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(timesheet_confirmation.org_id, timesheet_confirmation.department_id) OR ludy_hr.is_active_operational_l1_delegate(timesheet_confirmation.org_id, timesheet_confirmation.department_id)))'
    '  OR ludy_hr.is_active_self_employee(timesheet_confirmation.org_id, timesheet_confirmation.employee_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS timesheet_confirmation_delete ON ludy_hr.timesheet_confirmation';
  EXECUTE
    'CREATE POLICY timesheet_confirmation_delete ON ludy_hr.timesheet_confirmation AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. Restate ludy_kernel.org_purge verbatim from 20270515160000_ludy_kernel_org_external_link.sql
--    deleting ludy_hr.timesheet_confirmation and ludy_hr.timesheet_period before ludy_hr.payroll_employee.
-- ============================================================================
-- migration-lint: cross-module org_purge restated verbatim from 20270515160000 to delete ludy_hr.timesheet_confirmation and ludy_hr.timesheet_period before ludy_hr.payroll_employee (#8005).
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
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.attendance_log', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_attention_seen', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute',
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
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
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
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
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
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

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
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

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
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, phone = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.phone IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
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

-- migration-lint: cross-module restated org_purge EXECUTE matrix: revoke from PUBLIC (#8005).
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module restated org_purge EXECUTE matrix: revoke from non-owner roles (#8005).
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module restated org_purge EXECUTE matrix: grant to ludy_worker only (#8005).
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
