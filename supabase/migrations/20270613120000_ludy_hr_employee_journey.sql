-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 36-3 (#13685): Visual Onboarding Day 1-90 & Exit Checklist Journey.
-- Own-module ludy_hr migration: zero ludy_kernel edits, zero org_purge restatement
-- (org_id and employee_id FKs use ON DELETE CASCADE so org_purge cascades cleanly).
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_hr.employee_journey_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  legal_entity_id uuid NOT NULL,
  employee_id uuid NOT NULL,
  journey_kind text NOT NULL CHECK (journey_kind IN ('onboarding', 'exit')),
  milestone text NOT NULL CHECK (milestone IN ('day_1', 'day_30', 'day_60', 'day_90', 'exit')),
  category text NOT NULL CHECK (
    category IN (
      'paperwork',
      'access_it',
      'equipment',
      'orientation',
      'training',
      'compliance',
      'feedback',
      'goals',
      'knowledge_transfer',
      'final_pay',
      'offboarding_admin'
    )
  ),
  template_key text NULL CHECK (
    template_key IS NULL OR pg_catalog.char_length(pg_catalog.btrim(template_key)) BETWEEN 1 AND 80
  ),
  title text NOT NULL CHECK (
    pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 160
  ),
  description text NULL CHECK (
    description IS NULL OR pg_catalog.char_length(pg_catalog.btrim(description)) BETWEEN 1 AND 600
  ),
  owner_role text NOT NULL DEFAULT 'hr' CHECK (
    owner_role IN ('hr', 'manager', 'it', 'employee', 'finance')
  ),
  assigned_user_id uuid NULL,
  due_on date NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed')),
  is_sensitive boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 10000),
  completed_at timestamptz NULL,
  completed_by uuid NULL,
  created_by uuid NULL DEFAULT ludy_kernel.ctx_user_id(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT employee_journey_item_milestone_kind_ck CHECK (
    (journey_kind = 'onboarding' AND milestone IN ('day_1', 'day_30', 'day_60', 'day_90'))
    OR (journey_kind = 'exit' AND milestone = 'exit')
  ),
  CONSTRAINT employee_journey_item_completed_ck CHECK (
    (status = 'completed' AND completed_at IS NOT NULL)
    OR (status = 'pending' AND completed_at IS NULL AND completed_by IS NULL)
  ),
  CONSTRAINT employee_journey_item_entity_fk FOREIGN KEY (org_id, legal_entity_id)
    REFERENCES ludy_kernel.legal_entity (org_id, id) ON DELETE CASCADE,
  CONSTRAINT employee_journey_item_employee_entity_fk FOREIGN KEY (org_id, legal_entity_id, employee_id)
    REFERENCES ludy_hr.payroll_employee (org_id, legal_entity_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS employee_journey_item_template_uq
  ON ludy_hr.employee_journey_item (org_id, employee_id, journey_kind, template_key)
  WHERE template_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS employee_journey_item_emp_idx
  ON ludy_hr.employee_journey_item (org_id, legal_entity_id, employee_id, journey_kind, milestone, sort_order);

CREATE INDEX IF NOT EXISTS employee_journey_item_due_idx
  ON ludy_hr.employee_journey_item (org_id, legal_entity_id, status, due_on)
  WHERE status = 'pending' AND due_on IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_hr.employee_journey_item_write_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user_id uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF v_actor_type = 'user' THEN
      IF NEW.created_by IS NULL OR NEW.created_by IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'HR_JOURNEY_CREATED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
      IF NEW.status = 'completed' AND (NEW.completed_by IS NULL OR NEW.completed_by IS DISTINCT FROM v_user_id) THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
    END IF;
    IF NEW.assigned_user_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member tm
       WHERE tm.org_id = NEW.org_id
         AND tm.user_id = NEW.assigned_user_id
    ) THEN
      RAISE EXCEPTION 'HR_JOURNEY_ASSIGNEE_NOT_IN_ORG' USING ERRCODE = '23503';
    END IF;
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- UPDATE: identity, scope, and template metadata are immutable.
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.legal_entity_id IS DISTINCT FROM OLD.legal_entity_id
     OR NEW.employee_id IS DISTINCT FROM OLD.employee_id
     OR NEW.journey_kind IS DISTINCT FROM OLD.journey_kind
     OR NEW.milestone IS DISTINCT FROM OLD.milestone
     OR NEW.category IS DISTINCT FROM OLD.category
     OR NEW.template_key IS DISTINCT FROM OLD.template_key
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'HR_JOURNEY_IMMUTABLE_FIELD' USING ERRCODE = '42501';
  END IF;

  IF NEW.assigned_user_id IS DISTINCT FROM OLD.assigned_user_id
     AND NEW.assigned_user_id IS NOT NULL
     AND NOT EXISTS (
       SELECT 1
         FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = NEW.org_id
          AND tm.user_id = NEW.assigned_user_id
     ) THEN
    RAISE EXCEPTION 'HR_JOURNEY_ASSIGNEE_NOT_IN_ORG' USING ERRCODE = '23503';
  END IF;

  IF v_actor_type = 'user' THEN
    IF NEW.status = 'completed' AND OLD.status <> 'completed' THEN
      IF NEW.completed_by IS NULL OR NEW.completed_by IS DISTINCT FROM v_user_id THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_BY_MISMATCH' USING ERRCODE = '42501';
      END IF;
      IF NEW.completed_at IS NULL THEN
        NEW.completed_at := pg_catalog.now();
      END IF;
    ELSIF NEW.status = 'completed' AND OLD.status = 'completed' THEN
      IF NEW.completed_by IS DISTINCT FROM OLD.completed_by
         OR NEW.completed_at IS DISTINCT FROM OLD.completed_at THEN
        RAISE EXCEPTION 'HR_JOURNEY_COMPLETED_IMMUTABLE' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION ludy_hr.employee_journey_item_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.employee_journey_item_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_employee_journey_item_write_guard ON ludy_hr.employee_journey_item;
CREATE TRIGGER z_employee_journey_item_write_guard
  BEFORE INSERT OR UPDATE ON ludy_hr.employee_journey_item
  FOR EACH ROW EXECUTE FUNCTION ludy_hr.employee_journey_item_write_guard();
ALTER TABLE ludy_hr.employee_journey_item ENABLE ALWAYS TRIGGER z_employee_journey_item_write_guard;

DROP TRIGGER IF EXISTS append_only_truncate ON ludy_hr.employee_journey_item;
CREATE TRIGGER append_only_truncate
  BEFORE TRUNCATE ON ludy_hr.employee_journey_item
  FOR EACH STATEMENT EXECUTE FUNCTION ludy_kernel.reject_mutation();
ALTER TABLE ludy_hr.employee_journey_item ENABLE ALWAYS TRIGGER append_only_truncate;

SELECT ludy_kernel.apply_tenant_rls('ludy_hr.employee_journey_item');
SELECT ludy_kernel.agent_write_guard_install('ludy_hr.employee_journey_item');

REVOKE ALL ON TABLE ludy_hr.employee_journey_item FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_hr.employee_journey_item FROM %I', v_role);
  END LOOP;
END $$;

GRANT SELECT, INSERT, DELETE ON TABLE ludy_hr.employee_journey_item TO ludy_tenant;
GRANT UPDATE (
  title,
  description,
  owner_role,
  assigned_user_id,
  due_on,
  status,
  is_sensitive,
  sort_order,
  completed_at,
  completed_by,
  updated_at
) ON TABLE ludy_hr.employee_journey_item TO ludy_tenant;

DO $$
BEGIN
  EXECUTE 'DROP POLICY IF EXISTS le_scope ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY le_scope ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])) '
    'WITH CHECK (''*'' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]) OR legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]))';

  EXECUTE 'DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY mcp_sealed_closed ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'') '
    'WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> ''kind''), 4) IS DISTINCT FROM ''mcp_'')';

  EXECUTE 'DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY member_vy_sealed_closed ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR ALL TO ludy_tenant '
    'USING (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'') '
    'WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> ''kind'') IS DISTINCT FROM ''member_vy'')';

  EXECUTE 'DROP POLICY IF EXISTS employee_journey_item_select ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY employee_journey_item_select ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR SELECT TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND ('
    '    EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_journey_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')) '
    '    OR (employee_journey_item.is_sensitive = false AND ludy_hr.is_self_employee(employee_journey_item.org_id, employee_journey_item.employee_id))'
    '  ))';

  EXECUTE 'DROP POLICY IF EXISTS employee_journey_item_insert ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY employee_journey_item_insert ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR INSERT TO ludy_tenant '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND created_by IS NOT NULL '
    '  AND created_by = (SELECT ludy_kernel.ctx_user_id()) '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_journey_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS employee_journey_item_update ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY employee_journey_item_update ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR UPDATE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_journey_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin''))) '
    'WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_journey_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';

  EXECUTE 'DROP POLICY IF EXISTS employee_journey_item_delete ON ludy_hr.employee_journey_item';
  EXECUTE
    'CREATE POLICY employee_journey_item_delete ON ludy_hr.employee_journey_item AS RESTRICTIVE FOR DELETE TO ludy_tenant '
    'USING ((SELECT ludy_kernel.ctx_actor_type()) = ''user'' '
    '  AND EXISTS (SELECT 1 FROM ludy_kernel.tenant_member tm WHERE tm.org_id = employee_journey_item.org_id AND tm.user_id = (SELECT ludy_kernel.ctx_user_id()) AND tm.role IN (''owner'', ''admin'')))';
END $$;
