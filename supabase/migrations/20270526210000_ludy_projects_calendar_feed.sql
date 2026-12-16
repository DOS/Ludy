-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 23 Slice 2 (#9409, Refs #9407): Project Calendar .ics / webcal:// subscription feed.
--   * ludy_projects.project_calendar_feed: per-(org_id, project_id, member_id) rotatable SHA-256 token hash,
--     privacy_masked (DEFAULT true per ADR-0037), include_milestones (DEFAULT true), include_tasks (DEFAULT true),
--     revoked_at, #2604 project_visibility RESTRICTIVE policy, member-owned RLS (AUTHOR_ONLY 'false'),
--     column-level UPDATE grants, REVOKE DELETE, non-template project trigger, and auto-revoke on project_member delete.
--   * ludy_projects.public_page_org: extend with 'project_calendar_feed' branch (preserving portal_link + project_intake_form).
--   * ludy_projects.project_calendar_feed_events(text): SECURITY DEFINER (ludy_app EXECUTE only) enforcing active tenant,
--     org_app_on('projects'), non-revoked token, active org member not disabled, non-template project, private project
--     visibility, legal-entity scope for tasks, and SQL-level NULL title masking when privacy_masked = true.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_projects.project_calendar_feed (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  member_id uuid NOT NULL,
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  privacy_masked boolean NOT NULL DEFAULT true,
  include_milestones boolean NOT NULL DEFAULT true,
  include_tasks boolean NOT NULL DEFAULT true,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_calendar_feed_token_uq UNIQUE (token_sha256),
  CONSTRAINT project_calendar_feed_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_calendar_feed_member_fk
    FOREIGN KEY (org_id, member_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE CASCADE
);

-- Non-partial G3 FK indexes on (org_id, project_id) and (org_id, member_id), plus active feed lookup index.
CREATE INDEX IF NOT EXISTS project_calendar_feed_org_project_idx
  ON ludy_projects.project_calendar_feed (org_id, project_id);
CREATE INDEX IF NOT EXISTS project_calendar_feed_org_member_idx
  ON ludy_projects.project_calendar_feed (org_id, member_id);
CREATE INDEX IF NOT EXISTS project_calendar_feed_live_idx
  ON ludy_projects.project_calendar_feed (org_id, project_id, member_id)
  WHERE revoked_at IS NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_calendar_feed');
REVOKE UPDATE, DELETE ON TABLE ludy_projects.project_calendar_feed FROM ludy_tenant;
GRANT UPDATE (privacy_masked, include_milestones, include_tasks, revoked_at, updated_at)
  ON TABLE ludy_projects.project_calendar_feed TO ludy_tenant;

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_calendar_feed;
CREATE POLICY project_visibility ON ludy_projects.project_calendar_feed
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_calendar_feed_select ON ludy_projects.project_calendar_feed;
CREATE POLICY project_calendar_feed_select ON ludy_projects.project_calendar_feed
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND member_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = project_calendar_feed.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS project_calendar_feed_insert ON ludy_projects.project_calendar_feed;
CREATE POLICY project_calendar_feed_insert ON ludy_projects.project_calendar_feed
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND member_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = project_calendar_feed.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS project_calendar_feed_update ON ludy_projects.project_calendar_feed;
CREATE POLICY project_calendar_feed_update ON ludy_projects.project_calendar_feed
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND member_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = project_calendar_feed.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'user'
    AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
    AND member_id = (SELECT ludy_kernel.ctx_user_id())
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = project_calendar_feed.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

-- AFTER trigger so cross-org RLS failures always surface as 42501 first.
CREATE OR REPLACE FUNCTION ludy_projects.project_calendar_feed_not_on_template()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_is_template boolean;
BEGIN
  SELECT p.is_template INTO v_is_template
  FROM ludy_projects.project p
  WHERE p.org_id = NEW.org_id
    AND p.id = NEW.project_id
  FOR SHARE;
  IF v_is_template IS TRUE THEN
    RAISE EXCEPTION 'PROJECT_NOT_FOUND' USING ERRCODE = '22023';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_not_on_template()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_not_on_template() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_calendar_feed_not_on_template_tr ON ludy_projects.project_calendar_feed;
CREATE TRIGGER project_calendar_feed_not_on_template_tr
  AFTER INSERT OR UPDATE OF project_id ON ludy_projects.project_calendar_feed
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_calendar_feed_not_on_template();

-- Immediately revoke active project calendar feeds when a member is removed from a private project.
CREATE OR REPLACE FUNCTION ludy_projects.project_calendar_feed_revoke_on_member_remove()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE ludy_projects.project_calendar_feed f
  SET revoked_at = pg_catalog.now(),
      updated_at = pg_catalog.now()
  FROM ludy_projects.project p
  WHERE f.org_id = OLD.org_id
    AND f.project_id = OLD.project_id
    AND f.member_id = OLD.user_id
    AND f.revoked_at IS NULL
    AND p.org_id = f.org_id
    AND p.id = f.project_id
    AND p.visibility = 'private';
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_revoke_on_member_remove()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_revoke_on_member_remove() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_calendar_feed_revoke_on_member_remove_tr ON ludy_projects.project_member;
CREATE TRIGGER project_calendar_feed_revoke_on_member_remove_tr
  AFTER DELETE ON ludy_projects.project_member
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_calendar_feed_revoke_on_member_remove();

-- Immediately revoke excluded non-members' active calendar feeds when an org project becomes private.
CREATE OR REPLACE FUNCTION ludy_projects.project_calendar_feed_revoke_on_private()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.visibility IS DISTINCT FROM NEW.visibility AND NEW.visibility = 'private' THEN
    UPDATE ludy_projects.project_calendar_feed f
    SET revoked_at = pg_catalog.now(),
        updated_at = pg_catalog.now()
    WHERE f.org_id = NEW.org_id
      AND f.project_id = NEW.id
      AND f.revoked_at IS NULL
      AND f.member_id IS DISTINCT FROM NEW.owner_user_id
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        WHERE tm.org_id = f.org_id
          AND tm.user_id = f.member_id
          AND tm.role IN ('owner', 'admin')
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_projects.project_member pm
        WHERE pm.org_id = f.org_id
          AND pm.project_id = f.project_id
          AND pm.user_id = f.member_id
      );
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_revoke_on_private()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_revoke_on_private() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS project_calendar_feed_revoke_on_private_tr ON ludy_projects.project;
CREATE TRIGGER project_calendar_feed_revoke_on_private_tr
  AFTER UPDATE OF visibility ON ludy_projects.project
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_calendar_feed_revoke_on_private();

-- Extend public_page_org with 'project_calendar_feed' while preserving 'portal_link' and 'project_intake_form'.
CREATE OR REPLACE FUNCTION ludy_projects.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_token_hash text;
BEGIN
  IF p_kind = 'portal_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.portal_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = l.org_id
     AND p.id = l.project_id
     AND p.is_template = false
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = l.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = l.created_by
        )
      );
    RETURN v_org;
  ELSIF p_kind = 'project_intake_form' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.project_intake_form f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = f.org_id
     AND p.id = f.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = f.org_id
     AND tm.user_id = f.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE f.token_hash = v_token_hash
      AND f.revoked_at IS NULL
      AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = f.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = f.created_by
        )
      );
    IF v_org IS NOT NULL THEN
      RETURN v_org;
    END IF;
    SELECT t.org_id INTO v_org
    FROM ludy_projects.portal_link l
    JOIN ludy_kernel.tenant t
      ON t.org_id = l.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = l.org_id
     AND p.id = l.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = l.org_id
     AND tm.user_id = l.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE l.token_hash = v_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (l.allowed_emails IS NULL OR pg_catalog.cardinality(l.allowed_emails) = 0)
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = l.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = l.created_by
        )
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_projects.project_intake_form f
        JOIN ludy_kernel.tenant_member ftm
          ON ftm.org_id = f.org_id
         AND ftm.user_id = f.created_by
        JOIN ludy_kernel.user_account fu
          ON fu.id = ftm.user_id
         AND fu.disabled_at IS NULL
        WHERE f.org_id = l.org_id
          AND f.project_id = l.project_id
          AND f.revoked_at IS NULL
          AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
          AND (
            p.visibility = 'org'
            OR ftm.role IN ('owner', 'admin')
            OR p.owner_user_id = f.created_by
            OR EXISTS (
              SELECT 1
              FROM ludy_projects.project_member pm2
              WHERE pm2.org_id = p.org_id
                AND pm2.project_id = p.id
                AND pm2.user_id = f.created_by
            )
          )
      );
    RETURN v_org;
  ELSIF p_kind = 'project_calendar_feed' THEN
    IF p_key IS NULL OR pg_catalog.length(p_key) <> 43 OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_projects.project_calendar_feed f
    JOIN ludy_kernel.tenant t
      ON t.org_id = f.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'projects')
    JOIN ludy_projects.project p
      ON p.org_id = f.org_id
     AND p.id = f.project_id
     AND p.is_template = false
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = f.org_id
     AND tm.user_id = f.member_id
     AND tm.role IN ('owner', 'admin', 'member', 'viewer')
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE f.token_sha256 = v_token_hash
      AND f.revoked_at IS NULL
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = f.member_id
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = f.member_id
        )
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown projects public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.public_page_org(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.public_page_org(text, text) TO ludy_app;

-- Per-project member ICS calendar feed events (ADR-0037 + ADR-0053):
-- - Enforces active tenant, org_app_on('projects'), non-revoked SHA-256 token, active member (not disabled),
--   non-template project, private project visibility, and task legal-entity scope.
-- - Masks projectName, milestone names, and task titles to NULL inside SQL when privacy_masked = true.
CREATE OR REPLACE FUNCTION ludy_projects.project_calendar_feed_events(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_feed ludy_projects.project_calendar_feed;
  v_tenant ludy_kernel.tenant;
  v_project ludy_projects.project;
  v_member ludy_kernel.tenant_member;
  v_disabled_at timestamptz;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT f.* INTO v_feed
  FROM ludy_projects.project_calendar_feed f
  WHERE f.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_feed.id IS NULL OR v_feed.revoked_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_feed.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT tm.* INTO v_member
  FROM ludy_kernel.tenant_member tm
  WHERE tm.org_id = v_feed.org_id
    AND tm.user_id = v_feed.member_id
    AND tm.role IN ('owner', 'admin', 'member', 'viewer');
  IF v_member.user_id IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT u.disabled_at INTO v_disabled_at
  FROM ludy_kernel.user_account u
  WHERE u.id = v_member.user_id;
  IF NOT FOUND OR v_disabled_at IS NOT NULL THEN
    RETURN NULL;
  END IF;
  SELECT p.* INTO v_project
  FROM ludy_projects.project p
  WHERE p.org_id = v_feed.org_id
    AND p.id = v_feed.project_id
    AND p.is_template = false;
  IF v_project.id IS NULL THEN
    RETURN NULL;
  END IF;
  IF NOT COALESCE(
    v_project.visibility = 'org'
    OR v_member.role IN ('owner', 'admin')
    OR v_project.owner_user_id = v_feed.member_id
    OR EXISTS (
      SELECT 1
      FROM ludy_projects.project_member pm
      WHERE pm.org_id = v_project.org_id
        AND pm.project_id = v_project.id
        AND pm.user_id = v_feed.member_id
    ),
    false
  ) THEN
    RETURN NULL;
  END IF;

  RETURN (
    WITH ms AS (
      SELECT
        m.id,
        pg_catalog.to_char(m.target_on, 'YYYY-MM-DD') AS target_on_str,
        m.status,
        m.sort_key,
        CASE WHEN v_feed.privacy_masked THEN NULL ELSE m.name END AS name
      FROM ludy_projects.project_milestone m
      WHERE v_feed.include_milestones = true
        AND m.org_id = v_feed.org_id
        AND m.project_id = v_feed.project_id
        AND m.status <> 'archived'
        AND m.target_on IS NOT NULL
      ORDER BY m.target_on ASC, m.sort_key ASC, m.id ASC
      LIMIT 250
    ),
    ts AS (
      SELECT
        k.id,
        k.due,
        k.status,
        k.tainted,
        pt.priority,
        CASE WHEN v_feed.privacy_masked THEN NULL ELSE k.title END AS title
      FROM ludy_projects.project_task pt
      JOIN ludy_kernel.task k
        ON k.org_id = pt.org_id
       AND k.id = pt.task_id
      WHERE v_feed.include_tasks = true
        AND pt.org_id = v_feed.org_id
        AND pt.project_id = v_feed.project_id
        AND k.due IS NOT NULL
        AND k.status NOT IN ('done', 'cancelled')
        AND k.due >= (pg_catalog.now() - interval '90 days')
        AND k.due <= (pg_catalog.now() + interval '365 days')
        AND (
          k.legal_entity_id IS NULL
          OR v_member.role IN ('owner', 'admin')
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = v_feed.org_id
              AND ra.user_id = v_feed.member_id
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = v_feed.org_id
              AND ra.user_id = v_feed.member_id
              AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = k.legal_entity_id)
          )
        )
      ORDER BY k.due ASC, k.id ASC
      LIMIT 500
    )
    SELECT pg_catalog.jsonb_build_object(
      'slug', v_tenant.slug,
      'projectId', v_project.id,
      'projectName', CASE WHEN v_feed.privacy_masked THEN NULL ELSE v_project.name END,
      'privacyMasked', v_feed.privacy_masked,
      'includeMilestones', v_feed.include_milestones,
      'includeTasks', v_feed.include_tasks,
      'milestones', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'id', ms.id,
          'targetOn', ms.target_on_str,
          'status', ms.status,
          'name', ms.name
        ) ORDER BY ms.target_on_str ASC, ms.sort_key ASC, ms.id ASC)
        FROM ms
      ), '[]'::jsonb),
      'tasks', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'id', ts.id,
          'due', ts.due,
          'status', ts.status,
          'priority', ts.priority,
          'tainted', ts.tainted,
          'title', ts.title
        ) ORDER BY ts.due ASC, ts.id ASC)
        FROM ts
      ), '[]'::jsonb)
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_events(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_calendar_feed_events(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.project_calendar_feed_events(text) TO ludy_app;
