-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 11 Slice 2 (#6340, parent #6290, ADR-0064): Real Sub-issues on parent_project_task_id, Issue Templates & Isolated Task Attachments.
-- Extends ludy_projects.project_task (ZERO DDL on ludy_kernel.task) and adds project_issue_template, task_attachment, and MACHINERY task_attachment_blob_cleanup.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.project_task: composite target + 1-level sub-issue FK & cap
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
      AND con.conname = 'project_task_org_project_id_task_uq'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_org_project_id_task_uq UNIQUE (org_id, project_id, id, task_id);
  END IF;
END $$;

ALTER TABLE ludy_projects.project_task
  ADD COLUMN IF NOT EXISTS parent_project_task_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_not_self_parent_chk'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_not_self_parent_chk
      CHECK (parent_project_task_id IS DISTINCT FROM id);
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint con
    JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'ludy_projects'
      AND c.relname = 'project_task'
      AND con.conname = 'project_task_parent_fk'
  ) THEN
    ALTER TABLE ludy_projects.project_task
      ADD CONSTRAINT project_task_parent_fk
      FOREIGN KEY (org_id, project_id, parent_project_task_id)
      REFERENCES ludy_projects.project_task (org_id, project_id, id)
      ON DELETE SET NULL (parent_project_task_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_task_parent_idx
  ON ludy_projects.project_task (org_id, project_id, parent_project_task_id)
  WHERE parent_project_task_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_projects.project_task_parent_depth_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_grandparent_id uuid;
BEGIN
  IF NEW.parent_project_task_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.parent_project_task_id = NEW.id THEN
    RAISE EXCEPTION 'SUB_ISSUE_DEPTH_EXCEEDED' USING ERRCODE = 'P0001';
  END IF;

  SELECT pt.parent_project_task_id
    INTO v_grandparent_id
    FROM ludy_projects.project_task pt
   WHERE pt.org_id = NEW.org_id
     AND pt.project_id = NEW.project_id
     AND pt.id = NEW.parent_project_task_id
   FOR SHARE;

  IF v_grandparent_id IS NOT NULL THEN
    RAISE EXCEPTION 'SUB_ISSUE_DEPTH_EXCEEDED' USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    PERFORM 1
      FROM ludy_projects.project_task child
     WHERE child.org_id = NEW.org_id
       AND child.project_id = OLD.project_id
       AND child.parent_project_task_id = OLD.id
     LIMIT 1
     FOR SHARE;
    IF FOUND THEN
      RAISE EXCEPTION 'PARENT_HAS_SUB_ISSUES' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_task_parent_depth_check()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_task_parent_depth ON ludy_projects.project_task;
CREATE TRIGGER project_task_parent_depth
  BEFORE INSERT OR UPDATE OF parent_project_task_id, project_id ON ludy_projects.project_task
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_task_parent_depth_check();

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.project_issue_template (per-project single-issue templates)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_issue_template (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 120 AND name = pg_catalog.btrim(name)),
  issue_type text NOT NULL DEFAULT 'task' CHECK (issue_type IN ('task', 'bug', 'feature', 'improvement')),
  default_priority text NOT NULL DEFAULT 'none' CHECK (default_priority IN ('none', 'low', 'medium', 'high', 'urgent')),
  default_label_ids uuid[] NOT NULL DEFAULT '{}'::uuid[] CHECK (pg_catalog.cardinality(default_label_ids) <= 10),
  title_prefix text CHECK (title_prefix IS NULL OR (pg_catalog.length(title_prefix) BETWEEN 1 AND 40 AND title_prefix = pg_catalog.btrim(title_prefix))),
  body_template text CHECK (body_template IS NULL OR pg_catalog.length(body_template) <= 4000),
  sort_key text COLLATE "C" NOT NULL CHECK (sort_key ~ '^[0-9A-Za-z]{1,200}$'),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_issue_template_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_issue_template_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE UNIQUE INDEX IF NOT EXISTS project_issue_template_name_uq
  ON ludy_projects.project_issue_template (org_id, project_id, pg_catalog.lower(name));
CREATE INDEX IF NOT EXISTS project_issue_template_project_idx
  ON ludy_projects.project_issue_template (org_id, project_id, sort_key, id);
CREATE INDEX IF NOT EXISTS project_issue_template_creator_idx
  ON ludy_projects.project_issue_template (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_issue_template');

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_issue_template;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_issue_template;
CREATE POLICY project_visibility ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_issue_template_user_or_system_read ON ludy_projects.project_issue_template;
CREATE POLICY project_issue_template_user_or_system_read ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_issue_template_owner_insert ON ludy_projects.project_issue_template;
CREATE POLICY project_issue_template_owner_insert ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_issue_template_owner_update ON ludy_projects.project_issue_template;
CREATE POLICY project_issue_template_owner_update ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_issue_template_owner_delete ON ludy_projects.project_issue_template;
CREATE POLICY project_issue_template_owner_delete ON ludy_projects.project_issue_template
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

CREATE OR REPLACE FUNCTION ludy_projects.project_label_prune_issue_templates() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE ludy_projects.project_issue_template t
     SET default_label_ids = pg_catalog.array_remove(t.default_label_ids, OLD.id),
         updated_at = pg_catalog.now()
   WHERE t.org_id = OLD.org_id
     AND t.project_id = OLD.project_id
     AND OLD.id = ANY (t.default_label_ids);
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_label_prune_issue_templates()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_label_prune_issue_templates ON ludy_projects.project_label;
CREATE TRIGGER project_label_prune_issue_templates
  AFTER DELETE ON ludy_projects.project_label
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_label_prune_issue_templates();

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.task_attachment (isolated non-content-addressed attachments)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.task_attachment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  project_task_id uuid NOT NULL,
  task_id uuid NOT NULL,
  uploaded_by uuid,
  filename text NOT NULL CHECK (pg_catalog.btrim(filename) <> '' AND pg_catalog.char_length(filename) <= 255),
  content_type text NOT NULL CHECK (pg_catalog.btrim(content_type) <> '' AND pg_catalog.char_length(content_type) <= 128),
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 26214400),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text NOT NULL CHECK (storage_key = 'projects/' || org_id::text || '/' || id::text),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT task_attachment_storage_key_uq UNIQUE (org_id, storage_key),
  CONSTRAINT task_attachment_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT task_attachment_project_task_fk
    FOREIGN KEY (org_id, project_id, project_task_id, task_id)
    REFERENCES ludy_projects.project_task (org_id, project_id, id, task_id) ON DELETE CASCADE,
  CONSTRAINT task_attachment_uploader_fk
    FOREIGN KEY (org_id, uploaded_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (uploaded_by)
);

CREATE INDEX IF NOT EXISTS task_attachment_project_idx
  ON ludy_projects.task_attachment (org_id, project_id);
CREATE INDEX IF NOT EXISTS task_attachment_task_idx
  ON ludy_projects.task_attachment (org_id, project_id, project_task_id, task_id, created_at, id);
CREATE INDEX IF NOT EXISTS task_attachment_uploader_idx
  ON ludy_projects.task_attachment (org_id, uploaded_by)
  WHERE uploaded_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.task_attachment');
REVOKE UPDATE ON TABLE ludy_projects.task_attachment FROM ludy_tenant;

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.task_attachment;
CREATE POLICY briefing_sealed_closed ON ludy_projects.task_attachment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.task_attachment;
CREATE POLICY project_visibility ON ludy_projects.task_attachment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS task_attachment_user_or_system_read ON ludy_projects.task_attachment;
CREATE POLICY task_attachment_user_or_system_read ON ludy_projects.task_attachment
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS task_attachment_le_scope ON ludy_projects.task_attachment;
CREATE POLICY task_attachment_le_scope ON ludy_projects.task_attachment
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = task_attachment.org_id
        AND t.id = task_attachment.task_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = task_attachment.org_id
        AND t.id = task_attachment.task_id
    )
  );

-- ---------------------------------------------------------------------------
-- 4. ludy_projects.task_attachment_blob_cleanup (MACHINERY blob sweep queue)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.task_attachment_blob_cleanup (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  storage_key text NOT NULL CHECK (storage_key ~ '^projects/[0-9a-f-]{36}/[0-9a-f-]{36}$'),
  queued_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  not_before timestamptz NOT NULL DEFAULT pg_catalog.now(),
  claimed_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  PRIMARY KEY (org_id, id),
  CONSTRAINT task_attachment_blob_cleanup_key_uq UNIQUE (storage_key)
);

CREATE INDEX IF NOT EXISTS task_attachment_blob_cleanup_poll_idx
  ON ludy_projects.task_attachment_blob_cleanup (not_before, claimed_until);

ALTER TABLE ludy_projects.task_attachment_blob_cleanup ENABLE ROW LEVEL SECURITY;
ALTER TABLE ludy_projects.task_attachment_blob_cleanup FORCE ROW LEVEL SECURITY;
SELECT ludy_kernel.agent_write_guard_install('ludy_projects.task_attachment_blob_cleanup');
REVOKE ALL ON TABLE ludy_projects.task_attachment_blob_cleanup
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_projects.task_attachment_enqueue_cleanup() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
  VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
  ON CONFLICT (storage_key) DO NOTHING;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.task_attachment_enqueue_cleanup()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS task_attachment_enqueue_cleanup ON ludy_projects.task_attachment;
CREATE TRIGGER task_attachment_enqueue_cleanup
  AFTER DELETE ON ludy_projects.task_attachment
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.task_attachment_enqueue_cleanup();

CREATE OR REPLACE FUNCTION ludy_projects.task_attachment_blob_claim(p_limit integer)
RETURNS TABLE (blob_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'PROJECTS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT d.org_id, d.id
      FROM ludy_projects.task_attachment_blob_cleanup d
     WHERE d.not_before <= pg_catalog.now()
       AND (d.claimed_until IS NULL OR d.claimed_until <= pg_catalog.now())
     ORDER BY d.not_before, d.claimed_until NULLS FIRST, d.id
     LIMIT LEAST(GREATEST(p_limit, 1), 1000)
     FOR UPDATE SKIP LOCKED
  )
  UPDATE ludy_projects.task_attachment_blob_cleanup d
     SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(mins => 5),
         attempts = d.attempts + 1
    FROM due
   WHERE d.org_id = due.org_id
     AND d.id = due.id
  RETURNING d.storage_key;
END $$;

CREATE OR REPLACE FUNCTION ludy_projects.task_attachment_blob_done(p_keys text[])
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') OR ludy_kernel.ctx_org_id() IS NOT NULL THEN
    RAISE EXCEPTION 'PROJECTS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_projects.task_attachment_blob_cleanup d
   WHERE d.storage_key = ANY (p_keys);
END $$;

REVOKE ALL ON FUNCTION ludy_projects.task_attachment_blob_claim(integer), ludy_projects.task_attachment_blob_done(text[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.task_attachment_blob_claim(integer), ludy_projects.task_attachment_blob_done(text[])
  TO ludy_worker;
