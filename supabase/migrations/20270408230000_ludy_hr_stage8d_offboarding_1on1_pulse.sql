-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#5425, Stage 8D): Full SME offboarding checklists (`ludy_hr.offboarding_task`),
-- manager-employee 1:1 OKR check-in notes (`ludy_hr.one_on_one_note`), and anonymous pulse
-- eNPS surveys (`ludy_hr.pulse_survey`, `ludy_hr.pulse_response`) with strict >= 5 privacy threshold.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Offboarding checklist tasks (`ludy_hr.offboarding_task`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.offboarding_task (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 240),
  category text NOT NULL CHECK (category IN ('asset', 'access', 'handover', 'settlement', 'other')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'waived', 'cancelled')),
  linked_asset_id uuid NULL,
  settlement_amount numeric(18, 2) NULL CHECK (settlement_amount IS NULL OR settlement_amount >= 0),
  due_on date NULL,
  note text NULL CHECK (note IS NULL OR pg_catalog.length(pg_catalog.btrim(note)) BETWEEN 1 AND 1000),
  completed_by uuid NULL,
  completed_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT offboarding_task_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT offboarding_task_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT offboarding_task_asset_fk FOREIGN KEY (org_id, linked_asset_id)
    REFERENCES ludy_hr.employee_asset_handover (org_id, id)
);

CREATE INDEX IF NOT EXISTS offboarding_task_emp_status_idx
  ON ludy_hr.offboarding_task (org_id, employee_id, status, created_at ASC);

CREATE INDEX IF NOT EXISTS offboarding_task_emp_fk_idx
  ON ludy_hr.offboarding_task (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS offboarding_task_asset_fk_idx
  ON ludy_hr.offboarding_task (org_id, linked_asset_id)
  WHERE linked_asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS offboarding_task_entity_org_idx
  ON ludy_hr.offboarding_task (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.offboarding_task;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.offboarding_task
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.offboarding_task ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.offboarding_task_write_guard()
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
    RAISE EXCEPTION 'HR_OFFBOARDING_TASK_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_OFFBOARDING_TASK_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_OFFBOARDING_TASK_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at touch (RLS matrix probe).
  IF NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.category IS NOT DISTINCT FROM OLD.category
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.linked_asset_id IS NOT DISTINCT FROM OLD.linked_asset_id
     AND NEW.settlement_amount IS NOT DISTINCT FROM OLD.settlement_amount
     AND NEW.due_on IS NOT DISTINCT FROM OLD.due_on
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.completed_by IS NOT DISTINCT FROM OLD.completed_by
     AND NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at THEN
    RETURN NEW;
  END IF;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF NEW.title IS NOT DISTINCT FROM OLD.title
       AND NEW.category IS NOT DISTINCT FROM OLD.category
       AND NEW.linked_asset_id IS NOT DISTINCT FROM OLD.linked_asset_id
       AND NEW.settlement_amount IS NOT DISTINCT FROM OLD.settlement_amount
       AND NEW.due_on IS NOT DISTINCT FROM OLD.due_on
       AND NEW.completed_by IS NOT DISTINCT FROM OLD.completed_by
       AND NEW.completed_at IS NOT DISTINCT FROM OLD.completed_at
       AND NEW.note IS NULL
       AND NEW.status IN (OLD.status, 'cancelled') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_OFFBOARDING_TASK_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.offboarding_task_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_offboarding_task_write_guard ON ludy_hr.offboarding_task;
CREATE TRIGGER z_offboarding_task_write_guard
  BEFORE UPDATE ON ludy_hr.offboarding_task
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.offboarding_task_write_guard();
ALTER TABLE ludy_hr.offboarding_task ENABLE ALWAYS TRIGGER z_offboarding_task_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.offboarding_task_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_OFFBOARDING_TASK_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.offboarding_task_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_offboarding_task_delete_guard ON ludy_hr.offboarding_task;
CREATE TRIGGER z_offboarding_task_delete_guard
  BEFORE DELETE ON ludy_hr.offboarding_task
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.offboarding_task_delete_guard();
ALTER TABLE ludy_hr.offboarding_task ENABLE ALWAYS TRIGGER z_offboarding_task_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.offboarding_task');
REVOKE ALL ON TABLE ludy_hr.offboarding_task FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.offboarding_task TO ludy_tenant;
GRANT UPDATE (
  title,
  category,
  status,
  linked_asset_id,
  settlement_amount,
  due_on,
  note,
  completed_by,
  completed_at,
  updated_at
) ON TABLE ludy_hr.offboarding_task TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.offboarding_task';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.offboarding_task AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS offboarding_task_select ON ludy_hr.offboarding_task';
  EXECUTE
    'CREATE POLICY offboarding_task_select ON ludy_hr.offboarding_task AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = offboarding_task.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS offboarding_task_insert ON ludy_hr.offboarding_task';
  EXECUTE
    'CREATE POLICY offboarding_task_insert ON ludy_hr.offboarding_task AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = offboarding_task.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS offboarding_task_update ON ludy_hr.offboarding_task';
  EXECUTE
    'CREATE POLICY offboarding_task_update ON ludy_hr.offboarding_task AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = offboarding_task.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = offboarding_task.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS offboarding_task_delete ON ludy_hr.offboarding_task';
  EXECUTE
    'CREATE POLICY offboarding_task_delete ON ludy_hr.offboarding_task AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 2. Manager-employee 1:1 OKR check-in notes (`ludy_hr.one_on_one_note`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.one_on_one_note (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  manager_member_id uuid NOT NULL,
  okr_objective_id uuid NULL,
  quarter text NULL CHECK (quarter IS NULL OR quarter ~ '^[0-9]{4}-Q[1-4]$'),
  note_date date NOT NULL,
  summary text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(summary)) BETWEEN 1 AND 2000),
  action_items text NULL CHECK (action_items IS NULL OR pg_catalog.length(pg_catalog.btrim(action_items)) BETWEEN 1 AND 2000),
  employee_reflection text NULL CHECK (employee_reflection IS NULL OR pg_catalog.length(pg_catalog.btrim(employee_reflection)) BETWEEN 1 AND 2000),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT one_on_one_note_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT one_on_one_note_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT one_on_one_note_objective_fk FOREIGN KEY (org_id, legal_entity_id, okr_objective_id)
    REFERENCES ludy_hr.okr_objective (org_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS one_on_one_note_emp_date_idx
  ON ludy_hr.one_on_one_note (org_id, employee_id, note_date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS one_on_one_note_mgr_date_idx
  ON ludy_hr.one_on_one_note (org_id, manager_member_id, note_date DESC);

CREATE INDEX IF NOT EXISTS one_on_one_note_emp_fk_idx
  ON ludy_hr.one_on_one_note (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS one_on_one_note_objective_fk_idx
  ON ludy_hr.one_on_one_note (org_id, legal_entity_id, okr_objective_id)
  WHERE okr_objective_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS one_on_one_note_entity_org_idx
  ON ludy_hr.one_on_one_note (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.one_on_one_note;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.one_on_one_note
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.one_on_one_note ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.can_access_one_on_one_note(
  p_org_id uuid,
  p_employee_id uuid,
  p_manager_member_id uuid
)
RETURNS boolean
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
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_employee_id IS NULL OR p_manager_member_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IN ('owner', 'admin') THEN
    RETURN true;
  END IF;
  IF v_role IS DISTINCT FROM 'member' THEN
    RETURN false;
  END IF;
  RETURN (
    p_manager_member_id = v_user
    OR ludy_hr.is_self_employee(v_org, p_employee_id)
    OR ludy_hr.is_active_dept_manager_of_employee(v_org, p_employee_id)
  );
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.can_access_one_on_one_note(uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.can_access_one_on_one_note(uuid, uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.can_insert_one_on_one_note(
  p_org_id uuid,
  p_employee_id uuid,
  p_manager_member_id uuid,
  p_created_by uuid
)
RETURNS boolean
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
  v_erased timestamptz;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_employee_id IS NULL OR p_manager_member_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;
  IF p_created_by IS NOT NULL AND p_created_by IS DISTINCT FROM v_user THEN
    RETURN false;
  END IF;
  SELECT e.erased_at INTO v_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id;
  IF NOT FOUND OR v_erased IS NOT NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member tm
     WHERE tm.org_id = v_org
       AND tm.user_id = p_manager_member_id
       AND tm.role IN ('owner', 'admin', 'member')
  ) THEN
    RETURN false;
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IN ('owner', 'admin') THEN
    RETURN true;
  END IF;
  IF v_role IS DISTINCT FROM 'member' THEN
    RETURN false;
  END IF;
  RETURN (
    (p_manager_member_id = v_user AND ludy_hr.is_active_dept_manager_of_employee(v_org, p_employee_id))
    OR ludy_hr.is_active_self_employee(v_org, p_employee_id)
  );
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.can_insert_one_on_one_note(uuid, uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.can_insert_one_on_one_note(uuid, uuid, uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.one_on_one_note_write_guard()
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
  v_emp_erased timestamptz;
  v_is_manager_or_admin boolean := false;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'HR_ONE_ON_ONE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.manager_member_id IS DISTINCT FROM OLD.manager_member_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_ONE_ON_ONE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NOT ludy_hr.can_access_one_on_one_note(OLD.org_id, OLD.employee_id, OLD.manager_member_id) THEN
    RAISE EXCEPTION 'HR_ONE_ON_ONE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at sweeps (RLS matrix probe).
  IF NEW.okr_objective_id IS NOT DISTINCT FROM OLD.okr_objective_id
     AND NEW.quarter IS NOT DISTINCT FROM OLD.quarter
     AND NEW.note_date IS NOT DISTINCT FROM OLD.note_date
     AND NEW.summary IS NOT DISTINCT FROM OLD.summary
     AND NEW.action_items IS NOT DISTINCT FROM OLD.action_items
     AND NEW.employee_reflection IS NOT DISTINCT FROM OLD.employee_reflection THEN
    RETURN NEW;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id AND m.user_id = v_user;

  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL THEN
    IF v_role IN ('owner', 'admin')
       AND NEW.okr_objective_id IS NOT DISTINCT FROM OLD.okr_objective_id
       AND NEW.quarter IS NOT DISTINCT FROM OLD.quarter
       AND NEW.note_date IS NOT DISTINCT FROM OLD.note_date
       AND NEW.summary = '[erased]'
       AND NEW.action_items IS NULL
       AND NEW.employee_reflection IS NULL
       AND (
         OLD.summary <> '[erased]'
         OR OLD.action_items IS NOT NULL
         OR OLD.employee_reflection IS NOT NULL
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_ONE_ON_ONE_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  v_is_manager_or_admin := (
    v_role IN ('owner', 'admin')
    OR OLD.manager_member_id = v_user
    OR ludy_hr.is_active_dept_manager_of_employee(OLD.org_id, OLD.employee_id)
  );

  -- Non-manager employee participant may edit employee_reflection (or their own authored note), never overwrite a manager-authored summary.
  IF NOT v_is_manager_or_admin AND OLD.created_by IS DISTINCT FROM v_user THEN
    IF NEW.okr_objective_id IS DISTINCT FROM OLD.okr_objective_id
       OR NEW.quarter IS DISTINCT FROM OLD.quarter
       OR NEW.note_date IS DISTINCT FROM OLD.note_date
       OR NEW.summary IS DISTINCT FROM OLD.summary
       OR NEW.action_items IS DISTINCT FROM OLD.action_items THEN
      RAISE EXCEPTION 'HR_ONE_ON_ONE_EMPLOYEE_REFLECTION_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.one_on_one_note_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_one_on_one_note_write_guard ON ludy_hr.one_on_one_note;
CREATE TRIGGER z_one_on_one_note_write_guard
  BEFORE UPDATE ON ludy_hr.one_on_one_note
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.one_on_one_note_write_guard();
ALTER TABLE ludy_hr.one_on_one_note ENABLE ALWAYS TRIGGER z_one_on_one_note_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.one_on_one_note_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_ONE_ON_ONE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.one_on_one_note_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_one_on_one_note_delete_guard ON ludy_hr.one_on_one_note;
CREATE TRIGGER z_one_on_one_note_delete_guard
  BEFORE DELETE ON ludy_hr.one_on_one_note
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.one_on_one_note_delete_guard();
ALTER TABLE ludy_hr.one_on_one_note ENABLE ALWAYS TRIGGER z_one_on_one_note_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.one_on_one_note');
REVOKE ALL ON TABLE ludy_hr.one_on_one_note FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.one_on_one_note TO ludy_tenant;
GRANT UPDATE (
  okr_objective_id,
  quarter,
  note_date,
  summary,
  action_items,
  employee_reflection,
  updated_at
) ON TABLE ludy_hr.one_on_one_note TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.one_on_one_note';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.one_on_one_note AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS one_on_one_note_select ON ludy_hr.one_on_one_note';
  EXECUTE
    'CREATE POLICY one_on_one_note_select ON ludy_hr.one_on_one_note AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING (ludy_hr.can_access_one_on_one_note(org_id, employee_id, manager_member_id))';

  EXECUTE 'DROP POLICY IF EXISTS one_on_one_note_insert ON ludy_hr.one_on_one_note';
  EXECUTE
    'CREATE POLICY one_on_one_note_insert ON ludy_hr.one_on_one_note AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK (ludy_hr.can_insert_one_on_one_note(org_id, employee_id, manager_member_id, created_by))';

  EXECUTE 'DROP POLICY IF EXISTS one_on_one_note_update ON ludy_hr.one_on_one_note';
  EXECUTE
    'CREATE POLICY one_on_one_note_update ON ludy_hr.one_on_one_note AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING (ludy_hr.can_access_one_on_one_note(org_id, employee_id, manager_member_id)) '
    'WITH CHECK (ludy_hr.can_access_one_on_one_note(org_id, employee_id, manager_member_id))';

  EXECUTE 'DROP POLICY IF EXISTS one_on_one_note_delete ON ludy_hr.one_on_one_note';
  EXECUTE
    'CREATE POLICY one_on_one_note_delete ON ludy_hr.one_on_one_note AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- Caller-scoped employee directory helper for 1:1 note participants (owner/admin, active L1 dept manager, or self).
CREATE OR REPLACE FUNCTION ludy_hr.one_on_one_visible_employees(p_org_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  department_id uuid,
  department_name text,
  manager_user_id uuid,
  display_name text,
  job_title text,
  status text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'one_on_one_visible_employees: invalid organization context' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'one_on_one_visible_employees: user context required' USING ERRCODE = '42501';
  END IF;
  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'one_on_one_visible_employees: forbidden role' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    e.id,
    e.legal_entity_id,
    e.department_id,
    d.name AS department_name,
    CASE WHEN d.archived_at IS NULL THEN d.manager_user_id ELSE NULL END AS manager_user_id,
    e.display_name,
    e.job_title,
    e.status
  FROM ludy_hr.payroll_employee e
  LEFT JOIN ludy_hr.department d
    ON d.org_id = e.org_id AND d.id = e.department_id
  WHERE e.org_id = v_org
    AND e.erased_at IS NULL
    AND ('*' = ANY (v_le_scope) OR e.legal_entity_id::text = ANY (v_le_scope)) IS TRUE
    AND (
      v_role IN ('owner', 'admin')
      OR e.user_id = v_user
      OR (d.id IS NOT NULL AND d.archived_at IS NULL AND d.manager_user_id = v_user)
      OR EXISTS (
        SELECT 1 FROM ludy_hr.one_on_one_note n
         WHERE n.org_id = v_org
           AND n.employee_id = e.id
           AND n.manager_member_id = v_user
      )
    )
  ORDER BY e.display_name ASC, e.id ASC
  LIMIT 500;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.one_on_one_visible_employees(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.one_on_one_visible_employees(uuid) TO ludy_tenant;

-- ============================================================================
-- 3. Anonymous Pulse eNPS surveys (`ludy_hr.pulse_survey`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.pulse_survey (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 240),
  quarter text NULL CHECK (quarter IS NULL OR quarter ~ '^[0-9]{4}-Q[1-4]$'),
  question_prompt text NULL CHECK (question_prompt IS NULL OR pg_catalog.length(pg_catalog.btrim(question_prompt)) BETWEEN 1 AND 500),
  department_id uuid NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('draft', 'open', 'closed')),
  opens_on date NULL,
  closes_on date NOT NULL,
  closed_at timestamptz NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT pulse_survey_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT pulse_survey_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT pulse_survey_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT pulse_survey_dates_ck CHECK (opens_on IS NULL OR closes_on >= opens_on)
);

CREATE INDEX IF NOT EXISTS pulse_survey_org_status_idx
  ON ludy_hr.pulse_survey (org_id, legal_entity_id, status, closes_on DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS pulse_survey_dept_fk_idx
  ON ludy_hr.pulse_survey (org_id, legal_entity_id, department_id)
  WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS pulse_survey_entity_org_idx
  ON ludy_hr.pulse_survey (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.pulse_survey;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.pulse_survey
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.pulse_survey ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.pulse_survey_write_guard()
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
    RAISE EXCEPTION 'HR_PULSE_SURVEY_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PULSE_SURVEY_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'HR_PULSE_SURVEY_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pulse_survey_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pulse_survey_write_guard ON ludy_hr.pulse_survey;
CREATE TRIGGER z_pulse_survey_write_guard
  BEFORE UPDATE ON ludy_hr.pulse_survey
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pulse_survey_write_guard();
ALTER TABLE ludy_hr.pulse_survey ENABLE ALWAYS TRIGGER z_pulse_survey_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.pulse_survey_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PULSE_SURVEY_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pulse_survey_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pulse_survey_delete_guard ON ludy_hr.pulse_survey;
CREATE TRIGGER z_pulse_survey_delete_guard
  BEFORE DELETE ON ludy_hr.pulse_survey
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pulse_survey_delete_guard();
ALTER TABLE ludy_hr.pulse_survey ENABLE ALWAYS TRIGGER z_pulse_survey_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.pulse_survey');
REVOKE ALL ON TABLE ludy_hr.pulse_survey FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.pulse_survey TO ludy_tenant;
GRANT UPDATE (
  title,
  quarter,
  question_prompt,
  department_id,
  status,
  opens_on,
  closes_on,
  closed_at,
  updated_at
) ON TABLE ludy_hr.pulse_survey TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.pulse_survey';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.pulse_survey AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_survey_select ON ludy_hr.pulse_survey';
  EXECUTE
    'CREATE POLICY pulse_survey_select ON ludy_hr.pulse_survey AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_survey.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_survey_insert ON ludy_hr.pulse_survey';
  EXECUTE
    'CREATE POLICY pulse_survey_insert ON ludy_hr.pulse_survey AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_survey.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_survey_update ON ludy_hr.pulse_survey';
  EXECUTE
    'CREATE POLICY pulse_survey_update ON ludy_hr.pulse_survey AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_survey.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_survey.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_survey_delete ON ludy_hr.pulse_survey';
  EXECUTE
    'CREATE POLICY pulse_survey_delete ON ludy_hr.pulse_survey AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 4. Anonymous Pulse eNPS responses (`ludy_hr.pulse_response`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.pulse_response (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  survey_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  score smallint NOT NULL CHECK (score BETWEEN 0 AND 10),
  comment text NULL CHECK (comment IS NULL OR pg_catalog.length(pg_catalog.btrim(comment)) BETWEEN 1 AND 1000),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT pulse_response_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT pulse_response_survey_fk FOREIGN KEY (org_id, legal_entity_id, survey_id)
    REFERENCES ludy_hr.pulse_survey (org_id, legal_entity_id, id),
  CONSTRAINT pulse_response_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id),
  CONSTRAINT pulse_response_one_per_employee_uq UNIQUE (org_id, survey_id, employee_id)
);

CREATE INDEX IF NOT EXISTS pulse_response_survey_idx
  ON ludy_hr.pulse_response (org_id, survey_id);

CREATE INDEX IF NOT EXISTS pulse_response_employee_idx
  ON ludy_hr.pulse_response (org_id, employee_id);

CREATE INDEX IF NOT EXISTS pulse_response_survey_fk_idx
  ON ludy_hr.pulse_response (org_id, legal_entity_id, survey_id);

CREATE INDEX IF NOT EXISTS pulse_response_employee_fk_idx
  ON ludy_hr.pulse_response (org_id, legal_entity_id, employee_id);

CREATE INDEX IF NOT EXISTS pulse_response_entity_org_idx
  ON ludy_hr.pulse_response (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.pulse_response;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.pulse_response
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.pulse_response ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.can_insert_pulse_response(
  p_org_id uuid,
  p_survey_id uuid,
  p_employee_id uuid
)
RETURNS boolean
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
  v_emp_le uuid;
  v_emp_dept uuid;
  v_emp_erased timestamptz;
  v_survey_le uuid;
  v_survey_dept uuid;
  v_survey_status text;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_survey_id IS NULL OR p_employee_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;

  SELECT e.legal_entity_id, e.department_id, e.erased_at
    INTO v_emp_le, v_emp_dept, v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id;
  IF NOT FOUND OR v_emp_erased IS NOT NULL THEN
    RETURN false;
  END IF;

  SELECT s.legal_entity_id, s.department_id, s.status
    INTO v_survey_le, v_survey_dept, v_survey_status
    FROM ludy_hr.pulse_survey s
   WHERE s.org_id = v_org AND s.id = p_survey_id;
  IF NOT FOUND OR v_survey_le IS DISTINCT FROM v_emp_le OR v_survey_status IS DISTINCT FROM 'open' THEN
    RETURN false;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IN ('owner', 'admin') THEN
    RETURN (v_survey_dept IS NULL OR v_emp_dept = v_survey_dept);
  END IF;
  IF v_role IS DISTINCT FROM 'member' THEN
    RETURN false;
  END IF;
  RETURN (
    ludy_hr.is_active_self_employee(v_org, p_employee_id)
    AND (v_survey_dept IS NULL OR v_emp_dept = v_survey_dept)
  );
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.can_insert_pulse_response(uuid, uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.can_insert_pulse_response(uuid, uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.pulse_response_write_guard()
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
    RAISE EXCEPTION 'HR_PULSE_RESPONSE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  -- Score, respondent, and survey are permanently immutable once submitted.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.survey_id IS DISTINCT FROM OLD.survey_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.score IS DISTINCT FROM OLD.score
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_PULSE_RESPONSE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_PULSE_RESPONSE_UPDATE_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updated_at touch (RLS matrix probe).
  IF NEW.comment IS NOT DISTINCT FROM OLD.comment THEN
    RETURN NEW;
  END IF;

  -- Allow PDPL erasure scrub (`comment = NULL`) ONLY after employee.erased_at is stamped.
  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  IF v_emp_erased IS NOT NULL AND NEW.comment IS NULL AND OLD.comment IS NOT NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_PULSE_RESPONSE_COMMENT_IMMUTABLE' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pulse_response_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pulse_response_write_guard ON ludy_hr.pulse_response;
CREATE TRIGGER z_pulse_response_write_guard
  BEFORE UPDATE ON ludy_hr.pulse_response
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pulse_response_write_guard();
ALTER TABLE ludy_hr.pulse_response ENABLE ALWAYS TRIGGER z_pulse_response_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.pulse_response_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_PULSE_RESPONSE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pulse_response_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_pulse_response_delete_guard ON ludy_hr.pulse_response;
CREATE TRIGGER z_pulse_response_delete_guard
  BEFORE DELETE ON ludy_hr.pulse_response
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.pulse_response_delete_guard();
ALTER TABLE ludy_hr.pulse_response ENABLE ALWAYS TRIGGER z_pulse_response_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.pulse_response');
REVOKE ALL ON TABLE ludy_hr.pulse_response FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_hr.pulse_response TO ludy_tenant;
GRANT UPDATE (
  comment,
  updated_at
) ON TABLE ludy_hr.pulse_response TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.pulse_response';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.pulse_response AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_response_select ON ludy_hr.pulse_response';
  EXECUTE
    'CREATE POLICY pulse_response_select ON ludy_hr.pulse_response AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_response.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_response.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') AND ludy_hr.is_self_employee(org_id, employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_response_insert ON ludy_hr.pulse_response';
  EXECUTE
    'CREATE POLICY pulse_response_insert ON ludy_hr.pulse_response AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK (ludy_hr.can_insert_pulse_response(org_id, survey_id, employee_id))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_response_update ON ludy_hr.pulse_response';
  EXECUTE
    'CREATE POLICY pulse_response_update ON ludy_hr.pulse_response AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_response.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = pulse_response.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS pulse_response_delete ON ludy_hr.pulse_response';
  EXECUTE
    'CREATE POLICY pulse_response_delete ON ludy_hr.pulse_response AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 5. Privacy-enforcing SQL aggregate & self-service Pulse helpers (>= 5 gate)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.pulse_survey_aggregate(
  p_org_id uuid,
  p_survey_id uuid
)
RETURNS TABLE (
  survey_id uuid,
  response_count integer,
  min_threshold integer,
  privacy_locked boolean,
  promoters_count integer,
  passives_count integer,
  detractors_count integer,
  enps_score numeric(6, 2),
  average_score numeric(4, 2),
  anonymized_comments text[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_survey_le uuid;
  v_survey_dept uuid;
  v_survey_status text;
  v_count integer := 0;
  v_promoters integer := 0;
  v_passives integer := 0;
  v_detractors integer := 0;
  v_avg numeric(4, 2) := NULL;
  v_enps numeric(6, 2) := NULL;
  v_comments text[] := '{}'::text[];
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_survey_id IS NULL THEN
    RAISE EXCEPTION 'pulse_survey_aggregate: invalid organization or survey context' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'pulse_survey_aggregate: user context required' USING ERRCODE = '42501';
  END IF;

  SELECT s.legal_entity_id, s.department_id, s.status
    INTO v_survey_le, v_survey_dept, v_survey_status
    FROM ludy_hr.pulse_survey s
   WHERE s.org_id = v_org AND s.id = p_survey_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF ('*' = ANY (v_le_scope) OR v_survey_le::text = ANY (v_le_scope)) IS NOT TRUE THEN
    RAISE EXCEPTION 'pulse_survey_aggregate: legal entity out of scope' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'pulse_survey_aggregate: forbidden role' USING ERRCODE = '42501';
  END IF;

  IF v_role = 'member' THEN
    -- Linked employees may view anonymized aggregate results on open/closed surveys targeting their entity/department once >= 5 responses exist.
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_hr.payroll_employee e
       WHERE e.org_id = v_org
         AND e.legal_entity_id = v_survey_le
         AND e.user_id = v_user
         AND e.status = 'active'
         AND e.erased_at IS NULL
         AND (v_survey_dept IS NULL OR e.department_id = v_survey_dept)
    ) OR v_survey_status = 'draft' THEN
      RAISE EXCEPTION 'pulse_survey_aggregate: forbidden survey scope' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.count(*) FILTER (WHERE r.score >= 9)::integer,
    pg_catalog.count(*) FILTER (WHERE r.score BETWEEN 7 AND 8)::integer,
    pg_catalog.count(*) FILTER (WHERE r.score <= 6)::integer,
    pg_catalog.round(pg_catalog.avg(r.score)::numeric, 2)::numeric(4, 2)
  INTO v_count, v_promoters, v_passives, v_detractors, v_avg
  FROM ludy_hr.pulse_response r
  WHERE r.org_id = v_org
    AND r.survey_id = p_survey_id;

  -- Strict >= 5 anonymity safeguard (AI Law 134/2025/QH15 & PDPL 91/2025/QH15):
  -- suppress every score breakdown and every comment when fewer than 5 responses exist.
  IF v_count < 5 THEN
    survey_id := p_survey_id;
    response_count := v_count;
    min_threshold := 5;
    privacy_locked := true;
    promoters_count := NULL;
    passives_count := NULL;
    detractors_count := NULL;
    enps_score := NULL;
    average_score := NULL;
    anonymized_comments := '{}'::text[];
    RETURN NEXT;
    RETURN;
  END IF;

  v_enps := pg_catalog.round((((v_promoters - v_detractors)::numeric / v_count::numeric) * 100.0), 2)::numeric(6, 2);

  -- Deterministic hash order (`md5(id || survey_id)`) prevents submission-order or employee-order de-anonymization.
  SELECT COALESCE(
    pg_catalog.array_agg(c.comment ORDER BY c.sort_hash, c.row_id),
    '{}'::text[]
  )
  INTO v_comments
  FROM (
    SELECT
      r.id AS row_id,
      r.comment,
      pg_catalog.md5(r.id::text || ':' || p_survey_id::text) AS sort_hash
    FROM ludy_hr.pulse_response r
    WHERE r.org_id = v_org
      AND r.survey_id = p_survey_id
      AND r.comment IS NOT NULL
      AND pg_catalog.btrim(r.comment) <> ''
    ORDER BY pg_catalog.md5(r.id::text || ':' || p_survey_id::text), r.id
    LIMIT 100
  ) c;

  survey_id := p_survey_id;
  response_count := v_count;
  min_threshold := 5;
  privacy_locked := false;
  promoters_count := v_promoters;
  passives_count := v_passives;
  detractors_count := v_detractors;
  enps_score := v_enps;
  average_score := v_avg;
  anonymized_comments := v_comments;
  RETURN NEXT;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.pulse_survey_aggregate(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.pulse_survey_aggregate(uuid, uuid) TO ludy_tenant;

-- Self-service survey list for linked active employees (exposes zero individual scores or comments).
CREATE OR REPLACE FUNCTION ludy_hr.self_pulse_surveys(p_org_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  title text,
  quarter text,
  question_prompt text,
  department_id uuid,
  department_name text,
  status text,
  opens_on date,
  closes_on date,
  closed_at timestamptz,
  has_submitted boolean,
  submitted_at timestamptz,
  response_count integer,
  privacy_locked boolean
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_emp_id uuid;
  v_emp_le uuid;
  v_emp_dept uuid;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org THEN
    RAISE EXCEPTION 'self_pulse_surveys: invalid organization context' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'self_pulse_surveys: user context required' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'self_pulse_surveys: forbidden role' USING ERRCODE = '42501';
  END IF;

  SELECT e.id, e.legal_entity_id, e.department_id
    INTO v_emp_id, v_emp_le, v_emp_dept
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org
     AND e.user_id = v_user
     AND e.status = 'active'
     AND e.erased_at IS NULL
     AND ('*' = ANY (v_le_scope) OR e.legal_entity_id::text = ANY (v_le_scope)) IS TRUE
   ORDER BY e.created_at ASC, e.id ASC
   LIMIT 1;

  IF v_emp_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT
    s.id,
    s.legal_entity_id,
    s.title,
    s.quarter,
    s.question_prompt,
    s.department_id,
    d.name AS department_name,
    s.status,
    s.opens_on,
    s.closes_on,
    s.closed_at,
    (mine.id IS NOT NULL) AS has_submitted,
    mine.created_at AS submitted_at,
    COALESCE(cnt.n, 0)::integer AS response_count,
    (COALESCE(cnt.n, 0) < 5) AS privacy_locked
  FROM ludy_hr.pulse_survey s
  LEFT JOIN ludy_hr.department d
    ON d.org_id = s.org_id AND d.id = s.department_id
  LEFT JOIN ludy_hr.pulse_response mine
    ON mine.org_id = s.org_id AND mine.survey_id = s.id AND mine.employee_id = v_emp_id
  LEFT JOIN LATERAL (
    SELECT pg_catalog.count(*)::integer AS n
      FROM ludy_hr.pulse_response r
     WHERE r.org_id = s.org_id AND r.survey_id = s.id
  ) cnt ON true
  WHERE s.org_id = v_org
    AND s.legal_entity_id = v_emp_le
    AND s.status IN ('open', 'closed')
    AND (s.department_id IS NULL OR s.department_id = v_emp_dept)
  ORDER BY
    CASE s.status WHEN 'open' THEN 0 ELSE 1 END ASC,
    s.closes_on DESC,
    s.created_at DESC
  LIMIT 100;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.self_pulse_surveys(uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.self_pulse_surveys(uuid) TO ludy_tenant;
