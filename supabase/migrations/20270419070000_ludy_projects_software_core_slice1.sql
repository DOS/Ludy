-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 11 Slice 1 (#6339, parent #6290, ADR-0064): Priority, Issue Type, Project Labels & Milestones.
-- Adds project_label, project_milestone, project_task_label and extends ludy_projects.project_task with
-- priority, issue_type, and milestone_id (ZERO DDL on ludy_kernel.task). Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Recursion-free helper for project owner / org owner / org admin writes
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.project_owner_write_allowed(
  p_org_id uuid,
  p_project_id uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT COALESCE(
    ctx.org_id IS NOT NULL
    AND p_org_id IS NOT NULL
    AND p_project_id IS NOT NULL
    AND p_org_id = ctx.org_id
    AND ctx.actor IS NOT NULL
    AND (
      ctx.actor = 'system'
      OR (
        ctx.actor = 'user'
        AND EXISTS (
          SELECT 1
          FROM (SELECT ludy_kernel.ctx_user_id() AS uid) u
          WHERE u.uid IS NOT NULL
            AND (
              EXISTS (
                SELECT 1
                FROM ludy_projects.project p
                WHERE p.org_id = p_org_id
                  AND p.id = p_project_id
                  AND p.owner_user_id = u.uid
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_kernel.tenant_member tm
                WHERE tm.org_id = p_org_id
                  AND tm.user_id = u.uid
                  AND tm.role IN ('owner', 'admin')
              )
            )
        )
      )
    ),
    false
  )
  FROM (
    SELECT ludy_kernel.ctx_org_id() AS org_id,
           ludy_kernel.ctx_actor_type() AS actor
  ) ctx
$$;
REVOKE ALL ON FUNCTION ludy_projects.project_owner_write_allowed(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.project_owner_write_allowed(uuid, uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Composite unique key on ludy_projects.project_task for same-project FKs
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_org_project_id_uq'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_org_project_id_uq UNIQUE (org_id, project_id, id);
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.project_milestone (deliverable milestones per project)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_milestone (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 120 AND name = pg_catalog.btrim(name)),
  description text CHECK (description IS NULL OR pg_catalog.length(description) <= 2000),
  target_on date,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'archived')),
  sort_key text COLLATE "C" NOT NULL CHECK (sort_key ~ '^[0-9A-Za-z]{1,200}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_milestone_org_project_id_uq UNIQUE (org_id, project_id, id),
  CONSTRAINT project_milestone_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_milestone_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE UNIQUE INDEX IF NOT EXISTS project_milestone_active_name_uq
  ON ludy_projects.project_milestone (org_id, project_id, pg_catalog.lower(name))
  WHERE status <> 'archived';
CREATE INDEX IF NOT EXISTS project_milestone_project_idx
  ON ludy_projects.project_milestone (org_id, project_id, sort_key, id);
CREATE INDEX IF NOT EXISTS project_milestone_creator_idx
  ON ludy_projects.project_milestone (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_milestone');
REVOKE UPDATE ON ludy_projects.project_milestone FROM ludy_tenant;
GRANT UPDATE (name, description, target_on, status, sort_key, updated_at)
  ON ludy_projects.project_milestone TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_milestone;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_milestone;
CREATE POLICY project_visibility ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_milestone_user_or_system_read ON ludy_projects.project_milestone;
CREATE POLICY project_milestone_user_or_system_read ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_milestone_owner_insert ON ludy_projects.project_milestone;
CREATE POLICY project_milestone_owner_insert ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_milestone_owner_update ON ludy_projects.project_milestone;
CREATE POLICY project_milestone_owner_update ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_milestone_owner_delete ON ludy_projects.project_milestone;
CREATE POLICY project_milestone_owner_delete ON ludy_projects.project_milestone
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

-- ---------------------------------------------------------------------------
-- 4. Extend ludy_projects.project_task (priority, issue_type, milestone_id)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_task
  ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS issue_type text NOT NULL DEFAULT 'task',
  ADD COLUMN IF NOT EXISTS milestone_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_priority_ck'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_priority_ck
      CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_issue_type_ck'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_issue_type_ck
      CHECK (issue_type IN ('task', 'bug', 'feature', 'improvement'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_milestone_fk'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_milestone_fk
      FOREIGN KEY (org_id, project_id, milestone_id)
      REFERENCES ludy_projects.project_milestone (org_id, project_id, id)
      ON DELETE SET NULL (milestone_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_task_milestone_idx
  ON ludy_projects.project_task (org_id, project_id, milestone_id)
  WHERE milestone_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS project_task_priority_type_idx
  ON ludy_projects.project_task (org_id, project_id, priority, issue_type);

-- ---------------------------------------------------------------------------
-- 5. ludy_projects.project_label (scoped per-project labels)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_label (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 50 AND name = pg_catalog.btrim(name)),
  color_token text NOT NULL DEFAULT 'neutral' CHECK (
    color_token IN (
      'neutral', 'primary', 'warning', 'proposal', 'success', 'destructive',
      'label-red', 'label-orange', 'label-yellow', 'label-green',
      'label-teal', 'label-blue', 'label-purple', 'label-pink'
    )
  ),
  description text CHECK (description IS NULL OR pg_catalog.length(description) <= 300),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_label_org_project_id_uq UNIQUE (org_id, project_id, id),
  CONSTRAINT project_label_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS project_label_name_uq
  ON ludy_projects.project_label (org_id, project_id, pg_catalog.lower(name));
CREATE INDEX IF NOT EXISTS project_label_project_idx
  ON ludy_projects.project_label (org_id, project_id, created_at, id);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_label');
REVOKE UPDATE ON ludy_projects.project_label FROM ludy_tenant;
GRANT UPDATE (name, color_token, description)
  ON ludy_projects.project_label TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_label;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_label
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_label;
CREATE POLICY project_visibility ON ludy_projects.project_label
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_label_user_or_system_read ON ludy_projects.project_label;
CREATE POLICY project_label_user_or_system_read ON ludy_projects.project_label
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

-- ---------------------------------------------------------------------------
-- 6. ludy_projects.project_task_label (same-project task <-> label links)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_task_label (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  project_task_id uuid NOT NULL,
  label_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_task_label_uq UNIQUE (org_id, project_task_id, label_id),
  CONSTRAINT project_task_label_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_task_label_task_fk
    FOREIGN KEY (org_id, project_id, project_task_id) REFERENCES ludy_projects.project_task (org_id, project_id, id) ON DELETE CASCADE,
  CONSTRAINT project_task_label_label_fk
    FOREIGN KEY (org_id, project_id, label_id) REFERENCES ludy_projects.project_label (org_id, project_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS project_task_label_project_idx
  ON ludy_projects.project_task_label (org_id, project_id, label_id);
CREATE INDEX IF NOT EXISTS project_task_label_task_idx
  ON ludy_projects.project_task_label (org_id, project_id, project_task_id);
CREATE INDEX IF NOT EXISTS project_task_label_label_idx
  ON ludy_projects.project_task_label (org_id, project_id, label_id, project_task_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_task_label');
REVOKE UPDATE ON ludy_projects.project_task_label FROM ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_task_label;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_task_label
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_task_label;
CREATE POLICY project_visibility ON ludy_projects.project_task_label
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_task_label_user_or_system_read ON ludy_projects.project_task_label;
CREATE POLICY project_task_label_user_or_system_read ON ludy_projects.project_task_label
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));
