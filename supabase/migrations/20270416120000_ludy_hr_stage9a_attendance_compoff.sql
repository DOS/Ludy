-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6009, Stage 9A S9-1):
-- 1. Self-service attendance correction requests (`ludy_hr.attendance_correction_request`) with L1 -> final approval.
-- 2. OT compensatory leave ledger (`ludy_hr.comp_off_entry`) with SQL non-negative balance enforcement.
-- 3. `credit_to_comp_off` toggle on `ludy_hr.overtime_request` (weekend/holiday only) and `comp_off` kind on `leave_request` & `payroll_leave_entry`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Attendance correction requests (`ludy_hr.attendance_correction_request`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.attendance_correction_request (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  department_id uuid NULL,
  attendance_log_id uuid NULL,
  kind text NOT NULL CHECK (kind IN ('missed_checkin', 'missed_checkout', 'client_visit', 'time_adjustment')),
  attendance_date date NOT NULL,
  requested_check_in timestamptz NULL,
  requested_check_out timestamptz NULL,
  reason text NULL CHECK (
    reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 1 AND 1000
  ),
  status text NOT NULL DEFAULT 'pending_final' CHECK (
    status IN ('pending', 'pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled')
  ),
  l1_approver_user_id uuid NULL,
  l1_acted_at timestamptz NULL,
  final_acted_by uuid NULL,
  final_acted_at timestamptz NULL,
  decision_note text NULL CHECK (
    decision_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT attendance_correction_time_present_ck CHECK (
    requested_check_in IS NOT NULL OR requested_check_out IS NOT NULL
  ),
  CONSTRAINT attendance_correction_time_order_ck CHECK (
    requested_check_out IS NULL OR requested_check_in IS NULL OR requested_check_out >= requested_check_in
  ),
  CONSTRAINT attendance_correction_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT attendance_correction_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT attendance_correction_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT attendance_correction_log_fk FOREIGN KEY (org_id, attendance_log_id)
    REFERENCES ludy_hr.attendance_log (org_id, id) ON DELETE SET NULL (attendance_log_id)
);

CREATE INDEX IF NOT EXISTS attendance_correction_emp_date_idx
  ON ludy_hr.attendance_correction_request (org_id, legal_entity_id, employee_id, attendance_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS attendance_correction_dept_status_idx
  ON ludy_hr.attendance_correction_request (org_id, legal_entity_id, department_id, status)
  WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attendance_correction_log_idx
  ON ludy_hr.attendance_correction_request (org_id, attendance_log_id)
  WHERE attendance_log_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS attendance_correction_entity_org_idx
  ON ludy_hr.attendance_correction_request (legal_entity_id, org_id);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_correction_one_pending_uq
  ON ludy_hr.attendance_correction_request (org_id, employee_id, attendance_date)
  WHERE status IN ('pending', 'pending_l1', 'pending_final');

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.attendance_correction_request;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.attendance_correction_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.attendance_correction_request ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_correction_request_update_guard()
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
  v_mgr_id uuid;
  v_dept_archived_at timestamptz;
  v_sole_owner boolean;
  v_is_self_or_creator boolean;
  v_has_active_non_self_mgr boolean := false;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.attendance_date IS DISTINCT FROM OLD.attendance_date
     OR NEW.requested_check_in IS DISTINCT FROM OLD.requested_check_in
     OR NEW.requested_check_out IS DISTINCT FROM OLD.requested_check_out
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;

  -- Allow no-op updated_at touch (e.g. RLS matrix probe).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.attendance_log_id IS NOT DISTINCT FROM OLD.attendance_log_id
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at
    INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may clear reason / decision_note after employee erasure.
  IF v_emp_erased_at IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.attendance_log_id IS NOT DISTINCT FROM OLD.attendance_log_id
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NULL
       AND NEW.decision_note IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_ERASE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    IF OLD.status = 'approved'
       AND NEW.status = 'approved'
       AND NEW.attendance_log_id IS NULL
       AND OLD.attendance_log_id IS NOT NULL
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_TERMINAL' USING ERRCODE = '42501';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REASON_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.department_id IS NOT NULL THEN
    SELECT d.manager_user_id, d.archived_at INTO v_mgr_id, v_dept_archived_at
      FROM ludy_hr.department d
     WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id;
    IF FOUND
       AND v_dept_archived_at IS NULL
       AND v_mgr_id IS NOT NULL
       AND v_mgr_id IS DISTINCT FROM v_emp_user_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = OLD.org_id AND m.user_id = v_mgr_id AND m.role IN ('owner', 'admin', 'member')
       ) THEN
      v_has_active_non_self_mgr := true;
    END IF;
  END IF;

  v_sole_owner := ludy_hr.is_sole_owner_org(OLD.org_id);
  v_is_self_or_creator := (v_user = v_emp_user_id OR v_user = OLD.created_by);

  IF NEW.status = 'cancelled' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.final_acted_by IS DISTINCT FROM OLD.final_acted_by
       OR NEW.final_acted_at IS DISTINCT FROM OLD.final_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_CANCEL_FIELDS' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') OR (v_user = v_emp_user_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_CANCEL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'pending_final' AND OLD.status IN ('pending', 'pending_l1') THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
       OR NEW.l1_acted_at IS NULL
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL
       OR NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_INVALID_L1' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      RETURN NEW;
    END IF;
    IF v_has_active_non_self_mgr THEN
      IF v_mgr_id IS DISTINCT FROM v_user THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_MANAGER_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'approved' THEN
    IF OLD.status IS DISTINCT FROM 'pending_final' THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_REQUIRES_PENDING_FINAL' USING ERRCODE = '42501';
    END IF;
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ACTOR' USING ERRCODE = '42501';
    END IF;
    IF v_is_self_or_creator AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'rejected' THEN
    IF NEW.attendance_log_id IS DISTINCT FROM OLD.attendance_log_id THEN
      RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REJECT_LOG_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('owner', 'admin') THEN
      IF v_is_self_or_creator AND NOT v_sole_owner THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_SELF_APPROVAL' USING ERRCODE = '42501';
      END IF;
      IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
         OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_L1_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
      IF NEW.final_acted_by IS DISTINCT FROM v_user OR NEW.final_acted_at IS NULL THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_FINAL_ACTOR' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.status IN ('pending', 'pending_l1') AND v_has_active_non_self_mgr AND v_mgr_id = v_user AND NOT v_is_self_or_creator THEN
      IF NEW.l1_approver_user_id IS DISTINCT FROM v_user
         OR NEW.l1_acted_at IS NULL
         OR NEW.final_acted_by IS NOT NULL
         OR NEW.final_acted_at IS NOT NULL THEN
        RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_INVALID_L1_REJECT' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_REJECT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_DISALLOWED_TRANSITION' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_correction_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_attendance_correction_request_update_guard ON ludy_hr.attendance_correction_request;
CREATE TRIGGER z_attendance_correction_request_update_guard
  BEFORE UPDATE ON ludy_hr.attendance_correction_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.attendance_correction_request_update_guard();
ALTER TABLE ludy_hr.attendance_correction_request ENABLE ALWAYS TRIGGER z_attendance_correction_request_update_guard;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_correction_request_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_ATTENDANCE_CORRECTION_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_correction_request_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_attendance_correction_request_delete_guard ON ludy_hr.attendance_correction_request;
CREATE TRIGGER z_attendance_correction_request_delete_guard
  BEFORE DELETE ON ludy_hr.attendance_correction_request
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.attendance_correction_request_delete_guard();
ALTER TABLE ludy_hr.attendance_correction_request ENABLE ALWAYS TRIGGER z_attendance_correction_request_delete_guard;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_correction_employee_name(
  p_org_id uuid,
  p_request_id uuid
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
  v_role text;
  v_emp_id uuid;
  v_dept_id uuid;
  v_le_id uuid;
  v_name text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_request_id IS NULL THEN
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
  SELECT r.employee_id, r.department_id, r.legal_entity_id
    INTO v_emp_id, v_dept_id, v_le_id
    FROM ludy_hr.attendance_correction_request r
   WHERE r.org_id = v_org AND r.id = p_request_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF NOT (
    '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    OR v_le_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
  ) THEN
    RETURN NULL;
  END IF;
  IF v_role NOT IN ('owner', 'admin') THEN
    IF NOT (
      ludy_hr.is_self_employee(v_org, v_emp_id)
      OR (v_dept_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, v_dept_id))
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  SELECT e.display_name INTO v_name
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = v_emp_id AND e.erased_at IS NULL;
  RETURN v_name;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.attendance_correction_employee_name(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.attendance_correction_employee_name(uuid, uuid) TO ludy_tenant;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.attendance_correction_request');
REVOKE ALL ON TABLE ludy_hr.attendance_correction_request FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.attendance_correction_request TO ludy_tenant;
GRANT UPDATE (
  attendance_log_id,
  status,
  l1_approver_user_id,
  l1_acted_at,
  final_acted_by,
  final_acted_at,
  reason,
  decision_note,
  updated_at
) ON TABLE ludy_hr.attendance_correction_request TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_select ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_select ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_insert ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_insert ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND ('
    '    (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '     AND status IN (''pending'', ''pending_l1'', ''pending_final'') '
    '     AND l1_approver_user_id IS NULL AND l1_acted_at IS NULL AND final_acted_by IS NULL AND final_acted_at IS NULL) '
    '    OR (ludy_hr.is_self_employee(org_id, employee_id) '
    '     AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '     AND (department_id IS NULL OR ludy_hr.is_self_department(org_id, department_id)) '
    '     AND status = ludy_hr.two_level_request_initial_status(org_id, employee_id, department_id) '
    '     AND l1_approver_user_id IS NULL AND l1_acted_at IS NULL AND final_acted_by IS NULL AND final_acted_at IS NULL AND decision_note IS NULL)'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_update ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_update ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = attendance_correction_request.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS attendance_correction_request_delete ON ludy_hr.attendance_correction_request';
  EXECUTE
    'CREATE POLICY attendance_correction_request_delete ON ludy_hr.attendance_correction_request AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. Compensatory leave ledger (`ludy_hr.comp_off_entry`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.comp_off_entry (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  hours_delta numeric(8, 2) NOT NULL CHECK (hours_delta <> 0 AND hours_delta >= -744 AND hours_delta <= 744),
  source_kind text NOT NULL CHECK (
    source_kind IN ('overtime_credit', 'leave_debit', 'manual_adjustment', 'expiry_debit', 'reversal')
  ),
  overtime_request_id uuid NULL,
  leave_request_id uuid NULL,
  work_date date NULL,
  expires_on date NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  note text NULL CHECK (
    note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 500
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT comp_off_entry_sign_ck CHECK (
    (source_kind = 'overtime_credit' AND hours_delta > 0)
    OR (source_kind IN ('leave_debit', 'expiry_debit') AND hours_delta < 0)
    OR source_kind IN ('manual_adjustment', 'reversal')
  ),
  CONSTRAINT comp_off_entry_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT comp_off_entry_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT comp_off_entry_overtime_fk FOREIGN KEY (org_id, overtime_request_id)
    REFERENCES ludy_hr.overtime_request (org_id, id),
  CONSTRAINT comp_off_entry_leave_fk FOREIGN KEY (org_id, leave_request_id)
    REFERENCES ludy_hr.leave_request (org_id, id)
);

CREATE INDEX IF NOT EXISTS comp_off_entry_emp_status_idx
  ON ludy_hr.comp_off_entry (org_id, legal_entity_id, employee_id, status, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS comp_off_entry_overtime_active_uq
  ON ludy_hr.comp_off_entry (org_id, overtime_request_id)
  WHERE overtime_request_id IS NOT NULL AND status = 'active';

CREATE INDEX IF NOT EXISTS comp_off_entry_overtime_fk_idx
  ON ludy_hr.comp_off_entry (org_id, overtime_request_id)
  WHERE overtime_request_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS comp_off_entry_leave_active_uq
  ON ludy_hr.comp_off_entry (org_id, leave_request_id)
  WHERE leave_request_id IS NOT NULL AND status = 'active';

CREATE INDEX IF NOT EXISTS comp_off_entry_leave_fk_idx
  ON ludy_hr.comp_off_entry (org_id, leave_request_id)
  WHERE leave_request_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS comp_off_entry_entity_org_idx
  ON ludy_hr.comp_off_entry (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.comp_off_entry;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.comp_off_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.comp_off_entry ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.comp_off_entry_balance_lock()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('hr_comp_off:' || NEW.org_id::text || ':' || NEW.employee_id::text, 0)
  );
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.comp_off_entry_balance_lock() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_comp_off_entry_balance_lock ON ludy_hr.comp_off_entry;
CREATE TRIGGER c_comp_off_entry_balance_lock
  BEFORE INSERT OR UPDATE ON ludy_hr.comp_off_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.comp_off_entry_balance_lock();
ALTER TABLE ludy_hr.comp_off_entry ENABLE ALWAYS TRIGGER c_comp_off_entry_balance_lock;

CREATE OR REPLACE FUNCTION ludy_hr.comp_off_entry_balance_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_balance numeric(12, 2);
BEGIN
  SELECT COALESCE(pg_catalog.sum(c.hours_delta), 0)
    INTO v_balance
    FROM ludy_hr.comp_off_entry c
   WHERE c.org_id = NEW.org_id
     AND c.employee_id = NEW.employee_id
     AND c.status = 'active';
  IF v_balance < 0 THEN
    RAISE EXCEPTION 'HR_COMP_OFF_INSUFFICIENT_BALANCE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.comp_off_entry_balance_check() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_comp_off_entry_balance_check ON ludy_hr.comp_off_entry;
CREATE TRIGGER z_comp_off_entry_balance_check
  AFTER INSERT OR UPDATE ON ludy_hr.comp_off_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.comp_off_entry_balance_check();
ALTER TABLE ludy_hr.comp_off_entry ENABLE ALWAYS TRIGGER z_comp_off_entry_balance_check;

CREATE OR REPLACE FUNCTION ludy_hr.comp_off_entry_write_guard()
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
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_COMP_OFF_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;
  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_COMP_OFF_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.hours_delta IS DISTINCT FROM OLD.hours_delta
     OR NEW.source_kind IS DISTINCT FROM OLD.source_kind
     OR NEW.overtime_request_id IS DISTINCT FROM OLD.overtime_request_id
     OR NEW.leave_request_id IS DISTINCT FROM OLD.leave_request_id
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.expires_on IS DISTINCT FROM OLD.expires_on
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_COMP_OFF_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.note IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_COMP_OFF_ERASE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'voided' THEN
    RAISE EXCEPTION 'HR_COMP_OFF_VOIDED_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.comp_off_entry_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_comp_off_entry_write_guard ON ludy_hr.comp_off_entry;
CREATE TRIGGER z_comp_off_entry_write_guard
  BEFORE UPDATE ON ludy_hr.comp_off_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.comp_off_entry_write_guard();
ALTER TABLE ludy_hr.comp_off_entry ENABLE ALWAYS TRIGGER z_comp_off_entry_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.comp_off_entry_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_COMP_OFF_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.comp_off_entry_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_comp_off_entry_delete_guard ON ludy_hr.comp_off_entry;
CREATE TRIGGER z_comp_off_entry_delete_guard
  BEFORE DELETE ON ludy_hr.comp_off_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.comp_off_entry_delete_guard();
ALTER TABLE ludy_hr.comp_off_entry ENABLE ALWAYS TRIGGER z_comp_off_entry_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.comp_off_entry');
REVOKE ALL ON TABLE ludy_hr.comp_off_entry FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.comp_off_entry TO ludy_tenant;
GRANT UPDATE (status, note, updated_at) ON TABLE ludy_hr.comp_off_entry TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.comp_off_entry';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.comp_off_entry AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS comp_off_entry_select ON ludy_hr.comp_off_entry';
  EXECUTE
    'CREATE POLICY comp_off_entry_select ON ludy_hr.comp_off_entry AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = comp_off_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = comp_off_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS comp_off_entry_insert ON ludy_hr.comp_off_entry';
  EXECUTE
    'CREATE POLICY comp_off_entry_insert ON ludy_hr.comp_off_entry AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = comp_off_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS comp_off_entry_update ON ludy_hr.comp_off_entry';
  EXECUTE
    'CREATE POLICY comp_off_entry_update ON ludy_hr.comp_off_entry AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = comp_off_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = comp_off_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS comp_off_entry_delete ON ludy_hr.comp_off_entry';
  EXECUTE
    'CREATE POLICY comp_off_entry_delete ON ludy_hr.comp_off_entry AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. Extend overtime_request (`credit_to_comp_off`) and leave kinds (`comp_off`)
-- ============================================================================
ALTER TABLE ludy_hr.overtime_request
  ADD COLUMN IF NOT EXISTS credit_to_comp_off boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_hr.overtime_request'::regclass
       AND conname = 'overtime_request_comp_off_day_type_ck'
  ) THEN
    ALTER TABLE ludy_hr.overtime_request
      ADD CONSTRAINT overtime_request_comp_off_day_type_ck
      CHECK (NOT credit_to_comp_off OR day_type IN ('weekend', 'holiday'));
  END IF;
END $$;

GRANT UPDATE (credit_to_comp_off) ON TABLE ludy_hr.overtime_request TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.overtime_request_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Allow hr.payroll.employee.erase to clear free-text PII notes after retention (any status).
  IF NEW.status = OLD.status
     AND NEW.reason IS NULL
     AND NEW.decision_note IS NULL
     AND (OLD.reason IS NOT NULL OR OLD.decision_note IS NOT NULL)
     AND NEW.credit_to_comp_off IS NOT DISTINCT FROM OLD.credit_to_comp_off
     AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
     AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
     AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
     AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
     AND EXISTS (
       SELECT 1 FROM ludy_hr.payroll_employee e
        WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id AND e.erased_at IS NOT NULL
     ) THEN
    RETURN NEW;
  END IF;

  IF OLD.status IN ('approved', 'rejected', 'cancelled') THEN
    IF OLD.status = 'approved'
       AND NEW.status = 'approved'
       AND OLD.credit_to_comp_off = false
       AND NEW.credit_to_comp_off = true
       AND OLD.day_type IN ('weekend', 'holiday')
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = OLD.org_id
            AND m.user_id = ludy_kernel.ctx_user_id()
            AND m.role IN ('owner', 'admin')
       )
       AND (NOT ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) OR ludy_hr.is_sole_owner_org(OLD.org_id)) THEN
      RETURN NEW;
    END IF;
    IF NEW.status = OLD.status
       AND NEW.credit_to_comp_off IS NOT DISTINCT FROM OLD.credit_to_comp_off
       AND NEW.l1_approver_user_id IS NOT DISTINCT FROM OLD.l1_approver_user_id
       AND NEW.l1_acted_at IS NOT DISTINCT FROM OLD.l1_acted_at
       AND NEW.final_acted_by IS NOT DISTINCT FROM OLD.final_acted_by
       AND NEW.final_acted_at IS NOT DISTINCT FROM OLD.final_acted_at
       AND NEW.reason IS NOT DISTINCT FROM OLD.reason
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'overtime request % is already %', OLD.id, OLD.status USING ERRCODE = '42501';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'overtime request reason is immutable' USING ERRCODE = '42501';
  END IF;

  IF NEW.credit_to_comp_off IS DISTINCT FROM OLD.credit_to_comp_off THEN
    IF NEW.status <> 'approved'
       OR (NEW.credit_to_comp_off AND OLD.day_type NOT IN ('weekend', 'holiday')) THEN
      RAISE EXCEPTION 'overtime request credit_to_comp_off can only change on final approval for weekend/holiday OT' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.status = 'pending_l1' THEN
    IF NEW.status NOT IN ('pending_l1', 'pending_final', 'approved', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'invalid overtime request transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'pending_final' AND ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
      RAISE EXCEPTION 'overtime request L1 self-approval is forbidden' USING ERRCODE = '42501';
    END IF;
    IF NEW.status = 'approved'
       AND EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant t
         WHERE t.org_id = OLD.org_id
           AND t.hr_overtime_require_l1
       ) THEN
      RAISE EXCEPTION 'overtime request L1 approval is required before final approval' USING ERRCODE = '42501';
    END IF;
  ELSIF OLD.status = 'pending_final' THEN
    IF NEW.status NOT IN ('pending_final', 'approved', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'invalid overtime request transition % -> %', OLD.status, NEW.status USING ERRCODE = '42501';
    END IF;
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at THEN
      RAISE EXCEPTION 'cannot alter L1 approval fields after %', OLD.status USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.status IN ('approved', 'rejected')
     AND NEW.status IS DISTINCT FROM OLD.status
     AND ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id)
     AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
    RAISE EXCEPTION 'overtime request self-approval is forbidden' USING ERRCODE = '42501';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.l1_approver_user_id IS DISTINCT FROM OLD.l1_approver_user_id
       OR NEW.l1_acted_at IS DISTINCT FROM OLD.l1_acted_at
       OR NEW.decision_note IS DISTINCT FROM OLD.decision_note
       OR NEW.final_acted_by IS NOT NULL
       OR NEW.final_acted_at IS NOT NULL THEN
      RAISE EXCEPTION 'cancelled overtime request cannot carry approval fields' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_hr.overtime_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

ALTER TABLE ludy_hr.leave_request
  DROP CONSTRAINT IF EXISTS leave_request_kind_check;

ALTER TABLE ludy_hr.leave_request
  ADD CONSTRAINT leave_request_kind_check
  CHECK (kind IN ('annual_leave', 'personal_paid', 'unpaid_leave', 'sickness_bhxh', 'maternity_bhxh', 'comp_off'));

ALTER TABLE ludy_hr.payroll_leave_entry
  DROP CONSTRAINT IF EXISTS payroll_leave_entry_kind_check;

ALTER TABLE ludy_hr.payroll_leave_entry
  ADD CONSTRAINT payroll_leave_entry_kind_check
  CHECK (
    kind IN (
      'opening_balance',
      'annual_leave',
      'personal_paid',
      'unpaid_leave',
      'sickness_bhxh',
      'maternity_bhxh',
      'comp_off'
    )
  );

-- Narrow self/manager scheduled-hours lookup without opening payroll_employment salary columns to members.
CREATE OR REPLACE FUNCTION ludy_hr.employee_scheduled_hours_per_day(
  p_org_id uuid,
  p_employee_id uuid,
  p_as_of date DEFAULT NULL
)
RETURNS numeric(5, 2)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_as_of date := COALESCE(p_as_of, (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date);
  v_hours numeric(5, 2);
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_employee_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_actor = 'system' THEN
    NULL;
  ELSIF v_actor = 'user' AND v_user IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_hr.payroll_employee e
          ON e.org_id = v_org AND e.id = p_employee_id AND e.erased_at IS NULL
       WHERE m.org_id = v_org
         AND m.user_id = v_user
         AND ('*' = ANY (ludy_kernel.ctx_le_scope()::text[]) OR e.legal_entity_id::text = ANY (ludy_kernel.ctx_le_scope()::text[]))
         AND (
           m.role IN ('owner', 'admin')
           OR (m.role = 'member' AND e.user_id = v_user)
         )
    ) THEN
      RETURN NULL;
    END IF;
  ELSE
    RETURN NULL;
  END IF;

  SELECT pe.scheduled_hours_per_day
    INTO v_hours
    FROM ludy_hr.payroll_employment pe
   WHERE pe.org_id = v_org
     AND pe.employee_id = p_employee_id
     AND pe.effective_from <= v_as_of
   ORDER BY pe.effective_from DESC, pe.created_at DESC
   LIMIT 1;

  RETURN COALESCE(v_hours, 8);
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_scheduled_hours_per_day(uuid, uuid, date)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.employee_scheduled_hours_per_day(uuid, uuid, date)
  TO ludy_tenant;
