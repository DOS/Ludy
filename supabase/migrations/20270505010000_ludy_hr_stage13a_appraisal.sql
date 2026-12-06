-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#6740, Stage 13A S13-1): Lightweight 3-step SME performance appraisal cycle
-- (`ludy_hr.review_cycle` and `ludy_hr.review_participant`).
-- Enforces self -> manager/HR -> owner/admin final workflow, self-approval & self-finalization blocks,
-- finalized-row immutability (except PDPL erasure), le_scope, mcp_sealed_closed, member_vy_sealed_closed,
-- and no-delete guard outside org_purge. Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_hr.review_cycle
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.review_cycle (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200),
  period_label text NOT NULL DEFAULT 'current' CHECK (pg_catalog.length(pg_catalog.btrim(period_label)) BETWEEN 1 AND 80),
  okr_quarter text NULL CHECK (okr_quarter IS NULL OR okr_quarter ~ '^[0-9]{4}-Q[1-4]$'),
  starts_on date NOT NULL DEFAULT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  ends_on date NOT NULL DEFAULT ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date),
  self_due_on date NULL,
  manager_due_on date NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  closed_by uuid NULL,
  closed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT review_cycle_entity_id_uq UNIQUE (org_id, legal_entity_id, id),
  CONSTRAINT review_cycle_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT review_cycle_dates_ck CHECK (
    ends_on >= starts_on
    AND (self_due_on IS NULL OR self_due_on >= starts_on)
    AND (manager_due_on IS NULL OR manager_due_on >= starts_on)
    AND (self_due_on IS NULL OR manager_due_on IS NULL OR manager_due_on >= self_due_on)
  ),
  CONSTRAINT review_cycle_closed_ck CHECK (
    (status = 'closed' AND closed_at IS NOT NULL)
    OR (status IN ('draft', 'open') AND closed_by IS NULL AND closed_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS review_cycle_org_le_status_idx
  ON ludy_hr.review_cycle (org_id, legal_entity_id, status, starts_on DESC);

CREATE INDEX IF NOT EXISTS review_cycle_entity_org_idx
  ON ludy_hr.review_cycle (legal_entity_id, org_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.review_cycle;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.review_cycle
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill();
ALTER TABLE ludy_hr.review_cycle ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.review_cycle_write_guard()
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

  IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_REVIEW_CYCLE_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_REVIEW_CYCLE_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.period_label IS NOT DISTINCT FROM OLD.period_label
     AND NEW.okr_quarter IS NOT DISTINCT FROM OLD.okr_quarter
     AND NEW.starts_on IS NOT DISTINCT FROM OLD.starts_on
     AND NEW.ends_on IS NOT DISTINCT FROM OLD.ends_on
     AND NEW.self_due_on IS NOT DISTINCT FROM OLD.self_due_on
     AND NEW.manager_due_on IS NOT DISTINCT FROM OLD.manager_due_on
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.closed_by IS NOT DISTINCT FROM OLD.closed_by
     AND NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member m
     WHERE m.org_id = OLD.org_id
       AND m.user_id = v_user
       AND m.role IN ('owner', 'admin')
  ) INTO v_is_admin;

  IF NOT v_is_admin THEN
    RAISE EXCEPTION 'HR_REVIEW_CYCLE_ADMIN_ONLY' USING ERRCODE = '42501';
  END IF;

  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'HR_REVIEW_CYCLE_CLOSED_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'draft' AND NEW.status NOT IN ('open', 'closed') THEN
      RAISE EXCEPTION 'HR_REVIEW_CYCLE_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'open' AND NEW.status <> 'closed' THEN
      RAISE EXCEPTION 'HR_REVIEW_CYCLE_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
    IF NEW.status = 'closed' AND (NEW.closed_by IS DISTINCT FROM v_user OR NEW.closed_at IS NULL) THEN
      RAISE EXCEPTION 'HR_REVIEW_CYCLE_CLOSE_ACTOR_REQUIRED' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.review_cycle_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_review_cycle_write_guard ON ludy_hr.review_cycle;
CREATE TRIGGER z_review_cycle_write_guard
  BEFORE UPDATE ON ludy_hr.review_cycle
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.review_cycle_write_guard();
ALTER TABLE ludy_hr.review_cycle ENABLE ALWAYS TRIGGER z_review_cycle_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.review_cycle_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  -- Allow database owner / invariant test teardown to remove empty draft cycles when no actor context is active;
  -- ludy_tenant/ludy_app/ludy_worker lack DELETE privilege and RLS hr_review_cycle_delete is USING (false).
  IF ludy_kernel.ctx_actor_type() IS NULL
     AND OLD.status = 'draft'
     AND NOT EXISTS (
       SELECT 1
         FROM ludy_hr.review_participant rp
        WHERE rp.org_id = OLD.org_id
          AND rp.cycle_id = OLD.id
     ) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_REVIEW_CYCLE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.review_cycle_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_review_cycle_delete_guard ON ludy_hr.review_cycle;
CREATE TRIGGER z_review_cycle_delete_guard
  BEFORE DELETE ON ludy_hr.review_cycle
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.review_cycle_delete_guard();
ALTER TABLE ludy_hr.review_cycle ENABLE ALWAYS TRIGGER z_review_cycle_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.review_cycle');
REVOKE ALL ON TABLE ludy_hr.review_cycle FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.review_cycle FROM %I', r.rolname);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.review_cycle TO ludy_tenant;
GRANT UPDATE (
  title,
  period_label,
  okr_quarter,
  starts_on,
  ends_on,
  self_due_on,
  manager_due_on,
  status,
  closed_by,
  closed_at,
  updated_at
) ON TABLE ludy_hr.review_cycle TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.review_cycle AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_cycle_select ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY hr_review_cycle_select ON ludy_hr.review_cycle AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_cycle.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (review_cycle.status IN (''open'', ''closed'') '
    '      AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_cycle.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND (ludy_hr.has_linked_employee(review_cycle.org_id, review_cycle.legal_entity_id) OR ludy_hr.has_managed_department(review_cycle.org_id, review_cycle.legal_entity_id)))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_cycle_insert ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY hr_review_cycle_insert ON ludy_hr.review_cycle AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_cycle.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '  AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id())))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_cycle_update ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY hr_review_cycle_update ON ludy_hr.review_cycle AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_cycle.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_cycle.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_cycle_delete ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY hr_review_cycle_delete ON ludy_hr.review_cycle AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.review_cycle AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.review_cycle';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.review_cycle AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;

-- ============================================================================
-- 2. ludy_hr.review_participant
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_hr.review_participant (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  legal_entity_id uuid NOT NULL,
  cycle_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  department_id uuid NULL,
  step_status text NOT NULL DEFAULT 'pending_self' CHECK (
    step_status IN ('pending_self', 'pending_manager', 'pending_final', 'finalized')
  ),
  self_summary text NULL CHECK (
    self_summary IS NULL
    OR pg_catalog.length(pg_catalog.btrim(self_summary)) BETWEEN 1 AND 2000
  ),
  self_highlights text NULL CHECK (
    self_highlights IS NULL
    OR pg_catalog.length(pg_catalog.btrim(self_highlights)) BETWEEN 1 AND 2000
  ),
  self_challenges text NULL CHECK (
    self_challenges IS NULL
    OR pg_catalog.length(pg_catalog.btrim(self_challenges)) BETWEEN 1 AND 2000
  ),
  self_rating_band text NULL CHECK (
    self_rating_band IS NULL
    OR self_rating_band IN ('exceeds', 'meets', 'developing', 'needs_attention')
  ),
  self_submitted_at timestamptz NULL,
  manager_summary text NULL CHECK (
    manager_summary IS NULL
    OR pg_catalog.length(pg_catalog.btrim(manager_summary)) BETWEEN 1 AND 2000
  ),
  manager_strengths text NULL CHECK (
    manager_strengths IS NULL
    OR pg_catalog.length(pg_catalog.btrim(manager_strengths)) BETWEEN 1 AND 2000
  ),
  manager_growth text NULL CHECK (
    manager_growth IS NULL
    OR pg_catalog.length(pg_catalog.btrim(manager_growth)) BETWEEN 1 AND 2000
  ),
  manager_rating_band text NULL CHECK (
    manager_rating_band IS NULL
    OR manager_rating_band IN ('exceeds', 'meets', 'developing', 'needs_attention')
  ),
  manager_submitted_at timestamptz NULL,
  final_rating_band text NULL CHECK (
    final_rating_band IS NULL
    OR final_rating_band IN ('exceeds', 'meets', 'developing', 'needs_attention')
  ),
  final_outcome text NULL CHECK (
    final_outcome IS NULL
    OR final_outcome IN ('keep', 'commend', 'coaching', 'followup_later')
  ),
  final_note text NULL CHECK (
    final_note IS NULL
    OR pg_catalog.length(pg_catalog.btrim(final_note)) BETWEEN 1 AND 2000
  ),
  linked_okr_objective_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  linked_recognition_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  finalized_by uuid NULL,
  finalized_at timestamptz NULL,
  erased_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT review_participant_cycle_emp_uq UNIQUE (org_id, cycle_id, employee_id),
  CONSTRAINT review_participant_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id),
  CONSTRAINT review_participant_cycle_fk FOREIGN KEY (org_id, legal_entity_id, cycle_id)
    REFERENCES ludy_hr.review_cycle (org_id, legal_entity_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_participant_employee_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_participant_department_fk FOREIGN KEY (org_id, legal_entity_id, department_id)
    REFERENCES ludy_hr.department (org_id, legal_entity_id, id),
  CONSTRAINT review_participant_final_ck CHECK (
    (step_status = 'finalized' AND final_rating_band IS NOT NULL AND final_outcome IS NOT NULL AND finalized_at IS NOT NULL)
    OR (step_status <> 'finalized' AND final_rating_band IS NULL AND final_outcome IS NULL AND finalized_by IS NULL AND finalized_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS review_participant_org_cycle_step_idx
  ON ludy_hr.review_participant (org_id, cycle_id, step_status);

CREATE INDEX IF NOT EXISTS review_participant_org_employee_idx
  ON ludy_hr.review_participant (org_id, employee_id);

CREATE INDEX IF NOT EXISTS review_participant_entity_org_idx
  ON ludy_hr.review_participant (legal_entity_id, org_id);

CREATE INDEX IF NOT EXISTS review_participant_dept_fk_idx
  ON ludy_hr.review_participant (org_id, legal_entity_id, department_id)
  WHERE department_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS review_participant_cycle_fk_idx
  ON ludy_hr.review_participant (org_id, legal_entity_id, cycle_id);

CREATE INDEX IF NOT EXISTS review_participant_employee_fk_idx
  ON ludy_hr.review_participant (org_id, legal_entity_id, employee_id);

DROP TRIGGER IF EXISTS b_legal_entity ON ludy_hr.review_participant;
CREATE TRIGGER b_legal_entity
  BEFORE INSERT ON ludy_hr.review_participant
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.legal_entity_fill('employee_id');
ALTER TABLE ludy_hr.review_participant ENABLE ALWAYS TRIGGER b_legal_entity;

CREATE OR REPLACE FUNCTION ludy_hr.review_participant_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_emp_erased timestamptz;
BEGIN
  SELECT e.erased_at
    INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = NEW.org_id
     AND e.id = NEW.employee_id;

  IF NOT FOUND OR v_emp_erased IS NOT NULL THEN
    RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_EMPLOYEE_MISSING_OR_ERASED' USING ERRCODE = '42501';
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.review_participant_insert_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_review_participant_insert_guard ON ludy_hr.review_participant;
CREATE TRIGGER c_review_participant_insert_guard
  AFTER INSERT ON ludy_hr.review_participant
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.review_participant_insert_guard();
ALTER TABLE ludy_hr.review_participant ENABLE ALWAYS TRIGGER c_review_participant_insert_guard;

CREATE OR REPLACE FUNCTION ludy_hr.review_participant_write_guard()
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
  v_cycle_status text;
  v_is_admin boolean := false;
  v_is_self boolean := false;
  v_is_mgr boolean := false;
BEGIN
  IF v_actor IS NULL THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' OR v_org IS DISTINCT FROM OLD.org_id OR v_user IS NULL THEN
    RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_USER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.cycle_id IS DISTINCT FROM OLD.cycle_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_IMMUTABLE_COLUMN' USING ERRCODE = '23514';
  END IF;

  -- Allow no-op updated_at sweeps (e.g. RLS matrix probes).
  IF NEW.department_id IS NOT DISTINCT FROM OLD.department_id
     AND NEW.step_status IS NOT DISTINCT FROM OLD.step_status
     AND NEW.self_summary IS NOT DISTINCT FROM OLD.self_summary
     AND NEW.self_highlights IS NOT DISTINCT FROM OLD.self_highlights
     AND NEW.self_challenges IS NOT DISTINCT FROM OLD.self_challenges
     AND NEW.self_rating_band IS NOT DISTINCT FROM OLD.self_rating_band
     AND NEW.self_submitted_at IS NOT DISTINCT FROM OLD.self_submitted_at
     AND NEW.manager_summary IS NOT DISTINCT FROM OLD.manager_summary
     AND NEW.manager_strengths IS NOT DISTINCT FROM OLD.manager_strengths
     AND NEW.manager_growth IS NOT DISTINCT FROM OLD.manager_growth
     AND NEW.manager_rating_band IS NOT DISTINCT FROM OLD.manager_rating_band
     AND NEW.manager_submitted_at IS NOT DISTINCT FROM OLD.manager_submitted_at
     AND NEW.final_rating_band IS NOT DISTINCT FROM OLD.final_rating_band
     AND NEW.final_outcome IS NOT DISTINCT FROM OLD.final_outcome
     AND NEW.final_note IS NOT DISTINCT FROM OLD.final_note
     AND NEW.linked_okr_objective_ids IS NOT DISTINCT FROM OLD.linked_okr_objective_ids
     AND NEW.linked_recognition_ids IS NOT DISTINCT FROM OLD.linked_recognition_ids
     AND NEW.finalized_by IS NOT DISTINCT FROM OLD.finalized_by
     AND NEW.finalized_at IS NOT DISTINCT FROM OLD.finalized_at
     AND NEW.erased_at IS NOT DISTINCT FROM OLD.erased_at THEN
    RETURN NEW;
  END IF;

  SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = OLD.org_id
     AND m.user_id = v_user;
  v_is_admin := v_role IN ('owner', 'admin');

  SELECT e.erased_at INTO v_emp_erased
    FROM ludy_hr.payroll_employee e
   WHERE e.org_id = OLD.org_id
     AND e.id = OLD.employee_id;

  -- PDPL erasure scrub: only clearing free-text/linked PII and setting erased_at is permitted once employee.erased_at is set.
  IF v_emp_erased IS NOT NULL THEN
    IF v_is_admin
       AND NEW.erased_at IS NOT NULL
       AND NEW.department_id IS NULL
       AND NEW.step_status IS NOT DISTINCT FROM OLD.step_status
       AND NEW.self_summary IS NULL
       AND NEW.self_highlights IS NULL
       AND NEW.self_challenges IS NULL
       AND NEW.self_rating_band IS NOT DISTINCT FROM OLD.self_rating_band
       AND NEW.self_submitted_at IS NOT DISTINCT FROM OLD.self_submitted_at
       AND NEW.manager_summary IS NULL
       AND NEW.manager_strengths IS NULL
       AND NEW.manager_growth IS NULL
       AND NEW.manager_rating_band IS NOT DISTINCT FROM OLD.manager_rating_band
       AND NEW.manager_submitted_at IS NOT DISTINCT FROM OLD.manager_submitted_at
       AND NEW.final_rating_band IS NOT DISTINCT FROM OLD.final_rating_band
       AND NEW.final_outcome IS NOT DISTINCT FROM OLD.final_outcome
       AND NEW.final_note IS NULL
       AND NEW.linked_okr_objective_ids = '{}'::uuid[]
       AND NEW.linked_recognition_ids = '{}'::uuid[]
       AND NEW.finalized_by IS NOT DISTINCT FROM OLD.finalized_by
       AND NEW.finalized_at IS NOT DISTINCT FROM OLD.finalized_at
       AND (
         OLD.erased_at IS NULL
         OR OLD.department_id IS NOT NULL
         OR OLD.self_summary IS NOT NULL
         OR OLD.self_highlights IS NOT NULL
         OR OLD.self_challenges IS NOT NULL
         OR OLD.manager_summary IS NOT NULL
         OR OLD.manager_strengths IS NOT NULL
         OR OLD.manager_growth IS NOT NULL
         OR OLD.final_note IS NOT NULL
         OR pg_catalog.cardinality(OLD.linked_okr_objective_ids) > 0
         OR pg_catalog.cardinality(OLD.linked_recognition_ids) > 0
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_ERASE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;

  -- Finalized rows are immutable except PDPL erasure once payroll_employee.erased_at is set.
  IF OLD.step_status = 'finalized' THEN
    RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_FINALIZED_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  SELECT c.status INTO v_cycle_status
    FROM ludy_hr.review_cycle c
   WHERE c.org_id = OLD.org_id
     AND c.id = OLD.cycle_id;

  IF v_cycle_status IS DISTINCT FROM 'open' THEN
    RAISE EXCEPTION 'HR_REVIEW_CYCLE_NOT_OPEN' USING ERRCODE = '42501';
  END IF;

  v_is_self := ludy_hr.is_self_employee(OLD.org_id, OLD.employee_id);
  v_is_mgr := ludy_hr.is_active_dept_manager_of_employee(OLD.org_id, OLD.employee_id);

  -- Step 3: HR / Owner finalization (immutable afterwards, self-finalization forbidden).
  IF NEW.step_status = 'finalized' THEN
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'HR_REVIEW_FINALIZE_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
    IF v_is_self THEN
      RAISE EXCEPTION 'HR_REVIEW_SELF_FINALIZE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF OLD.step_status <> 'pending_final' THEN
      RAISE EXCEPTION 'HR_REVIEW_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
    IF NEW.finalized_by IS DISTINCT FROM v_user
       OR NEW.finalized_at IS NULL
       OR NEW.final_rating_band IS NULL
       OR NEW.final_outcome IS NULL THEN
      RAISE EXCEPTION 'HR_REVIEW_FINALIZE_FIELDS_REQUIRED' USING ERRCODE = '23514';
    END IF;
    IF NEW.self_summary IS DISTINCT FROM OLD.self_summary
       OR NEW.self_highlights IS DISTINCT FROM OLD.self_highlights
       OR NEW.self_challenges IS DISTINCT FROM OLD.self_challenges
       OR NEW.self_rating_band IS DISTINCT FROM OLD.self_rating_band
       OR NEW.self_submitted_at IS DISTINCT FROM OLD.self_submitted_at
       OR NEW.manager_summary IS DISTINCT FROM OLD.manager_summary
       OR NEW.manager_strengths IS DISTINCT FROM OLD.manager_strengths
       OR NEW.manager_growth IS DISTINCT FROM OLD.manager_growth
       OR NEW.manager_rating_band IS DISTINCT FROM OLD.manager_rating_band
       OR NEW.manager_submitted_at IS DISTINCT FROM OLD.manager_submitted_at THEN
      RAISE EXCEPTION 'HR_REVIEW_FINALIZE_CANNOT_MUTATE_PRIOR_STEPS' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Step 2: Manager / HR qualitative review (self-approval forbidden).
  IF NEW.step_status = 'pending_final' THEN
    IF NOT (v_is_admin OR v_is_mgr) THEN
      RAISE EXCEPTION 'HR_REVIEW_MANAGER_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_is_self THEN
      RAISE EXCEPTION 'HR_REVIEW_SELF_APPROVAL_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF OLD.step_status NOT IN ('pending_self', 'pending_manager', 'pending_final') THEN
      RAISE EXCEPTION 'HR_REVIEW_INVALID_TRANSITION' USING ERRCODE = '23514';
    END IF;
    IF NEW.manager_summary IS NULL
       OR NEW.manager_rating_band IS NULL
       OR NEW.manager_submitted_at IS NULL THEN
      RAISE EXCEPTION 'HR_REVIEW_MANAGER_FIELDS_REQUIRED' USING ERRCODE = '23514';
    END IF;
    IF NEW.self_summary IS DISTINCT FROM OLD.self_summary
       OR NEW.self_highlights IS DISTINCT FROM OLD.self_highlights
       OR NEW.self_challenges IS DISTINCT FROM OLD.self_challenges
       OR NEW.self_rating_band IS DISTINCT FROM OLD.self_rating_band
       OR NEW.self_submitted_at IS DISTINCT FROM OLD.self_submitted_at
       OR NEW.final_rating_band IS NOT NULL
       OR NEW.final_outcome IS NOT NULL
       OR NEW.final_note IS NOT NULL
       OR NEW.finalized_by IS NOT NULL
       OR NEW.finalized_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_REVIEW_MANAGER_CANNOT_MUTATE_OTHER_STEPS' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- Step 1: Linked employee self-appraisal submission.
  IF OLD.step_status = 'pending_self' AND NEW.step_status = 'pending_manager' THEN
    IF NOT v_is_self THEN
      RAISE EXCEPTION 'HR_REVIEW_SELF_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.self_summary IS NULL
       OR NEW.self_rating_band IS NULL
       OR NEW.self_submitted_at IS NULL THEN
      RAISE EXCEPTION 'HR_REVIEW_SELF_FIELDS_REQUIRED' USING ERRCODE = '23514';
    END IF;
    IF NEW.department_id IS DISTINCT FROM OLD.department_id
       OR NEW.manager_summary IS DISTINCT FROM OLD.manager_summary
       OR NEW.manager_strengths IS DISTINCT FROM OLD.manager_strengths
       OR NEW.manager_growth IS DISTINCT FROM OLD.manager_growth
       OR NEW.manager_rating_band IS DISTINCT FROM OLD.manager_rating_band
       OR NEW.manager_submitted_at IS DISTINCT FROM OLD.manager_submitted_at
       OR NEW.final_rating_band IS NOT NULL
       OR NEW.final_outcome IS NOT NULL
       OR NEW.final_note IS NOT NULL
       OR NEW.finalized_by IS NOT NULL
       OR NEW.finalized_at IS NOT NULL
       OR NEW.linked_okr_objective_ids IS DISTINCT FROM OLD.linked_okr_objective_ids
       OR NEW.linked_recognition_ids IS DISTINCT FROM OLD.linked_recognition_ids
       OR NEW.erased_at IS NOT NULL THEN
      RAISE EXCEPTION 'HR_REVIEW_SELF_CANNOT_MUTATE_OTHER_STEPS' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'HR_REVIEW_INVALID_TRANSITION' USING ERRCODE = '23514';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.review_participant_write_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_review_participant_write_guard ON ludy_hr.review_participant;
CREATE TRIGGER z_review_participant_write_guard
  BEFORE UPDATE ON ludy_hr.review_participant
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.review_participant_write_guard();
ALTER TABLE ludy_hr.review_participant ENABLE ALWAYS TRIGGER z_review_participant_write_guard;

CREATE OR REPLACE FUNCTION ludy_hr.review_participant_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'HR_REVIEW_PARTICIPANT_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.review_participant_delete_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_review_participant_delete_guard ON ludy_hr.review_participant;
CREATE TRIGGER z_review_participant_delete_guard
  BEFORE DELETE ON ludy_hr.review_participant
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.review_participant_delete_guard();
ALTER TABLE ludy_hr.review_participant ENABLE ALWAYS TRIGGER z_review_participant_delete_guard;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.review_participant');
REVOKE ALL ON TABLE ludy_hr.review_participant FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.review_participant FROM %I', r.rolname);
  END LOOP;
END $$;

GRANT SELECT, INSERT ON TABLE ludy_hr.review_participant TO ludy_tenant;
GRANT UPDATE (
  department_id,
  step_status,
  self_summary,
  self_highlights,
  self_challenges,
  self_rating_band,
  self_submitted_at,
  manager_summary,
  manager_strengths,
  manager_growth,
  manager_rating_band,
  manager_submitted_at,
  final_rating_band,
  final_outcome,
  final_note,
  linked_okr_objective_ids,
  linked_recognition_ids,
  finalized_by,
  finalized_at,
  erased_at,
  updated_at
) ON TABLE ludy_hr.review_participant TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.review_participant AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_participant_select ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY hr_review_participant_select ON ludy_hr.review_participant AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND (ludy_hr.is_self_employee(org_id, employee_id) OR ludy_hr.is_active_dept_manager_of_employee(org_id, employee_id)) '
    '      AND EXISTS (SELECT 1 FROM ludy_hr.review_cycle c WHERE c.org_id = review_participant.org_id AND c.id = review_participant.cycle_id AND c.status IN (''open'', ''closed'')))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_participant_insert ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY hr_review_participant_insert ON ludy_hr.review_participant AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_participant_update ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY hr_review_participant_update ON ludy_hr.review_participant AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND (ludy_hr.is_self_employee(org_id, employee_id) OR ludy_hr.is_active_dept_manager_of_employee(org_id, employee_id)))'
    ')) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' AND ('
    '  EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))'
    '  OR (EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = review_participant.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role = ''member'') '
    '      AND (ludy_hr.is_self_employee(org_id, employee_id) OR ludy_hr.is_active_dept_manager_of_employee(org_id, employee_id)))'
    '))';

  EXECUTE 'DROP POLICY IF EXISTS hr_review_participant_delete ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY hr_review_participant_delete ON ludy_hr.review_participant AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING (false)';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.review_participant AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.review_participant';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.review_participant AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';
END $$;
