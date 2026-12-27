-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 47 S47-2 (#13211): KPI/OKR performance-linked compensation engine.
-- Zero new tenant tables:
--   1. Add UNIQUE (org_id, legal_entity_id, id) on ludy_hr.review_participant so composite FKs
--      enforce same-org and same-legal-entity links.
--   2. Extend ludy_hr.employee_lifecycle_change with review_participant_id (composite FK to
--      review_participant, partial unique index preventing duplicate active raises per review,
--      supporting FK index) and allowance_changes jsonb (array length 1..20 CHECK, column UPDATE
--      grant strictly gated to PDPL label-only redaction after employee erasure).
--   3. Extend ludy_hr.kpi_commission_entry with review_participant_id (composite FK to
--      review_participant, partial unique index preventing duplicate active bonus drafts per
--      review, supporting FK index).
--   4. Replace recurring_allowance_active_code_uq with a zero-extension date-range overlap guard
--      trigger so historical allowance rows remain active for prior unpaid payroll months.
--   5. Update employee_lifecycle_change_write_guard() to validate review_participant_id on INSERT,
--      keep review_participant_id immutable, and allow only label -> 'Phụ cấp' redaction on
--      allowance_changes once the employee is erased.
--   6. Extend kpi_commission_entry_write_guard() to BEFORE INSERT OR UPDATE so
--      review_participant_id is validated on INSERT (when non-null) and immutable on UPDATE
--      (even when ctx_actor_type is null).
--   7. Restate ludy_kernel.org_purge(integer) verbatim from
--      20270610210000_ludy_crm_rep_mailbox_sync.sql moving ludy_hr.review_participant and
--      ludy_hr.review_cycle deletion after ludy_hr.employee_lifecycle_change so the new
--      ON DELETE RESTRICT foreign keys never block org purge.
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

GRANT UPDATE (allowance_changes) ON TABLE ludy_hr.employee_lifecycle_change TO ludy_tenant;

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
-- 4. ludy_hr.recurring_allowance: history-preserving date-range overlap guard
-- ============================================================================
DROP INDEX IF EXISTS ludy_hr.recurring_allowance_active_code_uq;

CREATE INDEX IF NOT EXISTS recurring_allowance_active_code_dates_idx
  ON ludy_hr.recurring_allowance (org_id, employee_id, code, effective_from, effective_to)
  WHERE active = true AND code <> 'other';

CREATE OR REPLACE FUNCTION ludy_hr.recurring_allowance_overlap_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_new_range pg_catalog.daterange;
BEGIN
  IF NEW.active IS NOT TRUE OR NEW.code = 'other' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
     AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
     AND NEW.code IS NOT DISTINCT FROM OLD.code
     AND NEW.active IS NOT DISTINCT FROM OLD.active
     AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
     AND NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to THEN
    RETURN NEW;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'hr.allowance_overlap:' || NEW.org_id::text || ':' || NEW.employee_id::text || ':' || NEW.code,
      0
    )
  );

  -- Compare at payroll-month granularity because payroll-run loads any row overlapping a month
  -- at its full flat_monthly amount (prevents two active rows for the same code in one month).
  v_new_range := pg_catalog.daterange(
    CASE
      WHEN NEW.effective_from IS NULL THEN '-infinity'::date
      ELSE pg_catalog.date_trunc('month', NEW.effective_from)::date
    END,
    CASE
      WHEN NEW.effective_to IS NULL THEN 'infinity'::date
      ELSE (pg_catalog.date_trunc('month', NEW.effective_to) + interval '1 month - 1 day')::date
    END,
    '[]'
  );

  IF EXISTS (
    SELECT 1
      FROM ludy_hr.recurring_allowance r
     WHERE r.org_id = NEW.org_id
       AND r.employee_id = NEW.employee_id
       AND r.code = NEW.code
       AND r.active = true
       AND r.id IS DISTINCT FROM NEW.id
       AND pg_catalog.daterange(
         CASE
           WHEN r.effective_from IS NULL THEN '-infinity'::date
           ELSE pg_catalog.date_trunc('month', r.effective_from)::date
         END,
         CASE
           WHEN r.effective_to IS NULL THEN 'infinity'::date
           ELSE (pg_catalog.date_trunc('month', r.effective_to) + interval '1 month - 1 day')::date
         END,
         '[]'
       ) && v_new_range
  ) THEN
    RAISE EXCEPTION 'HR_ALLOWANCE_DATE_OVERLAP' USING ERRCODE = '23505';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.recurring_allowance_overlap_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.recurring_allowance_overlap_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS y_recurring_allowance_overlap_guard ON ludy_hr.recurring_allowance;
CREATE TRIGGER y_recurring_allowance_overlap_guard
  AFTER INSERT OR UPDATE ON ludy_hr.recurring_allowance
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.recurring_allowance_overlap_guard();
ALTER TABLE ludy_hr.recurring_allowance ENABLE ALWAYS TRIGGER y_recurring_allowance_overlap_guard;

-- ============================================================================
-- 5. Helper: check allowance_changes mutation is strictly label -> 'Phụ cấp'
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.allowance_changes_label_only_redaction(
  p_old jsonb,
  p_new jsonb
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN p_old IS NULL AND p_new IS NULL THEN true
    WHEN p_old IS NULL OR p_new IS NULL THEN false
    WHEN pg_catalog.jsonb_typeof(p_old) <> 'array' OR pg_catalog.jsonb_typeof(p_new) <> 'array' THEN false
    WHEN pg_catalog.jsonb_array_length(p_old) <> pg_catalog.jsonb_array_length(p_new) THEN false
    ELSE NOT EXISTS (
      SELECT 1
        FROM pg_catalog.generate_series(0, pg_catalog.jsonb_array_length(p_old) - 1) AS i
       WHERE pg_catalog.jsonb_typeof(p_old -> i) <> 'object'
          OR pg_catalog.jsonb_typeof(p_new -> i) <> 'object'
          OR (p_old -> i) - 'label' IS DISTINCT FROM (p_new -> i) - 'label'
          OR (
            (p_new -> i) -> 'label' IS DISTINCT FROM (p_old -> i) -> 'label'
            AND (p_new -> i) ->> 'label' IS DISTINCT FROM 'Phụ cấp'
          )
    )
  END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.allowance_changes_label_only_redaction(jsonb, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.allowance_changes_label_only_redaction(jsonb, jsonb) FROM %I', v_role);
  END LOOP;
END $$;

-- ============================================================================
-- 6. ludy_hr.employee_lifecycle_change_write_guard()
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
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    -- Terminal states (applied, cancelled, rejected) are strictly locked except for PDPL erasure
    -- redacting free-text notes to '[erased]', clearing job title snapshots, and redacting
    -- allowance_changes labels to 'Phụ cấp' once erased_at is set.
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
         AND (NEW.new_job_title IS NOT DISTINCT FROM OLD.new_job_title OR NEW.new_job_title IS NULL)
         AND (NEW.allowance_changes IS NOT DISTINCT FROM OLD.allowance_changes OR ludy_hr.allowance_changes_label_only_redaction(OLD.allowance_changes, NEW.allowance_changes)) THEN
        RETURN NEW;
      END IF;

      RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_TERMINAL_LOCKED' USING ERRCODE = '23514';
    END IF;

    -- Non-terminal states: reject job title and allowance_changes edits unless employee is erased.
    IF NEW.previous_job_title IS DISTINCT FROM OLD.previous_job_title
       OR NEW.new_job_title IS DISTINCT FROM OLD.new_job_title
       OR NEW.allowance_changes IS DISTINCT FROM OLD.allowance_changes THEN
      SELECT e.erased_at
        INTO v_emp_erased
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = NEW.org_id
         AND e.id = NEW.employee_id;
      IF v_emp_erased IS NULL
         OR (NEW.previous_job_title IS DISTINCT FROM OLD.previous_job_title AND NEW.previous_job_title IS NOT NULL)
         OR (NEW.new_job_title IS DISTINCT FROM OLD.new_job_title AND NEW.new_job_title IS NOT NULL)
         OR (NEW.allowance_changes IS DISTINCT FROM OLD.allowance_changes AND NOT ludy_hr.allowance_changes_label_only_redaction(OLD.allowance_changes, NEW.allowance_changes)) THEN
        RAISE EXCEPTION 'HR_LIFECYCLE_CHANGE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
      END IF;
    END IF;

    IF NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.note IS NOT DISTINCT FROM OLD.note
       AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
       AND NEW.previous_job_title IS NOT DISTINCT FROM OLD.previous_job_title
       AND NEW.new_job_title IS NOT DISTINCT FROM OLD.new_job_title
       AND NEW.allowance_changes IS NOT DISTINCT FROM OLD.allowance_changes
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
-- 7. ludy_hr.kpi_commission_entry_write_guard() (BEFORE INSERT OR UPDATE)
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

  -- Enforce audit linkage immutability even in null-actor maintenance contexts.
  IF NEW.review_participant_id IS DISTINCT FROM OLD.review_participant_id THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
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
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_KPI_COMMISSION_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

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

-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) so review_participant / review_cycle
--    delete after employee_lifecycle_change & kpi_commission_entry
-- ============================================================================
-- migration-lint: cross-module #13211 org_purge restates the full cross-module table list from 20270611010000_ludy_ads_creative_assets.sql to delete ludy_hr.review_participant and ludy_hr.review_cycle after ludy_hr.employee_lifecycle_change and ludy_hr.kpi_commission_entry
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
  v_coworker_attachment_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.journey_step_log', 'ludy_email.journey_enrollment', 'ludy_email.journey',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_creative_request', 'ludy_ads.ad_creative_asset', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_rfi_submittal_entry', 'ludy_projects.project_rfi_submittal',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
    'ludy_social.brand_voice',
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
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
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
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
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
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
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
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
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
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);
  v_coworker_attachment_keys := ARRAY(
    SELECT DISTINCT a.storage_key FROM ludy_kernel.member_coworker_attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'coworker/' || v_org::text || '/%' ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys;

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

-- migration-lint: cross-module #13211 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13211 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13211 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13211 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
