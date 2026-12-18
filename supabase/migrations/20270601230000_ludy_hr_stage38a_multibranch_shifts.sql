-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR Stage 38A S38A-1 (#9861, docs/plan/payroll.md section 36):
-- Multi-branch work locations, shift staffing headcount targets, branch-scoped shift/attendance columns,
-- branch-manager RLS helper `ludy_hr.is_active_location_manager(uuid, uuid)`, and restated `ludy_kernel.org_purge`.
-- Zero-setup default preserved: all new work_location_id / home_location_id columns are nullable.
-- Branch managers NEVER gain access to payroll_employment, payroll_line, or any salary/wage table.
-- Idempotent; applied files stay untouched.

-- ============================================================================
-- 1. ludy_hr.work_location
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.work_location (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  code text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(code)) BETWEEN 1 AND 32),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  address text CHECK (address IS NULL OR pg_catalog.length(address) <= 300),
  manager_user_id uuid,
  archived_at timestamptz,
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT work_location_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT work_location_entity_code_uq UNIQUE (org_id, legal_entity_id, code),
  CONSTRAINT work_location_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT work_location_manager_fk FOREIGN KEY (org_id, manager_user_id)
    REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (manager_user_id)
);

CREATE INDEX IF NOT EXISTS work_location_entity_org_idx
  ON ludy_hr.work_location (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS work_location_org_manager_idx
  ON ludy_hr.work_location (org_id, manager_user_id);

CREATE INDEX IF NOT EXISTS work_location_org_entity_active_idx
  ON ludy_hr.work_location (org_id, legal_entity_id)
  WHERE archived_at IS NULL;

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.work_location;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.work_location
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.work_location ENABLE ALWAYS TRIGGER b_legal_entity;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.work_location');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.work_location');
REVOKE ALL ON TABLE ludy_hr.work_location FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.work_location FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.work_location TO ludy_tenant;
GRANT UPDATE (code, name, address, manager_user_id, archived_at, updated_at)
  ON TABLE ludy_hr.work_location TO ludy_tenant;

-- ============================================================================
-- 2. ludy_hr.is_active_location_manager(uuid, uuid)
--    Sealed-context branch-manager RLS helper (mirrors is_active_dept_manager).
--    Never accepts an arbitrary user_id; strictly inspects ctx_org_id, ctx_actor_type,
--    ctx_user_id, ctx_le_scope, tenant_member role (excluding viewer), and active work_location.
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.is_active_location_manager(p_org_id uuid, p_work_location_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT
    p_org_id IS NOT NULL
    AND p_work_location_id IS NOT NULL
    AND ludy_kernel.ctx_org_id() = p_org_id
    AND ludy_kernel.ctx_actor_type() = 'user'
    AND ludy_kernel.ctx_user_id() IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = p_org_id
         AND m.user_id = ludy_kernel.ctx_user_id()
         AND m.role IN ('owner', 'admin', 'member')
    )
    AND EXISTS (
      SELECT 1
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = p_org_id
         AND wl.id = p_work_location_id
         AND wl.archived_at IS NULL
         AND wl.manager_user_id = ludy_kernel.ctx_user_id()
         AND (
           '*' = ANY (COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]))
           OR wl.legal_entity_id::text = ANY (COALESCE(ludy_kernel.ctx_le_scope(), ARRAY[]::text[]))
         )
    );
$$;

REVOKE ALL ON FUNCTION ludy_hr.is_active_location_manager(uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.is_active_location_manager(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.is_active_location_manager(uuid, uuid) TO ludy_tenant;

-- RLS policies for ludy_hr.work_location
DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.work_location AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.work_location AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.work_location AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS work_location_select ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY work_location_select ON ludy_hr.work_location AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = work_location.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_active_location_manager(work_location.org_id, work_location.id)'
    '  OR (work_location.archived_at IS NULL AND ludy_hr.has_managed_department(work_location.org_id, work_location.legal_entity_id))'
    '  OR (work_location.archived_at IS NULL AND ludy_hr.is_active_linked_employee(work_location.org_id, work_location.legal_entity_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS work_location_insert ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY work_location_insert ON ludy_hr.work_location AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = work_location.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS work_location_update ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY work_location_update ON ludy_hr.work_location AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = work_location.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = work_location.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS work_location_delete ON ludy_hr.work_location';
  EXECUTE
    'CREATE POLICY work_location_delete ON ludy_hr.work_location AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 3. ludy_hr.shift_staffing_target
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.shift_staffing_target (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  work_location_id uuid,
  department_id uuid,
  shift_template_id uuid NOT NULL,
  day_of_week smallint CHECK (day_of_week IS NULL OR (day_of_week >= 0 AND day_of_week <= 6)),
  min_headcount integer NOT NULL CHECK (min_headcount >= 0 AND min_headcount <= 500),
  target_headcount integer NOT NULL CHECK (target_headcount >= min_headcount AND target_headcount <= 500),
  archived_at timestamptz,
  created_by uuid DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT shift_staffing_target_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT shift_staffing_target_location_fk FOREIGN KEY (org_id, legal_entity_id, work_location_id)
    REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id),
  CONSTRAINT shift_staffing_target_department_fk FOREIGN KEY (org_id, department_id)
    REFERENCES ludy_hr.department (org_id, id) ON DELETE SET NULL (department_id),
  CONSTRAINT shift_staffing_target_template_fk FOREIGN KEY (org_id, legal_entity_id, shift_template_id)
    REFERENCES ludy_hr.shift_template (org_id, legal_entity_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS shift_staffing_target_active_uq
  ON ludy_hr.shift_staffing_target (org_id, legal_entity_id, work_location_id, department_id, shift_template_id, day_of_week)
  NULLS NOT DISTINCT
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS shift_staffing_target_entity_org_idx
  ON ludy_hr.shift_staffing_target (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS shift_staffing_target_org_location_idx
  ON ludy_hr.shift_staffing_target (org_id, legal_entity_id, work_location_id);

CREATE INDEX IF NOT EXISTS shift_staffing_target_org_department_idx
  ON ludy_hr.shift_staffing_target (org_id, department_id);

CREATE INDEX IF NOT EXISTS shift_staffing_target_org_template_idx
  ON ludy_hr.shift_staffing_target (org_id, legal_entity_id, shift_template_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.shift_staffing_target;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.shift_staffing_target
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.shift_staffing_target ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.shift_staffing_target_write_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_loc_entity uuid;
  v_loc_archived timestamptz;
  v_dept_entity uuid;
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
      RAISE EXCEPTION 'immutable staffing target fields cannot be changed' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id) THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'staffing target work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.department_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.department_id IS DISTINCT FROM OLD.department_id) THEN
    SELECT d.legal_entity_id INTO v_dept_entity
      FROM ludy_hr.department d
     WHERE d.org_id = NEW.org_id AND d.id = NEW.department_id;
    IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'staffing target department must belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_staffing_target_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_shift_staffing_target_write_guard ON ludy_hr.shift_staffing_target;
CREATE TRIGGER z_shift_staffing_target_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.shift_staffing_target
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.shift_staffing_target_write_guard();
ALTER TABLE ludy_hr.shift_staffing_target ENABLE ALWAYS TRIGGER z_shift_staffing_target_write_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.shift_staffing_target');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.shift_staffing_target');
REVOKE ALL ON TABLE ludy_hr.shift_staffing_target FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.shift_staffing_target FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.shift_staffing_target TO ludy_tenant;
GRANT UPDATE (work_location_id, department_id, shift_template_id, day_of_week, min_headcount, target_headcount, archived_at, updated_at)
  ON TABLE ludy_hr.shift_staffing_target TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS shift_staffing_target_select ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY shift_staffing_target_select ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_staffing_target.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_staffing_target.org_id, shift_staffing_target.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_staffing_target_insert ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY shift_staffing_target_insert ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_staffing_target.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_staffing_target.org_id, shift_staffing_target.work_location_id))'
    ') AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS shift_staffing_target_update ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY shift_staffing_target_update ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_staffing_target.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_staffing_target.org_id, shift_staffing_target.work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_staffing_target.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_staffing_target.org_id, shift_staffing_target.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_staffing_target_delete ON ludy_hr.shift_staffing_target';
  EXECUTE
    'CREATE POLICY shift_staffing_target_delete ON ludy_hr.shift_staffing_target AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';
END $$;

-- ============================================================================
-- 4. Nullable multi-branch columns & FKs on existing HR tables
-- ============================================================================
ALTER TABLE ludy_hr.shift_assignment
  ADD COLUMN IF NOT EXISTS work_location_id uuid;

ALTER TABLE ludy_hr.shift_open_slot
  ADD COLUMN IF NOT EXISTS work_location_id uuid,
  ADD COLUMN IF NOT EXISTS cross_branch_allowed boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_hr.workplace_geofence
  ADD COLUMN IF NOT EXISTS work_location_id uuid;

ALTER TABLE ludy_hr.attendance_log
  ADD COLUMN IF NOT EXISTS work_location_id uuid;

ALTER TABLE ludy_hr.payroll_employee
  ADD COLUMN IF NOT EXISTS home_location_id uuid,
  ADD COLUMN IF NOT EXISTS allow_cross_branch_shifts boolean NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'shift_assignment_work_location_fk'
       AND conrelid = 'ludy_hr.shift_assignment'::regclass
  ) THEN
    ALTER TABLE ludy_hr.shift_assignment
      ADD CONSTRAINT shift_assignment_work_location_fk
      FOREIGN KEY (org_id, legal_entity_id, work_location_id)
      REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'shift_open_slot_work_location_fk'
       AND conrelid = 'ludy_hr.shift_open_slot'::regclass
  ) THEN
    ALTER TABLE ludy_hr.shift_open_slot
      ADD CONSTRAINT shift_open_slot_work_location_fk
      FOREIGN KEY (org_id, legal_entity_id, work_location_id)
      REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'workplace_geofence_work_location_fk'
       AND conrelid = 'ludy_hr.workplace_geofence'::regclass
  ) THEN
    ALTER TABLE ludy_hr.workplace_geofence
      ADD CONSTRAINT workplace_geofence_work_location_fk
      FOREIGN KEY (org_id, legal_entity_id, work_location_id)
      REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'attendance_log_work_location_fk'
       AND conrelid = 'ludy_hr.attendance_log'::regclass
  ) THEN
    ALTER TABLE ludy_hr.attendance_log
      ADD CONSTRAINT attendance_log_work_location_fk
      FOREIGN KEY (org_id, legal_entity_id, work_location_id)
      REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (work_location_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conname = 'payroll_employee_home_location_fk'
       AND conrelid = 'ludy_hr.payroll_employee'::regclass
  ) THEN
    ALTER TABLE ludy_hr.payroll_employee
      ADD CONSTRAINT payroll_employee_home_location_fk
      FOREIGN KEY (org_id, legal_entity_id, home_location_id)
      REFERENCES ludy_hr.work_location (org_id, legal_entity_id, id) ON DELETE SET NULL (home_location_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS shift_assignment_org_location_date_idx
  ON ludy_hr.shift_assignment (org_id, legal_entity_id, work_location_id, work_date);

CREATE INDEX IF NOT EXISTS shift_open_slot_org_location_date_idx
  ON ludy_hr.shift_open_slot (org_id, legal_entity_id, work_location_id, work_date);

CREATE INDEX IF NOT EXISTS workplace_geofence_org_location_idx
  ON ludy_hr.workplace_geofence (org_id, legal_entity_id, work_location_id);

CREATE INDEX IF NOT EXISTS attendance_log_org_location_date_idx
  ON ludy_hr.attendance_log (org_id, legal_entity_id, work_location_id, work_date);

CREATE INDEX IF NOT EXISTS payroll_employee_org_home_location_idx
  ON ludy_hr.payroll_employee (org_id, legal_entity_id, home_location_id);

GRANT UPDATE (work_location_id) ON TABLE ludy_hr.shift_assignment TO ludy_tenant;
GRANT UPDATE (work_location_id, cross_branch_allowed) ON TABLE ludy_hr.shift_open_slot TO ludy_tenant;
GRANT UPDATE (work_location_id) ON TABLE ludy_hr.workplace_geofence TO ludy_tenant;
GRANT UPDATE (work_location_id) ON TABLE ludy_hr.attendance_log TO ludy_tenant;
GRANT UPDATE (home_location_id, allow_cross_branch_shifts) ON TABLE ludy_hr.payroll_employee TO ludy_tenant;

-- ============================================================================
-- 5. Update triggers, helper definers, and branch-manager RLS policies
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.shift_assignment_insert_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_emp_status text;
  v_emp_erased timestamptz;
  v_emp_home_loc uuid;
  v_emp_cross_branch boolean := true;
  v_tpl_archived timestamptz;
  v_dept_entity uuid;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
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

  SELECT e.status, e.erased_at, e.home_location_id, e.allow_cross_branch_shifts
    INTO v_emp_status, v_emp_erased, v_emp_home_loc, v_emp_cross_branch
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = NEW.org_id AND e.legal_entity_id = NEW.legal_entity_id AND e.id = NEW.employee_id;
  IF NOT FOUND OR v_emp_erased IS NOT NULL OR v_emp_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'cannot assign shift to erased or ended employee' USING ERRCODE = '23514';
  END IF;

  SELECT t.archived_at INTO v_tpl_archived
    FROM ludy_hr.shift_template t
   WHERE t.org_id = NEW.org_id AND t.legal_entity_id = NEW.legal_entity_id AND t.id = NEW.shift_template_id;
  IF NOT FOUND OR v_tpl_archived IS NOT NULL THEN
    RAISE EXCEPTION 'cannot assign archived shift template' USING ERRCODE = '23514';
  END IF;

  IF NEW.department_id IS NOT NULL THEN
    SELECT d.legal_entity_id INTO v_dept_entity
      FROM ludy_hr.department d
     WHERE d.org_id = NEW.org_id AND d.id = NEW.department_id;
    IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'shift assignment department must belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'shift assignment work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;

    IF v_emp_home_loc IS NOT NULL
       AND NOT v_emp_cross_branch
       AND NEW.work_location_id IS DISTINCT FROM v_emp_home_loc
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
          WHERE m.org_id = NEW.org_id
            AND m.user_id = ludy_kernel.ctx_user_id()
            AND m.role IN ('owner', 'admin')
       ) THEN
      RAISE EXCEPTION 'HR_SHIFT_CROSS_BRANCH_DISALLOWED' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_assignment_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_assignment_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_owner boolean := false;
  v_old_erased timestamptz;
  v_new_status text;
  v_new_erased timestamptz;
  v_tpl_archived timestamptz;
  v_dept_entity uuid;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
  v_target_home_loc uuid;
  v_target_cross_branch boolean := true;
BEGIN
  -- Allow PostgreSQL FK ON DELETE SET NULL(department_id) when a department row is deleted.
  IF OLD.department_id IS NOT NULL
     AND NEW.department_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
     AND NEW.shift_template_id = OLD.shift_template_id
     AND NEW.work_date = OLD.work_date
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.publish_status = OLD.publish_status
     AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.department d WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id) THEN
    RETURN NEW;
  END IF;

  -- Allow PostgreSQL FK ON DELETE SET NULL(work_location_id) when a work_location row is deleted.
  IF OLD.work_location_id IS NOT NULL
     AND NEW.work_location_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.shift_template_id = OLD.shift_template_id
     AND NEW.work_date = OLD.work_date
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.publish_status = OLD.publish_status
     AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = OLD.org_id AND wl.id = OLD.work_location_id) THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'user actor required to update shift_assignment' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
     WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role = 'owner'
  ) INTO v_is_owner;

  SELECT e.erased_at INTO v_old_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;

  IF v_old_erased IS NOT NULL THEN
    IF v_is_owner
       AND NEW.note IS NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
       AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
       AND NEW.shift_template_id = OLD.shift_template_id
       AND NEW.work_date = OLD.work_date
       AND NEW.publish_status = OLD.publish_status
       AND NEW.published_at IS NOT DISTINCT FROM OLD.published_at
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'shift assignment of erased employee cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    SELECT e.status, e.erased_at INTO v_new_status, v_new_erased
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id AND e.legal_entity_id = NEW.legal_entity_id AND e.id = NEW.employee_id;
    IF NOT FOUND OR v_new_erased IS NOT NULL OR v_new_status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'cannot transfer shift assignment to erased or ended employee' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.shift_template_id IS DISTINCT FROM OLD.shift_template_id THEN
    SELECT t.archived_at INTO v_tpl_archived
      FROM ludy_hr.shift_template t
     WHERE t.org_id = NEW.org_id AND t.legal_entity_id = NEW.legal_entity_id AND t.id = NEW.shift_template_id;
    IF NOT FOUND OR v_tpl_archived IS NOT NULL THEN
      RAISE EXCEPTION 'cannot assign archived shift template' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.department_id IS NOT NULL AND NEW.department_id IS DISTINCT FROM OLD.department_id THEN
    SELECT d.legal_entity_id INTO v_dept_entity
      FROM ludy_hr.department d
     WHERE d.org_id = NEW.org_id AND d.id = NEW.department_id;
    IF NOT FOUND OR v_dept_entity IS DISTINCT FROM NEW.legal_entity_id THEN
      RAISE EXCEPTION 'shift assignment department must belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL AND NEW.work_location_id IS DISTINCT FROM OLD.work_location_id THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'shift assignment work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL
     AND (NEW.work_location_id IS DISTINCT FROM OLD.work_location_id OR NEW.employee_id IS DISTINCT FROM OLD.employee_id) THEN
    SELECT e.home_location_id, e.allow_cross_branch_shifts
      INTO v_target_home_loc, v_target_cross_branch
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = NEW.org_id AND e.legal_entity_id = NEW.legal_entity_id AND e.id = NEW.employee_id;
    IF FOUND
       AND v_target_home_loc IS NOT NULL
       AND NOT v_target_cross_branch
       AND NEW.work_location_id IS DISTINCT FROM v_target_home_loc
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
          WHERE m.org_id = NEW.org_id
            AND m.user_id = v_user
            AND m.role IN ('owner', 'admin')
       ) THEN
      RAISE EXCEPTION 'HR_SHIFT_CROSS_BRANCH_DISALLOWED' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_assignment_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.workplace_geofence_write_guard()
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
  v_loc_entity uuid;
  v_loc_archived timestamptz;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Allow PostgreSQL FK ON DELETE SET NULL(work_location_id) when a work_location row is deleted.
    IF OLD.work_location_id IS NOT NULL
       AND NEW.work_location_id IS NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.name = OLD.name
       AND NEW.latitude IS NOT DISTINCT FROM OLD.latitude
       AND NEW.longitude IS NOT DISTINCT FROM OLD.longitude
       AND NEW.radius_meters = OLD.radius_meters
       AND NEW.wifi_bssid IS NOT DISTINCT FROM OLD.wifi_bssid
       AND NEW.wifi_ssid IS NOT DISTINCT FROM OLD.wifi_ssid
       AND NEW.enforcement_mode = OLD.enforcement_mode
       AND NEW.require_on_checkout = OLD.require_on_checkout
       AND NEW.enabled = OLD.enabled
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at = OLD.created_at
       AND NOT EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = OLD.org_id AND wl.id = OLD.work_location_id) THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_actor = 'user' AND v_org IS NOT NULL AND v_user IS NOT NULL AND NEW.org_id = v_org THEN
    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;
  END IF;

  -- On INSERT, let workplace_geofence_insert RLS WITH CHECK deny unauthorized actors/roles with 42501 RLS violation.
  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org OR NOT v_is_admin THEN
      RETURN NEW;
    END IF;
  ELSE
    IF v_actor IS DISTINCT FROM 'user' OR v_org IS NULL OR v_user IS NULL OR NEW.org_id IS DISTINCT FROM v_org THEN
      RAISE EXCEPTION 'HR_GEOFENCE_USER_ONLY' USING ERRCODE = '42501';
    END IF;

    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'HR_GEOFENCE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
    END IF;

    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_GEOFENCE_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.work_location_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id) THEN
    SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
    IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
      RAISE EXCEPTION 'workplace geofence work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.workplace_geofence_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_workplace_geofence_write_guard ON ludy_hr.workplace_geofence;
CREATE TRIGGER z_workplace_geofence_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.workplace_geofence
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.workplace_geofence_write_guard();
ALTER TABLE ludy_hr.workplace_geofence ENABLE ALWAYS TRIGGER z_workplace_geofence_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_log_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_admin boolean;
  v_qr_hash text;
  v_probe_raw text;
  v_probe jsonb := '{}'::jsonb;
  v_lat double precision := NULL;
  v_lon double precision := NULL;
  v_bssid text := NULL;
  v_ssid text := NULL;
  v_geo record;
  v_expected_exc text;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
BEGIN
  IF ludy_kernel.ctx_actor_type() IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() <> 'user' THEN
    RAISE EXCEPTION 'user actor required to insert attendance_log' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_hr.payroll_employee e
    WHERE e.org_id = NEW.org_id
      AND e.id = NEW.employee_id
      AND e.erased_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'attendance cannot be recorded for an erased employee' USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = NEW.org_id
      AND m.user_id = ludy_kernel.ctx_user_id()
      AND m.role IN ('owner', 'admin')
  ) INTO v_admin;

  v_probe_raw := NULLIF(pg_catalog.current_setting('ludy_hr.geofence_probe', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  IF v_admin THEN
    IF NEW.work_location_id IS NOT NULL THEN
      SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
        RAISE EXCEPTION 'attendance log work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
      END IF;
    END IF;
    IF NEW.check_in_method = 'qr' THEN
      PERFORM pg_catalog.set_config('ludy_hr.qr_verified_hash', '', true);
    END IF;
    RETURN NEW;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'active linked employee required to check in' USING ERRCODE = '42501';
  END IF;

  IF NEW.check_in_method NOT IN ('web', 'qr')
     OR NEW.status <> 'missing_checkout'
     OR NEW.checked_in_at IS NULL
     OR NEW.checked_out_at IS NOT NULL
     OR NEW.worked_minutes IS NOT NULL THEN
    RAISE EXCEPTION 'self check-in must start an open missing_checkout row via web or qr' USING ERRCODE = '23514';
  END IF;

  IF NEW.work_date IS DISTINCT FROM (NEW.checked_in_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
     OR pg_catalog.abs(pg_catalog.date_part('epoch', NEW.checked_in_at - pg_catalog.now())) > 300 THEN
    RAISE EXCEPTION 'self check-in work_date or timestamp is out of server window' USING ERRCODE = '23514';
  END IF;

  IF NEW.check_in_method = 'qr' THEN
    v_qr_hash := NULLIF(pg_catalog.current_setting('ludy_hr.qr_verified_hash', true), '');
    IF v_qr_hash IS NULL OR NOT EXISTS (
      SELECT 1
      FROM ludy_hr.attendance_qr_config c
      WHERE c.org_id = NEW.org_id
        AND c.legal_entity_id = NEW.legal_entity_id
        AND c.active
        AND c.qr_secret_hash = v_qr_hash
    ) THEN
      RAISE EXCEPTION 'QR check-in requires a verified active office QR secret' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('ludy_hr.qr_verified_hash', '', true);
  END IF;

  IF v_probe_raw IS NOT NULL THEN
    BEGIN
      v_probe := v_probe_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_probe) = 'object' AND (v_probe ->> 'phase') = 'checkin' THEN
        IF pg_catalog.jsonb_typeof(v_probe -> 'lat') = 'number' THEN
          v_lat := (v_probe ->> 'lat')::double precision;
        END IF;
        IF pg_catalog.jsonb_typeof(v_probe -> 'lon') = 'number' THEN
          v_lon := (v_probe ->> 'lon')::double precision;
        END IF;
        v_bssid := v_probe ->> 'bssid';
        v_ssid := v_probe ->> 'ssid';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_lat := NULL;
      v_lon := NULL;
      v_bssid := NULL;
      v_ssid := NULL;
    END;
  END IF;

  SELECT * INTO v_geo
    FROM ludy_hr._eval_attendance_geofence(
      NEW.org_id, NEW.legal_entity_id, 'checkin', v_lat, v_lon, v_bssid, v_ssid
    );

  IF v_geo.strict_blocked THEN
    RAISE EXCEPTION 'workplace geofence verification required before check-in' USING ERRCODE = '42501';
  END IF;

  v_expected_exc := CASE WHEN v_geo.status IN ('out_of_zone', 'unverified') THEN 'pending' ELSE NULL END;

  IF NEW.geofence_status IS DISTINCT FROM v_geo.status
     OR NEW.geofence_id IS DISTINCT FROM v_geo.geofence_id
     OR NEW.geofence_distance_meters IS DISTINCT FROM v_geo.distance_meters
     OR NEW.wifi_verified IS DISTINCT FROM v_geo.wifi_verified
     OR NEW.exception_status IS DISTINCT FROM v_expected_exc
     OR NEW.exception_decided_by IS NOT NULL
     OR NEW.exception_decided_at IS NOT NULL
     OR NEW.checkout_geofence_status IS NOT NULL
     OR NEW.checkout_distance_meters IS NOT NULL
     OR NEW.checkout_wifi_verified IS NOT NULL THEN
    RAISE EXCEPTION 'self check-in geofence summary must match server verification' USING ERRCODE = '23514';
  END IF;

  IF NEW.work_location_id IS NOT NULL THEN
    IF v_geo.status IS DISTINCT FROM 'verified' OR v_geo.geofence_id IS NULL OR NOT EXISTS (
      SELECT 1
        FROM ludy_hr.workplace_geofence g
        JOIN ludy_hr.work_location wl
          ON wl.org_id = g.org_id
         AND wl.legal_entity_id = g.legal_entity_id
         AND wl.id = g.work_location_id
       WHERE g.org_id = NEW.org_id
         AND g.legal_entity_id = NEW.legal_entity_id
         AND g.id = v_geo.geofence_id
         AND g.work_location_id = NEW.work_location_id
         AND wl.archived_at IS NULL
    ) THEN
      RAISE EXCEPTION 'self check-in work_location_id must match verified geofence or be null' USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.attendance_log_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.attendance_log_update_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_erased boolean;
  v_is_owner boolean := false;
  v_admin boolean := false;
  v_expected_minutes integer;
  v_expected_status text;
  v_probe_raw text;
  v_probe jsonb := '{}'::jsonb;
  v_lat double precision := NULL;
  v_lon double precision := NULL;
  v_bssid text := NULL;
  v_ssid text := NULL;
  v_geo record;
  v_expected_out_status text;
  v_expected_out_dist integer;
  v_expected_out_wifi boolean;
  v_expected_exc text;
  v_loc_entity uuid;
  v_loc_archived timestamptz;
BEGIN
  -- Allow PostgreSQL FK ON DELETE SET NULL(work_location_id) when a work_location row is deleted.
  IF OLD.work_location_id IS NOT NULL
     AND NEW.work_location_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.employee_id = OLD.employee_id
     AND NEW.work_date = OLD.work_date
     AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
     AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at
     AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
     AND NEW.worked_minutes IS NOT DISTINCT FROM OLD.worked_minutes
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
     AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
     AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
     AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
     AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
     AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
     AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
     AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
     AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
     AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = OLD.org_id AND wl.id = OLD.work_location_id) THEN
    RETURN NEW;
  END IF;

  v_probe_raw := NULLIF(pg_catalog.current_setting('ludy_hr.geofence_probe', true), '');
  PERFORM pg_catalog.set_config('ludy_hr.geofence_probe', '', true);

  IF ludy_kernel.ctx_actor_type() = 'user'
     AND ludy_kernel.ctx_org_id() IS NOT DISTINCT FROM NEW.org_id THEN
    SELECT
      EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role = 'owner'
      ),
      EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role IN ('owner', 'admin')
      )
    INTO v_is_owner, v_admin;
  END IF;

  SELECT e.erased_at IS NOT NULL INTO v_erased
  FROM ludy_hr.payroll_employee e
  WHERE e.org_id = OLD.org_id AND e.id = OLD.employee_id;

  IF COALESCE(v_erased, false) THEN
    IF NEW.note IS NULL
       AND OLD.note IS NOT NULL
       AND NEW.org_id = OLD.org_id
       AND NEW.id = OLD.id
       AND NEW.legal_entity_id = OLD.legal_entity_id
       AND NEW.employee_id = OLD.employee_id
       AND NEW.work_date = OLD.work_date
       AND NEW.work_location_id IS NOT DISTINCT FROM OLD.work_location_id
       AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
       AND NEW.created_at = OLD.created_at
       AND NEW.checked_in_at IS NOT DISTINCT FROM OLD.checked_in_at
       AND NEW.checked_out_at IS NOT DISTINCT FROM OLD.checked_out_at
       AND NEW.check_in_method IS NOT DISTINCT FROM OLD.check_in_method
       AND NEW.worked_minutes IS NOT DISTINCT FROM OLD.worked_minutes
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.geofence_id IS NOT DISTINCT FROM OLD.geofence_id
       AND NEW.geofence_status IS NOT DISTINCT FROM OLD.geofence_status
       AND NEW.geofence_distance_meters IS NOT DISTINCT FROM OLD.geofence_distance_meters
       AND NEW.wifi_verified IS NOT DISTINCT FROM OLD.wifi_verified
       AND NEW.checkout_geofence_status IS NOT DISTINCT FROM OLD.checkout_geofence_status
       AND NEW.checkout_distance_meters IS NOT DISTINCT FROM OLD.checkout_distance_meters
       AND NEW.checkout_wifi_verified IS NOT DISTINCT FROM OLD.checkout_wifi_verified
       AND NEW.exception_status IS NOT DISTINCT FROM OLD.exception_status
       AND NEW.exception_decided_by IS NOT DISTINCT FROM OLD.exception_decided_by
       AND NEW.exception_decided_at IS NOT DISTINCT FROM OLD.exception_decided_at THEN
      IF v_is_owner THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'only org owner erase actor may clear notes of erased employee' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'attendance of erased employee cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'user actor required to update attendance_log' USING ERRCODE = '42501';
  END IF;

  IF v_admin THEN
    IF NEW.work_location_id IS NOT NULL AND NEW.work_location_id IS DISTINCT FROM OLD.work_location_id THEN
      SELECT wl.legal_entity_id, wl.archived_at INTO v_loc_entity, v_loc_archived
        FROM ludy_hr.work_location wl
       WHERE wl.org_id = NEW.org_id AND wl.id = NEW.work_location_id;
      IF NOT FOUND OR v_loc_entity IS DISTINCT FROM NEW.legal_entity_id OR v_loc_archived IS NOT NULL THEN
        RAISE EXCEPTION 'attendance log work location must be active and belong to the same legal entity' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NOT ludy_hr.is_active_self_employee(NEW.org_id, NEW.employee_id) THEN
    RAISE EXCEPTION 'only HR admin or active owning employee may update attendance_log' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'missing_checkout' OR OLD.checked_in_at IS NULL OR OLD.checked_out_at IS NOT NULL THEN
    RAISE EXCEPTION 'attendance already checked out or adjusted' USING ERRCODE = '23514';
  END IF;

  IF NEW.checked_in_at IS DISTINCT FROM OLD.checked_in_at
     OR NEW.check_in_method IS DISTINCT FROM OLD.check_in_method
     OR NEW.work_location_id IS DISTINCT FROM OLD.work_location_id
     OR NEW.geofence_id IS DISTINCT FROM OLD.geofence_id
     OR NEW.geofence_status IS DISTINCT FROM OLD.geofence_status
     OR NEW.geofence_distance_meters IS DISTINCT FROM OLD.geofence_distance_meters
     OR NEW.wifi_verified IS DISTINCT FROM OLD.wifi_verified
     OR NEW.exception_decided_by IS DISTINCT FROM OLD.exception_decided_by
     OR NEW.exception_decided_at IS DISTINCT FROM OLD.exception_decided_at THEN
    RAISE EXCEPTION 'self checkout cannot alter check-in time, method, or geofence summary' USING ERRCODE = '42501';
  END IF;

  IF OLD.note IS NOT NULL AND NEW.note IS NULL THEN
    RAISE EXCEPTION 'self checkout cannot clear existing attendance note' USING ERRCODE = '42501';
  END IF;

  IF NEW.checked_out_at IS NULL
     OR NEW.checked_out_at < OLD.checked_in_at
     OR pg_catalog.abs(pg_catalog.date_part('epoch', NEW.checked_out_at - pg_catalog.now())) > 300 THEN
    RAISE EXCEPTION 'self checkout must set checked_out_at within server window' USING ERRCODE = '23514';
  END IF;

  IF OLD.work_date < ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1)
     OR OLD.work_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date THEN
    RAISE EXCEPTION 'self checkout only allowed for today or yesterday shift' USING ERRCODE = '23514';
  END IF;

  v_expected_minutes := LEAST(1440, GREATEST(0, pg_catalog.floor(pg_catalog.date_part('epoch', NEW.checked_out_at - OLD.checked_in_at) / 60)))::integer;
  v_expected_status := CASE WHEN v_expected_minutes >= 360 THEN 'present' ELSE 'half_day' END;

  IF NEW.worked_minutes IS DISTINCT FROM v_expected_minutes
     OR NEW.status IS DISTINCT FROM v_expected_status THEN
    RAISE EXCEPTION 'self checkout worked_minutes and status must match server duration calculation' USING ERRCODE = '23514';
  END IF;

  IF v_probe_raw IS NOT NULL THEN
    BEGIN
      v_probe := v_probe_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_probe) = 'object' AND (v_probe ->> 'phase') = 'checkout' THEN
        IF pg_catalog.jsonb_typeof(v_probe -> 'lat') = 'number' THEN
          v_lat := (v_probe ->> 'lat')::double precision;
        END IF;
        IF pg_catalog.jsonb_typeof(v_probe -> 'lon') = 'number' THEN
          v_lon := (v_probe ->> 'lon')::double precision;
        END IF;
        v_bssid := v_probe ->> 'bssid';
        v_ssid := v_probe ->> 'ssid';
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_lat := NULL;
      v_lon := NULL;
      v_bssid := NULL;
      v_ssid := NULL;
    END;
  END IF;

  SELECT * INTO v_geo
    FROM ludy_hr._eval_attendance_geofence(
      NEW.org_id, NEW.legal_entity_id, 'checkout', v_lat, v_lon, v_bssid, v_ssid
    );

  IF v_geo.strict_blocked THEN
    RAISE EXCEPTION 'workplace geofence verification required before check-out' USING ERRCODE = '42501';
  END IF;

  IF v_geo.configured THEN
    v_expected_out_status := v_geo.status;
    v_expected_out_dist := v_geo.distance_meters;
    v_expected_out_wifi := v_geo.wifi_verified;
    v_expected_exc := CASE
      WHEN v_geo.status IN ('out_of_zone', 'unverified')
           AND (OLD.exception_status IS NULL OR OLD.exception_status = 'approved')
        THEN 'pending'
      ELSE OLD.exception_status
    END;
  ELSE
    v_expected_out_status := NULL;
    v_expected_out_dist := NULL;
    v_expected_out_wifi := NULL;
    v_expected_exc := OLD.exception_status;
  END IF;

  IF NEW.checkout_geofence_status IS DISTINCT FROM v_expected_out_status
     OR NEW.checkout_distance_meters IS DISTINCT FROM v_expected_out_dist
     OR NEW.checkout_wifi_verified IS DISTINCT FROM v_expected_out_wifi
     OR NEW.exception_status IS DISTINCT FROM v_expected_exc THEN
    RAISE EXCEPTION 'self checkout geofence summary must match server verification' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ludy_hr.attendance_log_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_swap_request_update_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_owner boolean := false;
  v_is_admin boolean := false;
  v_is_l1_mgr boolean := false;
  v_any_erased boolean := false;
  v_req_user uuid;
  v_tgt_user uuid;
BEGIN
  IF OLD.target_assignment_id IS NOT NULL
     AND NEW.target_assignment_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.requester_employee_id = OLD.requester_employee_id
     AND NEW.target_employee_id = OLD.target_employee_id
     AND NEW.requester_assignment_id = OLD.requester_assignment_id
     AND NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.work_date = OLD.work_date
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.status = OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.shift_assignment a WHERE a.org_id = OLD.org_id AND a.legal_entity_id = OLD.legal_entity_id AND a.id = OLD.target_assignment_id) THEN
    RETURN NEW;
  END IF;

  IF OLD.department_id IS NOT NULL
     AND NEW.department_id IS NULL
     AND NEW.org_id = OLD.org_id
     AND NEW.id = OLD.id
     AND NEW.legal_entity_id = OLD.legal_entity_id
     AND NEW.requester_employee_id = OLD.requester_employee_id
     AND NEW.target_employee_id = OLD.target_employee_id
     AND NEW.requester_assignment_id = OLD.requester_assignment_id
     AND NEW.target_assignment_id IS NOT DISTINCT FROM OLD.target_assignment_id
     AND NEW.work_date = OLD.work_date
     AND NEW.reason IS NOT DISTINCT FROM OLD.reason
     AND NEW.status = OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note
     AND NEW.created_by IS NOT DISTINCT FROM OLD.created_by
     AND NEW.created_at = OLD.created_at
     AND NEW.updated_at >= OLD.updated_at
     AND NOT EXISTS (SELECT 1 FROM ludy_hr.department d WHERE d.org_id = OLD.org_id AND d.id = OLD.department_id) THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'user actor required to update shift_swap_request' USING ERRCODE = '42501';
  END IF;

  SELECT
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role = 'owner'
    ),
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    )
    INTO v_is_owner, v_is_admin;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.requester_employee_id IS DISTINCT FROM OLD.requester_employee_id
     OR NEW.target_employee_id IS DISTINCT FROM OLD.target_employee_id
     OR NEW.requester_assignment_id IS DISTINCT FROM OLD.requester_assignment_id
     OR NEW.target_assignment_id IS DISTINCT FROM OLD.target_assignment_id
     OR NEW.department_id IS DISTINCT FROM OLD.department_id
     OR NEW.work_date IS DISTINCT FROM OLD.work_date
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'immutable shift swap fields cannot be changed' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id
       AND e.id IN (OLD.requester_employee_id, OLD.target_employee_id)
       AND e.erased_at IS NOT NULL
  ) INTO v_any_erased;

  IF v_any_erased THEN
    IF v_is_owner
       AND NEW.reason IS NULL
       AND NEW.decision_note IS NULL
       AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND (
         (OLD.status = 'pending' AND NEW.status = 'cancelled')
         OR (OLD.status IN ('approved', 'rejected', 'cancelled') AND NEW.status = OLD.status)
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'shift swap of erased employee cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF NEW.reason IS DISTINCT FROM OLD.reason THEN
    RAISE EXCEPTION 'shift swap reason cannot be modified' USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'pending'
     AND NEW.status = 'pending'
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
     AND NEW.decision_note IS NOT DISTINCT FROM OLD.decision_note THEN
    IF v_is_admin THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid shift swap no-op update' USING ERRCODE = '42501';
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'only pending shift swap requests can transition' USING ERRCODE = '23514';
  END IF;

  IF NEW.status = 'cancelled' THEN
    IF NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL OR NEW.decision_note IS NOT NULL THEN
      RAISE EXCEPTION 'cancelled shift swap cannot set decision fields' USING ERRCODE = '23514';
    END IF;
    IF v_is_admin OR ludy_hr.is_self_employee(OLD.org_id, OLD.requester_employee_id) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'only requester or HR admin may cancel pending shift swap' USING ERRCODE = '42501';
  END IF;

  IF NEW.status IN ('approved', 'rejected') THEN
    IF NEW.decided_by IS DISTINCT FROM v_user OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'decision must record acting user and timestamp' USING ERRCODE = '23514';
    END IF;

    v_is_l1_mgr :=
      (OLD.department_id IS NOT NULL AND (
        ludy_hr.is_active_dept_manager(OLD.org_id, OLD.department_id)
        OR ludy_hr.is_active_operational_l1_delegate(OLD.org_id, OLD.department_id)
      ))
      OR EXISTS (
        SELECT 1
          FROM ludy_hr.shift_assignment a
         WHERE a.org_id = OLD.org_id
           AND a.legal_entity_id = OLD.legal_entity_id
           AND a.id = OLD.requester_assignment_id
           AND a.work_location_id IS NOT NULL
           AND ludy_hr.is_active_location_manager(OLD.org_id, a.work_location_id)
      );
    IF NOT (v_is_admin OR v_is_l1_mgr) THEN
      RAISE EXCEPTION 'only active L1 department manager, branch manager, or HR admin may decide shift swap' USING ERRCODE = '42501';
    END IF;

    SELECT e.user_id INTO v_req_user
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id AND e.id = OLD.requester_employee_id;
    SELECT e.user_id INTO v_tgt_user
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = OLD.org_id AND e.id = OLD.target_employee_id;

    IF (v_user IS NOT DISTINCT FROM v_req_user OR v_user IS NOT DISTINCT FROM v_tgt_user OR v_user IS NOT DISTINCT FROM OLD.created_by)
       AND NOT ludy_hr.is_sole_owner_org(OLD.org_id) THEN
      RAISE EXCEPTION 'cannot decide own shift swap request unless sole owner' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'unsupported shift swap transition' USING ERRCODE = '23514';
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_swap_request_update_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Extend existing shift roster helper definers to support branch managers (zero salary/employment exposure).
CREATE OR REPLACE FUNCTION ludy_hr.shift_visible_employees(p_org_id uuid, p_legal_entity_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  department_id uuid,
  display_name text,
  status text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_linked boolean := false;
  v_has_loc_mgr boolean := false;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;
  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR p_legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  v_linked := ludy_hr.is_active_linked_employee(v_org, p_legal_entity_id);
  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = v_org
       AND wl.legal_entity_id = p_legal_entity_id
       AND wl.archived_at IS NULL
       AND wl.manager_user_id = v_user
  ) INTO v_has_loc_mgr;

  RETURN QUERY
  SELECT e.id, e.legal_entity_id, e.department_id, e.display_name, e.status
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org
     AND e.legal_entity_id = p_legal_entity_id
     AND e.erased_at IS NULL
     AND e.status = 'active'
     AND (
       v_role IN ('owner', 'admin')
       OR v_linked
       OR (e.department_id IS NOT NULL AND (
         ludy_hr.is_active_dept_manager(v_org, e.department_id)
         OR ludy_hr.is_active_operational_l1_delegate(v_org, e.department_id)
       ))
       OR (v_has_loc_mgr AND (
         e.home_location_id IS NULL
         OR ludy_hr.is_active_location_manager(v_org, e.home_location_id)
         OR e.allow_cross_branch_shifts
       ))
     )
   ORDER BY e.display_name ASC, e.id ASC;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_visible_employees(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_visible_employees(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.lock_shift_employee_active(p_org_id uuid, p_employee_id uuid)
RETURNS TABLE (
  id uuid,
  legal_entity_id uuid,
  department_id uuid,
  display_name text,
  status text,
  is_erased boolean,
  user_id uuid
)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_entity uuid;
  v_dept uuid;
  v_emp_user uuid;
  v_home_loc uuid;
  v_cross_branch boolean := true;
  v_has_loc_mgr boolean := false;
  v_row ludy_hr.payroll_employee%ROWTYPE;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_employee_id IS NULL THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  SELECT e.legal_entity_id, e.department_id, e.user_id, e.home_location_id, e.allow_cross_branch_shifts
    INTO v_entity, v_dept, v_emp_user, v_home_loc, v_cross_branch
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR v_entity::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = v_org
       AND wl.legal_entity_id = v_entity
       AND wl.archived_at IS NULL
       AND wl.manager_user_id = v_user
  ) INTO v_has_loc_mgr;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR v_emp_user IS NOT DISTINCT FROM v_user
    OR (v_dept IS NOT NULL AND (
      ludy_hr.is_active_dept_manager(v_org, v_dept)
      OR ludy_hr.is_active_operational_l1_delegate(v_org, v_dept)
    ))
    OR (v_has_loc_mgr AND (
      v_home_loc IS NULL
      OR ludy_hr.is_active_location_manager(v_org, v_home_loc)
      OR v_cross_branch
    ))
    OR ludy_hr.is_active_linked_employee(v_org, v_entity)
  ) THEN
    RETURN;
  END IF;

  SELECT e.* INTO v_row
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = v_org AND e.id = p_employee_id AND e.legal_entity_id = v_entity
   FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT (
    v_role IN ('owner', 'admin')
    OR v_row.user_id IS NOT DISTINCT FROM v_user
    OR (v_row.department_id IS NOT NULL AND (
      ludy_hr.is_active_dept_manager(v_org, v_row.department_id)
      OR ludy_hr.is_active_operational_l1_delegate(v_org, v_row.department_id)
    ))
    OR (v_has_loc_mgr AND (
      v_row.home_location_id IS NULL
      OR ludy_hr.is_active_location_manager(v_org, v_row.home_location_id)
      OR v_row.allow_cross_branch_shifts
    ))
    OR ludy_hr.is_active_linked_employee(v_org, v_row.legal_entity_id)
  ) THEN
    RETURN;
  END IF;

  id := v_row.id;
  legal_entity_id := v_row.legal_entity_id;
  department_id := v_row.department_id;
  display_name := CASE WHEN v_row.erased_at IS NULL THEN v_row.display_name ELSE NULL END;
  status := v_row.status;
  is_erased := v_row.erased_at IS NOT NULL;
  user_id := v_row.user_id;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.lock_shift_employee_active(uuid, uuid) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_hr.shift_unavailable_employee_dates(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_start date,
  p_end date
)
RETURNS TABLE (
  employee_id uuid,
  source text,
  start_on date,
  end_on date
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_le_scope text[] := ludy_kernel.ctx_le_scope();
  v_role text;
  v_has_loc_mgr boolean := false;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_legal_entity_id IS NULL OR p_start IS NULL OR p_end IS NULL THEN
    RETURN;
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RETURN;
  END IF;
  IF NOT (
    '*' = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
    OR p_legal_entity_id::text = ANY (COALESCE(v_le_scope, ARRAY[]::text[]))
  ) THEN
    RETURN;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user;
  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_hr.work_location wl
     WHERE wl.org_id = v_org
       AND wl.legal_entity_id = p_legal_entity_id
       AND wl.archived_at IS NULL
       AND wl.manager_user_id = v_user
  ) INTO v_has_loc_mgr;

  IF v_role = 'member'
     AND NOT ludy_hr.has_managed_department(v_org, p_legal_entity_id)
     AND NOT v_has_loc_mgr THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT l.employee_id, 'leave'::text AS source, l.start_on, l.end_on
    FROM ludy_hr.leave_request l
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = l.org_id AND e.id = l.employee_id
   WHERE l.org_id = v_org
     AND l.legal_entity_id = p_legal_entity_id
     AND l.status = 'approved'
     AND l.start_on <= p_end
     AND l.end_on >= p_start
     AND (
       v_role IN ('owner', 'admin')
       OR (l.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, l.department_id))
       OR (v_has_loc_mgr AND (
         e.home_location_id IS NULL
         OR ludy_hr.is_active_location_manager(v_org, e.home_location_id)
         OR e.allow_cross_branch_shifts
       ))
     )
  UNION ALL
  SELECT t.employee_id, 'trip'::text AS source, t.start_on, t.end_on
    FROM ludy_hr.business_trip_request t
    JOIN ludy_hr.payroll_employee e
      ON e.org_id = t.org_id AND e.id = t.employee_id
   WHERE t.org_id = v_org
     AND t.legal_entity_id = p_legal_entity_id
     AND t.status = 'approved'
     AND t.start_on <= p_end
     AND t.end_on >= p_start
     AND (
       v_role IN ('owner', 'admin')
       OR (t.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(v_org, t.department_id))
       OR (v_has_loc_mgr AND (
         e.home_location_id IS NULL
         OR ludy_hr.is_active_location_manager(v_org, e.home_location_id)
         OR e.allow_cross_branch_shifts
       ))
     );
END $$;
REVOKE ALL ON FUNCTION ludy_hr.shift_unavailable_employee_dates(uuid, uuid, date, date) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_hr.shift_unavailable_employee_dates(uuid, uuid, date, date) TO ludy_tenant;

-- Extend branch-manager RLS policies on shift_template, shift_assignment, shift_open_slot, shift_open_claim,
-- shift_swap_request, and attendance_log (SELECT only). Never grants access to payroll_employment or payroll_line.
DO $$
BEGIN
  -- shift_template: branch managers can read shift templates of their legal entity
  EXECUTE 'DROP POLICY IF EXISTS shift_template_select ON ludy_hr.shift_template';
  EXECUTE
    'CREATE POLICY shift_template_select ON ludy_hr.shift_template AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_template.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.is_active_linked_employee(shift_template.org_id, shift_template.legal_entity_id)'
    '  OR ludy_hr.has_managed_department(shift_template.org_id, shift_template.legal_entity_id)'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.work_location wl WHERE wl.org_id = shift_template.org_id AND wl.legal_entity_id = shift_template.legal_entity_id AND wl.archived_at IS NULL AND ludy_hr.is_active_location_manager(wl.org_id, wl.id))'
    '))';

  -- shift_assignment: branch managers manage assignments scoped to their own managed work_location_id
  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_select ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_select ON ludy_hr.shift_assignment AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_assignment.org_id, shift_assignment.work_location_id))'
    '  OR (publish_status = ''published'' AND ludy_hr.is_self_employee(shift_assignment.org_id, shift_assignment.employee_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_insert ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_insert ON ludy_hr.shift_assignment AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_assignment.org_id, shift_assignment.work_location_id))'
    ') AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_update ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_update ON ludy_hr.shift_assignment AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_assignment.org_id, shift_assignment.work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_assignment.org_id, shift_assignment.department_id)))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_assignment.org_id, shift_assignment.work_location_id))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_assignment_delete ON ludy_hr.shift_assignment';
  EXECUTE
    'CREATE POLICY shift_assignment_delete ON ludy_hr.shift_assignment AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_assignment.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_assignment.org_id, shift_assignment.department_id))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_assignment.org_id, shift_assignment.work_location_id))'
    '))';

  -- shift_open_slot: branch managers manage open slots scoped to their own managed work_location_id
  EXECUTE 'DROP POLICY IF EXISTS shift_open_slot_select ON ludy_hr.shift_open_slot';
  EXECUTE
    'CREATE POLICY shift_open_slot_select ON ludy_hr.shift_open_slot AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_slot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR ludy_hr.has_managed_department(shift_open_slot.org_id, shift_open_slot.legal_entity_id)'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_slot.org_id, shift_open_slot.work_location_id))'
    '  OR ludy_hr.is_active_linked_employee(shift_open_slot.org_id, shift_open_slot.legal_entity_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_open_slot_insert ON ludy_hr.shift_open_slot';
  EXECUTE
    'CREATE POLICY shift_open_slot_insert ON ludy_hr.shift_open_slot AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_slot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_slot.org_id, shift_open_slot.department_id))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_slot.org_id, shift_open_slot.work_location_id))'
    ') AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS shift_open_slot_update ON ludy_hr.shift_open_slot';
  EXECUTE
    'CREATE POLICY shift_open_slot_update ON ludy_hr.shift_open_slot AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_slot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_slot.org_id, shift_open_slot.department_id))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_slot.org_id, shift_open_slot.work_location_id))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_slot.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_slot.org_id, shift_open_slot.department_id))'
    '  OR (work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_slot.org_id, shift_open_slot.work_location_id))'
    '))';

  -- shift_open_claim: branch managers review claims for their branch's open slots
  EXECUTE 'DROP POLICY IF EXISTS shift_open_claim_select ON ludy_hr.shift_open_claim';
  EXECUTE
    'CREATE POLICY shift_open_claim_select ON ludy_hr.shift_open_claim AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_open_slot s WHERE s.org_id = shift_open_claim.org_id AND s.legal_entity_id = shift_open_claim.legal_entity_id AND s.id = shift_open_claim.open_slot_id AND ('
    '    (s.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_claim.org_id, s.department_id))'
    '    OR (s.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_claim.org_id, s.work_location_id))'
    '  ))'
    '  OR ludy_hr.is_self_employee(shift_open_claim.org_id, shift_open_claim.employee_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_open_claim_update ON ludy_hr.shift_open_claim';
  EXECUTE
    'CREATE POLICY shift_open_claim_update ON ludy_hr.shift_open_claim AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_open_slot s WHERE s.org_id = shift_open_claim.org_id AND s.legal_entity_id = shift_open_claim.legal_entity_id AND s.id = shift_open_claim.open_slot_id AND ('
    '    (s.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_claim.org_id, s.department_id))'
    '    OR (s.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_claim.org_id, s.work_location_id))'
    '  ))'
    '  OR ludy_hr.is_self_employee(shift_open_claim.org_id, shift_open_claim.employee_id)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_open_claim.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_open_slot s WHERE s.org_id = shift_open_claim.org_id AND s.legal_entity_id = shift_open_claim.legal_entity_id AND s.id = shift_open_claim.open_slot_id AND ('
    '    (s.department_id IS NOT NULL AND ludy_hr.is_active_dept_manager(shift_open_claim.org_id, s.department_id))'
    '    OR (s.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_open_claim.org_id, s.work_location_id))'
    '  ))'
    '  OR ludy_hr.is_self_employee(shift_open_claim.org_id, shift_open_claim.employee_id)'
    '))';

  -- shift_swap_request: branch managers review swaps for their branch's requester assignment
  EXECUTE 'DROP POLICY IF EXISTS shift_swap_request_select ON ludy_hr.shift_swap_request';
  EXECUTE
    'CREATE POLICY shift_swap_request_select ON ludy_hr.shift_swap_request AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_assignment a WHERE a.org_id = shift_swap_request.org_id AND a.legal_entity_id = shift_swap_request.legal_entity_id AND a.id = shift_swap_request.requester_assignment_id AND a.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_swap_request.org_id, a.work_location_id))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.target_employee_id)'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS shift_swap_request_update ON ludy_hr.shift_swap_request';
  EXECUTE
    'CREATE POLICY shift_swap_request_update ON ludy_hr.shift_swap_request AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_assignment a WHERE a.org_id = shift_swap_request.org_id AND a.legal_entity_id = shift_swap_request.legal_entity_id AND a.id = shift_swap_request.requester_assignment_id AND a.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_swap_request.org_id, a.work_location_id))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member m WHERE m.org_id = shift_swap_request.org_id AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) AND m.role IN (''owner'', ''admin''))'
    '  OR (department_id IS NOT NULL AND (ludy_hr.is_active_dept_manager(shift_swap_request.org_id, shift_swap_request.department_id) OR ludy_hr.is_active_operational_l1_delegate(shift_swap_request.org_id, shift_swap_request.department_id)))'
    '  OR EXISTS (SELECT 1 FROM ludy_hr.shift_assignment a WHERE a.org_id = shift_swap_request.org_id AND a.legal_entity_id = shift_swap_request.legal_entity_id AND a.id = shift_swap_request.requester_assignment_id AND a.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(shift_swap_request.org_id, a.work_location_id))'
    '  OR ludy_hr.is_self_employee(shift_swap_request.org_id, shift_swap_request.requester_employee_id)'
    '))';

  -- attendance_log: branch managers can SELECT attendance logs tagged with their managed work_location_id
  EXECUTE 'DROP POLICY IF EXISTS hr_attendance_log_select ON ludy_hr.attendance_log';
  EXECUTE
    'CREATE POLICY hr_attendance_log_select ON ludy_hr.attendance_log AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ('
    '  (SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS ('
    '    SELECT 1 FROM ludy_kernel.tenant_member m '
    '    WHERE m.org_id = attendance_log.org_id '
    '      AND m.user_id = (SELECT ludy_kernel.ctx_user_id()) '
    '      AND ('
    '        m.role IN (''owner'', ''admin'')'
    '        OR (m.role <> ''viewer'' AND ludy_hr.is_self_employee(attendance_log.org_id, attendance_log.employee_id))'
    '        OR (m.role <> ''viewer'' AND attendance_log.work_location_id IS NOT NULL AND ludy_hr.is_active_location_manager(attendance_log.org_id, attendance_log.work_location_id))'
    '      )'
    '  )'
    ')';
END $$;

-- ============================================================================
-- 6. Restate ludy_kernel.org_purge(integer) verbatim from 20270601180000_ludy_crm_whatsapp_outbound_templates.sql
--    adding ludy_hr.shift_staffing_target and ludy_hr.work_location in FK-safe order.
-- ============================================================================
-- migration-lint: cross-module #9861 org_purge restates the full cross-module table list from 20270601180000_ludy_crm_whatsapp_outbound_templates.sql to include ludy_hr.shift_staffing_target and ludy_hr.work_location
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
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.attendance_log', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.media_tag', 'ludy_social.metric_snapshot',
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
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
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

-- migration-lint: cross-module #9861 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #9861 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #9861 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #9861 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
