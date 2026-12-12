-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 17D Slice 1 (Refs #8340): Project Comms unaccented Vietnamese full-text search
-- (generated stored tsvector + GIN indexes on project_comms_message and project_comms_thread)
-- and scheduled async messages (scheduled_for, published_at, consistency CHECK, author/system
-- visibility RLS for pending drafts, partial sweep/author indexes, and ludy_worker due-org scan).

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Unaccented Vietnamese FTS + scheduled delivery columns on project_comms_message
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_projects.project_comms_message
  ADD COLUMN IF NOT EXISTS search tsvector GENERATED ALWAYS AS (ludy_kernel.search_vector(body)) STORED,
  ADD COLUMN IF NOT EXISTS scheduled_for timestamptz,
  ADD COLUMN IF NOT EXISTS published_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_projects.project_comms_message'::regclass
       AND conname = 'project_comms_message_schedule_consistency_chk'
  ) THEN
    ALTER TABLE ludy_projects.project_comms_message
      ADD CONSTRAINT project_comms_message_schedule_consistency_chk
      CHECK (published_at IS NULL OR scheduled_for IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS project_comms_message_search_idx
  ON ludy_projects.project_comms_message USING gin (search);

CREATE INDEX IF NOT EXISTS project_comms_thread_title_search_idx
  ON ludy_projects.project_comms_thread USING gin (ludy_kernel.search_vector(title));

CREATE INDEX IF NOT EXISTS project_comms_message_scheduled_due_idx
  ON ludy_projects.project_comms_message (org_id, scheduled_for ASC, id ASC)
  WHERE scheduled_for IS NOT NULL AND published_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS project_comms_message_author_scheduled_idx
  ON ludy_projects.project_comms_message (org_id, author_user_id, scheduled_for ASC, id ASC)
  WHERE scheduled_for IS NOT NULL AND published_at IS NULL AND deleted_at IS NULL;

-- ---------------------------------------------------------------------------
-- 2. Restrictive RLS: pending scheduled messages readable/mutable only by author or system
-- ---------------------------------------------------------------------------
DROP POLICY IF EXISTS project_comms_message_scheduled_visibility ON ludy_projects.project_comms_message;
CREATE POLICY project_comms_message_scheduled_visibility ON ludy_projects.project_comms_message
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    scheduled_for IS NULL
    OR published_at IS NOT NULL
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS project_comms_message_scheduled_insert ON ludy_projects.project_comms_message;
CREATE POLICY project_comms_message_scheduled_insert ON ludy_projects.project_comms_message
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    scheduled_for IS NULL
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS project_comms_message_scheduled_update ON ludy_projects.project_comms_message;
CREATE POLICY project_comms_message_scheduled_update ON ludy_projects.project_comms_message
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    scheduled_for IS NULL
    OR published_at IS NOT NULL
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  )
  WITH CHECK (
    scheduled_for IS NULL
    OR published_at IS NOT NULL
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

DROP POLICY IF EXISTS project_comms_message_scheduled_delete ON ludy_projects.project_comms_message;
CREATE POLICY project_comms_message_scheduled_delete ON ludy_projects.project_comms_message
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    scheduled_for IS NULL
    OR published_at IS NOT NULL
    OR (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND author_user_id = (SELECT ludy_kernel.ctx_user_id())
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Worker-only scan helper for orgs with due scheduled project comms messages
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.comms_scheduled_due_orgs(p_limit integer DEFAULT 100)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'COMMS_SCHEDULED_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT due.org_id
    FROM (
      SELECT m.org_id, pg_catalog.min(m.scheduled_for) AS earliest_due
        FROM ludy_projects.project_comms_message m
        JOIN ludy_projects.project p
          ON p.org_id = m.org_id
         AND p.id = m.project_id
        JOIN ludy_projects.project_comms_thread th
          ON th.org_id = m.org_id
         AND th.id = m.thread_id
        JOIN ludy_projects.project_comms_channel ch
          ON ch.org_id = m.org_id
         AND ch.id = th.channel_id
        JOIN ludy_kernel.tenant t
          ON t.org_id = m.org_id
       WHERE t.status = 'active'
         AND ludy_kernel.org_app_on(t.org_id, 'projects')
         AND NOT p.is_template
         AND p.status <> 'archived'
         AND th.archived_at IS NULL
         AND ch.archived_at IS NULL
         AND m.scheduled_for IS NOT NULL
         AND m.published_at IS NULL
         AND m.deleted_at IS NULL
         AND m.scheduled_for <= v_now
       GROUP BY m.org_id
    ) due
   ORDER BY due.earliest_due ASC, due.org_id ASC
   LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.comms_scheduled_due_orgs(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.comms_scheduled_due_orgs(integer) TO ludy_worker;

-- Worker-only active author check for scheduled publish (verifies non-viewer tenant_member and non-disabled account
-- without exposing ludy_kernel.user_account to module TypeScript or ludy_app).
CREATE OR REPLACE FUNCTION ludy_projects.comms_scheduled_author_active(p_org_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'COMMS_SCHEDULED_SWEEP_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_org_id IS NULL OR p_user_id IS NULL THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
     WHERE tm.org_id = p_org_id
       AND tm.user_id = p_user_id
       AND tm.role IN ('owner', 'admin', 'member')
       AND u.disabled_at IS NULL
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.comms_scheduled_author_active(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_projects.comms_scheduled_author_active(uuid, uuid) TO ludy_worker;
