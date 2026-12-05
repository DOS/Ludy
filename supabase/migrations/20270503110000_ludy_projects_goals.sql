-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 13 Slice 1 (#6619, parent #6617, ADR-0066): Unified Projects Goals / OKR bridge and org toggle.
-- Default OFF per org via ludy_kernel.tenant.projects_goals_enabled (boolean NOT NULL DEFAULT false).
-- Creates ludy_projects.project_goal (org-scoped) and ludy_projects.project_goal_link (project-scoped, #2604 project_visibility + project_owner_write_allowed).

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Org-level Projects Goals toggle (default OFF; owner/admin guarded)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #6619: org-level toggle for Projects Goals lives on ludy_kernel.tenant (default false), matching meeting_minutes_link and hr_overtime_require_l1
ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS projects_goals_enabled boolean NOT NULL DEFAULT false;

-- migration-lint: cross-module #6619: trigger guard on ludy_kernel.tenant restricts projects_goals_enabled updates to owner/admin in own user org context
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_projects_goals_enabled_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF NEW.projects_goals_enabled IS NOT DISTINCT FROM OLD.projects_goals_enabled THEN
    RETURN NEW;
  END IF;
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;
  v_user := ludy_kernel.ctx_user_id();
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT DISTINCT FROM 'member_briefing'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
     ) THEN
    RAISE EXCEPTION 'PROJECTS_GOALS_TOGGLE_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only an owner or admin of the org in its own user context can change projects_goals_enabled';
  END IF;
  RETURN NEW;
END $$;

-- migration-lint: cross-module #6619: trigger guard function is owned by migration role and not directly callable
REVOKE ALL ON FUNCTION ludy_kernel.tenant_projects_goals_enabled_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module #6619: attach BEFORE UPDATE guard trigger on ludy_kernel.tenant.projects_goals_enabled
DROP TRIGGER IF EXISTS tenant_projects_goals_enabled_guard ON ludy_kernel.tenant;
-- migration-lint: cross-module #6619: create BEFORE UPDATE guard trigger on ludy_kernel.tenant.projects_goals_enabled
CREATE TRIGGER tenant_projects_goals_enabled_guard
  BEFORE UPDATE OF projects_goals_enabled ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_projects_goals_enabled_guard();
-- migration-lint: cross-module #6619: ensure guard trigger always runs even under replication role
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_projects_goals_enabled_guard;

-- ---------------------------------------------------------------------------
-- 2. Org-scoped Goals table (ADR-0066 §D-1)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_goal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 200 AND title = pg_catalog.btrim(title)),
  description text CHECK (description IS NULL OR pg_catalog.length(description) <= 4000),
  quarter text CHECK (quarter IS NULL OR quarter ~ '^[0-9]{4}-Q[1-4]$'),
  target_date date,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'at_risk', 'achieved', 'archived')),
  progress_mode text NOT NULL DEFAULT 'auto_tasks' CHECK (progress_mode IN ('auto_tasks', 'auto_milestones', 'manual')),
  manual_progress_pct numeric(5,2) NOT NULL DEFAULT 0 CHECK (manual_progress_pct >= 0 AND manual_progress_pct <= 100),
  owner_user_id uuid,
  hr_okr_objective_id uuid,
  hr_okr_key_result_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_goal_owner_fk
    FOREIGN KEY (org_id, owner_user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (owner_user_id),
  CONSTRAINT project_goal_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_goal_org_status_idx
  ON ludy_projects.project_goal (org_id, status, quarter, updated_at, id);

CREATE INDEX IF NOT EXISTS project_goal_owner_idx
  ON ludy_projects.project_goal (org_id, owner_user_id)
  WHERE owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_goal_creator_idx
  ON ludy_projects.project_goal (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_goal');

REVOKE UPDATE ON ludy_projects.project_goal FROM ludy_tenant;
GRANT UPDATE (
  title,
  description,
  quarter,
  target_date,
  status,
  progress_mode,
  manual_progress_pct,
  owner_user_id,
  hr_okr_objective_id,
  hr_okr_key_result_id,
  updated_at
) ON ludy_projects.project_goal TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_goal;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_goal
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_goal_user_or_system_read ON ludy_projects.project_goal;
CREATE POLICY project_goal_user_or_system_read ON ludy_projects.project_goal
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_goal_write_insert ON ludy_projects.project_goal;
CREATE POLICY project_goal_write_insert ON ludy_projects.project_goal
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (project_goal.created_by IS NULL OR project_goal.created_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_goal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS project_goal_write_update ON ludy_projects.project_goal;
CREATE POLICY project_goal_write_update ON ludy_projects.project_goal
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_goal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND (
                 project_goal.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 OR project_goal.created_by = (SELECT ludy_kernel.ctx_user_id())
               )
             )
           )
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_goal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND (
                 project_goal.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 OR project_goal.created_by = (SELECT ludy_kernel.ctx_user_id())
               )
             )
           )
      )
    )
  );

DROP POLICY IF EXISTS project_goal_write_delete ON ludy_projects.project_goal;
CREATE POLICY project_goal_write_delete ON ludy_projects.project_goal
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_goal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND (
             m.role IN ('owner', 'admin')
             OR (
               m.role = 'member'
               AND (
                 project_goal.owner_user_id = (SELECT ludy_kernel.ctx_user_id())
                 OR project_goal.created_by = (SELECT ludy_kernel.ctx_user_id())
               )
             )
           )
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Goal <-> Project / Milestone alignment links (#2604 project_visibility)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_goal_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  goal_id uuid NOT NULL,
  project_id uuid NOT NULL,
  milestone_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_goal_link_uq UNIQUE NULLS NOT DISTINCT (org_id, goal_id, project_id, milestone_id),
  CONSTRAINT project_goal_link_goal_fk
    FOREIGN KEY (org_id, goal_id) REFERENCES ludy_projects.project_goal (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_goal_link_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_goal_link_milestone_fk
    FOREIGN KEY (org_id, project_id, milestone_id) REFERENCES ludy_projects.project_milestone (org_id, project_id, id) ON DELETE CASCADE,
  CONSTRAINT project_goal_link_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_goal_link_goal_idx
  ON ludy_projects.project_goal_link (org_id, goal_id, id);

CREATE INDEX IF NOT EXISTS project_goal_link_project_idx
  ON ludy_projects.project_goal_link (org_id, project_id, id);

CREATE INDEX IF NOT EXISTS project_goal_link_milestone_idx
  ON ludy_projects.project_goal_link (org_id, project_id, milestone_id)
  WHERE milestone_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_goal_link_creator_idx
  ON ludy_projects.project_goal_link (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_goal_link');

REVOKE UPDATE ON ludy_projects.project_goal_link FROM ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_goal_link;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_goal_link
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_goal_link;
CREATE POLICY project_visibility ON ludy_projects.project_goal_link
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_goal_link_user_only ON ludy_projects.project_goal_link;
CREATE POLICY project_goal_link_user_only ON ludy_projects.project_goal_link
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_goal_link_owner_insert ON ludy_projects.project_goal_link;
CREATE POLICY project_goal_link_owner_insert ON ludy_projects.project_goal_link
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    ludy_projects.project_owner_write_allowed(org_id, project_id)
    AND (
      (SELECT ludy_kernel.ctx_actor_type()) = 'system'
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id()))
      )
    )
  );

DROP POLICY IF EXISTS project_goal_link_owner_delete ON ludy_projects.project_goal_link;
CREATE POLICY project_goal_link_owner_delete ON ludy_projects.project_goal_link
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));
