-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6741, Stage 13B S13-2): Monthly BHXH C12 Excel/CSV reconciliation
-- (`ludy_hr.bhxh_c12_reconcile`) comparing C12 notice salary bases and contributions against
-- `ludy_hr.payroll_run` + `ludy_hr.payroll_line`.
-- Stores counts, decimal totals, and anonymized discrepancies (`employeeId`/alias + statuses + decimal strings) only;
-- zero raw BHXH numbers or employee names stored in `discrepancies_json`.
-- Owner/admin only in user context, le_scope, mcp_sealed_closed, member_vy_sealed_closed, NO_DELETE outside org_purge.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.bhxh_c12_reconcile (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_month text NOT NULL CHECK (period_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  payroll_run_id uuid NULL,
  source_filename text NOT NULL DEFAULT 'c12-reconcile.csv' CHECK (pg_catalog.length(pg_catalog.btrim(source_filename)) BETWEEN 1 AND 255),
  file_sha256 text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  total_c12_rows integer NOT NULL DEFAULT 0 CHECK (total_c12_rows >= 0),
  matched_count integer NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
  base_mismatch_count integer NOT NULL DEFAULT 0 CHECK (base_mismatch_count >= 0),
  missing_on_ludy_count integer NOT NULL DEFAULT 0 CHECK (missing_on_ludy_count >= 0),
  missing_on_c12_count integer NOT NULL DEFAULT 0 CHECK (missing_on_c12_count >= 0),
  c12_total_wage numeric(18,2) NOT NULL DEFAULT 0,
  c12_total_employee_contrib numeric(18,2) NOT NULL DEFAULT 0,
  c12_total_employer_contrib numeric(18,2) NOT NULL DEFAULT 0,
  ludy_total_wage numeric(18,2) NOT NULL DEFAULT 0,
  ludy_total_employee_contrib numeric(18,2) NOT NULL DEFAULT 0,
  ludy_total_employer_contrib numeric(18,2) NOT NULL DEFAULT 0,
  discrepancies_json jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(discrepancies_json) = 'array'),
  status text NOT NULL DEFAULT 'previewed' CHECK (status IN ('previewed', 'confirmed', 'archived')),
  reconciled_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  confirmed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT bhxh_c12_reconcile_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT bhxh_c12_reconcile_run_fk FOREIGN KEY (org_id, payroll_run_id)
    REFERENCES ludy_hr.payroll_run (org_id, id)
);

CREATE INDEX IF NOT EXISTS bhxh_c12_reconcile_entity_period_idx
  ON ludy_hr.bhxh_c12_reconcile (org_id, legal_entity_id, period_month);

CREATE INDEX IF NOT EXISTS bhxh_c12_reconcile_entity_sha_idx
  ON ludy_hr.bhxh_c12_reconcile (org_id, legal_entity_id, file_sha256);

CREATE UNIQUE INDEX IF NOT EXISTS bhxh_c12_reconcile_active_sha_uq
  ON ludy_hr.bhxh_c12_reconcile (org_id, legal_entity_id, file_sha256)
  WHERE status IN ('previewed', 'confirmed');

CREATE INDEX IF NOT EXISTS bhxh_c12_reconcile_entity_org_idx
  ON ludy_hr.bhxh_c12_reconcile (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS bhxh_c12_reconcile_org_run_idx
  ON ludy_hr.bhxh_c12_reconcile (org_id, payroll_run_id)
  WHERE payroll_run_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_hr.bhxh_c12_reconcile_legal_entity_fill()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_entity uuid;
BEGIN
  IF NEW.legal_entity_id IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.payroll_run_id IS NOT NULL THEN
    SELECT r.legal_entity_id
      INTO v_entity
      FROM ludy_hr.payroll_run r
     WHERE r.org_id = NEW.org_id
       AND r.id = NEW.payroll_run_id;
  END IF;
  IF v_entity IS NULL THEN
    SELECT le.id
      INTO v_entity
      FROM ludy_kernel.legal_entity le
     WHERE le.org_id = NEW.org_id
       AND le.is_default;
  END IF;
  NEW.legal_entity_id := v_entity;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.bhxh_c12_reconcile_legal_entity_fill() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.bhxh_c12_reconcile;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.bhxh_c12_reconcile
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.bhxh_c12_reconcile_legal_entity_fill();
ALTER TABLE ludy_hr.bhxh_c12_reconcile ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.bhxh_c12_reconcile_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.period_month IS DISTINCT FROM OLD.period_month
     OR NEW.source_filename IS DISTINCT FROM OLD.source_filename
     OR NEW.file_sha256 IS DISTINCT FROM OLD.file_sha256
     OR NEW.reconciled_by IS DISTINCT FROM OLD.reconciled_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'archived' THEN
    RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_ARCHIVED_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'confirmed' THEN
    IF NEW.status IS DISTINCT FROM 'archived' THEN
      RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_CONFIRMED_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
    IF NEW.payroll_run_id IS DISTINCT FROM OLD.payroll_run_id
       OR NEW.total_c12_rows IS DISTINCT FROM OLD.total_c12_rows
       OR NEW.matched_count IS DISTINCT FROM OLD.matched_count
       OR NEW.base_mismatch_count IS DISTINCT FROM OLD.base_mismatch_count
       OR NEW.missing_on_ludy_count IS DISTINCT FROM OLD.missing_on_ludy_count
       OR NEW.missing_on_c12_count IS DISTINCT FROM OLD.missing_on_c12_count
       OR NEW.c12_total_wage IS DISTINCT FROM OLD.c12_total_wage
       OR NEW.c12_total_employee_contrib IS DISTINCT FROM OLD.c12_total_employee_contrib
       OR NEW.c12_total_employer_contrib IS DISTINCT FROM OLD.c12_total_employer_contrib
       OR NEW.ludy_total_wage IS DISTINCT FROM OLD.ludy_total_wage
       OR NEW.ludy_total_employee_contrib IS DISTINCT FROM OLD.ludy_total_employee_contrib
       OR NEW.ludy_total_employer_contrib IS DISTINCT FROM OLD.ludy_total_employer_contrib
       OR NEW.discrepancies_json IS DISTINCT FROM OLD.discrepancies_json
       OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at THEN
      RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_CONFIRMED_IMMUTABLE' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.bhxh_c12_reconcile_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_bhxh_c12_reconcile_write_guard ON ludy_hr.bhxh_c12_reconcile;
CREATE TRIGGER z_bhxh_c12_reconcile_write_guard
  BEFORE UPDATE ON ludy_hr.bhxh_c12_reconcile
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.bhxh_c12_reconcile_write_guard();
ALTER TABLE ludy_hr.bhxh_c12_reconcile ENABLE ALWAYS TRIGGER z_bhxh_c12_reconcile_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.bhxh_c12_reconcile_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_BHXH_C12_RECONCILE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.bhxh_c12_reconcile_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_bhxh_c12_reconcile_delete_guard ON ludy_hr.bhxh_c12_reconcile;
CREATE TRIGGER z_bhxh_c12_reconcile_delete_guard
  BEFORE DELETE ON ludy_hr.bhxh_c12_reconcile
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.bhxh_c12_reconcile_delete_guard();
ALTER TABLE ludy_hr.bhxh_c12_reconcile ENABLE ALWAYS TRIGGER z_bhxh_c12_reconcile_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.bhxh_c12_reconcile');
REVOKE ALL ON TABLE ludy_hr.bhxh_c12_reconcile FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.bhxh_c12_reconcile TO ludy_tenant;
GRANT UPDATE (
  payroll_run_id,
  total_c12_rows,
  matched_count,
  base_mismatch_count,
  missing_on_ludy_count,
  missing_on_c12_count,
  c12_total_wage,
  c12_total_employee_contrib,
  c12_total_employer_contrib,
  ludy_total_wage,
  ludy_total_employee_contrib,
  ludy_total_employer_contrib,
  discrepancies_json,
  status,
  confirmed_at,
  updated_at
) ON TABLE ludy_hr.bhxh_c12_reconcile TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_bhxh_c12_reconcile_select ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY hr_bhxh_c12_reconcile_select ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = bhxh_c12_reconcile.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_bhxh_c12_reconcile_insert ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY hr_bhxh_c12_reconcile_insert ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = bhxh_c12_reconcile.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (reconciled_by IS NULL OR reconciled_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS hr_bhxh_c12_reconcile_update ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY hr_bhxh_c12_reconcile_update ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = bhxh_c12_reconcile.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = bhxh_c12_reconcile.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_bhxh_c12_reconcile_delete ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY hr_bhxh_c12_reconcile_delete ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.bhxh_c12_reconcile';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.bhxh_c12_reconcile AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
