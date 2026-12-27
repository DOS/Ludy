-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 47 S47-2 (#13211): KPI/OKR performance-linked compensation engine.
-- Zero new tenant tables (no org_purge or shared-core edits):
--   1. Add UNIQUE (org_id, legal_entity_id, id) on ludy_hr.review_participant so composite FKs
--      enforce same-org and same-legal-entity links.
--   2. Extend ludy_hr.employee_lifecycle_change with review_participant_id (composite FK to
--      review_participant, partial unique index preventing duplicate active raises per review,
--      supporting FK index) and allowance_changes jsonb (array length 1..20 CHECK).
--   3. Extend ludy_hr.kpi_commission_entry with review_participant_id (composite FK to
--      review_participant, partial unique index preventing duplicate active bonus drafts per
--      review, supporting FK index).
--   4. Update employee_lifecycle_change_write_guard() to validate review_participant_id on INSERT
--      (same org/entity/employee, not erased, finalized) and keep review_participant_id and
--      allowance_changes strictly immutable on UPDATE.
--   5. Extend kpi_commission_entry_write_guard() to BEFORE INSERT OR UPDATE so
--      review_participant_id is validated on INSERT (when non-null) and immutable on UPDATE.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.review_participant: UNIQUE (org_id, legal_entity_id, id)
-- ============================================================================
CREATE UNIQUE INDEX IF NOT EXISTS review_participant_org_entity_id_uq
  ON ludy_hr.review_participant (org_id, legal_entity_id, id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'review_participant_org_entity_id_uq'
       AND conrelid = 'ludy_hr.review_participant'::pg_catalog.regclass
  ) THEN
    ALTER TABLE ludy_hr.review_participant
      ADD CONSTRAINT review_participant_org_entity_id_uq
      UNIQUE USING INDEX review_participant_org_entity_id_uq;
  END IF;
END $$;

-- ============================================================================
-- 2. ludy_hr.employee_lifecycle_change: review_participant_id & allowance_changes
-- ============================================================================
ALTER TABLE ludy_hr.employee_lifecycle_change
  ADD COLUMN IF NOT EXISTS review_participant_id uuid NULL;

ALTER TABLE ludy_hr.employee_lifecycle_change
  ADD COLUMN IF NOT EXISTS allowance_changes jsonb NULL;

ALTER TABLE ludy_hr.employee_lifecycle_change
  DROP CONSTRAINT IF EXISTS employee_lifecycle_change_allowance_changes_ck;
ALTER TABLE ludy_hr.employee_lifecycle_change
  ADD CONSTRAINT employee_lifecycle_change_allowance_changes_ck CHECK (
    allowance_changes IS NULL
    OR (
      pg_catalog.jsonb_typeof(allowance_changes) = 'array'
      AND pg_catalog.jsonb_array_length(allowance_changes) BETWEEN 1 AND 20
    )
  ) NOT VALID;
ALTER TABLE ludy_hr.employee_lifecycle_change
  VALIDATE CONSTRAINT employee_lifecycle_change_allowance_changes_ck;

ALTER TABLE ludy_hr.employee_lifecycle_change
  DROP CONSTRAINT IF EXISTS employee_lifecycle_change_review_participant_fk;
ALTER TABLE ludy_hr.employee_lifecycle_change
  ADD CONSTRAINT employee_lifecycle_change_review_participant_fk
  FOREIGN KEY (org_id, legal_entity_id, review_participant_id)
  REFERENCES ludy_hr.review_participant (org_id, legal_entity_id, id)
  ON DELETE RESTRICT NOT VALID;
ALTER TABLE ludy_hr.employee_lifecycle_change
  VALIDATE CONSTRAINT employee_lifecycle_change_review_participant_fk;

CREATE UNIQUE INDEX IF NOT EXISTS employee_lifecycle_change_review_active_uq
  ON ludy_hr.employee_lifecycle_change (org_id, review_participant_id)
  WHERE review_participant_id IS NOT NULL
    AND status IN ('pending_approval', 'scheduled', 'applied');

CREATE INDEX IF NOT EXISTS employee_lifecycle_change_review_entity_idx
  ON ludy_hr.employee_lifecycle_change (org_id, legal_entity_id, review_participant_id)
  WHERE review_participant_id IS NOT NULL;

-- ============================================================================
-- 3. ludy_hr.kpi_commission_entry: review_participant_id
-- ============================================================================
ALTER TABLE ludy_hr.kpi_commission_entry
  ADD COLUMN IF NOT EXISTS review_participant_id uuid NULL;

ALTER TABLE ludy_hr.kpi_commission_entry
  DROP CONSTRAINT IF EXISTS kpi_commission_entry_review_participant_fk;
ALTER TABLE ludy_hr.kpi_commission_entry
  ADD CONSTRAINT kpi_commission_entry_review_participant_fk
  FOREIGN KEY (org_id, legal_entity_id, review_participant_id)
  REFERENCES ludy_hr.review_participant (org_id, legal_entity_id, id)
  ON DELETE RESTRICT NOT VALID;
ALTER TABLE ludy_hr.kpi_commission_entry
  VALIDATE CONSTRAINT kpi_commission_entry_review_participant_fk;

CREATE UNIQUE INDEX IF NOT EXISTS kpi_commission_entry_review_active_uq
  ON ludy_hr.kpi_commission_entry (org_id, review_participant_id)
  WHERE review_participant_id IS NOT NULL
    AND status IN ('draft', 'approved');

CREATE INDEX IF NOT EXISTS kpi_commission_entry_review_entity_idx
  ON ludy_hr.kpi_commission_entry (org_id, legal_entity_id, review_participant_id)
  WHERE review_participant_id IS NOT NULL;

-- ============================================================================
-- 4. ludy_hr.employee_lifecycle_change_write_guard()
--    Restates Stage 43 guard verbatim plus review_participant_id validation on
--    INSERT and immutability of review_participant_id / allowance_changes.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.employee_lifecycle_change_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_emp_entity uuid;
  v_emp_erased timestamptz;
  v_mgr_entity uuid;
  v_mgr_erased timestamptz;
  v_dept_entity uuid;
  v_loc_entity uuid;
  v_rp_entity uuid;
  v_rp_emp uuid;
  v_rp_status text;
  v_rp_erased timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF ludy_kernel.ctx_actor_type() IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
      RETURN NEW;
    END IF;
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    -- Let PostgreSQL RLS WITH CHECK reject unauthorized legal entities or roles with SQLSTATE 42501.
    IF NOT ludy_kernel.ctx_le_allowed(NEW.legal_entity_id) THEN
      RETURN NEW;
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = ludy_kernel.ctx_user_id()
         AND m.role IN ('owner', 'admin')
    ) THEN
      RETURN NEW;
    END IF;
    IF NEW.created_by IS NULL OR NEW.created_by IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_CREATED_BY_INVALID' USING ERRCODE = '23514';
    END IF;
    IF NEW.status IS DISTINCT FROM 'pending_approval' THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_INITIAL_STATUS_INVALID' USING ERRCODE = '23514';
    END IF;

    SELECT e.legal_entity_id, e.erased_at
      INTO v_emp_entity, v_emp_erased
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id;
    IF NOT FOUND OR v_emp_entity IS DISTINCT FROM NEW.legal_entity_id OR v_emp_erased IS NOT NULL THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_EMPLOYEE_INVALID' USING ERRCODE = '23514';
    END IF;

    IF NEW.new_manager_employee_id IS NOT NULL THEN
      SELECT m.legal_entity_id, m.erased_at
        INTO v_mgr_entity, v_mgr_erased
        FROM ludy_hr.payroll_employee m
       WHERE m.org_id = NEW.org_id
         AND m.id = NEW.new_manager_employee_id;
      IF NOT FOUND OR v_mgr_entity IS DISTINCT FROM NEW.legal_entity_id OR v_mgr_erased IS NOT NULL THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_MANAGER_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;

    IF NEW.new_department_id IS NOT NULL THEN
      SELECT d.legal_entity_id
        INTO v_dept_entity
        FROM ludy_hr.department d
       WHERE d.org_id = NEW.org_id
         AND d.id = NEW.new_department_id;
      IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_DEPARTMENT_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;

    IF NEW.new_home_location_id IS NOT NULL THEN
      SELECT l.legal_entity_id
        INTO v_loc_entity
        FROM ludy_hr.work_location l
       WHERE l.org_id = NEW.org_id
         AND l.id = NEW.new_home_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_LOCATION_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;

    IF NEW.review_participant_id IS NOT NULL THEN
      SELECT rp.legal_entity_id, rp.employee_id, rp.step_status, rp.erased_at
        INTO v_rp_entity, v_rp_emp, v_rp_status, v_rp_erased
        FROM ludy_hr.review_participant rp
       WHERE rp.org_id = NEW.org_id
         AND rp.id = NEW.review_participant_id;
      IF NOT FOUND
         OR v_rp_entity IS DISTINCT FROM NEW.legal_entity_id
         OR v_rp_emp IS DISTINCT FROM NEW.employee_id
         OR v_rp_erased IS NOT NULL
         OR v_rp_status IS DISTINCT FROM 'finalized' THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_REVIEW_INVALID' USING ERRCODE = '23514';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
       OR NEW.change_kind IS DISTINCT FROM OLD.change_kind
       OR NEW.effective_on IS DISTINCT FROM OLD.effective_on
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.previous_department_id IS DISTINCT FROM OLD.previous_department_id
       OR NEW.new_department_id IS DISTINCT FROM OLD.new_department_id
       OR NEW.previous_home_location_id IS DISTINCT FROM OLD.previous_home_location_id
       OR NEW.new_home_location_id IS DISTINCT FROM OLD.new_home_location_id
       OR NEW.previous_manager_employee_id IS DISTINCT FROM OLD.previous_manager_employee_id
       OR NEW.new_manager_employee_id IS DISTINCT FROM OLD.new_manager_employee_id
       OR NEW.previous_pay_basis IS DISTINCT FROM OLD.previous_pay_basis
       OR NEW.new_pay_basis IS DISTINCT FROM OLD.new_pay_basis
       OR NEW.previous_base_wage IS DISTINCT FROM OLD.previous_base_wage
       OR NEW.new_base_wage IS DISTINCT FROM OLD.new_base_wage
       OR NEW.previous_hourly_rate IS DISTINCT FROM OLD.previous_hourly_rate
       OR NEW.new_hourly_rate IS DISTINCT FROM OLD.new_hourly_rate
       OR NEW.previous_piece_rate IS DISTINCT FROM OLD.previous_piece_rate
       OR NEW.new_piece_rate IS DISTINCT FROM OLD.new_piece_rate
       OR NEW.reason_code IS DISTINCT FROM OLD.reason_code
       OR NEW.contract_addendum_id IS DISTINCT FROM OLD.contract_addendum_id
       OR NEW.review_participant_id IS DISTINCT FROM OLD.review_participant_id
       OR NEW.allowance_changes IS DISTINCT FROM OLD.allowance_changes
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    -- Terminal states (applied, cancelled, rejected) are strictly locked except for PDPL erasure
    -- redacting free-text notes to '[erased]' and clearing job title snapshots once erased_at is set.
    IF OLD.status IN ('applied', 'cancelled', 'rejected') THEN
      SELECT e.erased_at
        INTO v_emp_erased
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = NEW.org_id
         AND e.id = NEW.employee_id;

      IF v_emp_erased IS NOT NULL
         AND NEW.status IS NOT DISTINCT FROM OLD.status
         AND NEW.applied_employment_id IS NOT DISTINCT FROM OLD.applied_employment_id
         AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by
         AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
         AND NEW.rejected_by IS NOT DISTINCT FROM OLD.rejected_by
         AND NEW.rejected_at IS NOT DISTINCT FROM OLD.rejected_at
         AND NEW.applied_by IS NOT DISTINCT FROM OLD.applied_by
         AND NEW.applied_at IS NOT DISTINCT FROM OLD.applied_at
         AND NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by
         AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at
         AND (NEW.note IS NOT DISTINCT FROM OLD.note OR (OLD.note IS NOT NULL AND NEW.note = '[erased]'))
         AND (NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note OR (OLD.decision_note IS NOT NULL AND NEW.decision_note = '[erased]'))
         AND (NEW.previous_job_title IS NOT DISTINCT FROM OLD.previous_job_title OR NEW.previous_job_title IS NULL)
         AND (NEW.new_job_title IS NOT DISTINCT FROM OLD.new_job_title OR NEW.new_job_title IS NULL) THEN
        RETURN NEW;
      END IF;

      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_TERMINAL_LOCKED' USING ERRCODE = '23514';
    END IF;

    -- Non-terminal states: reject job title edits unless employee is erased; allow Step 0 no-op touch.
    IF NEW.previous_job_title IS DISTINCT FROM OLD.previous_job_title
       OR NEW.new_job_title IS DISTINCT FROM OLD.new_job_title THEN
      SELECT e.erased_at
        INTO v_emp_erased
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = NEW.org_id
         AND e.id = NEW.employee_id;
      IF v_emp_erased IS NULL
         OR (NEW.previous_job_title IS DISTINCT FROM OLD.previous_job_title AND NEW.previous_job_title IS NOT NULL)
         OR (NEW.new_job_title IS DISTINCT FROM OLD.new_job_title AND NEW.new_job_title IS NOT NULL) THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
      END IF;
    END IF;

    -- No-op metadata touch (e.g. RLS matrix probe UPDATE SET updated_at = updated_at while pending_approval).
    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.note IS NOT DISTINCT FROM OLD.note
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.previous_job_title IS NOT DISTINCT FROM OLD.previous_job_title
       AND NEW.new_job_title IS NOT DISTINCT FROM OLD.new_job_title
       AND NEW.applied_employment_id IS NOT DISTINCT FROM OLD.applied_employment_id
       AND NEW.approved_by IS NOT DISTINCT FROM OLD.approved_by
       AND NEW.approved_at IS NOT DISTINCT FROM OLD.approved_at
       AND NEW.rejected_by IS NOT DISTINCT FROM OLD.rejected_by
       AND NEW.rejected_at IS NOT DISTINCT FROM OLD.rejected_at
       AND NEW.applied_by IS NOT DISTINCT FROM OLD.applied_by
       AND NEW.applied_at IS NOT DISTINCT FROM OLD.applied_at
       AND NEW.cancelled_by IS NOT DISTINCT FROM OLD.cancelled_by
       AND NEW.cancelled_at IS NOT DISTINCT FROM OLD.cancelled_at THEN
      RETURN NEW;
    END IF;

    IF OLD.status = 'pending_approval' AND NEW.status NOT IN ('pending_approval', 'scheduled', 'applied', 'rejected', 'cancelled') THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'scheduled' AND NEW.status NOT IN ('scheduled', 'applied', 'cancelled') THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_lifecycle_change_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.employee_lifecycle_change_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_employee_lifecycle_change_write_guard ON ludy_hr.employee_lifecycle_change;
CREATE TRIGGER z_employee_lifecycle_change_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_lifecycle_change
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_lifecycle_change_write_guard();
ALTER TABLE ludy_hr.employee_lifecycle_change ENABLE ALWAYS TRIGGER z_employee_lifecycle_change_write_guard;

-- ============================================================================
-- 5. ludy_hr.kpi_commission_entry_write_guard() (BEFORE INSERT OR UPDATE)
--    Validates review_participant_id on INSERT when non-null and locks it
--    immutable on UPDATE; keeps all Stage 8C UPDATE rules verbatim.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.kpi_commission_entry_write_guard()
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
  v_rp_entity uuid;
  v_rp_emp uuid;
  v_rp_status text;
  v_rp_erased timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.review_participant_id IS NULL THEN
      RETURN NEW;
    END IF;
    IF v_actor IS NULL OR v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM NEW.org_id OR v_user IS NULL THEN
      RETURN NEW;
    END IF;
    IF NOT ludy_kernel.ctx_le_allowed(NEW.legal_entity_id) THEN
      RETURN NEW;
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) THEN
      RETURN NEW;
    END IF;
    SELECT rp.legal_entity_id, rp.employee_id, rp.step_status, rp.erased_at
      INTO v_rp_entity, v_rp_emp, v_rp_status, v_rp_erased
      FROM ludy_hr.review_participant rp
     WHERE rp.org_id = NEW.org_id
       AND rp.id = NEW.review_participant_id;
    IF NOT FOUND
       OR v_rp_entity IS DISTINCT FROM NEW.legal_entity_id
       OR v_rp_emp IS DISTINCT FROM NEW.employee_id
       OR v_rp_erased IS NOT NULL
       OR v_rp_status IS DISTINCT FROM 'finalized' THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_REVIEW_INVALID' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT m.role
    INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.period_month IS DISTINCT FROM OLD.period_month
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.review_participant_id IS DISTINCT FROM OLD.review_participant_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
     AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id THEN
    RETURN NEW;
  END IF;

  SELECT e.user_id, e.erased_at
    INTO v_emp_user_id, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only free-text title/note/decision_note may be cleared after employee erasure.
  IF v_emp_erased_at IS NOT NULL THEN
    IF NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.reviewed_by IS NOT DISTINCT FROM OLD.reviewed_by
       AND NEW.reviewed_at IS NOT DISTINCT FROM OLD.reviewed_at
       AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
       AND NEW.title IS NULL
       AND NEW.note IS NULL
       AND NEW.decision_note IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_KPI_COMMISSION_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_TERMINAL' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'approved' THEN
    IF NEW.status = 'approved'
       AND NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.title IS NOT DISTINCT FROM OLD.title
       AND NEW.note IS NOT DISTINCT FROM OLD.note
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
    RAISE EXCEPTION 'HR_KPI_COMMISSION_APPROVED_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- OLD.status = 'draft'
  IF NEW.status = 'draft' THEN
    IF NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
       OR NEW.decision_note IS NOT NULL
       OR NEW.payroll_run_id IS NOT NULL THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_DRAFT_DECISION_FIELDS' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.title IS DISTINCT FROM OLD.title
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.payroll_run_id IS NOT NULL THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_DECISION_MUTATION_FORBIDDEN' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'approved' THEN
    IF NEW.reviewed_by IS DISTINCT FROM v_user OR NEW.reviewed_at IS NULL THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_REVIEWER_MISMATCH' USING ERRCODE = '42501';
    END IF;
    v_sole_owner := ludy_hr.is_sole_owner_org(OLD.org_id);
    IF (v_user = v_emp_user_id OR OLD.created_by IS NULL OR v_user = OLD.created_by) AND NOT v_sole_owner THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'rejected' THEN
    IF NEW.reviewed_by IS DISTINCT FROM v_user OR NEW.reviewed_at IS NULL THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_REVIEWER_MISMATCH' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.reviewed_by IS NOT NULL OR NEW.reviewed_at IS NOT NULL OR NEW.decision_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_KPI_COMMISSION_CANCEL_FIELDS' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_KPI_COMMISSION_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.kpi_commission_entry_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.kpi_commission_entry_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_kpi_commission_entry_write_guard ON ludy_hr.kpi_commission_entry;
CREATE TRIGGER z_kpi_commission_entry_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.kpi_commission_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.kpi_commission_entry_write_guard();
ALTER TABLE ludy_hr.kpi_commission_entry ENABLE ALWAYS TRIGGER z_kpi_commission_entry_write_guard;
