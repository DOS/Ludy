-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3): 2-Tier AI-Friendly Automation engine,
-- deterministic run log, and human-approval proposal queue.
-- Creates:
--   1. ludy_projects.project_automation_rule (max 25 enabled/project, bounded conditions <= 10, actions <= 5)
--   2. ludy_projects.project_automation_run (idempotent (org_id, rule_id, trigger_event_id), depth <= 2, deferred_locked)
--   3. ludy_projects.project_automation_proposal (human approval queue, always tainted = true)
--   4. ludy_projects.automation_overdue_due (ludy_worker-only IDs sweep) + ludy_jobs queues

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.project_automation_rule
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_automation_rule (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120 AND name = pg_catalog.btrim(name)),
  description text CHECK (description IS NULL OR pg_catalog.char_length(description) <= 500),
  trigger_event text NOT NULL CHECK (
    trigger_event IN (
      'task.created',
      'task.status_changed',
      'task.priority_changed',
      'task.subtasks_all_done',
      'github.pr_merged',
      'triage.received',
      'cycle.completed',
      'task.overdue'
    )
  ),
  conditions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(conditions) = 'array'
    AND pg_catalog.jsonb_array_length(conditions) <= 10
    AND pg_catalog.octet_length(conditions::text) <= 4096
  ),
  actions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (
    pg_catalog.jsonb_typeof(actions) = 'array'
    AND pg_catalog.jsonb_array_length(actions) <= 5
    AND pg_catalog.octet_length(actions::text) <= 4096
  ),
  enabled boolean NOT NULL DEFAULT true,
  ai_drafted boolean NOT NULL DEFAULT false,
  position integer NOT NULL DEFAULT 0 CHECK (position >= 0 AND position <= 10000),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_automation_rule_project_id_uq UNIQUE (org_id, project_id, id),
  CONSTRAINT project_automation_rule_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_automation_rule_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_automation_rule_project_trigger_idx
  ON ludy_projects.project_automation_rule (org_id, project_id, enabled, trigger_event, position, id);

CREATE INDEX IF NOT EXISTS project_automation_rule_creator_idx
  ON ludy_projects.project_automation_rule (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_automation_rule');

REVOKE ALL ON TABLE ludy_projects.project_automation_rule FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_rule FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_rule FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_automation_rule TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_projects.project_automation_rule_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'PROJECT_AUTOMATION_RULE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_automation_rule_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_automation_rule_immutable_guard ON ludy_projects.project_automation_rule;
CREATE TRIGGER project_automation_rule_immutable_guard
  BEFORE UPDATE ON ludy_projects.project_automation_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_automation_rule_immutable_guard();

CREATE OR REPLACE FUNCTION ludy_projects.project_automation_rule_enabled_cap_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT NEW.enabled THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.enabled AND NEW.project_id = OLD.project_id AND NEW.org_id = OLD.org_id THEN
    RETURN NEW;
  END IF;
  PERFORM 1 FROM ludy_projects.project p WHERE p.org_id = NEW.org_id AND p.id = NEW.project_id FOR KEY SHARE;
  SELECT pg_catalog.count(*)::integer INTO v_count
    FROM ludy_projects.project_automation_rule r
   WHERE r.org_id = NEW.org_id
     AND r.project_id = NEW.project_id
     AND r.enabled IS TRUE
     AND r.id <> NEW.id;
  IF v_count >= 25 THEN
    RAISE EXCEPTION 'PROJECT_AUTOMATION_RULE_LIMIT' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_automation_rule_enabled_cap_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_automation_rule_enabled_cap_guard ON ludy_projects.project_automation_rule;
CREATE TRIGGER project_automation_rule_enabled_cap_guard
  BEFORE INSERT OR UPDATE OF enabled ON ludy_projects.project_automation_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_automation_rule_enabled_cap_guard();

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_automation_rule;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_automation_rule
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_automation_rule;
CREATE POLICY project_visibility ON ludy_projects.project_automation_rule
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_automation_rule_user_or_system_read ON ludy_projects.project_automation_rule;
CREATE POLICY project_automation_rule_user_or_system_read ON ludy_projects.project_automation_rule
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_automation_rule_owner_insert ON ludy_projects.project_automation_rule;
CREATE POLICY project_automation_rule_owner_insert ON ludy_projects.project_automation_rule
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

DROP POLICY IF EXISTS project_automation_rule_owner_update ON ludy_projects.project_automation_rule;
CREATE POLICY project_automation_rule_owner_update ON ludy_projects.project_automation_rule
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id))
  WITH CHECK (ludy_projects.project_owner_write_allowed(org_id, project_id));

DROP POLICY IF EXISTS project_automation_rule_owner_delete ON ludy_projects.project_automation_rule;
CREATE POLICY project_automation_rule_owner_delete ON ludy_projects.project_automation_rule
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (ludy_projects.project_owner_write_allowed(org_id, project_id));

-- ---------------------------------------------------------------------------
-- 2. ludy_projects.project_automation_run
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_automation_run (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  task_id uuid,
  trigger_event_id uuid NOT NULL,
  trigger_event text NOT NULL CHECK (
    trigger_event IN (
      'task.created',
      'task.status_changed',
      'task.priority_changed',
      'task.subtasks_all_done',
      'github.pr_merged',
      'triage.received',
      'cycle.completed',
      'task.overdue'
    )
  ),
  depth smallint NOT NULL DEFAULT 0 CHECK (depth >= 0 AND depth <= 2),
  status text NOT NULL CHECK (status IN ('applied', 'deferred_locked', 'skipped', 'failed')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    pg_catalog.jsonb_typeof(detail) = 'object'
    AND pg_catalog.octet_length(detail::text) <= 4096
  ),
  error_code text CHECK (error_code IS NULL OR pg_catalog.char_length(error_code) <= 64),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_automation_run_idempotency_uq UNIQUE (org_id, rule_id, trigger_event_id),
  CONSTRAINT project_automation_run_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_automation_run_rule_fk
    FOREIGN KEY (org_id, project_id, rule_id) REFERENCES ludy_projects.project_automation_rule (org_id, project_id, id) ON DELETE CASCADE,
  CONSTRAINT project_automation_run_task_fk
    FOREIGN KEY (org_id, task_id) REFERENCES ludy_kernel.task (org_id, id) ON DELETE SET NULL (task_id),
  CONSTRAINT project_automation_run_project_task_fk
    FOREIGN KEY (org_id, project_id, task_id) REFERENCES ludy_projects.project_task (org_id, project_id, task_id) ON DELETE SET NULL (task_id)
);

CREATE INDEX IF NOT EXISTS project_automation_run_project_created_idx
  ON ludy_projects.project_automation_run (org_id, project_id, created_at DESC, id);

CREATE INDEX IF NOT EXISTS project_automation_run_rule_idx
  ON ludy_projects.project_automation_run (org_id, project_id, rule_id, trigger_event_id);

CREATE INDEX IF NOT EXISTS project_automation_run_project_task_idx
  ON ludy_projects.project_automation_run (org_id, project_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_run_task_idx
  ON ludy_projects.project_automation_run (org_id, task_id)
  WHERE task_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_automation_run');

REVOKE ALL ON TABLE ludy_projects.project_automation_run FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_run FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_run FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_automation_run TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_projects.project_automation_run_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.rule_id IS DISTINCT FROM OLD.rule_id
     OR NEW.trigger_event_id IS DISTINCT FROM OLD.trigger_event_id
     OR NEW.trigger_event IS DISTINCT FROM OLD.trigger_event
     OR NEW.depth IS DISTINCT FROM OLD.depth
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'PROJECT_AUTOMATION_RUN_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_automation_run_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_automation_run_immutable_guard ON ludy_projects.project_automation_run;
CREATE TRIGGER project_automation_run_immutable_guard
  BEFORE UPDATE ON ludy_projects.project_automation_run
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_automation_run_immutable_guard();

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_automation_run;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_automation_run;
CREATE POLICY project_visibility ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_automation_run_user_or_system_read ON ludy_projects.project_automation_run;
CREATE POLICY project_automation_run_user_or_system_read ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_automation_run_le_scope ON ludy_projects.project_automation_run;
CREATE POLICY project_automation_run_le_scope ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    task_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = project_automation_run.org_id
        AND t.id = project_automation_run.task_id
    )
  )
  WITH CHECK (
    task_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = project_automation_run.org_id
        AND t.id = project_automation_run.task_id
    )
  );

DROP POLICY IF EXISTS project_automation_run_writer_insert ON ludy_projects.project_automation_run;
CREATE POLICY project_automation_run_writer_insert ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS project_automation_run_writer_update ON ludy_projects.project_automation_run;
CREATE POLICY project_automation_run_writer_update ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS project_automation_run_writer_delete ON ludy_projects.project_automation_run;
CREATE POLICY project_automation_run_writer_delete ON ludy_projects.project_automation_run
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_run.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 3. ludy_projects.project_automation_proposal
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.project_automation_proposal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  rule_id uuid,
  run_id uuid,
  task_id uuid,
  action_type text NOT NULL CHECK (
    action_type IN (
      'send_portal_reply',
      'bulk_edit',
      'change_committed_due_date',
      'triage_suggest',
      'summarize_thread',
      'draft_subtasks',
      'draft_release_notes',
      'draft_portal_reply'
    )
  ),
  title text CHECK (title IS NULL OR pg_catalog.char_length(title) <= 200),
  reason text CHECK (reason IS NULL OR pg_catalog.char_length(reason) <= 1000),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    pg_catalog.jsonb_typeof(payload) = 'object'
    AND pg_catalog.octet_length(payload::text) <= 16384
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  tainted boolean NOT NULL DEFAULT true CHECK (tainted IS TRUE),
  decided_by uuid,
  decided_at timestamptz,
  decision_note text CHECK (decision_note IS NULL OR pg_catalog.char_length(decision_note) <= 500),
  expires_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT project_automation_proposal_project_fk
    FOREIGN KEY (org_id, project_id) REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT project_automation_proposal_rule_fk
    FOREIGN KEY (org_id, project_id, rule_id) REFERENCES ludy_projects.project_automation_rule (org_id, project_id, id) ON DELETE SET NULL (rule_id),
  CONSTRAINT project_automation_proposal_run_fk
    FOREIGN KEY (org_id, run_id) REFERENCES ludy_projects.project_automation_run (org_id, id) ON DELETE SET NULL (run_id),
  CONSTRAINT project_automation_proposal_task_fk
    FOREIGN KEY (org_id, task_id) REFERENCES ludy_kernel.task (org_id, id) ON DELETE SET NULL (task_id),
  CONSTRAINT project_automation_proposal_project_task_fk
    FOREIGN KEY (org_id, project_id, task_id) REFERENCES ludy_projects.project_task (org_id, project_id, task_id) ON DELETE SET NULL (task_id),
  CONSTRAINT project_automation_proposal_decider_fk
    FOREIGN KEY (org_id, decided_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (decided_by),
  CONSTRAINT project_automation_proposal_creator_fk
    FOREIGN KEY (org_id, created_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (created_by)
);

CREATE INDEX IF NOT EXISTS project_automation_proposal_project_status_idx
  ON ludy_projects.project_automation_proposal (org_id, project_id, status, created_at DESC, id);

CREATE INDEX IF NOT EXISTS project_automation_proposal_rule_idx
  ON ludy_projects.project_automation_proposal (org_id, project_id, rule_id)
  WHERE rule_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_proposal_run_idx
  ON ludy_projects.project_automation_proposal (org_id, run_id)
  WHERE run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_proposal_project_task_idx
  ON ludy_projects.project_automation_proposal (org_id, project_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_proposal_task_idx
  ON ludy_projects.project_automation_proposal (org_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_proposal_decider_idx
  ON ludy_projects.project_automation_proposal (org_id, decided_by)
  WHERE decided_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS project_automation_proposal_creator_idx
  ON ludy_projects.project_automation_proposal (org_id, created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.project_automation_proposal');

REVOKE ALL ON TABLE ludy_projects.project_automation_proposal FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_proposal FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_projects.project_automation_proposal FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_projects.project_automation_proposal TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_projects.project_automation_proposal_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.action_type IS DISTINCT FROM OLD.action_type
     OR NEW.tainted IS DISTINCT FROM OLD.tainted
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'PROJECT_AUTOMATION_PROPOSAL_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_projects.project_automation_proposal_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS project_automation_proposal_immutable_guard ON ludy_projects.project_automation_proposal;
CREATE TRIGGER project_automation_proposal_immutable_guard
  BEFORE UPDATE ON ludy_projects.project_automation_proposal
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.project_automation_proposal_immutable_guard();

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.project_automation_proposal;
CREATE POLICY briefing_sealed_closed ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.project_automation_proposal;
CREATE POLICY project_visibility ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS project_automation_proposal_user_or_system_read ON ludy_projects.project_automation_proposal;
CREATE POLICY project_automation_proposal_user_or_system_read ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS project_automation_proposal_le_scope ON ludy_projects.project_automation_proposal;
CREATE POLICY project_automation_proposal_le_scope ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    task_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = project_automation_proposal.org_id
        AND t.id = project_automation_proposal.task_id
    )
  )
  WITH CHECK (
    task_id IS NULL
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.task t
      WHERE t.org_id = project_automation_proposal.org_id
        AND t.id = project_automation_proposal.task_id
    )
  );

DROP POLICY IF EXISTS project_automation_proposal_writer_insert ON ludy_projects.project_automation_proposal;
CREATE POLICY project_automation_proposal_writer_insert ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (created_by IS NULL OR created_by = (SELECT ludy_kernel.ctx_user_id()))
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_proposal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS project_automation_proposal_writer_update ON ludy_projects.project_automation_proposal;
CREATE POLICY project_automation_proposal_writer_update ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_proposal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_proposal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS project_automation_proposal_writer_delete ON ludy_projects.project_automation_proposal;
CREATE POLICY project_automation_proposal_writer_delete ON ludy_projects.project_automation_proposal
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = project_automation_proposal.org_id
           AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Worker overdue task sweep index and ID-only definer (bounded <= 200/pass)
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS project_task_overdue_automation_idx
  ON ludy_projects.project_task (org_id, project_id, task_id);

-- migration-lint: cross-module #6621: read open overdue tasks via ludy_kernel.task join for worker automation sweep, returning IDs and due timestamps only
CREATE OR REPLACE FUNCTION ludy_projects.automation_overdue_due(p_limit integer DEFAULT 200)
RETURNS TABLE (org_id uuid, project_id uuid, task_id uuid, due timestamptz)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pt.org_id, pt.project_id, pt.task_id, kt.due
    FROM ludy_projects.project_task pt
    JOIN ludy_projects.project p
      ON p.org_id = pt.org_id AND p.id = pt.project_id
    JOIN ludy_kernel.task kt
      ON kt.org_id = pt.org_id AND kt.id = pt.task_id
   WHERE p.status = 'active'
     AND p.is_template IS FALSE
     AND kt.due IS NOT NULL
     AND kt.due < pg_catalog.date_trunc('day', pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh') AT TIME ZONE 'Asia/Ho_Chi_Minh'
     AND kt.status IN ('todo', 'in_progress', 'waiting', 'in_review')
     AND EXISTS (
       SELECT 1
         FROM ludy_projects.project_automation_rule r
        WHERE r.org_id = pt.org_id
          AND r.project_id = pt.project_id
          AND r.enabled IS TRUE
          AND r.trigger_event = 'task.overdue'
     )
   ORDER BY pt.org_id, pt.project_id, pt.task_id
   LIMIT GREATEST(1, LEAST(p_limit, 200))
$$;

REVOKE ALL ON FUNCTION ludy_projects.automation_overdue_due(integer) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'ludy\_%' AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.automation_overdue_due(integer) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.automation_overdue_due(integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 5. Queues (QUEUES in apps/kernel/src/jobs-schema.ts; create_queue skips existing ones)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #6621: Projects Automation registers deterministic dispatch queue in ludy_jobs
SELECT ludy_jobs.create_queue('projects-automation-dispatch', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #6621: Projects Automation registers overdue sweep queue in ludy_jobs
SELECT ludy_jobs.create_queue('projects-automation-overdue', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
-- migration-lint: cross-module #6621: Projects Automation registers SSRF-guarded webhook queue in ludy_jobs
SELECT ludy_jobs.create_queue('projects-automation-webhook', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
