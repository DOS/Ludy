-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5382, Stage 7E): 1-click internal payslip publishing receipts (`ludy_hr.payslip_receipt`)
-- and audited handbook/policy read acknowledgements (`ludy_hr.policy_acknowledgement`).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- 1. Internal payslip publishing receipts (zero money columns; tracks published/viewed/confirmed/disputed + resolution).
CREATE TABLE IF NOT EXISTS ludy_hr.payslip_receipt (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  run_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'viewed', 'confirmed', 'disputed')),
  viewed_at timestamptz NULL,
  confirmed_at timestamptz NULL,
  disputed_at timestamptz NULL,
  dispute_reason text NULL CHECK (
    dispute_reason IS NULL
    OR pg_catalog.length(pg_catalog.btrim(dispute_reason)) BETWEEN 1 AND 1000
  ),
  resolved_by uuid NULL,
  resolved_at timestamptz NULL,
  resolution_note text NULL CHECK (
    resolution_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(resolution_note)) BETWEEN 1 AND 1000
  ),
  published_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  published_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT payslip_receipt_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT payslip_receipt_run_fk FOREIGN KEY (org_id, legal_entity_id, run_id)
    REFERENCES ludy_hr.payroll_run (org_id, legal_entity_id, id),
  CONSTRAINT payslip_receipt_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT payslip_receipt_run_employee_uq UNIQUE (org_id, run_id, employee_id)
);

CREATE INDEX IF NOT EXISTS payslip_receipt_run_idx
  ON ludy_hr.payslip_receipt (org_id, run_id, status);

CREATE INDEX IF NOT EXISTS payslip_receipt_emp_idx
  ON ludy_hr.payslip_receipt (org_id, employee_id, published_at DESC);

CREATE INDEX IF NOT EXISTS payslip_receipt_entity_org_idx
  ON ludy_hr.payslip_receipt (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS payslip_receipt_run_fk_idx
  ON ludy_hr.payslip_receipt (org_id, legal_entity_id, run_id);

CREATE INDEX IF NOT EXISTS payslip_receipt_emp_fk_idx
  ON ludy_hr.payslip_receipt (org_id, legal_entity_id, employee_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.payslip_receipt;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.payslip_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.payslip_receipt ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.payslip_receipt_write_guard()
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
  v_is_self boolean := false;
  v_emp_erased timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.run_id IS DISTINCT FROM OLD.run_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.published_by IS DISTINCT FROM OLD.published_by
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.viewed_at IS NOT DISTINCT FROM OLD.viewed_at
     AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
     AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
     AND NEW.dispute_reason IS NOT DISTINCT FROM OLD.dispute_reason
     AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
     AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
     AND NEW.resolution_note IS NOT DISTINCT FROM OLD.resolution_note THEN
    IF v_is_admin THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_NOOP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only owner/admin may scrub dispute_reason / resolution_note after employee erasure.
  IF v_emp_erased IS NOT NULL THEN
    IF v_is_admin
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.viewed_at IS NOT DISTINCT FROM OLD.viewed_at
       AND NEW.confirmed_at IS NOT DISTINCT FROM OLD.confirmed_at
       AND NEW.disputed_at IS NOT DISTINCT FROM OLD.disputed_at
       AND NEW.resolved_by IS NOT DISTINCT FROM OLD.resolved_by
       AND NEW.resolved_at IS NOT DISTINCT FROM OLD.resolved_at
       AND NEW.dispute_reason IS NULL
       AND NEW.resolution_note IS NULL
       AND (OLD.dispute_reason IS NOT NULL OR OLD.resolution_note IS NOT NULL) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  v_is_self := ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id);

  -- Staff actions on their own receipt: published -> viewed -> confirmed | disputed.
  IF OLD.status = 'published' AND NEW.status = 'viewed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.confirmed_at IS NOT NULL
       OR NEW.disputed_at IS NOT NULL
       OR NEW.dispute_reason IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_VIEWED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('published', 'viewed') AND NEW.status = 'confirmed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.confirmed_at IS NULL
       OR NEW.disputed_at IS NOT NULL
       OR NEW.dispute_reason IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_CONFIRM' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status IN ('published', 'viewed') AND NEW.status = 'disputed' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.viewed_at IS NULL
       OR NEW.disputed_at IS NULL
       OR NEW.dispute_reason IS NULL
       OR NEW.confirmed_at IS NOT NULL
       OR NEW.resolved_by IS NOT NULL
       OR NEW.resolved_at IS NOT NULL
       OR NEW.resolution_note IS NOT NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_DISPUTE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Admin/owner dispute resolution: disputed -> confirmed.
  IF OLD.status = 'disputed' AND NEW.status = 'confirmed' THEN
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_ADMIN_RESOLVE_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.disputed_at IS DISTINCT FROM OLD.disputed_at
       OR NEW.dispute_reason IS DISTINCT FROM OLD.dispute_reason
       OR NEW.resolved_by IS DISTINCT FROM v_user
       OR NEW.resolved_at IS NULL
       OR NEW.confirmed_at IS NULL THEN
      RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_RESOLVE' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_receipt_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_payslip_receipt_write_guard ON ludy_hr.payslip_receipt;
CREATE TRIGGER z_payslip_receipt_write_guard
  BEFORE UPDATE ON ludy_hr.payslip_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payslip_receipt_write_guard();
ALTER TABLE ludy_hr.payslip_receipt ENABLE ALWAYS TRIGGER z_payslip_receipt_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.payslip_receipt_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PAYSLIP_RECEIPT_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.payslip_receipt_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_payslip_receipt_delete_guard ON ludy_hr.payslip_receipt;
CREATE TRIGGER z_payslip_receipt_delete_guard
  BEFORE DELETE ON ludy_hr.payslip_receipt
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.payslip_receipt_delete_guard();
ALTER TABLE ludy_hr.payslip_receipt ENABLE ALWAYS TRIGGER z_payslip_receipt_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.payslip_receipt');
REVOKE ALL ON TABLE ludy_hr.payslip_receipt FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.payslip_receipt TO ludy_tenant;
GRANT UPDATE (
  status,
  viewed_at,
  confirmed_at,
  disputed_at,
  dispute_reason,
  resolved_by,
  resolved_at,
  resolution_note,
  updated_at
) ON TABLE ludy_hr.payslip_receipt TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.payslip_receipt';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.payslip_receipt AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS payslip_receipt_select ON ludy_hr.payslip_receipt';
  EXECUTE
    'CREATE POLICY payslip_receipt_select ON ludy_hr.payslip_receipt AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS payslip_receipt_insert ON ludy_hr.payslip_receipt';
  EXECUTE
    'CREATE POLICY payslip_receipt_insert ON ludy_hr.payslip_receipt AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())) '
    '  AND (published_by IS NULL OR published_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS payslip_receipt_update ON ludy_hr.payslip_receipt';
  EXECUTE
    'CREATE POLICY payslip_receipt_update ON ludy_hr.payslip_receipt AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = payslip_receipt.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS payslip_receipt_delete ON ludy_hr.payslip_receipt';
  EXECUTE
    'CREATE POLICY payslip_receipt_delete ON ludy_hr.payslip_receipt AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- 2. Audited policy/handbook read acknowledgements (linked optionally to a Ludy Notes note_id).
CREATE TABLE IF NOT EXISTS ludy_hr.policy_acknowledgement (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  note_id uuid NULL,
  policy_title text NOT NULL CHECK (
    pg_catalog.length(pg_catalog.btrim(policy_title)) BETWEEN 1 AND 200
  ),
  policy_version text NOT NULL DEFAULT 'v1' CHECK (
    pg_catalog.length(pg_catalog.btrim(policy_version)) BETWEEN 1 AND 64
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'acknowledged')),
  acknowledged_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT policy_acknowledgement_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT policy_acknowledgement_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT policy_acknowledgement_emp_policy_uq UNIQUE (org_id, legal_entity_id, employee_id, policy_title, policy_version)
);

CREATE INDEX IF NOT EXISTS policy_acknowledgement_emp_idx
  ON ludy_hr.policy_acknowledgement (org_id, employee_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS policy_acknowledgement_entity_idx
  ON ludy_hr.policy_acknowledgement (org_id, legal_entity_id, status, created_at DESC);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.policy_acknowledgement;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.policy_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.policy_acknowledgement ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.policy_acknowledgement_write_guard()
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
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_POLICY_ACK_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.note_id IS DISTINCT FROM OLD.note_id
     OR NEW.policy_title IS DISTINCT FROM OLD.policy_title
     OR NEW.policy_version IS DISTINCT FROM OLD.policy_version
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_POLICY_ACK_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  -- No-op metadata touch (e.g., RLS matrix probe updating updated_at = updated_at).
  IF NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.acknowledged_at IS NOT DISTINCT FROM OLD.acknowledged_at THEN
    IF v_is_admin THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_POLICY_ACK_NOOP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'pending' AND NEW.status = 'acknowledged' THEN
    IF NOT ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id) THEN
      RAISE EXCEPTION 'HR_POLICY_ACK_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.acknowledged_at IS NULL THEN
      RAISE EXCEPTION 'HR_POLICY_ACK_TIMESTAMP_REQUIRED' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_POLICY_ACK_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.policy_acknowledgement_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_policy_acknowledgement_write_guard ON ludy_hr.policy_acknowledgement;
CREATE TRIGGER z_policy_acknowledgement_write_guard
  BEFORE UPDATE ON ludy_hr.policy_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.policy_acknowledgement_write_guard();
ALTER TABLE ludy_hr.policy_acknowledgement ENABLE ALWAYS TRIGGER z_policy_acknowledgement_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.policy_acknowledgement_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_POLICY_ACK_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.policy_acknowledgement_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_policy_acknowledgement_delete_guard ON ludy_hr.policy_acknowledgement;
CREATE TRIGGER z_policy_acknowledgement_delete_guard
  BEFORE DELETE ON ludy_hr.policy_acknowledgement
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.policy_acknowledgement_delete_guard();
ALTER TABLE ludy_hr.policy_acknowledgement ENABLE ALWAYS TRIGGER z_policy_acknowledgement_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.policy_acknowledgement');
REVOKE ALL ON TABLE ludy_hr.policy_acknowledgement FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.policy_acknowledgement TO ludy_tenant;
GRANT UPDATE (status, acknowledged_at, updated_at) ON TABLE ludy_hr.policy_acknowledgement TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.policy_acknowledgement';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.policy_acknowledgement AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS policy_acknowledgement_select ON ludy_hr.policy_acknowledgement';
  EXECUTE
    'CREATE POLICY policy_acknowledgement_select ON ludy_hr.policy_acknowledgement AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS policy_acknowledgement_insert ON ludy_hr.policy_acknowledgement';
  EXECUTE
    'CREATE POLICY policy_acknowledgement_insert ON ludy_hr.policy_acknowledgement AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS policy_acknowledgement_update ON ludy_hr.policy_acknowledgement';
  EXECUTE
    'CREATE POLICY policy_acknowledgement_update ON ludy_hr.policy_acknowledgement AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = policy_acknowledgement.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS policy_acknowledgement_delete ON ludy_hr.policy_acknowledgement';
  EXECUTE
    'CREATE POLICY policy_acknowledgement_delete ON ludy_hr.policy_acknowledgement AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;
