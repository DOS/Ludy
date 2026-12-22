-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
--   1. Create ludy_hr.global_deduction_rule (per-legal-entity org-wide or employee-scoped
--      voluntary flat or percentage-of-gross payroll deduction rules for Global Mode with
--      NUMERIC(18, 4) flat_amount, NUMERIC(7, 4) rate_pct, ISO 4217 currency, mode and scope
--      XOR checks, partial unique index on active rules, b_legal_entity, created_by
--      anti-forgery and immutable org_id/legal_entity_id/currency write guard, org_purge-only
--      delete guard with DELETE false, append_only_truncate, apply_tenant_rls,
--      agent_write_guard_install, le_scope, mcp_sealed_closed, member_vy_sealed_closed, and
--      strict owner/admin-only SELECT/INSERT/UPDATE in a user context).
--   2. Add additive immutable currency ('VND' default) and localization_pack ('vn' default)
--      columns to ludy_hr.payroll_run and ludy_hr.contractor_payout preserving 100% of
--      existing Vietnam rows without data rewrites.
--   3. Update ludy_hr.payroll_run_totals(uuid) to return currency and localizationPack and
--      suppress the Vietnam 5,000,000 VND cashLarge counter when localization_pack = 'global'.
--   4. Restate ludy_kernel.org_purge(integer) verbatim to purge ludy_hr.global_deduction_rule
--      inside the ludy.org_purge GUC window in FK-safe order ahead of ludy_hr.payroll_employee
--      and ludy_kernel.legal_entity.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.global_deduction_rule
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.global_deduction_rule (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL,
  code text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(code)) BETWEEN 1 AND 48
    AND code ~ '^[A-Za-z0-9_-]+$'
  ),
  label text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(label)) BETWEEN 1 AND 120
  ),
  kind text NOT NULL CHECK (
    kind IN ('withholding_tax', 'benefit_deduction', 'other_deduction')
  ),
  calc_mode text NOT NULL CHECK (
    calc_mode IN ('flat', 'pct_of_gross')
  ),
  flat_amount numeric(18, 4) NULL CHECK (
    flat_amount IS NULL OR flat_amount >= 0
  ),
  rate_pct numeric(7, 4) NULL CHECK (
    rate_pct IS NULL OR (rate_pct >= 0 AND rate_pct <= 100)
  ),
  currency text NOT NULL CHECK (
    currency ~ '^[A-Z]{3}$'
  ),
  applies_to_all boolean NOT NULL DEFAULT true,
  employee_id uuid NULL,
  active boolean NOT NULL DEFAULT true,
  note text NULL CHECK (
    note IS NULL OR pg_catalog.char_length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000
  ),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT global_deduction_rule_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT global_deduction_rule_employee_fk FOREIGN KEY (org_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, id),
  CONSTRAINT global_deduction_rule_mode_ck CHECK (
    (calc_mode = 'flat' AND flat_amount IS NOT NULL AND rate_pct IS NULL)
    OR (calc_mode = 'pct_of_gross' AND rate_pct IS NOT NULL AND flat_amount IS NULL)
  ),
  CONSTRAINT global_deduction_rule_scope_ck CHECK (
    (applies_to_all AND employee_id IS NULL)
    OR (NOT applies_to_all AND employee_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS global_deduction_rule_active_code_uq
  ON ludy_hr.global_deduction_rule (
    org_id,
    legal_entity_id,
    pg_catalog.lower(code),
    employee_id
  )
  NULLS NOT DISTINCT
  WHERE active = true;

CREATE INDEX IF NOT EXISTS global_deduction_rule_entity_org_idx
  ON ludy_hr.global_deduction_rule (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS global_deduction_rule_org_entity_active_idx
  ON ludy_hr.global_deduction_rule (org_id, legal_entity_id, active);

CREATE INDEX IF NOT EXISTS global_deduction_rule_org_employee_idx
  ON ludy_hr.global_deduction_rule (org_id, employee_id)
  WHERE employee_id IS NOT NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.global_deduction_rule;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.global_deduction_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.global_deduction_rule ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.global_deduction_rule_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_emp_entity uuid;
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

  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by IS NULL OR NEW.created_by IS DISTINCT FROM ludy_kernel.ctx_user_id() THEN
      RAISE EXCEPTION 'HR_GLOBAL_DEDUCTION_RULE_CREATED_BY_INVALID' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.currency IS DISTINCT FROM OLD.currency
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_GLOBAL_DEDUCTION_RULE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
    IF NEW.code IS NOT DISTINCT FROM OLD.code
       AND NEW.label IS NOT DISTINCT FROM OLD.label
       AND NEW.kind IS NOT DISTINCT FROM OLD.kind
       AND NEW.calc_mode IS NOT DISTINCT FROM OLD.calc_mode
       AND NEW.flat_amount IS NOT DISTINCT FROM OLD.flat_amount
       AND NEW.rate_pct IS NOT DISTINCT FROM OLD.rate_pct
       AND NEW.applies_to_all IS NOT DISTINCT FROM OLD.applies_to_all
       AND NEW.employee_id IS NOT DISTINCT FROM OLD.employee_id
       AND NEW.active IS NOT DISTINCT FROM OLD.active
       AND NEW.note IS NOT DISTINCT FROM OLD.note THEN
      RETURN NEW;
    END IF;
  END IF;

  IF NEW.employee_id IS NOT NULL
     AND (
       TG_OP = 'INSERT'
       OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
       OR (NEW.active = true AND OLD.active IS DISTINCT FROM true)
     ) THEN
    SELECT e.legal_entity_id, e.erased_at
      INTO v_emp_entity, v_emp_erased
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id
       AND e.id = NEW.employee_id;
    IF NOT FOUND
       OR v_emp_entity IS DISTINCT FROM NEW.legal_entity_id
       OR (NEW.active = true AND v_emp_erased IS NOT NULL) THEN
      RAISE EXCEPTION 'HR_GLOBAL_DEDUCTION_RULE_EMPLOYEE_INVALID' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.global_deduction_rule_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.global_deduction_rule_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_global_deduction_rule_write_guard ON ludy_hr.global_deduction_rule;
CREATE TRIGGER z_global_deduction_rule_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.global_deduction_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.global_deduction_rule_write_guard();
ALTER TABLE ludy_hr.global_deduction_rule ENABLE ALWAYS TRIGGER z_global_deduction_rule_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.global_deduction_rule_delete_guard()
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
  RAISE EXCEPTION 'HR_GLOBAL_DEDUCTION_RULE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.global_deduction_rule_delete_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.global_deduction_rule_delete_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_global_deduction_rule_delete_guard ON ludy_hr.global_deduction_rule;
CREATE TRIGGER z_global_deduction_rule_delete_guard
  BEFORE DELETE ON ludy_hr.global_deduction_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.global_deduction_rule_delete_guard();
ALTER TABLE ludy_hr.global_deduction_rule ENABLE ALWAYS TRIGGER z_global_deduction_rule_delete_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.global_deduction_rule;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.global_deduction_rule
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.global_deduction_rule ENABLE ALWAYS TRIGGER append_only_truncate;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.global_deduction_rule');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.global_deduction_rule');
REVOKE ALL ON TABLE ludy_hr.global_deduction_rule FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.global_deduction_rule FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.global_deduction_rule TO ludy_tenant;
GRANT UPDATE (
  code,
  label,
  kind,
  calc_mode,
  flat_amount,
  rate_pct,
  applies_to_all,
  employee_id,
  active,
  note,
  updated_at
) ON TABLE ludy_hr.global_deduction_rule TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS global_deduction_rule_select ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY global_deduction_rule_select ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = global_deduction_rule.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS global_deduction_rule_insert ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY global_deduction_rule_insert ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = global_deduction_rule.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS global_deduction_rule_update ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY global_deduction_rule_update ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = global_deduction_rule.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = global_deduction_rule.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS global_deduction_rule_delete ON ludy_hr.global_deduction_rule';
  EXECUTE
    'CREATE POLICY global_deduction_rule_delete ON ludy_hr.global_deduction_rule AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. Additive currency and localization_pack columns on payroll_run and contractor_payout,
--    plus multi-currency precision widening (up to 4 decimals: VND/JPY 0, USD 2, KWD 3, CLF 4)
--    on contractor_payout, payroll_line, and payroll_employment
-- ============================================================================
ALTER TABLE ludy_hr.payroll_run
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS localization_pack text NOT NULL DEFAULT 'vn';

ALTER TABLE ludy_hr.payroll_run DROP CONSTRAINT IF EXISTS payroll_run_currency_ck;
ALTER TABLE ludy_hr.payroll_run
  ADD CONSTRAINT payroll_run_currency_ck CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE ludy_hr.payroll_run VALIDATE CONSTRAINT payroll_run_currency_ck;

ALTER TABLE ludy_hr.payroll_run DROP CONSTRAINT IF EXISTS payroll_run_localization_pack_ck;
ALTER TABLE ludy_hr.payroll_run
  ADD CONSTRAINT payroll_run_localization_pack_ck CHECK (localization_pack IN ('vn', 'global')) NOT VALID;
ALTER TABLE ludy_hr.payroll_run VALIDATE CONSTRAINT payroll_run_localization_pack_ck;

ALTER TABLE ludy_hr.contractor_payout
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'VND',
  ADD COLUMN IF NOT EXISTS localization_pack text NOT NULL DEFAULT 'vn';

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_currency_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_currency_ck CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_currency_ck;

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_localization_pack_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_localization_pack_ck CHECK (localization_pack IN ('vn', 'global')) NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_localization_pack_ck;

-- Widen contractor_payout amounts from numeric(18,0) to unconstrained numeric (metadata-only,
-- no table rewrite) with scale <= 4 so existing VN integer rows keep scale-0 formatting ('5000000')
-- while USD/EUR (2 decimals), KWD/BHD (3 decimals), and CLF (4 decimals) store exact minor units.
-- ludy:contract adr=0046
ALTER TABLE ludy_hr.contractor_payout
  ALTER COLUMN gross_amount TYPE numeric,
  ALTER COLUMN pit_amount TYPE numeric,
  ALTER COLUMN net_amount TYPE numeric;

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_gross_amount_scale_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_gross_amount_scale_ck CHECK (
    gross_amount BETWEEN 0 AND 999999999999999.9999 AND pg_catalog.scale(gross_amount) <= 4
  ) NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_gross_amount_scale_ck;

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_pit_amount_scale_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_pit_amount_scale_ck CHECK (
    pit_amount BETWEEN 0 AND 999999999999999.9999 AND pg_catalog.scale(pit_amount) <= 4
  ) NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_pit_amount_scale_ck;

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_net_amount_scale_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_net_amount_scale_ck CHECK (
    net_amount BETWEEN 0 AND 999999999999999.9999 AND pg_catalog.scale(net_amount) <= 4
  ) NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_net_amount_scale_ck;

-- Replace the VN-only pit_rate check (0, 0.1, 0.2) with a localization_pack-aware check
-- keeping (0, 0.1, 0.2) strictly enforced for 'vn' while allowing [0, 1] for 'global' payouts.
ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_pit_rate_check;
DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'ludy_hr.contractor_payout'::pg_catalog.regclass
      AND c.contype = 'c'
      AND c.conname <> 'contractor_payout_pit_rate_ck'
      AND pg_catalog.pg_get_constraintdef(c.oid) ~* '\ypit_rate\y'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;
END $$;

ALTER TABLE ludy_hr.contractor_payout DROP CONSTRAINT IF EXISTS contractor_payout_pit_rate_ck;
ALTER TABLE ludy_hr.contractor_payout
  ADD CONSTRAINT contractor_payout_pit_rate_ck CHECK (
    (localization_pack = 'vn' AND (pit_rate = 0 OR pit_rate = 0.1 OR pit_rate = 0.2))
    OR (localization_pack = 'global' AND pit_rate >= 0 AND pit_rate <= 1)
  ) NOT VALID;
ALTER TABLE ludy_hr.contractor_payout VALIDATE CONSTRAINT contractor_payout_pit_rate_ck;

-- Widen payroll_line and payroll_employment money columns from numeric(20,2) to unconstrained
-- numeric (metadata-only, no table rewrite) with scale <= 4 so 3-decimal (KWD/BHD) and 4-decimal
-- (CLF) currencies store exact figures without rounding breaks, while BEFORE triggers keep minimum
-- scale 2 so existing Vietnam/2-decimal readers continue receiving '15000000.00'.
-- ludy:contract adr=0046
ALTER TABLE ludy_hr.payroll_line
  ALTER COLUMN gross TYPE numeric,
  ALTER COLUMN employee_insurance TYPE numeric,
  ALTER COLUMN employer_insurance TYPE numeric,
  ALTER COLUMN union_fee TYPE numeric,
  ALTER COLUMN taxable_income TYPE numeric,
  ALTER COLUMN pit TYPE numeric,
  ALTER COLUMN net TYPE numeric,
  ALTER COLUMN employer_cost TYPE numeric;

ALTER TABLE ludy_hr.payroll_line DROP CONSTRAINT IF EXISTS payroll_line_money_scale_ck;
ALTER TABLE ludy_hr.payroll_line
  ADD CONSTRAINT payroll_line_money_scale_ck CHECK (
    (gross IS NULL OR (gross BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(gross) <= 4))
    AND (employee_insurance IS NULL OR (employee_insurance BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(employee_insurance) <= 4))
    AND (employer_insurance IS NULL OR (employer_insurance BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(employer_insurance) <= 4))
    AND (union_fee IS NULL OR (union_fee BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(union_fee) <= 4))
    AND (taxable_income IS NULL OR (taxable_income BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(taxable_income) <= 4))
    AND (pit IS NULL OR (pit BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(pit) <= 4))
    AND (net IS NULL OR (net BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(net) <= 4))
    AND (employer_cost IS NULL OR (employer_cost BETWEEN -9999999999999999.9999 AND 9999999999999999.9999 AND pg_catalog.scale(employer_cost) <= 4))
  ) NOT VALID;
ALTER TABLE ludy_hr.payroll_line VALIDATE CONSTRAINT payroll_line_money_scale_ck;

CREATE OR REPLACE FUNCTION ludy_hr.payroll_line_money_scale_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.gross IS NOT NULL AND pg_catalog.scale(NEW.gross) < 2 THEN
    NEW.gross := pg_catalog.round(NEW.gross, 2);
  END IF;
  IF NEW.employee_insurance IS NOT NULL AND pg_catalog.scale(NEW.employee_insurance) < 2 THEN
    NEW.employee_insurance := pg_catalog.round(NEW.employee_insurance, 2);
  END IF;
  IF NEW.employer_insurance IS NOT NULL AND pg_catalog.scale(NEW.employer_insurance) < 2 THEN
    NEW.employer_insurance := pg_catalog.round(NEW.employer_insurance, 2);
  END IF;
  IF NEW.union_fee IS NOT NULL AND pg_catalog.scale(NEW.union_fee) < 2 THEN
    NEW.union_fee := pg_catalog.round(NEW.union_fee, 2);
  END IF;
  IF NEW.taxable_income IS NOT NULL AND pg_catalog.scale(NEW.taxable_income) < 2 THEN
    NEW.taxable_income := pg_catalog.round(NEW.taxable_income, 2);
  END IF;
  IF NEW.pit IS NOT NULL AND pg_catalog.scale(NEW.pit) < 2 THEN
    NEW.pit := pg_catalog.round(NEW.pit, 2);
  END IF;
  IF NEW.net IS NOT NULL AND pg_catalog.scale(NEW.net) < 2 THEN
    NEW.net := pg_catalog.round(NEW.net, 2);
  END IF;
  IF NEW.employer_cost IS NOT NULL AND pg_catalog.scale(NEW.employer_cost) < 2 THEN
    NEW.employer_cost := pg_catalog.round(NEW.employer_cost, 2);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payroll_line_money_scale_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.payroll_line_money_scale_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_payroll_line_money_scale ON ludy_hr.payroll_line;
CREATE TRIGGER a_payroll_line_money_scale
  BEFORE INSERT OR UPDATE ON ludy_hr.payroll_line
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payroll_line_money_scale_guard();
ALTER TABLE ludy_hr.payroll_line ENABLE ALWAYS TRIGGER a_payroll_line_money_scale;

-- ludy:contract adr=0046
ALTER TABLE ludy_hr.payroll_employment
  ALTER COLUMN base_wage TYPE numeric,
  ALTER COLUMN probation_wage TYPE numeric,
  ALTER COLUMN hourly_rate TYPE numeric,
  ALTER COLUMN piece_rate TYPE numeric;

ALTER TABLE ludy_hr.payroll_employment DROP CONSTRAINT IF EXISTS payroll_employment_money_scale_ck;
ALTER TABLE ludy_hr.payroll_employment
  ADD CONSTRAINT payroll_employment_money_scale_ck CHECK (
    (base_wage BETWEEN 0 AND 9999999999999999.9999 AND pg_catalog.scale(base_wage) <= 4)
    AND (probation_wage IS NULL OR (probation_wage BETWEEN 0 AND 9999999999999999.9999 AND pg_catalog.scale(probation_wage) <= 4))
    AND (hourly_rate IS NULL OR (hourly_rate BETWEEN 0 AND 9999999999999999.9999 AND pg_catalog.scale(hourly_rate) <= 4))
    AND (piece_rate IS NULL OR (piece_rate BETWEEN 0 AND 9999999999999999.9999 AND pg_catalog.scale(piece_rate) <= 4))
  ) NOT VALID;
ALTER TABLE ludy_hr.payroll_employment VALIDATE CONSTRAINT payroll_employment_money_scale_ck;

CREATE OR REPLACE FUNCTION ludy_hr.payroll_employment_money_scale_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.base_wage IS NOT NULL AND pg_catalog.scale(NEW.base_wage) < 2 THEN
    NEW.base_wage := pg_catalog.round(NEW.base_wage, 2);
  END IF;
  IF NEW.probation_wage IS NOT NULL AND pg_catalog.scale(NEW.probation_wage) < 2 THEN
    NEW.probation_wage := pg_catalog.round(NEW.probation_wage, 2);
  END IF;
  IF NEW.hourly_rate IS NOT NULL AND pg_catalog.scale(NEW.hourly_rate) < 2 THEN
    NEW.hourly_rate := pg_catalog.round(NEW.hourly_rate, 2);
  END IF;
  IF NEW.piece_rate IS NOT NULL AND pg_catalog.scale(NEW.piece_rate) < 2 THEN
    NEW.piece_rate := pg_catalog.round(NEW.piece_rate, 2);
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payroll_employment_money_scale_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.payroll_employment_money_scale_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS a_payroll_employment_money_scale ON ludy_hr.payroll_employment;
CREATE TRIGGER a_payroll_employment_money_scale
  BEFORE INSERT ON ludy_hr.payroll_employment
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payroll_employment_money_scale_guard();
ALTER TABLE ludy_hr.payroll_employment ENABLE ALWAYS TRIGGER a_payroll_employment_money_scale;

-- Backfill currency from tenant.base_currency on any existing non-VND rows before
-- installing the immutability triggers. Pre-Stage-40 runs/payouts were computed under
-- Vietnam rules so localization_pack intentionally stays 'vn' on historical rows, while
-- global orgs are blocked from opening, recalculating, or approving payroll runs (and
-- creating contractor payouts) until Stage 40 S40-2 wires the global calculators.
-- Approved payroll_run rows are protected by frozen_row, so re-enable it immediately
-- within the same transaction when any backfill row exists.
UPDATE ludy_hr.contractor_payout p
   SET currency = t.base_currency
  FROM ludy_kernel.tenant t
 WHERE p.org_id = t.org_id
   AND t.base_currency <> 'VND'
   AND p.currency = 'VND';

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM ludy_hr.payroll_run r
    JOIN ludy_kernel.tenant t ON t.org_id = r.org_id
    WHERE t.base_currency <> 'VND'
      AND r.currency = 'VND'
  ) THEN
    DROP TRIGGER IF EXISTS frozen_row ON ludy_hr.payroll_run;
    UPDATE ludy_hr.payroll_run r
       SET currency = t.base_currency
      FROM ludy_kernel.tenant t
     WHERE r.org_id = t.org_id
       AND t.base_currency <> 'VND'
       AND r.currency = 'VND';
    CREATE TRIGGER frozen_row
      BEFORE INSERT OR UPDATE OR DELETE ON ludy_hr.payroll_run
      FOR EACH ROW EXECUTE FUNCTION ludy_hr.payroll_frozen_guard();
    ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER frozen_row;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_hr.payroll_locale_columns_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.localization_pack IS DISTINCT FROM OLD.localization_pack THEN
    RAISE EXCEPTION 'HR_PAYROLL_LOCALE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payroll_locale_columns_immutable() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.payroll_locale_columns_immutable() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_payroll_run_locale_immutable ON ludy_hr.payroll_run;
CREATE TRIGGER z_payroll_run_locale_immutable
  BEFORE UPDATE OF currency, localization_pack ON ludy_hr.payroll_run
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payroll_locale_columns_immutable();
ALTER TABLE ludy_hr.payroll_run ENABLE ALWAYS TRIGGER z_payroll_run_locale_immutable;

DROP TRIGGER IF EXISTS z_contractor_payout_locale_immutable ON ludy_hr.contractor_payout;
CREATE TRIGGER z_contractor_payout_locale_immutable
  BEFORE UPDATE OF currency, localization_pack ON ludy_hr.contractor_payout
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payroll_locale_columns_immutable();
ALTER TABLE ludy_hr.contractor_payout ENABLE ALWAYS TRIGGER z_contractor_payout_locale_immutable;

-- ============================================================================
-- 3. Update ludy_hr.payroll_run_totals(uuid) for currency, localizationPack,
--    and suppressing Vietnam 5,000,000 VND cashLarge on global runs
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.payroll_run_totals(p_run uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_run record;
  v_groups jsonb;
  v_counts jsonb;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'payroll_run_totals: a user context is required' USING ERRCODE = '42501';
  END IF;
  IF NOT (
    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role IN ('owner', 'admin'))
    OR ludy_kernel.ctx_has_permission('finance.proposal.approve')
  ) THEN
    RAISE EXCEPTION 'payroll_run_totals: not an approver of a payroll posting' USING ERRCODE = '42501';
  END IF;
  SELECT r.id, r.legal_entity_id, r.month, r.status, r.approved_by, r.approval -> 'totals' AS approval_totals, r.currency, r.localization_pack
    INTO v_run FROM ludy_hr.payroll_run r WHERE r.org_id = v_org AND r.id = p_run;
  IF NOT FOUND OR NOT ludy_kernel.ctx_le_allowed(v_run.legal_entity_id) THEN
    RETURN NULL;
  END IF;
  -- A run that is not approved is not posted: its status and no figure.
  -- Preserve the exact legacy JSON keys for vn/VND runs (invariant suite parity), and include
  -- currency + localizationPack for global or non-VND runs.
  IF v_run.status IS DISTINCT FROM 'approved' THEN
    IF v_run.localization_pack = 'vn' AND v_run.currency = 'VND' THEN
      RETURN pg_catalog.jsonb_build_object('runId', v_run.id, 'status', v_run.status);
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'runId', v_run.id,
      'status', v_run.status,
      'currency', v_run.currency,
      'localizationPack', v_run.localization_pack);
  END IF;
  -- One row per line with what can be summed safely: the amounts read as numbers only when they are numbers, and the per-fund elements kept only when each is well formed.
  WITH ln AS (
    SELECT l.employee_id, l.kind, l.status, l.gross, l.employee_insurance, l.employer_insurance, l.union_fee, l.pit, l.net, e.pay_function, l.breakdown,
           coalesce(pg_catalog.jsonb_typeof(l.breakdown #> '{deductions}') = 'object'
             AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,advance}') = 'string' AND (l.breakdown #>> '{deductions,advance}') ~ '^-?[0-9]+(\.[0-9]+)?$'
             AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,damage}') = 'string' AND (l.breakdown #>> '{deductions,damage}') ~ '^-?[0-9]+(\.[0-9]+)?$'
             AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,other}') = 'string' AND (l.breakdown #>> '{deductions,other}') ~ '^-?[0-9]+(\.[0-9]+)?$', false) AS ded_ok,
           coalesce(CASE WHEN pg_catalog.jsonb_typeof(l.breakdown #> '{insurance,funds}') = 'array'
                THEN NOT EXISTS (
                  SELECT 1 FROM pg_catalog.jsonb_array_elements(l.breakdown #> '{insurance,funds}') x
                  WHERE (pg_catalog.jsonb_typeof(x -> 'fund') = 'string' AND (x ->> 'fund') IN ('retirement_death', 'sickness_maternity', 'work_accident', 'health', 'unemployment')
                             AND pg_catalog.jsonb_typeof(x -> 'employee') = 'string' AND (x ->> 'employee') ~ '^-?[0-9]+(\.[0-9]+)?$'
                             AND pg_catalog.jsonb_typeof(x -> 'employer') = 'string' AND (x ->> 'employer') ~ '^-?[0-9]+(\.[0-9]+)?$') IS NOT TRUE)
                ELSE false END, false) AS funds_ok,
           CASE WHEN l.status = 'calculated' AND l.kind IN ('pay', 'adjustment') AND l.gross IS NOT NULL AND l.employee_insurance IS NOT NULL AND l.employer_insurance IS NOT NULL AND l.pit IS NOT NULL AND l.net IS NOT NULL
                     AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions}') = 'object'
                     AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,advance}') = 'string' AND (l.breakdown #>> '{deductions,advance}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                     AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,damage}') = 'string' AND (l.breakdown #>> '{deductions,damage}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                     AND pg_catalog.jsonb_typeof(l.breakdown #> '{deductions,other}') = 'string' AND (l.breakdown #>> '{deductions,other}') ~ '^-?[0-9]+(\.[0-9]+)?$'
                     AND pg_catalog.jsonb_typeof(l.breakdown #> '{insurance,funds}') = 'array'
                THEN coalesce((l.gross - l.employee_insurance - l.pit - (l.breakdown #>> '{deductions,advance}')::numeric - (l.breakdown #>> '{deductions,damage}')::numeric - (l.breakdown #>> '{deductions,other}')::numeric = l.net)
                     AND coalesce((SELECT pg_catalog.sum((x ->> 'employee')::numeric) FROM pg_catalog.jsonb_array_elements(l.breakdown #> '{insurance,funds}') x WHERE (x ->> 'employee') ~ '^-?[0-9]+(\.[0-9]+)?$'), 0) = l.employee_insurance
                     AND coalesce((SELECT pg_catalog.sum((x ->> 'employer')::numeric) FROM pg_catalog.jsonb_array_elements(l.breakdown #> '{insurance,funds}') x WHERE (x ->> 'employer') ~ '^-?[0-9]+(\.[0-9]+)?$'), 0) = l.employer_insurance, false)
                ELSE true END AS line_whole
    FROM ludy_hr.payroll_line l
    LEFT JOIN ludy_hr.payroll_employment e ON e.org_id = l.org_id AND e.id = l.employment_id
    WHERE l.org_id = v_org AND l.run_id = p_run
  )
  SELECT
    pg_catalog.jsonb_build_object(
      'lines', pg_catalog.count(*),
      'adjustments', pg_catalog.count(*) FILTER (WHERE kind <> 'pay'),
      'adjustmentsIncomplete', pg_catalog.count(*) FILTER (WHERE kind <> 'pay' AND (pay_function IS NULL OR NOT funds_ok OR NOT ded_ok)),
      'notCalculated', pg_catalog.count(*) FILTER (WHERE status <> 'calculated' OR gross IS NULL OR employee_insurance IS NULL OR employer_insurance IS NULL OR union_fee IS NULL OR pit IS NULL OR net IS NULL),
      'noFunction', pg_catalog.count(*) FILTER (WHERE pay_function IS NULL),
      'noFunds', pg_catalog.count(*) FILTER (WHERE NOT funds_ok),
      'noDeductions', pg_catalog.count(*) FILTER (WHERE NOT ded_ok),
      'badLines', pg_catalog.count(*) FILTER (WHERE funds_ok AND ded_ok AND NOT line_whole),
      'cashLarge', CASE WHEN v_run.localization_pack = 'global' THEN 0 ELSE (SELECT pg_catalog.count(*) FROM (SELECT l3.employee_id FROM ln l3 WHERE l3.net IS NOT NULL GROUP BY l3.employee_id HAVING pg_catalog.sum(l3.net) >= 5000000) c) END),
    (SELECT coalesce(pg_catalog.jsonb_agg(g.obj ORDER BY g.pay_function), '[]'::jsonb)
     FROM (
       SELECT d.pay_function,
              pg_catalog.jsonb_build_object(
                'payFunction', d.pay_function,
                'gross', coalesce(pg_catalog.sum(d.gross), 0)::text,
                'unionFee', coalesce(pg_catalog.sum(d.union_fee), 0)::text,
                'pit', coalesce(pg_catalog.sum(d.pit), 0)::text,
                'net', coalesce(pg_catalog.sum(d.net), 0)::text,
                'advance', coalesce(pg_catalog.sum((d.breakdown #>> '{deductions,advance}')::numeric), 0)::text,
                'otherDeductions', coalesce(pg_catalog.sum((d.breakdown #>> '{deductions,damage}')::numeric + (d.breakdown #>> '{deductions,other}')::numeric), 0)::text,
                'employeeInsurance', coalesce(pg_catalog.sum(d.employee_insurance), 0)::text,
                'employerInsurance', coalesce(pg_catalog.sum(d.employer_insurance), 0)::text,
                'funds', (
                  SELECT coalesce(pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('fund', f.fund, 'employee', f.employee::text, 'employer', f.employer::text) ORDER BY f.fund), '[]'::jsonb)
                  FROM (
                    SELECT x ->> 'fund' AS fund, pg_catalog.sum((x ->> 'employee')::numeric) AS employee, pg_catalog.sum((x ->> 'employer')::numeric) AS employer
                    FROM ln l2
                    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(l2.breakdown #> '{insurance,funds}') AS x
                    WHERE l2.funds_ok AND l2.ded_ok AND l2.pay_function = d.pay_function AND l2.kind IN ('pay', 'adjustment')
                    GROUP BY x ->> 'fund'
                  ) f)) AS obj
       FROM ln d
       WHERE d.pay_function IS NOT NULL AND d.funds_ok AND d.ded_ok AND d.kind IN ('pay', 'adjustment')
       GROUP BY d.pay_function
     ) g)
  INTO v_counts, v_groups
  FROM ln;
  IF v_run.localization_pack = 'vn' AND v_run.currency = 'VND' THEN
    RETURN pg_catalog.jsonb_build_object(
      'runId', v_run.id,
      'legalEntityId', v_run.legal_entity_id,
      'month', v_run.month,
      'status', v_run.status,
      'approvedBy', v_run.approved_by,
      'approvalTotals', v_run.approval_totals,
      'counts', v_counts,
      'groups', v_groups);
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'runId', v_run.id,
    'legalEntityId', v_run.legal_entity_id,
    'month', v_run.month,
    'status', v_run.status,
    'currency', v_run.currency,
    'localizationPack', v_run.localization_pack,
    'approvedBy', v_run.approved_by,
    'approvalTotals', v_run.approval_totals,
    'counts', v_counts,
    'groups', v_groups);
END $$;

REVOKE ALL ON FUNCTION ludy_hr.payroll_run_totals(uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.payroll_run_totals(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.payroll_run_totals(uuid) TO ludy_tenant;

-- ============================================================================
-- 4. Restate ludy_kernel.org_purge(integer) verbatim + ludy_hr.global_deduction_rule
-- ============================================================================
-- migration-lint: cross-module #11624 org_purge restates the full cross-module table list from 20270604090000_ludy_projects_cash_advance_materials.sql to delete ludy_hr.global_deduction_rule ahead of ludy_hr.payroll_employee and ludy_kernel.legal_entity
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
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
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
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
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

-- migration-lint: cross-module #11624 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11624 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11624 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11624 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
