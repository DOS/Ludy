-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5424, Stage 8C): recurring PIT-split monthly contract allowances (`ludy_hr.recurring_allowance`)
-- and KPI bonus / sales commission entries (`ludy_hr.kpi_commission_entry`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Recurring monthly contract allowances split between PIT-exempt and taxable parts.
CREATE TABLE IF NOT EXISTS ludy_hr.recurring_allowance (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  code text NOT NULL CHECK (code IN ('lunch', 'phone', 'transport', 'uniform', 'housing', 'responsibility', 'other')),
  label text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(label)) BETWEEN 1 AND 120),
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  tax_exempt_amount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (tax_exempt_amount >= 0 AND tax_exempt_amount <= amount),
  named_in_contract boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  effective_from date NULL,
  effective_to date NULL CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  note text NULL CHECK (
    note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT recurring_allowance_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT recurring_allowance_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS recurring_allowance_emp_active_idx
  ON ludy_hr.recurring_allowance (org_id, legal_entity_id, employee_id, active, created_at ASC);

CREATE INDEX IF NOT EXISTS recurring_allowance_entity_org_idx
  ON ludy_hr.recurring_allowance (legal_entity_id, org_id);

CREATE UNIQUE INDEX IF NOT EXISTS recurring_allowance_active_code_uq
  ON ludy_hr.recurring_allowance (org_id, employee_id, code)
  WHERE active = true AND code <> 'other';

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.recurring_allowance;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.recurring_allowance
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.recurring_allowance ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.recurring_allowance_write_guard()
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
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_RECURRING_ALLOWANCE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;
  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_RECURRING_ALLOWANCE_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.code IS DISTINCT FROM OLD.code
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_RECURRING_ALLOWANCE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.label IS NOT DISTINCT FROM OLD.label
     AND NEW.amount IS NOT DISTINCT FROM OLD.amount
     AND NEW.tax_exempt_amount IS NOT DISTINCT FROM OLD.tax_exempt_amount
     AND NEW.named_in_contract IS NOT DISTINCT FROM OLD.named_in_contract
     AND NEW.active IS NOT DISTINCT FROM OLD.active
     AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
     AND NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to
     AND NEW.note IS NOT DISTINCT FROM OLD.note THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only note and custom label redaction allowed after employee erasure.
  IF v_emp_erased IS NOT NULL THEN
    IF NEW.amount IS NOT DISTINCT FROM OLD.amount
       AND NEW.tax_exempt_amount IS NOT DISTINCT FROM OLD.tax_exempt_amount
       AND NEW.named_in_contract IS NOT DISTINCT FROM OLD.named_in_contract
       AND NEW.active IS NOT DISTINCT FROM OLD.active
       AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
       AND NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to
       AND NEW.note IS NULL
       AND NEW.label IN (OLD.label, 'Phụ cấp') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_RECURRING_ALLOWANCE_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.recurring_allowance_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_recurring_allowance_write_guard ON ludy_hr.recurring_allowance;
CREATE TRIGGER z_recurring_allowance_write_guard
  BEFORE UPDATE ON ludy_hr.recurring_allowance
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.recurring_allowance_write_guard();
ALTER TABLE ludy_hr.recurring_allowance ENABLE ALWAYS TRIGGER z_recurring_allowance_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.recurring_allowance_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_RECURRING_ALLOWANCE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.recurring_allowance_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_recurring_allowance_delete_guard ON ludy_hr.recurring_allowance;
CREATE TRIGGER z_recurring_allowance_delete_guard
  BEFORE DELETE ON ludy_hr.recurring_allowance
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.recurring_allowance_delete_guard();
ALTER TABLE ludy_hr.recurring_allowance ENABLE ALWAYS TRIGGER z_recurring_allowance_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.recurring_allowance');
REVOKE ALL ON TABLE ludy_hr.recurring_allowance FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.recurring_allowance TO ludy_tenant;
GRANT UPDATE (
  label,
  amount,
  tax_exempt_amount,
  named_in_contract,
  active,
  effective_from,
  effective_to,
  note,
  updated_at
) ON TABLE ludy_hr.recurring_allowance TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.recurring_allowance';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.recurring_allowance AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS recurring_allowance_select ON ludy_hr.recurring_allowance';
  EXECUTE
    'CREATE POLICY recurring_allowance_select ON ludy_hr.recurring_allowance AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = recurring_allowance.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = recurring_allowance.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS recurring_allowance_insert ON ludy_hr.recurring_allowance';
  EXECUTE
    'CREATE POLICY recurring_allowance_insert ON ludy_hr.recurring_allowance AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = recurring_allowance.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()))';

  EXECUTE 'DROP POLICY IF EXISTS recurring_allowance_update ON ludy_hr.recurring_allowance';
  EXECUTE
    'CREATE POLICY recurring_allowance_update ON ludy_hr.recurring_allowance AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = recurring_allowance.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = recurring_allowance.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS recurring_allowance_delete ON ludy_hr.recurring_allowance';
  EXECUTE
    'CREATE POLICY recurring_allowance_delete ON ludy_hr.recurring_allowance AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- 2. KPI bonus and sales commission entries per employee and payroll period month.
CREATE TABLE IF NOT EXISTS ludy_hr.kpi_commission_entry (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  period_month text NOT NULL CHECK (period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  kind text NOT NULL CHECK (kind IN ('kpi_bonus', 'commission')),
  amount numeric(14, 2) NOT NULL CHECK (amount > 0),
  title text NULL CHECK (
    title IS NULL
    OR pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200
  ),
  note text NULL CHECK (
    note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000
  ),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'rejected', 'cancelled')),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  decision_note text NULL CHECK (
    decision_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  payroll_run_id uuid NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT kpi_commission_entry_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT kpi_commission_entry_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT kpi_commission_entry_payroll_run_fk FOREIGN KEY (org_id, legal_entity_id, payroll_run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS kpi_commission_entry_entity_month_idx
  ON ludy_hr.kpi_commission_entry (org_id, legal_entity_id, period_month, status, created_at DESC);

CREATE INDEX IF NOT EXISTS kpi_commission_entry_emp_month_idx
  ON ludy_hr.kpi_commission_entry (org_id, legal_entity_id, employee_id, period_month);

CREATE INDEX IF NOT EXISTS kpi_commission_entry_entity_org_idx
  ON ludy_hr.kpi_commission_entry (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS kpi_commission_entry_run_idx
  ON ludy_hr.kpi_commission_entry (org_id, legal_entity_id, payroll_run_id)
  WHERE payroll_run_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.kpi_commission_entry;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.kpi_commission_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.kpi_commission_entry ENABLE ALWAYS TRIGGER b_legal_entity;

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
BEGIN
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

REVOKE ALL ON FUNCTION ludy_hr.kpi_commission_entry_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_kpi_commission_entry_write_guard ON ludy_hr.kpi_commission_entry;
CREATE TRIGGER z_kpi_commission_entry_write_guard
  BEFORE UPDATE ON ludy_hr.kpi_commission_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.kpi_commission_entry_write_guard();
ALTER TABLE ludy_hr.kpi_commission_entry ENABLE ALWAYS TRIGGER z_kpi_commission_entry_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.kpi_commission_entry_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_KPI_COMMISSION_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.kpi_commission_entry_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_kpi_commission_entry_delete_guard ON ludy_hr.kpi_commission_entry;
CREATE TRIGGER z_kpi_commission_entry_delete_guard
  BEFORE DELETE ON ludy_hr.kpi_commission_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.kpi_commission_entry_delete_guard();
ALTER TABLE ludy_hr.kpi_commission_entry ENABLE ALWAYS TRIGGER z_kpi_commission_entry_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.kpi_commission_entry');
REVOKE ALL ON TABLE ludy_hr.kpi_commission_entry FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.kpi_commission_entry TO ludy_tenant;
GRANT UPDATE (
  amount,
  title,
  note,
  status,
  reviewed_by,
  reviewed_at,
  decision_note,
  payroll_run_id,
  updated_at
) ON TABLE ludy_hr.kpi_commission_entry TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.kpi_commission_entry';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.kpi_commission_entry AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS kpi_commission_entry_select ON ludy_hr.kpi_commission_entry';
  EXECUTE
    'CREATE POLICY kpi_commission_entry_select ON ludy_hr.kpi_commission_entry AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = kpi_commission_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (status = ''approved'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = kpi_commission_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS kpi_commission_entry_insert ON ludy_hr.kpi_commission_entry';
  EXECUTE
    'CREATE POLICY kpi_commission_entry_insert ON ludy_hr.kpi_commission_entry AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = kpi_commission_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND status = ''draft'' '
    '  AND reviewed_by IS NULL '
    '  AND reviewed_at IS NULL '
    '  AND decision_note IS NULL '
    '  AND payroll_run_id IS NULL)';

  EXECUTE 'DROP POLICY IF EXISTS kpi_commission_entry_update ON ludy_hr.kpi_commission_entry';
  EXECUTE
    'CREATE POLICY kpi_commission_entry_update ON ludy_hr.kpi_commission_entry AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = kpi_commission_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = kpi_commission_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS kpi_commission_entry_delete ON ludy_hr.kpi_commission_entry';
  EXECUTE
    'CREATE POLICY kpi_commission_entry_delete ON ludy_hr.kpi_commission_entry AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;
