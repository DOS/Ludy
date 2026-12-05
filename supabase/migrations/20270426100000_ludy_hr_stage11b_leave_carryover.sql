-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage 11B (#6514, S11-2): Annual leave year-end carry-over, Q1 expiry, and unused-leave payout settlement.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.leave_carryover_entry (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  from_year integer NOT NULL CHECK (from_year BETWEEN 2000 AND 2100),
  to_year integer NOT NULL CHECK (to_year BETWEEN 2000 AND 2101 AND (to_year = from_year + 1 OR to_year = from_year)),
  unused_days numeric(6, 2) NOT NULL CHECK (unused_days >= 0 AND unused_days <= 366),
  carried_days numeric(6, 2) NOT NULL CHECK (carried_days >= 0 AND carried_days <= 366 AND carried_days <= unused_days),
  used_carried_days numeric(6, 2) NOT NULL DEFAULT 0 CHECK (used_carried_days >= 0 AND used_carried_days <= carried_days),
  expires_on date NOT NULL,
  payout_days numeric(6, 2) NOT NULL DEFAULT 0 CHECK (payout_days >= 0 AND payout_days <= 366 AND payout_days <= unused_days),
  payout_amount numeric(14, 2) NOT NULL DEFAULT 0 CHECK (payout_amount >= 0),
  max_carryover_days numeric(6, 2) NOT NULL DEFAULT 5 CHECK (max_carryover_days >= 0 AND max_carryover_days <= 366),
  annual_days_default numeric(6, 2) NOT NULL DEFAULT 12 CHECK (annual_days_default >= 12 AND annual_days_default <= 366),
  status text NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'committed', 'expired', 'settled', 'cancelled')),
  payroll_adjustment_id uuid NULL,
  adjustment_month text NULL CHECK (adjustment_month IS NULL OR adjustment_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  committed_by uuid NULL,
  committed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT leave_carryover_entry_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT leave_carryover_entry_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT leave_carryover_entry_adjustment_fk FOREIGN KEY (org_id, payroll_adjustment_id)
    REFERENCES ludy_hr.payroll_adjustment_item (org_id, id),
  CONSTRAINT leave_carryover_entry_commit_ck CHECK (
    (status = 'preview' AND committed_by IS NULL AND committed_at IS NULL)
    OR status IN ('committed', 'expired', 'settled', 'cancelled')
  ),
  CONSTRAINT leave_carryover_entry_payout_adj_ck CHECK (
    payroll_adjustment_id IS NULL OR adjustment_month IS NOT NULL
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS leave_carryover_entry_emp_years_uq
  ON ludy_hr.leave_carryover_entry (org_id, employee_id, from_year, to_year)
  WHERE status <> 'cancelled';

CREATE INDEX IF NOT EXISTS leave_carryover_entry_expiry_idx
  ON ludy_hr.leave_carryover_entry (org_id, to_year, status, expires_on);

CREATE INDEX IF NOT EXISTS leave_carryover_entry_employee_fk_idx
  ON ludy_hr.leave_carryover_entry (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS leave_carryover_entry_adj_fk_idx
  ON ludy_hr.leave_carryover_entry (org_id, payroll_adjustment_id)
  WHERE payroll_adjustment_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.leave_carryover_entry;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT OR UPDATE ON ludy_hr.leave_carryover_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.leave_carryover_entry ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.leave_carryover_entry_write_guard()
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
  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_CARRYOVER_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_CARRYOVER_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.from_year IS DISTINCT FROM OLD.from_year
     OR NEW.to_year IS DISTINCT FROM OLD.to_year
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_CARRYOVER_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.unused_days IS NOT DISTINCT FROM OLD.unused_days
     AND NEW.carried_days IS NOT DISTINCT FROM OLD.carried_days
     AND NEW.used_carried_days IS NOT DISTINCT FROM OLD.used_carried_days
     AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
     AND NEW.payout_days IS NOT DISTINCT FROM OLD.payout_days
     AND NEW.payout_amount IS NOT DISTINCT FROM OLD.payout_amount
     AND NEW.max_carryover_days IS NOT DISTINCT FROM OLD.max_carryover_days
     AND NEW.annual_days_default IS NOT DISTINCT FROM OLD.annual_days_default
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.payroll_adjustment_id IS NOT DISTINCT FROM OLD.payroll_adjustment_id
     AND NEW.adjustment_month IS NOT DISTINCT FROM OLD.adjustment_month
     AND NEW.committed_by IS NOT DISTINCT FROM OLD.committed_by
     AND NEW.committed_at IS NOT DISTINCT FROM OLD.committed_at THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF OLD.status = 'preview'
       AND NEW.status = 'cancelled'
       AND NEW.unused_days IS NOT DISTINCT FROM OLD.unused_days
       AND NEW.carried_days IS NOT DISTINCT FROM OLD.carried_days
       AND NEW.used_carried_days IS NOT DISTINCT FROM OLD.used_carried_days
       AND NEW.expires_on IS NOT DISTINCT FROM OLD.expires_on
       AND NEW.payout_days IS NOT DISTINCT FROM OLD.payout_days
       AND NEW.payout_amount IS NOT DISTINCT FROM OLD.payout_amount
       AND NEW.max_carryover_days IS NOT DISTINCT FROM OLD.max_carryover_days
       AND NEW.annual_days_default IS NOT DISTINCT FROM OLD.annual_days_default
       AND NEW.payroll_adjustment_id IS NOT DISTINCT FROM OLD.payroll_adjustment_id
       AND NEW.adjustment_month IS NOT DISTINCT FROM OLD.adjustment_month
       AND NEW.committed_by IS NOT DISTINCT FROM OLD.committed_by
       AND NEW.committed_at IS NOT DISTINCT FROM OLD.committed_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_CARRYOVER_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status IN ('settled', 'cancelled') THEN
    RAISE EXCEPTION 'HR_CARRYOVER_TERMINAL' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'preview' AND NEW.status IN ('preview', 'committed', 'settled', 'cancelled') THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'committed' AND NEW.status IN ('committed', 'expired', 'settled', 'cancelled') THEN
    RETURN NEW;
  END IF;

  IF OLD.status = 'expired' AND NEW.status IN ('settled', 'cancelled') THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_CARRYOVER_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.leave_carryover_entry_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_leave_carryover_write_guard ON ludy_hr.leave_carryover_entry;
CREATE TRIGGER z_leave_carryover_write_guard
  BEFORE UPDATE ON ludy_hr.leave_carryover_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.leave_carryover_entry_write_guard();
ALTER TABLE ludy_hr.leave_carryover_entry ENABLE ALWAYS TRIGGER z_leave_carryover_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.leave_carryover_entry_insert_guard()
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
  IF v_actor IS NOT NULL THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM NEW.org_id OR v_user IS NULL THEN
      RAISE EXCEPTION 'HR_CARRYOVER_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_CARRYOVER_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = NEW.org_id
     AND e.id = NEW.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    RAISE EXCEPTION 'HR_CARRYOVER_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.leave_carryover_entry_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_leave_carryover_insert_guard ON ludy_hr.leave_carryover_entry;
CREATE TRIGGER z_leave_carryover_insert_guard
  AFTER INSERT ON ludy_hr.leave_carryover_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.leave_carryover_entry_insert_guard();
ALTER TABLE ludy_hr.leave_carryover_entry ENABLE ALWAYS TRIGGER z_leave_carryover_insert_guard;

CREATE OR REPLACE FUNCTION ludy_hr.leave_carryover_entry_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_CARRYOVER_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.leave_carryover_entry_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_leave_carryover_delete_guard ON ludy_hr.leave_carryover_entry;
CREATE TRIGGER z_leave_carryover_delete_guard
  BEFORE DELETE ON ludy_hr.leave_carryover_entry
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.leave_carryover_entry_delete_guard();
ALTER TABLE ludy_hr.leave_carryover_entry ENABLE ALWAYS TRIGGER z_leave_carryover_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.leave_carryover_entry');
REVOKE ALL ON TABLE ludy_hr.leave_carryover_entry FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.leave_carryover_entry TO ludy_tenant;
GRANT UPDATE (
  unused_days,
  carried_days,
  used_carried_days,
  expires_on,
  payout_days,
  payout_amount,
  max_carryover_days,
  annual_days_default,
  status,
  payroll_adjustment_id,
  adjustment_month,
  committed_by,
  committed_at,
  updated_at
) ON TABLE ludy_hr.leave_carryover_entry TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.leave_carryover_entry';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.leave_carryover_entry AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_leave_carryover_select ON ludy_hr.leave_carryover_entry';
  EXECUTE
    'CREATE POLICY hr_leave_carryover_select ON ludy_hr.leave_carryover_entry AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = leave_carryover_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_leave_carryover_write_insert ON ludy_hr.leave_carryover_entry';
  EXECUTE
    'CREATE POLICY hr_leave_carryover_write_insert ON ludy_hr.leave_carryover_entry AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = leave_carryover_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_leave_carryover_write_update ON ludy_hr.leave_carryover_entry';
  EXECUTE
    'CREATE POLICY hr_leave_carryover_write_update ON ludy_hr.leave_carryover_entry AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = leave_carryover_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS ('
    '  SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = leave_carryover_entry.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_leave_carryover_write_delete ON ludy_hr.leave_carryover_entry';
  EXECUTE
    'CREATE POLICY hr_leave_carryover_write_delete ON ludy_hr.leave_carryover_entry AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;
