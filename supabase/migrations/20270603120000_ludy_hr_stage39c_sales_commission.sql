-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 39C S39C-1 (#10855, docs/plan/payroll.md section 40):
--   1. Create ludy_hr.commission_plan (per-legal-entity and optional department/employee
--      sales commission plans supporting flat %, progressive marginal brackets, and
--      quota attainment tiers) with owner/admin write RLS, owner/admin + active L1
--      department-manager + matching active linked employee read RLS, sealed closed to
--      mcp_* and member_vy, DELETE false.
--   2. Create ludy_hr.commission_statement_line (monthly sales commission, clawback, and
--      adjustment statement lines with NUMERIC(18, 2) money, anti-duplicate order and
--      clawback partial unique indexes, frozen-run payroll sync immutability,
--      anti-self-approval with sole-owner OPC exception, and PDPL erasure redaction)
--      sealed closed to mcp_* and member_vy, DELETE false.
--   3. Restate ludy_kernel.org_purge(integer) to purge ludy_hr.commission_statement_line
--      and ludy_hr.commission_plan inside the ludy.org_purge GUC window in FK-safe order.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.commission_plan
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.commission_plan (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  name text NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120
  ),
  preset_kind text NOT NULL CHECK (
    preset_kind IN ('flat_rate', 'progressive_tiers', 'quota_attainment')
  ),
  recognition_basis text NOT NULL DEFAULT 'collected_131' CHECK (
    recognition_basis IN ('collected_131', 'confirmed_order', 'manual_batch')
  ),
  revenue_basis text NOT NULL DEFAULT 'subtotal_ex_vat' CHECK (
    revenue_basis IN ('subtotal_ex_vat', 'total_incl_vat')
  ),
  flat_rate_pct numeric(6, 3) NULL CHECK (
    flat_rate_pct IS NULL OR (flat_rate_pct >= 0 AND flat_rate_pct <= 100)
  ),
  tiers_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_clawback_enabled boolean NOT NULL DEFAULT true,
  department_id uuid NULL,
  employee_id uuid NULL,
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  effective_from date NULL,
  effective_to date NULL CHECK (
    effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from
  ),
  note text NULL CHECK (
    note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT commission_plan_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT commission_plan_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT commission_plan_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT commission_plan_preset_ck CHECK (
    (
      preset_kind = 'flat_rate'
      AND flat_rate_pct IS NOT NULL
      AND pg_catalog.jsonb_typeof(tiers_json) = 'array'
      AND pg_catalog.jsonb_array_length(tiers_json) = 0
    )
    OR (
      preset_kind IN ('progressive_tiers', 'quota_attainment')
      AND flat_rate_pct IS NULL
      AND pg_catalog.jsonb_typeof(tiers_json) = 'array'
      AND pg_catalog.jsonb_array_length(tiers_json) BETWEEN 1 AND 10
    )
  ),
  CONSTRAINT commission_plan_scope_ck CHECK (
    NOT (department_id IS NOT NULL AND employee_id IS NOT NULL)
  ),
  CONSTRAINT commission_plan_default_scope_ck CHECK (
    NOT (is_default AND (department_id IS NOT NULL OR employee_id IS NOT NULL))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS commission_plan_active_scope_uq
  ON ludy_hr.commission_plan (org_id, legal_entity_id, department_id, employee_id)
  NULLS NOT DISTINCT
  WHERE active = true;

CREATE INDEX IF NOT EXISTS commission_plan_entity_org_idx
  ON ludy_hr.commission_plan (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS commission_plan_org_dept_idx
  ON ludy_hr.commission_plan (org_id, legal_entity_id, department_id)
  WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS commission_plan_org_emp_idx
  ON ludy_hr.commission_plan (org_id, legal_entity_id, employee_id)
  WHERE employee_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.commission_plan;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.commission_plan
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.commission_plan ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.commission_plan_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_dept_entity uuid;
  v_dept_archived timestamptz;
  v_emp_entity uuid;
  v_emp_status text;
  v_emp_erased timestamptz;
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
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_COMMISSION_PLAN_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
    IF NEW.name IS NOT DISTINCT FROM OLD.name
       AND NEW.preset_kind IS NOT DISTINCT FROM OLD.preset_kind
       AND NEW.recognition_basis IS NOT DISTINCT FROM OLD.recognition_basis
       AND NEW.revenue_basis IS NOT DISTINCT FROM OLD.revenue_basis
       AND NEW.flat_rate_pct IS NOT DISTINCT FROM OLD.flat_rate_pct
       AND NEW.tiers_json IS NOT DISTINCT FROM OLD.tiers_json
       AND NEW.default_clawback_enabled IS NOT DISTINCT FROM OLD.default_clawback_enabled
       AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
       AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
       AND NEW.is_default IS NOT DISTINCT FROM OLD.is_default
       AND NEW.active IS NOT DISTINCT FROM OLD.active
       AND NEW.effective_from IS NOT DISTINCT FROM OLD.effective_from
       AND NEW.effective_to IS NOT DISTINCT FROM OLD.effective_to
       AND NEW.note IS NOT DISTINCT FROM OLD.note THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.department_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.department_id IS DISTINCT FROM OLD.department_id
       OR (NEW.active = true AND OLD.active = false)
     ) THEN
    SELECT d.legal_entity_id, d.archived_at
      INTO v_dept_entity, v_dept_archived
      FROM ludy_hr.department d
     WHERE d.org_id = NEW.org_id
       AND d.id = NEW.department_id;
    IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id OR v_dept_archived IS NOT NULL THEN
      RAISE EXCEPTION 'HR_COMMISSION_PLAN_DEPARTMENT_INVALID' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.employee_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
       OR (NEW.active = true AND OLD.active = false)
     ) THEN
    SELECT e.legal_entity_id, e.status, e.erased_at
      INTO v_emp_entity, v_emp_status, v_emp_erased
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id;
    IF NOT FOUND OR v_emp_entity IS DISTINCT FROM NEW.legal_entity_id OR v_emp_erased IS NOT NULL OR v_emp_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'HR_COMMISSION_EMPLOYEE_INACTIVE' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.commission_plan_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.commission_plan_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_commission_plan_write_guard ON ludy_hr.commission_plan;
CREATE TRIGGER z_commission_plan_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.commission_plan
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.commission_plan_write_guard();
ALTER TABLE ludy_hr.commission_plan ENABLE ALWAYS TRIGGER z_commission_plan_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.commission_plan_delete_guard()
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
  RAISE EXCEPTION 'HR_COMMISSION_PLAN_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.commission_plan_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.commission_plan_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_commission_plan_delete_guard ON ludy_hr.commission_plan;
CREATE TRIGGER z_commission_plan_delete_guard
  BEFORE DELETE ON ludy_hr.commission_plan
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.commission_plan_delete_guard();
ALTER TABLE ludy_hr.commission_plan ENABLE ALWAYS TRIGGER z_commission_plan_delete_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.commission_plan;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.commission_plan
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.commission_plan ENABLE ALWAYS TRIGGER append_only_truncate;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.commission_plan');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.commission_plan');
REVOKE ALL ON TABLE ludy_hr.commission_plan FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.commission_plan FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.commission_plan TO ludy_tenant;
GRANT UPDATE (
  name,
  preset_kind,
  recognition_basis,
  revenue_basis,
  flat_rate_pct,
  tiers_json,
  default_clawback_enabled,
  department_id,
  employee_id,
  is_default,
  active,
  effective_from,
  effective_to,
  note,
  updated_at
) ON TABLE ludy_hr.commission_plan TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.commission_plan AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.commission_plan AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.commission_plan AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS commission_plan_select ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY commission_plan_select ON ludy_hr.commission_plan AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_plan.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (commission_plan.active = true AND commission_plan.department_id IS NOT NULL AND commission_plan.employee_id IS NULL AND ludy_hr.is_active_dept_manager(commission_plan.org_id, commission_plan.department_id))'
    '  OR (commission_plan.active = true AND commission_plan.department_id IS NULL AND commission_plan.employee_id IS NULL'
    '      AND EXISTS (SELECT 1 FROM ludy_hr.department d'
    '                  WHERE d.org_id = commission_plan.org_id'
    '                    AND d.legal_entity_id = commission_plan.legal_entity_id'
    '                    AND d.archived_at IS NULL'
    '                    AND ludy_hr.is_active_dept_manager(d.org_id, d.id)))'
    '  OR (commission_plan.active = true'
    '      AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_plan.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role = ''member'')'
    '      AND EXISTS (SELECT 1 FROM ludy_hr.payroll_employee e'
    '                  WHERE e.org_id = commission_plan.org_id'
    '                    AND e.legal_entity_id = commission_plan.legal_entity_id'
    '                    AND e.user_id = (SELECT ludy_kernel.ctx_user_id())'
    '                    AND e.erased_at IS NULL'
    '                    AND e.status = ''active'''
    '                    AND (commission_plan.employee_id = e.id'
    '                         OR (commission_plan.employee_id IS NULL AND commission_plan.department_id IS NULL)'
    '                         OR (commission_plan.employee_id IS NULL AND commission_plan.department_id IS NOT NULL AND e.department_id = commission_plan.department_id))))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS commission_plan_insert ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY commission_plan_insert ON ludy_hr.commission_plan AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_plan.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS commission_plan_update ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY commission_plan_update ON ludy_hr.commission_plan AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_plan.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_plan.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS commission_plan_delete ON ludy_hr.commission_plan';
  EXECUTE
    'CREATE POLICY commission_plan_delete ON ludy_hr.commission_plan AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. ludy_hr.commission_statement_line
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.commission_statement_line (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  period_month text NOT NULL CHECK (
    period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
  ),
  employee_id uuid NOT NULL,
  plan_id uuid NULL,
  department_id uuid NULL,
  line_kind text NOT NULL DEFAULT 'commission' CHECK (
    line_kind IN ('commission', 'clawback', 'adjustment')
  ),
  source_kind text NOT NULL CHECK (
    source_kind IN ('crm_sales_order', 'manual_batch')
  ),
  source_order_id uuid NULL,
  source_order_number text NULL CHECK (
    source_order_number IS NULL
    OR pg_catalog.length(pg_catalog.btrim(source_order_number)) BETWEEN 1 AND 120
  ),
  source_deal_id uuid NULL,
  order_date date NULL,
  settlement_state text NOT NULL DEFAULT 'manual' CHECK (
    settlement_state IN (
      'paid',
      'partly_paid',
      'unpaid',
      'overdue',
      'not_invoiced',
      'confirmed_order',
      'cancelled',
      'manual'
    )
  ),
  split_pct numeric(6, 3) NOT NULL DEFAULT 100.000 CHECK (
    split_pct > 0 AND split_pct <= 100
  ),
  eligible_revenue_vnd numeric(18, 2) NOT NULL CHECK (
    eligible_revenue_vnd >= 0
  ),
  quota_target_vnd numeric(18, 2) NULL CHECK (
    quota_target_vnd IS NULL OR quota_target_vnd >= 0
  ),
  quota_attainment_pct numeric(7, 2) NULL CHECK (
    quota_attainment_pct IS NULL OR quota_attainment_pct >= 0
  ),
  effective_rate_pct numeric(6, 3) NOT NULL CHECK (
    effective_rate_pct >= 0 AND effective_rate_pct <= 100
  ),
  commission_amount_vnd numeric(18, 2) NOT NULL,
  clawback_of_line_id uuid NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (
    status IN ('draft', 'approved', 'rejected', 'cancelled')
  ),
  note text NULL CHECK (
    note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000
  ),
  decision_note text NULL CHECK (
    decision_note IS NULL OR pg_catalog.length(pg_catalog.btrim(decision_note)) BETWEEN 1 AND 1000
  ),
  reviewed_by uuid NULL,
  reviewed_at timestamptz NULL,
  payroll_run_id uuid NULL,
  synced_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT commission_statement_line_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT commission_statement_line_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT commission_statement_line_plan_fk FOREIGN KEY (org_id, plan_id)
    REFERENCES ludy_hr.commission_plan (org_id, id),
  CONSTRAINT commission_statement_line_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT commission_statement_line_clawback_fk FOREIGN KEY (org_id, clawback_of_line_id)
    REFERENCES ludy_hr.commission_statement_line (org_id, id),
  CONSTRAINT commission_statement_line_run_fk FOREIGN KEY (org_id, legal_entity_id, payroll_run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id),
  CONSTRAINT commission_statement_line_amount_sign_ck CHECK (
    (line_kind = 'clawback' AND commission_amount_vnd < 0)
    OR (line_kind <> 'clawback' AND commission_amount_vnd >= 0)
  ),
  CONSTRAINT commission_statement_line_clawback_ref_ck CHECK (
    clawback_of_line_id IS NULL
    OR (line_kind = 'clawback' AND clawback_of_line_id <> id)
  ),
  CONSTRAINT commission_statement_line_sync_status_ck CHECK (
    payroll_run_id IS NULL OR status = 'approved'
  ),
  CONSTRAINT commission_statement_line_sync_pair_ck CHECK (
    (payroll_run_id IS NULL) = (synced_at IS NULL)
  ),
  CONSTRAINT commission_statement_line_review_pair_ck CHECK (
    (reviewed_by IS NULL) = (reviewed_at IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS commission_statement_line_order_uq
  ON ludy_hr.commission_statement_line (org_id, legal_entity_id, employee_id, source_order_id, line_kind)
  WHERE source_order_id IS NOT NULL AND status IN ('draft', 'approved');

CREATE UNIQUE INDEX IF NOT EXISTS commission_statement_line_clawback_uq
  ON ludy_hr.commission_statement_line (org_id, clawback_of_line_id)
  WHERE clawback_of_line_id IS NOT NULL AND status IN ('draft', 'approved');

CREATE INDEX IF NOT EXISTS commission_statement_line_entity_org_idx
  ON ludy_hr.commission_statement_line (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS commission_statement_line_period_status_idx
  ON ludy_hr.commission_statement_line (org_id, legal_entity_id, period_month, status);

CREATE INDEX IF NOT EXISTS commission_statement_line_emp_period_idx
  ON ludy_hr.commission_statement_line (org_id, employee_id, period_month);

CREATE INDEX IF NOT EXISTS commission_statement_line_emp_fk_idx
  ON ludy_hr.commission_statement_line (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS commission_statement_line_clawback_fk_idx
  ON ludy_hr.commission_statement_line (org_id, clawback_of_line_id);

CREATE INDEX IF NOT EXISTS commission_statement_line_dept_idx
  ON ludy_hr.commission_statement_line (org_id, legal_entity_id, department_id)
  WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS commission_statement_line_run_fk_idx
  ON ludy_hr.commission_statement_line (org_id, legal_entity_id, payroll_run_id)
  WHERE payroll_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS commission_statement_line_plan_fk_idx
  ON ludy_hr.commission_statement_line (org_id, plan_id)
  WHERE plan_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.commission_statement_line;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.commission_statement_line
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.commission_statement_line ENABLE ALWAYS TRIGGER b_legal_entity;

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
     AND NEW.payroll_run_id IS NOT DISTINCT FROM OLD.payroll_run_id
     AND NEW.synced_at IS NOT DISTINCT FROM OLD.synced_at THEN
    RETURN NEW;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;

  SELECT e.user_id, e.department_id, e.status, e.erased_at
    INTO v_emp_user_id, v_emp_dept_id, v_emp_status, v_emp_erased_at
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may redact free-text notes and manual source_order_number
  -- after employee erasure while preserving accounting totals and payroll_run_id.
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
       OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at THEN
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

  -- Draft -> draft edit: strictly owner/admin, review and sync columns stay NULL.
  IF OLD.status = 'draft' AND NEW.status = 'draft' THEN
    IF v_role NOT IN ('owner', 'admin') THEN
      RAISE EXCEPTION 'HR_COMMISSION_EDIT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.reviewed_by IS NOT NULL
       OR NEW.reviewed_at IS NOT NULL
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

  -- Draft -> cancelled: strictly owner/admin, core fields unchanged, review/sync NULL.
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

DROP TRIGGER IF EXISTS z_commission_statement_line_write_guard ON ludy_hr.commission_statement_line;
CREATE TRIGGER z_commission_statement_line_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.commission_statement_line
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.commission_statement_line_write_guard();
ALTER TABLE ludy_hr.commission_statement_line ENABLE ALWAYS TRIGGER z_commission_statement_line_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.commission_statement_line_delete_guard()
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
  RAISE EXCEPTION 'HR_COMMISSION_STATEMENT_LINE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.commission_statement_line_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.commission_statement_line_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_commission_statement_line_delete_guard ON ludy_hr.commission_statement_line;
CREATE TRIGGER z_commission_statement_line_delete_guard
  BEFORE DELETE ON ludy_hr.commission_statement_line
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.commission_statement_line_delete_guard();
ALTER TABLE ludy_hr.commission_statement_line ENABLE ALWAYS TRIGGER z_commission_statement_line_delete_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.commission_statement_line;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.commission_statement_line
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.commission_statement_line ENABLE ALWAYS TRIGGER append_only_truncate;

-- Prevent unlinking or reassigning payroll_employee.user_id to bypass anti-self-approval:
-- 1. No unlink/reassignment while any draft commission line exists for that employee.
-- 2. No unilateral self-unlink of an active employee when another eligible approver exists
--    (blocking the unlink-before-create bypass).
-- 3. No linking/re-linking an employee to a user who previously reviewed a commission line
--    for that employee when another eligible approver exists (blocking unlink -> review -> relink).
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
         AND l.reviewed_by = NEW.user_id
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

DROP TRIGGER IF EXISTS z_commission_employee_unlink_guard ON ludy_hr.payroll_employee;
CREATE TRIGGER z_commission_employee_unlink_guard
  BEFORE UPDATE OF user_id ON ludy_hr.payroll_employee
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.commission_employee_unlink_guard();
ALTER TABLE ludy_hr.payroll_employee ENABLE ALWAYS TRIGGER z_commission_employee_unlink_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.commission_statement_line');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.commission_statement_line');
REVOKE ALL ON TABLE ludy_hr.commission_statement_line FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.commission_statement_line FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.commission_statement_line TO ludy_tenant;
GRANT UPDATE (
  plan_id,
  source_order_number,
  order_date,
  settlement_state,
  split_pct,
  eligible_revenue_vnd,
  quota_target_vnd,
  quota_attainment_pct,
  effective_rate_pct,
  commission_amount_vnd,
  status,
  note,
  decision_note,
  reviewed_by,
  reviewed_at,
  payroll_run_id,
  synced_at,
  updated_at
) ON TABLE ludy_hr.commission_statement_line TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS commission_statement_line_select ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY commission_statement_line_select ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_statement_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_self_employee(org_id, employee_id)'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS commission_statement_line_insert ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY commission_statement_line_insert ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND status = ''draft'' '
    '  AND reviewed_by IS NULL '
    '  AND reviewed_at IS NULL '
    '  AND decision_note IS NULL '
    '  AND payroll_run_id IS NULL '
    '  AND synced_at IS NULL '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_statement_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS commission_statement_line_update ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY commission_statement_line_update ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_statement_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status = ''draft'' AND department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = commission_statement_line.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (status IN (''approved'', ''rejected'') AND payroll_run_id IS NULL AND synced_at IS NULL AND department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(org_id, department_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS commission_statement_line_delete ON ludy_hr.commission_statement_line';
  EXECUTE
    'CREATE POLICY commission_statement_line_delete ON ludy_hr.commission_statement_line AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. Restate ludy_kernel.org_purge(integer) to purge Stage 39C tables in FK-safe order
-- ============================================================================
-- migration-lint: cross-module #10855 org_purge restates the full cross-module table list from 20270603090000_ludy_projects_portal_cash_retainer_csat.sql to delete ludy_hr.commission_statement_line and ludy_hr.commission_plan inside the ludy.org_purge GUC window ahead of ludy_hr.payroll_run, ludy_hr.payroll_employee, and ludy_hr.department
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
    'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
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
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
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

-- migration-lint: cross-module #10855 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10855 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10855 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10855 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
