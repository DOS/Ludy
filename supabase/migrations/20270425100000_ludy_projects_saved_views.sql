-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 12 Slice 1 (#6486, parent #6483, ADR-0065): Project-scoped saved views
-- isolated per project under #2604 project_visibility and user-or-system RLS.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_projects.project_saved_view (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 60 AND name = pg_catalog.btrim(name)),
  view_mode text NOT NULL DEFAULT 'board' CHECK (view_mode IN ('board', 'list', 'timeline', 'analytics')),
  filters jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(filters) = 'object'
    AND pg_catalog.octet_length(filters::text) <= 4096
  ),
  sort jsonb CHECK (
    sort IS NULL
    OR (pg_catalog.jsonb_typeof(sort) = 'object' AND pg_catalog.octet_length(sort::text) <= 512)
  ),
  shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS project_saved_view_name_uq
  ON ludy_projects.project_saved_view (org_id, project_id, user_id, pg_catalog.lower(name));

CREATE INDEX IF NOT EXISTS project_saved_view_member_idx
  ON ludy_projects.project_saved_view (org_id, user_id);

CREATE INDEX IF NOT EXISTS project_saved_view_project_idx
  ON ludy_projects.project_saved_view (org_id, project_id, shared, updated_at, id);

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_saved_view');

REVOKE UPDATE ON ludy_projects.project_saved_view FROM ludy_tenant;
GRANT UPDATE (name, view_mode, filters, sort, shared, updated_at)
  ON ludy_projects.project_saved_view TO ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_saved_view;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_saved_view;
CREATE POLICY project_visibility ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_saved_view_user_only ON ludy_projects.project_saved_view;
CREATE POLICY project_saved_view_user_only ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_saved_view_read ON ludy_projects.project_saved_view;
CREATE POLICY project_saved_view_read ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    user_id = (SELECT ludy_kernel.ctx_user_id())
    OR (shared AND (SELECT ludy_kernel.ctx_actor_type()) = 'user')
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
  );

DROP POLICY IF EXISTS project_saved_view_insert ON ludy_projects.project_saved_view;
CREATE POLICY project_saved_view_insert ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (
      user_id = (SELECT ludy_kernel.ctx_user_id())
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    )
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
  );

DROP POLICY IF EXISTS project_saved_view_update ON ludy_projects.project_saved_view;
CREATE POLICY project_saved_view_update ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (
      user_id = (SELECT ludy_kernel.ctx_user_id())
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    )
    OR (
      shared
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_saved_view.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
    )
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
  )
  WITH CHECK (
    (
      user_id = (SELECT ludy_kernel.ctx_user_id())
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    )
    OR (
      shared
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_saved_view.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
    )
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
  );

DROP POLICY IF EXISTS project_saved_view_delete ON ludy_projects.project_saved_view;
CREATE POLICY project_saved_view_delete ON ludy_projects.project_saved_view
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (
      user_id = (SELECT ludy_kernel.ctx_user_id())
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    )
    OR (
      shared
      AND (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_saved_view.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin')
      )
    )
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
  );
