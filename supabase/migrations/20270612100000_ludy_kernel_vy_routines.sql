-- SPDX-License-Identifier: AGPL-3.0-only
-- Vy Routines Slice 1 Step 1 (#13418, Refs #13366; docs/plan/vy-routines.md sections 2-5 and 8):
--   1. Create ludy_kernel.vy_routine, ludy_kernel.vy_routine_run, and ludy_kernel.vy_routine_run_proposal
--      with PRIMARY KEY (org_id, id), ludy_kernel.uuid_v7(), ON DELETE RESTRICT on legal_entity_id,
--      apply_tenant_rls, vy_routine_run_schedule_slot_uq, ai_cost_microusd BIGINT, and restrictive RLS
--      policies (vy_routine_scope, vy_routine_run_parent_visibility, vy_routine_run_proposal_parent_visibility)
--      with zero ctx_verified references.
--   2. Add tenant_member BEFORE DELETE and user_account AFTER UPDATE OF disabled_at halt triggers so
--      member removal or account disable by any path halts routines and cancels queued/running runs immediately.
--   3. Extend ludy_kernel.vy_activity_step with 'routine_run' subject_type, nullable delegation/telemetry
--      columns, parent-visibility RLS branch, and AFTER DELETE cascade trigger on vy_routine_run.
--   4. Register ('vy.routine_run', 'kernel', 'ADR-0049') in ludy_kernel.member_vy_system_feature.
--   5. Create worker-only definers ludy_kernel.vy_routines_due(integer) and
--      ludy_kernel.vy_routine_runs_reclaimable(integer).
--   6. Create ludy_kernel.vy_routine_mcp_guard() trigger guard enforcing <= 12 steps/run cap,
--      execution_owner = 'external_mcp', wake_deadline_at, grant-owned proposal linkage, and legacy
--      vy_activity_step subject refusal.
--   7. Restate ludy_kernel.mcp_write_row_ok from 20270606200000_ludy_crm_multi_carrier_shipping.sql
--      adding ludy_kernel.vy_activity_step and ludy_kernel.vy_routine_run_proposal under mcp_engage_write
--      with strict non-NULL guards so DEFAULT VALUES evaluates to false.
--   8. Extend fixed kernel wake vy.routine_due (mcp_wake_body_ok, agent_wake_delivery constraints/trigger,
--      mcp_wake_enqueue) from 20270504160000_ludy_kernel_mcp_wake_projects_automation.sql.
--   9. Create pg-boss queue vy-routine-sweep.
--  10. Restate ludy_kernel.org_purge(integer) from 20270612150000_ludy_kernel_agent_playbook.sql
--      adding ludy_kernel.vy_routine_run_proposal, ludy_kernel.vy_routine_run, and ludy_kernel.vy_routine
--      in child-to-parent order.
-- Idempotent; applied migrations stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Core Vy Routines tables, indexes, and restrictive RLS policies
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  owner_user_id uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  legal_entity_id uuid,
  name text NOT NULL CHECK (pg_catalog.length(name) BETWEEN 1 AND 120),
  description text NOT NULL DEFAULT '' CHECK (pg_catalog.length(description) <= 500),
  instruction text NOT NULL CHECK (pg_catalog.length(instruction) BETWEEN 1 AND 4000),
  starter_kind text CHECK (
    starter_kind IS NULL
    OR starter_kind IN (
      'morning_executive_brief',
      'weekly_pipeline_stale_deals',
      'weekly_receivables_cash_risk',
      'weekly_content_campaign_pace',
      'weekly_teamwork_blockers',
      'custom'
    )
  ),
  schedule_kind text NOT NULL CHECK (schedule_kind IN ('daily', 'weekdays', 'weekly', 'monthly', 'custom_cron', 'manual')),
  schedule_cron text CHECK (schedule_cron IS NULL OR pg_catalog.length(schedule_cron) BETWEEN 9 AND 64),
  timezone text NOT NULL DEFAULT 'Asia/Ho_Chi_Minh' CHECK (pg_catalog.length(timezone) BETWEEN 1 AND 64),
  coworker_plan jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (pg_catalog.jsonb_typeof(coworker_plan) = 'array'),
  unhired_policy text NOT NULL DEFAULT 'deterministic_fallback' CHECK (unhired_policy IN ('deterministic_fallback', 'skip_step', 'pause_routine')),
  max_proposals_per_run integer NOT NULL DEFAULT 15 CHECK (max_proposals_per_run BETWEEN 1 AND 25),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'halted_permission', 'halted_kill_switch', 'archived')),
  halt_reason text CHECK (
    halt_reason IS NULL
    OR halt_reason IN (
      'owner_removed',
      'owner_lost_vy_use',
      'owner_role_downgraded',
      'owner_entity_scope_changed',
      'pdpl_erased',
      'kill_switch',
      'coworker_disabled',
      'system_paused'
    )
  ),
  next_run_at timestamptz,
  last_run_at timestamptz,
  last_run_status text CHECK (
    last_run_status IS NULL
    OR last_run_status IN ('queued', 'running', 'waiting_approval', 'completed', 'partial', 'failed', 'halted', 'skipped')
  ),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT vy_routine_owner_member_fk
    FOREIGN KEY (org_id, owner_user_id) REFERENCES ludy_kernel.tenant_member (org_id, user_id)
    ON DELETE SET NULL (owner_user_id),
  CONSTRAINT vy_routine_legal_entity_fk
    FOREIGN KEY (org_id, legal_entity_id) REFERENCES ludy_kernel.legal_entity (org_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT vy_routine_schedule_cron_pair_chk CHECK (
    (schedule_kind = 'manual' AND schedule_cron IS NULL)
    OR (schedule_kind <> 'manual' AND schedule_cron IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS vy_routine_due_idx
  ON ludy_kernel.vy_routine (next_run_at ASC, id ASC)
  WHERE status = 'active' AND next_run_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_org_status_idx
  ON ludy_kernel.vy_routine (org_id, status, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS vy_routine_legal_entity_fk_idx
  ON ludy_kernel.vy_routine (org_id, legal_entity_id)
  WHERE legal_entity_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_owner_user_fk_idx
  ON ludy_kernel.vy_routine (owner_user_id, org_id)
  WHERE owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_created_by_fk_idx
  ON ludy_kernel.vy_routine (created_by)
  WHERE created_by IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine');

REVOKE ALL ON ludy_kernel.vy_routine FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_kernel.vy_routine TO ludy_tenant;

DROP POLICY IF EXISTS vy_routine_scope ON ludy_kernel.vy_routine;
CREATE POLICY vy_routine_scope ON ludy_kernel.vy_routine
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND (
        owner_user_id = (SELECT ludy_kernel.ctx_user_id())
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = vy_routine.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin')
        )
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND (
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        OR (
          legal_entity_id IS NOT NULL
          AND legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND (
            m.role IN ('owner', 'admin')
            OR (m.role = 'member' AND owner_user_id = (SELECT ludy_kernel.ctx_user_id()))
          )
      )
    )
  );

CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  routine_id uuid NOT NULL,
  owner_user_id uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('scheduled', 'manual_run', 'manual_test')),
  triggered_by_user_id uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  scheduled_for timestamptz NOT NULL,
  execution_mode text NOT NULL CHECK (execution_mode IN ('open_core_deterministic', 'open_core_metered_ai', 'dos_claw_wake')),
  execution_owner text NOT NULL DEFAULT 'worker' CHECK (execution_owner IN ('worker', 'external_mcp')),
  source_scope text NOT NULL DEFAULT 'org' CHECK (source_scope IN ('org', 'member_private')),
  private_read boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'running', 'waiting_approval', 'completed', 'partial', 'failed', 'halted', 'skipped')
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 20),
  lease_expires_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  wake_deadline_at timestamptz,
  tainted boolean NOT NULL DEFAULT false,
  summary text CHECK (summary IS NULL OR pg_catalog.length(summary) <= 4000),
  deterministic_counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_catalog.jsonb_typeof(deterministic_counts) = 'object'),
  ai_run_id uuid,
  ai_tokens_used integer NOT NULL DEFAULT 0 CHECK (ai_tokens_used >= 0),
  ai_cost_microusd bigint NOT NULL DEFAULT 0 CHECK (ai_cost_microusd >= 0),
  linked_task_id uuid,
  external_grant_id uuid,
  external_wake_delivery_id uuid,
  error_code text CHECK (error_code IS NULL OR pg_catalog.length(error_code) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT vy_routine_run_routine_fk
    FOREIGN KEY (org_id, routine_id) REFERENCES ludy_kernel.vy_routine (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT vy_routine_run_ai_run_fk
    FOREIGN KEY (org_id, ai_run_id) REFERENCES ludy_kernel.ai_run (org_id, id)
    ON DELETE SET NULL (ai_run_id),
  CONSTRAINT vy_routine_run_task_fk
    FOREIGN KEY (org_id, linked_task_id) REFERENCES ludy_kernel.task (org_id, id)
    ON DELETE SET NULL (linked_task_id),
  CONSTRAINT vy_routine_run_external_grant_fk
    FOREIGN KEY (org_id, external_grant_id) REFERENCES ludy_kernel.agent_grant (org_id, id)
    ON DELETE SET NULL (external_grant_id),
  CONSTRAINT vy_routine_run_private_scope_chk CHECK (
    source_scope <> 'member_private' OR private_read = true
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS vy_routine_run_schedule_slot_uq
  ON ludy_kernel.vy_routine_run (org_id, routine_id, scheduled_for)
  WHERE trigger_kind = 'scheduled';

CREATE INDEX IF NOT EXISTS vy_routine_run_routine_recent_idx
  ON ludy_kernel.vy_routine_run (org_id, routine_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS vy_routine_run_org_recent_idx
  ON ludy_kernel.vy_routine_run (org_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS vy_routine_run_reclaim_idx
  ON ludy_kernel.vy_routine_run (status, execution_owner, lease_expires_at, wake_deadline_at)
  WHERE status IN ('queued', 'running');

CREATE INDEX IF NOT EXISTS vy_routine_run_ai_run_fk_idx
  ON ludy_kernel.vy_routine_run (org_id, ai_run_id)
  WHERE ai_run_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_run_task_fk_idx
  ON ludy_kernel.vy_routine_run (org_id, linked_task_id)
  WHERE linked_task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_run_owner_user_fk_idx
  ON ludy_kernel.vy_routine_run (owner_user_id)
  WHERE owner_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_run_triggered_by_fk_idx
  ON ludy_kernel.vy_routine_run (triggered_by_user_id)
  WHERE triggered_by_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS vy_routine_run_external_grant_fk_idx
  ON ludy_kernel.vy_routine_run (org_id, external_grant_id)
  WHERE external_grant_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run');

REVOKE ALL ON ludy_kernel.vy_routine_run FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON ludy_kernel.vy_routine_run TO ludy_tenant;

DROP POLICY IF EXISTS vy_routine_run_parent_visibility ON ludy_kernel.vy_routine_run;
CREATE POLICY vy_routine_run_parent_visibility ON ludy_kernel.vy_routine_run
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'agent'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NOT NULL
      AND execution_owner = 'external_mcp'
      AND private_read = false
      AND external_grant_id IS NOT NULL
      AND external_grant_id = (SELECT ludy_kernel.ctx_agent_id())
    )
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.vy_routine r
        WHERE r.org_id = vy_routine_run.org_id
          AND r.id = vy_routine_run.routine_id
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = vy_routine_run.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.vy_routine r
        WHERE r.org_id = vy_routine_run.org_id
          AND r.id = vy_routine_run.routine_id
      )
      AND (
        private_read = false
        OR owner_user_id = (SELECT ludy_kernel.ctx_user_id())
      )
    )
  );

CREATE TABLE IF NOT EXISTS ludy_kernel.vy_routine_run_proposal (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  routine_run_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  step_id uuid,
  coworker_key text NOT NULL CHECK (coworker_key IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system')),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT vy_routine_run_proposal_run_fk
    FOREIGN KEY (org_id, routine_run_id) REFERENCES ludy_kernel.vy_routine_run (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT vy_routine_run_proposal_proposal_fk
    FOREIGN KEY (org_id, proposal_id) REFERENCES ludy_kernel.proposal (org_id, id)
    ON DELETE CASCADE,
  CONSTRAINT vy_routine_run_proposal_step_fk
    FOREIGN KEY (org_id, step_id) REFERENCES ludy_kernel.vy_activity_step (org_id, id)
    ON DELETE SET NULL (step_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS vy_routine_run_proposal_uq
  ON ludy_kernel.vy_routine_run_proposal (org_id, routine_run_id, proposal_id);

CREATE INDEX IF NOT EXISTS vy_routine_run_proposal_proposal_fk_idx
  ON ludy_kernel.vy_routine_run_proposal (org_id, proposal_id);

CREATE INDEX IF NOT EXISTS vy_routine_run_proposal_step_fk_idx
  ON ludy_kernel.vy_routine_run_proposal (org_id, step_id)
  WHERE step_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.vy_routine_run_proposal');

REVOKE ALL ON ludy_kernel.vy_routine_run_proposal FROM PUBLIC;
REVOKE UPDATE ON ludy_kernel.vy_routine_run_proposal FROM ludy_tenant;
GRANT SELECT, INSERT, DELETE ON ludy_kernel.vy_routine_run_proposal TO ludy_tenant;

DROP POLICY IF EXISTS vy_routine_run_proposal_parent_visibility ON ludy_kernel.vy_routine_run_proposal;
CREATE POLICY vy_routine_run_proposal_parent_visibility ON ludy_kernel.vy_routine_run_proposal
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_routine_run_proposal.org_id
        AND rr.id = vy_routine_run_proposal.routine_run_id
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_routine_run_proposal.org_id
        AND p.id = vy_routine_run_proposal.proposal_id
    )
  )
  WITH CHECK (
    (
      (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
      OR (
        (SELECT ludy_kernel.ctx_actor_type()) = 'user'
        AND (SELECT ludy_kernel.ctx_user_id()) IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = vy_routine_run_proposal.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin', 'member')
        )
      )
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_routine_run_proposal.org_id
        AND rr.id = vy_routine_run_proposal.routine_run_id
    )
    AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_routine_run_proposal.org_id
        AND p.id = vy_routine_run_proposal.proposal_id
    )
  );

-- ============================================================================
-- 2. Halt member-owned routines on tenant_member delete or user_account disable
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_halt_on_member_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE ludy_kernel.vy_routine
     SET status = CASE WHEN status IN ('active', 'paused') THEN 'halted_permission' ELSE status END,
         halt_reason = CASE WHEN status IN ('active', 'paused') THEN 'owner_removed' ELSE halt_reason END,
         next_run_at = CASE WHEN status IN ('active', 'paused') THEN NULL ELSE next_run_at END,
         owner_user_id = NULL,
         updated_at = pg_catalog.now()
   WHERE org_id = OLD.org_id
     AND owner_user_id = OLD.user_id;

  UPDATE ludy_kernel.vy_routine_run
     SET status = 'halted',
         error_code = 'OWNER_REMOVED',
         lease_expires_at = NULL,
         wake_deadline_at = NULL,
         finished_at = pg_catalog.now(),
         updated_at = pg_catalog.now()
   WHERE org_id = OLD.org_id
     AND owner_user_id = OLD.user_id
     AND status IN ('queued', 'running');

  RETURN OLD;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_member_delete() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_member_delete() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_halt_on_member_delete_trg ON ludy_kernel.tenant_member;
CREATE TRIGGER vy_routine_halt_on_member_delete_trg
  BEFORE DELETE ON ludy_kernel.tenant_member
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_halt_on_member_delete();

CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_halt_on_user_disable()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL THEN
    -- Update parent vy_routine before child vy_routine_run to preserve global lock ordering.
    UPDATE ludy_kernel.vy_routine
       SET status = 'halted_permission',
           halt_reason = 'owner_lost_vy_use',
           next_run_at = NULL,
           updated_at = pg_catalog.now()
     WHERE owner_user_id = NEW.id
       AND status IN ('active', 'paused');

    UPDATE ludy_kernel.vy_routine_run rr
       SET status = 'halted',
           error_code = 'OWNER_DISABLED',
           lease_expires_at = NULL,
           wake_deadline_at = NULL,
           finished_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE rr.status IN ('queued', 'running')
       AND (
         rr.owner_user_id = NEW.id
         OR EXISTS (
           SELECT 1
             FROM ludy_kernel.vy_routine r
            WHERE r.org_id = rr.org_id
              AND r.id = rr.routine_id
              AND r.owner_user_id = NEW.id
         )
       );
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_user_disable() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_user_disable() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_halt_on_user_disable_trg ON ludy_kernel.user_account;
CREATE TRIGGER vy_routine_halt_on_user_disable_trg
  AFTER UPDATE OF disabled_at ON ludy_kernel.user_account
  FOR EACH ROW WHEN (OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL)
  EXECUTE FUNCTION ludy_kernel.vy_routine_halt_on_user_disable();

-- Synchronously halt owned routines/runs when tenant_member.role is demoted directly in SQL
-- (including verified external-org sync paths that update tenant_member.role outside command hooks).
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_halt_on_member_role_demote()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.role IS DISTINCT FROM 'viewer' AND NEW.role = 'viewer' THEN
    UPDATE ludy_kernel.vy_routine
       SET status = 'halted_permission',
           halt_reason = 'owner_role_downgraded',
           next_run_at = NULL,
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND owner_user_id = NEW.user_id
       AND status IN ('active', 'paused');

    UPDATE ludy_kernel.vy_routine_run
       SET status = 'halted',
           error_code = 'OWNER_ROLE_CHANGED',
           lease_expires_at = NULL,
           wake_deadline_at = NULL,
           finished_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND status IN ('queued', 'running')
       AND (
         owner_user_id = NEW.user_id
         OR EXISTS (
           SELECT 1
             FROM ludy_kernel.vy_routine r
            WHERE r.org_id = vy_routine_run.org_id
              AND r.id = vy_routine_run.routine_id
              AND r.owner_user_id = NEW.user_id
         )
       );
  ELSIF OLD.role IN ('owner', 'admin') AND NEW.role = 'member' THEN
    UPDATE ludy_kernel.vy_routine_run
       SET status = 'halted',
           error_code = 'OWNER_ROLE_CHANGED',
           lease_expires_at = NULL,
           wake_deadline_at = NULL,
           finished_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND execution_owner = 'external_mcp'
       AND status = 'running'
       AND (
         owner_user_id = NEW.user_id
         OR EXISTS (
           SELECT 1
             FROM ludy_kernel.vy_routine r
            WHERE r.org_id = vy_routine_run.org_id
              AND r.id = vy_routine_run.routine_id
              AND r.owner_user_id = NEW.user_id
         )
       );
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_member_role_demote() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated'))
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_halt_on_member_role_demote() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_halt_on_member_role_demote_trg ON ludy_kernel.tenant_member;
CREATE TRIGGER vy_routine_halt_on_member_role_demote_trg
  AFTER UPDATE OF role ON ludy_kernel.tenant_member
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role)
  EXECUTE FUNCTION ludy_kernel.vy_routine_halt_on_member_role_demote();

-- ============================================================================
-- 3. Extend ludy_kernel.vy_activity_step for routine_run and delegation
-- ============================================================================
ALTER TABLE ludy_kernel.vy_activity_step
  DROP CONSTRAINT IF EXISTS vy_activity_step_subject_type_check;

ALTER TABLE ludy_kernel.vy_activity_step
  ADD CONSTRAINT vy_activity_step_subject_type_check
  CHECK (subject_type IN ('task', 'proposal', 'external_mcp_action', 'routine_run'));

ALTER TABLE ludy_kernel.vy_activity_step
  ADD COLUMN IF NOT EXISTS delegated_from_coworker text,
  ADD COLUMN IF NOT EXISTS delegated_to_coworker text,
  ADD COLUMN IF NOT EXISTS delegation_status text,
  ADD COLUMN IF NOT EXISTS records_read_count integer,
  ADD COLUMN IF NOT EXISTS tokens_used integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.vy_activity_step'::regclass
      AND conname = 'vy_activity_step_delegated_from_coworker_check'
  ) THEN
    ALTER TABLE ludy_kernel.vy_activity_step
      ADD CONSTRAINT vy_activity_step_delegated_from_coworker_check
      CHECK (
        delegated_from_coworker IS NULL
        OR delegated_from_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.vy_activity_step'::regclass
      AND conname = 'vy_activity_step_delegated_to_coworker_check'
  ) THEN
    ALTER TABLE ludy_kernel.vy_activity_step
      ADD CONSTRAINT vy_activity_step_delegated_to_coworker_check
      CHECK (
        delegated_to_coworker IS NULL
        OR delegated_to_coworker IN ('gm', 'finance', 'sales', 'marketing', 'analytics', 'system')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.vy_activity_step'::regclass
      AND conname = 'vy_activity_step_delegation_status_check'
  ) THEN
    ALTER TABLE ludy_kernel.vy_activity_step
      ADD CONSTRAINT vy_activity_step_delegation_status_check
      CHECK (
        delegation_status IS NULL
        OR delegation_status IN ('running', 'waiting_approval', 'completed', 'skipped_unhired', 'failed')
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.vy_activity_step'::regclass
      AND conname = 'vy_activity_step_records_read_count_check'
  ) THEN
    ALTER TABLE ludy_kernel.vy_activity_step
      ADD CONSTRAINT vy_activity_step_records_read_count_check
      CHECK (records_read_count IS NULL OR records_read_count >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.vy_activity_step'::regclass
      AND conname = 'vy_activity_step_tokens_used_check'
  ) THEN
    ALTER TABLE ludy_kernel.vy_activity_step
      ADD CONSTRAINT vy_activity_step_tokens_used_check
      CHECK (tokens_used IS NULL OR tokens_used >= 0);
  END IF;
END $$;

DROP POLICY IF EXISTS vy_activity_step_parent_visibility ON ludy_kernel.vy_activity_step;
CREATE POLICY vy_activity_step_parent_visibility ON ludy_kernel.vy_activity_step
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'routine_run' AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_activity_step.org_id
        AND rr.id = vy_activity_step.subject_id
    ))
  )
  WITH CHECK (
    (subject_type = 'task' AND EXISTS (
      SELECT 1 FROM ludy_kernel.task t
      WHERE t.org_id = vy_activity_step.org_id
        AND t.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'proposal' AND EXISTS (
      SELECT 1 FROM ludy_kernel.proposal p
      WHERE p.org_id = vy_activity_step.org_id
        AND p.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'external_mcp_action' AND EXISTS (
      SELECT 1 FROM ludy_kernel.external_mcp_action_proposal a
      WHERE a.org_id = vy_activity_step.org_id
        AND a.id = vy_activity_step.subject_id
    ))
    OR (subject_type = 'routine_run' AND EXISTS (
      SELECT 1 FROM ludy_kernel.vy_routine_run rr
      WHERE rr.org_id = vy_activity_step.org_id
        AND rr.id = vy_activity_step.subject_id
    ))
  );

CREATE OR REPLACE FUNCTION ludy_kernel.vy_activity_step_cleanup_on_parent_delete()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subject_type text := TG_ARGV[0];
BEGIN
  IF v_subject_type NOT IN ('task', 'proposal', 'external_mcp_action', 'routine_run') THEN
    RAISE EXCEPTION 'INVALID_VY_ACTIVITY_SUBJECT_TYPE' USING ERRCODE = '22023';
  END IF;

  IF v_subject_type IN ('external_mcp_action', 'routine_run') THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy.vy_activity:' || pg_catalog.lower(OLD.org_id::text) || ':' || v_subject_type || ':' || pg_catalog.lower(OLD.id::text),
        0
      )
    );
  END IF;

  DELETE FROM ludy_kernel.vy_activity_step
   WHERE org_id = OLD.org_id
     AND subject_type = v_subject_type
     AND subject_id = OLD.id;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_activity_step_cleanup_on_parent_delete()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION ludy_kernel.vy_activity_step_cleanup_on_parent_delete() FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION ludy_kernel.vy_activity_step_cleanup_on_parent_delete() FROM authenticated';
  END IF;
END $$;

DROP TRIGGER IF EXISTS vy_routine_run_vy_activity_step_cleanup_trg ON ludy_kernel.vy_routine_run;
CREATE TRIGGER vy_routine_run_vy_activity_step_cleanup_trg
  AFTER DELETE ON ludy_kernel.vy_routine_run
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_activity_step_cleanup_on_parent_delete('routine_run');

-- ============================================================================
-- 4. Register vy.routine_run in ludy_kernel.member_vy_system_feature
-- ============================================================================
DO $$
DECLARE
  v_con name;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'ludy_kernel.member_vy_system_feature'::regclass
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%split_part%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_kernel.member_vy_system_feature DROP CONSTRAINT IF EXISTS %I', v_con);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.member_vy_system_feature'::regclass
      AND conname = 'member_vy_system_feature_module_check'
  ) THEN
    ALTER TABLE ludy_kernel.member_vy_system_feature
      ADD CONSTRAINT member_vy_system_feature_module_check CHECK (
        module ~ '^[a-z][a-z0-9_]*$'
        AND (
          pg_catalog.split_part(feature, '.', 1) = module
          OR (module = 'kernel' AND pg_catalog.split_part(feature, '.', 1) = 'vy')
        )
      );
  END IF;
END $$;

INSERT INTO ludy_kernel.member_vy_system_feature (feature, module, adr)
VALUES ('vy.routine_run', 'kernel', 'ADR-0049')
ON CONFLICT (feature) DO NOTHING;

-- ============================================================================
-- 5. Worker-only scheduling and reclaim definers
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routines_due(p_limit integer DEFAULT 50)
RETURNS TABLE (org_id uuid, routine_id uuid, next_run_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'VY_ROUTINE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT r.org_id, r.id, r.next_run_at
  FROM ludy_kernel.vy_routine r
  JOIN ludy_kernel.tenant t ON t.org_id = r.org_id AND t.status = 'active'
  JOIN ludy_kernel.user_account u ON u.id = r.owner_user_id AND u.disabled_at IS NULL
  WHERE r.status = 'active'
    AND r.owner_user_id IS NOT NULL
    AND r.next_run_at IS NOT NULL
    AND r.next_run_at <= pg_catalog.now()
  ORDER BY r.next_run_at ASC, r.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routines_due(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routines_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.vy_routines_due(integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_runs_reclaimable(p_limit integer DEFAULT 50)
RETURNS TABLE (org_id uuid, run_id uuid, routine_id uuid, execution_owner text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'VY_ROUTINE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT rr.org_id, rr.id, rr.routine_id, rr.execution_owner
  FROM ludy_kernel.vy_routine_run rr
  JOIN ludy_kernel.tenant t ON t.org_id = rr.org_id AND t.status = 'active'
  WHERE (
    rr.status IN ('queued', 'running')
    AND rr.execution_owner = 'external_mcp'
    AND rr.wake_deadline_at IS NOT NULL
    AND rr.wake_deadline_at <= pg_catalog.now()
  ) OR (
    rr.status IN ('queued', 'running')
    AND rr.execution_owner = 'worker'
    AND (
      (rr.lease_expires_at IS NOT NULL AND rr.lease_expires_at <= pg_catalog.now())
      OR (rr.lease_expires_at IS NULL AND rr.started_at IS NOT NULL AND rr.started_at <= pg_catalog.now() - interval '35 minutes')
      OR (rr.lease_expires_at IS NULL AND rr.status = 'queued')
    )
  )
  ORDER BY rr.created_at ASC, rr.id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_runs_reclaimable(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_runs_reclaimable(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.vy_routine_runs_reclaimable(integer) TO ludy_worker;

-- ============================================================================
-- 6. MCP routine write guard: ludy_kernel.vy_routine_mcp_guard()
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_mcp_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_grant_id uuid;
  v_routine_id uuid;
  v_routine record;
  v_run record;
  v_step_count integer;
  v_link_count integer;
  v_final_status text;
  v_has_proposals boolean;
BEGIN
  IF NOT ludy_kernel.ctx_mcp_engage_write() THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP IS DISTINCT FROM 'INSERT' THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  v_grant_id := ludy_kernel.ctx_agent_id();
  IF v_grant_id IS NULL THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF TG_TABLE_NAME = 'vy_activity_step' THEN
    IF NEW.subject_type IS DISTINCT FROM 'routine_run'
       OR NEW.subject_id IS NULL
       OR NEW.actor_type IS DISTINCT FROM 'agent'
       OR NEW.actor_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    -- Lock parent routine before child run to avoid AB-BA deadlocks with halt/archive/claim.
    SELECT rr.routine_id
      INTO v_routine_id
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.subject_id;

    IF v_routine_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF NEW.kind IN ('completed', 'failed') THEN
      SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
        INTO v_routine
        FROM ludy_kernel.vy_routine r
       WHERE r.org_id = NEW.org_id
         AND r.id = v_routine_id
       FOR UPDATE;
    ELSE
      SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
        INTO v_routine
        FROM ludy_kernel.vy_routine r
       WHERE r.org_id = NEW.org_id
         AND r.id = v_routine_id
       FOR SHARE;
    END IF;

    IF NOT FOUND
       OR v_routine.status NOT IN ('active', 'paused')
       OR v_routine.legal_entity_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.id, rr.routine_id, rr.owner_user_id, rr.execution_owner, rr.external_grant_id, rr.status, rr.private_read, rr.wake_deadline_at
      INTO v_run
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.subject_id
     FOR UPDATE;

    IF NOT FOUND
       OR v_run.execution_owner IS DISTINCT FROM 'external_mcp'
       OR v_run.external_grant_id IS NULL
       OR v_run.external_grant_id IS DISTINCT FROM v_grant_id
       OR v_run.status IS DISTINCT FROM 'running'
       OR v_run.private_read IS DISTINCT FROM false
       OR v_run.wake_deadline_at IS NULL
       OR v_run.wake_deadline_at <= pg_catalog.now()
       OR v_run.owner_user_id IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
           JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = NEW.org_id
            AND m.user_id = v_run.owner_user_id
            AND m.role IN ('owner', 'admin')
            AND u.disabled_at IS NULL
       )
       OR NOT ludy_kernel.member_has_permission(NEW.org_id, v_run.owner_user_id, 'vy.use') THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT pg_catalog.count(*)::integer
      INTO v_step_count
      FROM ludy_kernel.vy_activity_step s
     WHERE s.org_id = NEW.org_id
       AND s.subject_type = 'routine_run'
       AND s.subject_id = NEW.subject_id;

    IF v_step_count >= 12 THEN
      RAISE EXCEPTION 'VY_ROUTINE_STEP_CAP' USING ERRCODE = '54000';
    END IF;

    -- Terminal MCP step finalizes the run atomically so reclaim_stale never re-runs a completed Mode B run.
    IF NEW.kind IN ('completed', 'failed') THEN
      SELECT EXISTS (
        SELECT 1
          FROM ludy_kernel.vy_routine_run_proposal rp
         WHERE rp.org_id = NEW.org_id
           AND rp.routine_run_id = NEW.subject_id
      ) INTO v_has_proposals;

      v_final_status := CASE
        WHEN NEW.kind = 'failed' THEN 'failed'
        WHEN v_has_proposals THEN 'waiting_approval'
        ELSE 'completed'
      END;

      UPDATE ludy_kernel.vy_routine_run
         SET status = v_final_status,
             tainted = true,
             summary = NEW.summary,
             wake_deadline_at = NULL,
             finished_at = pg_catalog.now(),
             updated_at = pg_catalog.now()
       WHERE org_id = NEW.org_id
         AND id = NEW.subject_id;

      UPDATE ludy_kernel.vy_routine
         SET last_run_at = pg_catalog.now(),
             last_run_status = v_final_status,
             updated_at = pg_catalog.now()
       WHERE org_id = NEW.org_id
         AND id = v_run.routine_id;
    END IF;

    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'vy_routine_run_proposal' THEN
    IF NEW.routine_run_id IS NULL OR NEW.proposal_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.routine_id
      INTO v_routine_id
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.routine_run_id;

    IF v_routine_id IS NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT r.status, r.owner_user_id, r.legal_entity_id, r.max_proposals_per_run
      INTO v_routine
      FROM ludy_kernel.vy_routine r
     WHERE r.org_id = NEW.org_id
       AND r.id = v_routine_id
     FOR SHARE;

    IF NOT FOUND
       OR v_routine.status NOT IN ('active', 'paused')
       OR v_routine.legal_entity_id IS NOT NULL THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT rr.id, rr.routine_id, rr.owner_user_id, rr.execution_owner, rr.external_grant_id, rr.status, rr.private_read, rr.wake_deadline_at
      INTO v_run
      FROM ludy_kernel.vy_routine_run rr
     WHERE rr.org_id = NEW.org_id
       AND rr.id = NEW.routine_run_id
     FOR UPDATE;

    IF NOT FOUND
       OR v_run.execution_owner IS DISTINCT FROM 'external_mcp'
       OR v_run.external_grant_id IS NULL
       OR v_run.external_grant_id IS DISTINCT FROM v_grant_id
       OR v_run.status IS DISTINCT FROM 'running'
       OR v_run.private_read IS DISTINCT FROM false
       OR v_run.wake_deadline_at IS NULL
       OR v_run.wake_deadline_at <= pg_catalog.now()
       OR v_run.owner_user_id IS NULL
       OR NOT EXISTS (
         SELECT 1
           FROM ludy_kernel.tenant_member m
           JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = NEW.org_id
            AND m.user_id = v_run.owner_user_id
            AND m.role IN ('owner', 'admin')
            AND u.disabled_at IS NULL
       )
       OR NOT ludy_kernel.member_has_permission(NEW.org_id, v_run.owner_user_id, 'vy.use') THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF NEW.step_id IS NOT NULL AND NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.vy_activity_step s
       WHERE s.org_id = NEW.org_id
         AND s.id = NEW.step_id
         AND s.subject_type = 'routine_run'
         AND s.subject_id = NEW.routine_run_id
    ) THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    SELECT pg_catalog.count(*)::integer
      INTO v_link_count
      FROM ludy_kernel.vy_routine_run_proposal rp
     WHERE rp.org_id = NEW.org_id
       AND rp.routine_run_id = NEW.routine_run_id;

    IF v_link_count >= COALESCE(v_routine.max_proposals_per_run, 15) THEN
      RAISE EXCEPTION 'VY_ROUTINE_PROPOSAL_CAP' USING ERRCODE = '54000';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.proposal p
      WHERE p.org_id = NEW.org_id
        AND p.id = NEW.proposal_id
        AND p.requested_by_grant = v_grant_id
        AND p.status = 'pending'
    ) THEN
      RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'VY_ROUTINE_MCP_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_mcp_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_mcp_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_vy_routine_mcp_guard ON ludy_kernel.vy_activity_step;
CREATE TRIGGER z_vy_routine_mcp_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_kernel.vy_activity_step
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_mcp_guard();
ALTER TABLE ludy_kernel.vy_activity_step ENABLE ALWAYS TRIGGER z_vy_routine_mcp_guard;

DROP TRIGGER IF EXISTS z_vy_routine_mcp_guard ON ludy_kernel.vy_routine_run_proposal;
CREATE TRIGGER z_vy_routine_mcp_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_kernel.vy_routine_run_proposal
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_mcp_guard();
ALTER TABLE ludy_kernel.vy_routine_run_proposal ENABLE ALWAYS TRIGGER z_vy_routine_mcp_guard;

-- Restate ludy_kernel.agent_write_guard() whole from 20270524050000_ludy_kernel_mcp_email_optout_invite.sql
-- adding narrow pg_trigger_depth() > 1 finalization UPDATE branches for vy_routine_run and vy_routine invoked
-- exclusively by z_vy_routine_mcp_guard on terminal ('completed' / 'failed') MCP activity steps.
-- Direct SQL INSERT/UPDATE/DELETE on vy_routine_run or vy_routine under mcp_engage_write (pg_trigger_depth() = 1)
-- remains refused with AGENT_FORBIDDEN.
-- migration-lint: cross-module #13418 agent_write_guard restated whole from 20270524050000_ludy_kernel_mcp_email_optout_invite.sql adding trigger-only finalization UPDATE branches for vy_routine_run and vy_routine
CREATE OR REPLACE FUNCTION ludy_kernel.agent_write_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_agent uuid;
  v_key text;
  v_run uuid;
  v_detail jsonb;
  v_found boolean;
  v_res_id uuid;
  v_res_subject uuid;
  v_res_type text;
  v_ids_ok boolean;
BEGIN
  IF v_ctx IS NULL OR v_ctx ->> 'actor' IS DISTINCT FROM 'agent' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    IF TG_OP = 'INSERT' AND ((TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign') OR (TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'zalo_broadcast')) THEN
      NEW.ai_grant_id := NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF v_ctx ->> 'kind' = 'member_briefing' THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  v_agent := (v_ctx ->> 'agent')::uuid;
  IF (v_ctx ->> 'grantor' IS NOT NULL OR ludy_kernel.ctx_mcp_member_id() IS NOT NULL) THEN
    IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'audit_event' AND TG_OP = 'INSERT' THEN
      IF NEW.actor_type = 'user'
         AND NEW.actor_id = COALESCE(v_ctx ->> 'grantor', ludy_kernel.ctx_mcp_member_id()::text)::uuid
         AND NEW.detail ->> 'mcpGrant' = v_agent::text THEN
        NEW.occurred_at := pg_catalog.now();
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post' THEN
        IF NEW.origin = 'ai' AND NEW.actor_origin = 'mcp' AND NEW.tainted IS TRUE
           AND NEW.author_user_id = (v_ctx ->> 'grantor')::uuid
           AND NEW.status = 'draft' AND NEW.revision = 1 AND NEW.archived_at IS NULL AND NEW.archived_by IS NULL
           AND NEW.assignee_user_id IS NULL AND NEW.due_at IS NULL AND NEW.repost_of IS NULL AND NEW.evergreen_days IS NULL
           AND NEW.recurrence IS NULL AND NEW.recurrence_source_id IS NULL AND NEW.recurrence_count = 0 AND NEW.recurrence_next_at IS NULL AND NEW.recurrence_last_at IS NULL
           AND NEW.text_variations = '[]'::jsonb AND NEW.text_variation_next = 0 THEN
          NEW.ai_grant_id := v_agent;
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_variant' THEN
        IF NEW.status = 'draft' AND NEW.revision = 1 AND NEW.scheduled_at IS NULL AND NEW.queue_slot_at IS NULL AND NEW.review_since IS NULL
           AND NEW.published_at IS NULL AND NEW.external_post_id IS NULL AND NEW.external_url IS NULL AND NEW.removed_at IS NULL
           AND NEW.attempt = 1 AND NEW.error_code IS NULL AND NEW.error_message IS NULL AND NEW.error_retry_at IS NULL AND NEW.next_check_at IS NULL
           AND NEW.paused_connection_version IS NULL AND NEW.edit_state IS NULL AND NEW.content_frozen IS NOT TRUE
           AND NEW.remove_requested_at IS NULL AND NEW.edit_body IS NULL AND NEW.edit_requested_at IS NULL AND NEW.edit_requested_by IS NULL AND NEW.published_revision IS NULL
           AND NEW.media IS NULL AND NEW.link_url IS NULL AND pg_catalog.jsonb_typeof(NEW.settings) = 'object' AND (NEW.settings - 'signature') = '{}'::jsonb
           AND (NEW.settings -> 'signature' IS NULL OR pg_catalog.jsonb_typeof(NEW.settings -> 'signature') = 'string')
           AND EXISTS (SELECT 1 FROM ludy_social.post p
                       WHERE p.org_id = NEW.org_id AND p.id = NEW.post_id AND p.origin = 'ai' AND p.actor_origin = 'mcp'
                         AND p.tainted IS TRUE AND p.author_user_id = (v_ctx ->> 'grantor')::uuid AND p.ai_grant_id = v_agent AND p.status = 'draft') THEN
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_media' THEN
        IF NEW.position >= 1
           AND ludy_kernel.mcp_social_library_media_ok(NEW.org_id, NEW.file_id)
           AND EXISTS (
             SELECT 1 FROM ludy_social.post p
             WHERE p.org_id = NEW.org_id AND p.id = NEW.post_id
               AND p.origin = 'ai' AND p.actor_origin = 'mcp' AND p.tainted IS TRUE
               AND p.author_user_id = (v_ctx ->> 'grantor')::uuid
               AND p.ai_grant_id = v_agent AND p.archived_at IS NULL AND p.status = 'draft'
               AND (
                 (p.revision = 1 AND NOT EXISTS (
                   SELECT 1 FROM ludy_social.post_variant v
                   WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('draft', 'cancelled')
                 ))
                 OR
                 (p.updated_at = pg_catalog.now() AND NOT EXISTS (
                   SELECT 1 FROM ludy_social.post_variant v
                   WHERE v.org_id = p.org_id AND v.post_id = p.id AND v.status NOT IN ('changes_requested', 'cancelled', 'draft')
                 ))
               )
           ) THEN
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'zalo_broadcast' THEN
        IF NEW.origin = 'ai' AND NEW.actor_origin = 'mcp' AND NEW.tainted IS TRUE
           AND NEW.status = 'draft' AND NEW.revision = 1
           AND NEW.created_by = (v_ctx ->> 'grantor')::uuid
           AND NEW.updated_by = (v_ctx ->> 'grantor')::uuid
           AND NEW.approved_by IS NULL AND NEW.approved_at IS NULL AND NEW.proposal_id IS NULL
           AND NEW.month_key IS NULL AND NEW.external_broadcast_id IS NULL
           AND NEW.sent_count = 0 AND NEW.failed_count = 0
           AND NEW.error_code IS NULL AND NEW.sent_at IS NULL
           AND (NEW.media_file_id IS NULL OR ludy_kernel.mcp_social_library_media_ok(NEW.org_id, NEW.media_file_id)) THEN
          NEW.ai_grant_id := v_agent;
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post' THEN
        IF ludy_kernel.mcp_social_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['body', 'title', 'revision', 'updated_at', 'search_text']::text[]
           AND NEW.revision = OLD.revision + 1 AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id THEN
          NEW.updated_at := pg_catalog.now();
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_variant' THEN
        IF OLD.status = 'changes_requested' AND NEW.status = 'draft'
           AND ludy_kernel.mcp_social_own_ai_post(OLD.org_id, OLD.post_id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND EXISTS (SELECT 1 FROM ludy_social.post q WHERE q.org_id = OLD.org_id AND q.id = OLD.post_id AND q.updated_at = pg_catalog.now())
           AND NOT EXISTS (SELECT 1 FROM ludy_social.post_variant s
                           WHERE s.org_id = OLD.org_id AND s.post_id = OLD.post_id AND s.status NOT IN ('changes_requested', 'cancelled', 'draft'))
           AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['body', 'title', 'content_hash', 'revision', 'status', 'updated_at', 'search_text']::text[]
           AND NEW.revision = OLD.revision + 1 AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id AND NEW.post_id = OLD.post_id THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_draft' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'DELETE' THEN
      IF TG_TABLE_SCHEMA = 'ludy_social' AND TG_TABLE_NAME = 'post_media' THEN
        IF ludy_kernel.mcp_social_own_ai_post(OLD.org_id, OLD.post_id, (v_ctx ->> 'grantor')::uuid, v_agent)
           AND EXISTS (SELECT 1 FROM ludy_social.post q WHERE q.org_id = OLD.org_id AND q.id = OLD.post_id AND q.status = 'draft' AND q.revision > 1 AND q.updated_at = pg_catalog.now())
           AND NOT EXISTS (SELECT 1 FROM ludy_social.post_variant s
                           WHERE s.org_id = OLD.org_id AND s.post_id = OLD.post_id AND s.status NOT IN ('changes_requested', 'cancelled', 'draft')) THEN
          RETURN OLD;
        END IF;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_company_proposal' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT'
       AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'proposal' THEN
      NEW.eligible_approvers := ludy_kernel.approval_eligible_now(NEW.org_id, NEW.command);
      IF NEW.requested_by_grant = v_agent AND NEW.status = 'pending' AND NEW.revision = 1 AND NEW.tainted IS TRUE
         AND NEW.requested_by_agent IS NULL AND NEW.requested_by_run IS NULL AND NEW.source_task_id IS NULL AND NEW.request_event_id IS NULL
         AND NEW.decided_by IS NULL AND NEW.decided_at IS NULL AND NEW.decided_by_agent IS NULL AND NEW.decision_note IS NULL
         AND NEW.executed_command_id IS NULL AND NEW.result IS NULL AND NEW.source_file_id IS NULL AND NEW.extraction_id IS NULL
         AND NEW.duplicate_of IS NULL AND NEW.resubmitted_from IS NULL AND NEW.policy_flags IS NULL AND NEW.co_authors IS NULL
         AND NEW.reminded_at IS NULL AND NEW.escalated_at IS NULL
         AND NEW.mcp_client_name IS NOT NULL AND NEW.mcp_client_host IS NOT NULL
         AND NEW.request_input IS NULL AND NEW.created_at BETWEEN pg_catalog.now() - interval '1 minute' AND pg_catalog.now() + interval '1 minute'
         AND NEW.eligible_approvers IS NOT NULL AND pg_catalog.cardinality(NEW.eligible_approvers) > 0
         AND pg_catalog.jsonb_typeof(NEW.authors) = 'array' AND pg_catalog.jsonb_array_length(NEW.authors) = 2
         AND NEW.authors -> 0 ->> 'type' = 'agent' AND NEW.authors -> 0 ->> 'id' = v_agent::text AND NEW.authors -> 0 ->> 'run' = v_agent::text
         AND NEW.authors -> 1 ->> 'type' = 'user' AND NEW.authors -> 1 ->> 'id' = v_ctx ->> 'grantor'
         AND pg_catalog.cardinality((ludy_kernel.approval_command_policy(NEW.command)).roles) > 0
         AND EXISTS (SELECT 1 FROM ludy_kernel.mcp_proposal_command mc WHERE mc.command = NEW.command AND mc.scope = v_ctx ->> 'scope' AND mc.kind = NEW.kind) THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'INSERT' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign'
       AND ludy_kernel.mcp_write_row_ok('mcp_engage_write', 'ludy_email.campaign', 'INSERT', NULL, pg_catalog.to_jsonb(NEW), (v_ctx ->> 'grantor')::uuid) THEN
      NEW.ai_grant_id := v_agent;
      RETURN NEW;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL AND TG_OP = 'UPDATE' AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'campaign' THEN
      IF ludy_kernel.mcp_email_sent_back(OLD.org_id, OLD.id, (v_ctx ->> 'grantor')::uuid, v_agent)
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['subject', 'blocks', 'content_hash', 'revision', 'updated_by', 'updated_at']::text[]
         AND NEW.revision = OLD.revision + 1 AND NEW.status = 'draft' AND NEW.updated_by = (v_ctx ->> 'grantor')::uuid
         AND NEW.id = OLD.id AND NEW.org_id = OLD.org_id AND NEW.ai_grant_id IS NOT DISTINCT FROM OLD.ai_grant_id THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL
       AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'mail_suppression'
       AND TG_OP IN ('INSERT', 'UPDATE') THEN
      IF NEW.org_id = (v_ctx ->> 'org')::uuid
         AND NEW.scope = 'marketing' AND NEW.lifted_at IS NULL
         AND ((TG_OP = 'INSERT' AND NEW.reason = 'unsubscribe_all' AND NEW.source_message_id IS NULL AND NEW.created_by IS NULL)
              OR (TG_OP = 'UPDATE' AND OLD.scope = 'marketing' AND OLD.lifted_at IS NULL
                  AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['last_unsubscribed_at']::text[]))
         AND (EXISTS (
                SELECT 1
                  FROM ludy_email.consent_event ce
                  JOIN ludy_kernel.contact_point cp ON cp.org_id = ce.org_id AND cp.id = ce.contact_point_id
                 WHERE ce.org_id = NEW.org_id
                   AND ce.action = 'opt_out'
                   AND ce.source = 'chat:opt_out'
                   AND ce.created_at >= pg_catalog.now()
                   AND ce.evidence ->> 'recordedBy' = v_ctx ->> 'grantor'
                   AND cp.kind = 'email'
                   AND cp.erased_at IS NULL
                   AND cp.value_norm IS NOT NULL
                   AND ludy_kernel.mail_address_hash(cp.value_norm) = NEW.to_hash
              )
              OR EXISTS (
                SELECT 1
                  FROM ludy_kernel.party p
                  JOIN ludy_kernel.conversation c ON c.org_id = p.org_id AND c.party_id = p.id
                  JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.conversation_id = c.id
                 WHERE p.org_id = NEW.org_id
                   AND p.erased_at IS NULL
                   AND p.duplicate_of IS NULL
                   AND p.email IS NOT NULL
                   AND ludy_kernel.mail_address_hash(pg_catalog.lower(pg_catalog.btrim(p.email))) = NEW.to_hash
                   AND m.direction = 'in'
                   AND m.author_kind = 'contact'
                   AND m.platform_removed_at IS NULL
              )) THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL
       AND TG_TABLE_SCHEMA = 'ludy_email' AND TG_TABLE_NAME = 'opt_in_token'
       AND TG_OP = 'UPDATE' THEN
      IF OLD.org_id = (v_ctx ->> 'org')::uuid
         AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['consumed_at']::text[]
         AND (EXISTS (
                SELECT 1
                  FROM ludy_email.consent_event ce
                 WHERE ce.org_id = OLD.org_id
                   AND ce.contact_point_id = OLD.contact_point_id
                   AND ce.action = 'opt_out'
                   AND ce.source = 'chat:opt_out'
                   AND ce.created_at >= pg_catalog.now()
                   AND ce.evidence ->> 'recordedBy' = v_ctx ->> 'grantor'
              )
              OR EXISTS (
                SELECT 1
                  FROM ludy_kernel.contact_point cp
                  JOIN ludy_kernel.conversation c ON c.org_id = cp.org_id AND c.party_id = cp.party_id
                  JOIN ludy_kernel.conversation_message m ON m.org_id = c.org_id AND m.conversation_id = c.id
                 WHERE cp.org_id = OLD.org_id
                   AND cp.id = OLD.contact_point_id
                   AND cp.party_id IS NOT NULL
                   AND cp.erased_at IS NULL
                   AND m.direction = 'in'
                   AND m.author_kind = 'contact'
                   AND m.platform_removed_at IS NULL
              )) THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL
       AND pg_catalog.pg_trigger_depth() > 1
       AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'vy_routine_run'
       AND TG_OP = 'UPDATE' THEN
      IF OLD.org_id = (v_ctx ->> 'org')::uuid
         AND NEW.org_id = OLD.org_id AND NEW.id = OLD.id
         AND OLD.execution_owner = 'external_mcp'
         AND OLD.external_grant_id = v_agent
         AND OLD.status = 'running'
         AND OLD.private_read IS FALSE
         AND NEW.status IN ('completed', 'waiting_approval', 'failed')
         AND NEW.tainted IS TRUE
         AND NEW.wake_deadline_at IS NULL
         AND NEW.finished_at IS NOT NULL
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['status', 'tainted', 'summary', 'wake_deadline_at', 'finished_at', 'updated_at']::text[] THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' = 'mcp_engage_write' AND v_ctx ->> 'grantor' IS NOT NULL
       AND pg_catalog.pg_trigger_depth() > 1
       AND TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_TABLE_NAME = 'vy_routine'
       AND TG_OP = 'UPDATE' THEN
      IF OLD.org_id = (v_ctx ->> 'org')::uuid
         AND NEW.org_id = OLD.org_id AND NEW.id = OLD.id
         AND NEW.last_run_status IN ('completed', 'waiting_approval', 'failed')
         AND NEW.last_run_at IS NOT NULL
         AND ludy_kernel.mcp_changed_columns(pg_catalog.to_jsonb(OLD), pg_catalog.to_jsonb(NEW)) <@ ARRAY['last_run_at', 'last_run_status', 'updated_at']::text[]
         AND EXISTS (
           SELECT 1
             FROM ludy_kernel.vy_routine_run rr
            WHERE rr.org_id = OLD.org_id
              AND rr.routine_id = OLD.id
              AND rr.execution_owner = 'external_mcp'
              AND rr.external_grant_id = v_agent
              AND rr.status = NEW.last_run_status
              AND rr.finished_at = NEW.last_run_at
         ) THEN
        RETURN NEW;
      END IF;
    END IF;
    IF v_ctx ->> 'kind' IN ('mcp_engage_write', 'mcp_ads_draft', 'mcp_notes_draft_write') AND v_ctx ->> 'grantor' IS NOT NULL
       AND ludy_kernel.mcp_write_row_ok(
         v_ctx ->> 'kind', TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_OP,
         CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE pg_catalog.to_jsonb(OLD) END,
         CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE pg_catalog.to_jsonb(NEW) END,
         (v_ctx ->> 'grantor')::uuid) THEN
      IF TG_OP = 'DELETE' THEN
        RETURN OLD;
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  IF v_ctx ->> 'kind' = 'member_vy' THEN
    IF EXISTS (SELECT 1 FROM ludy_kernel.member_vy_table c
               WHERE c.table_name = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME AND c.mode = 'write') THEN
      IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
      END IF;
      IF TG_TABLE_NAME = 'member_vy_result' THEN
        IF TG_OP <> 'UPDATE' OR OLD.run_id IS DISTINCT FROM (v_ctx ->> 'run')::uuid OR NEW.run_id IS DISTINCT FROM OLD.run_id
           OR NEW.tainted IS NOT TRUE THEN
          RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
        END IF;
      END IF;
      RETURN NEW;
    END IF;
    IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_OP <> 'DELETE' THEN
      v_run := (v_ctx ->> 'run')::uuid;
      IF TG_TABLE_NAME = 'audit_event' THEN
        v_detail := NEW.detail;
        SELECT r.id, r.subject_id, r.subject_type INTO v_res_id, v_res_subject, v_res_type
        FROM ludy_kernel.member_vy_result r WHERE r.org_id = NEW.org_id AND r.run_id = v_run;
        v_found := FOUND;
        v_ids_ok := v_detail IS NULL OR (
          (v_detail -> 'runId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'runId') = 'null' OR v_detail ->> 'runId' = v_run::text)
          AND (v_detail -> 'resultId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'resultId') = 'null' OR (v_found AND v_detail ->> 'resultId' = v_res_id::text))
          AND (v_detail -> 'subjectId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectId') = 'null' OR (v_found AND v_detail ->> 'subjectId' = v_res_subject::text))
          AND (v_detail -> 'subjectType' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectType') = 'null' OR (v_found AND v_detail ->> 'subjectType' = v_res_type)));
        IF TG_OP = 'INSERT' AND NEW.actor_type = 'agent' AND NEW.actor_id = v_agent
           AND COALESCE(v_ids_ok, false)
           AND NEW.detail ->> 'agentRun' = (v_ctx ->> 'run')
           AND ((ludy_kernel.member_vy_audit_command_ok(NEW.command) AND ludy_kernel.member_vy_audit_target_ok(NEW.target_type)
                 AND (NEW.target_id IS NULL OR (NEW.target_type = 'kernel.ai_run' AND NEW.target_id = v_run)))
                OR (NEW.target_id IS NULL
                    AND ludy_kernel.member_vy_denied_audit_ok(NEW.org_id, v_agent, (v_ctx ->> 'run')::uuid, NEW.outcome, NEW.command, NEW.target_type, NEW.detail)))
           AND NEW.input_sha256 ~ '^(k1:)?[0-9a-f]{64}$'
           AND ludy_kernel.member_vy_audit_detail_ok(NEW.detail) THEN
          NEW.occurred_at := pg_catalog.now();
          RETURN NEW;
        END IF;
      ELSIF TG_TABLE_NAME = 'idempotency_key' THEN
        v_detail := NEW.response;
        SELECT r.id, r.subject_id, r.subject_type INTO v_res_id, v_res_subject, v_res_type
        FROM ludy_kernel.member_vy_result r WHERE r.org_id = NEW.org_id AND r.run_id = v_run;
        v_found := FOUND;
        v_ids_ok := v_detail IS NULL OR (
          (v_detail -> 'runId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'runId') = 'null' OR v_detail ->> 'runId' = v_run::text)
          AND (v_detail -> 'resultId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'resultId') = 'null' OR (v_found AND v_detail ->> 'resultId' = v_res_id::text))
          AND (v_detail -> 'subjectId' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectId') = 'null' OR (v_found AND v_detail ->> 'subjectId' = v_res_subject::text))
          AND (v_detail -> 'subjectType' IS NULL OR pg_catalog.jsonb_typeof(v_detail -> 'subjectType') = 'null' OR (v_found AND v_detail ->> 'subjectType' = v_res_type)));
        IF NEW.actor_key = 'agent:' || v_agent::text || ':' || (v_ctx ->> 'run')
           AND COALESCE(v_ids_ok, false)
           AND (TG_OP = 'INSERT' OR OLD.actor_key = NEW.actor_key)
           AND NEW.key ~ '^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64})$'
           AND ludy_kernel.member_vy_audit_command_ok(NEW.command)
           AND NEW.request_sha256 ~ '^(k1:)?[0-9a-f]{64}$'
           AND (NEW.response IS NULL OR ludy_kernel.member_vy_audit_detail_ok(NEW.response)) THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
  END IF;
  IF TG_TABLE_SCHEMA = 'ludy_kernel' AND TG_OP <> 'DELETE' THEN
    IF TG_TABLE_NAME = 'audit_event' THEN
      IF TG_OP = 'INSERT' AND NEW.actor_type = 'agent' AND NEW.actor_id = v_agent
         AND NEW.detail ->> 'agentRun' = (v_ctx ->> 'run') THEN
        NEW.occurred_at := pg_catalog.now();
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'outbox_pending' THEN
      IF TG_OP = 'INSERT' THEN
        RETURN NEW;
      END IF;
    ELSIF TG_TABLE_NAME = 'idempotency_key' THEN
      v_key := 'agent:' || v_agent::text || ':' || (v_ctx ->> 'run');
      IF NEW.actor_key = v_key THEN
        IF TG_OP = 'INSERT' THEN
          RETURN NEW;
        END IF;
        IF OLD.actor_key = v_key THEN
          RETURN NEW;
        END IF;
      END IF;
    ELSIF TG_TABLE_NAME = 'agent_wakeup' THEN
      IF NEW.status = 'pending' AND NEW.run_id IS NULL AND EXISTS (
           SELECT 1 FROM ludy_kernel.position p
           WHERE p.org_id = NEW.org_id AND p.holder_agent_id = NEW.agent_id
             AND ludy_kernel.position_in_subtree(NEW.org_id, (v_ctx ->> 'position')::uuid, p.id)) THEN
        IF TG_OP = 'INSERT' THEN
          NEW.request_count := 1;
          NEW.tainted := NEW.tainted OR ludy_kernel.ctx_run_tainted();
          RETURN NEW;
        END IF;
        IF OLD.status = 'pending' AND OLD.org_id = NEW.org_id AND OLD.id = NEW.id AND OLD.agent_id = NEW.agent_id
           AND OLD.created_at = NEW.created_at AND NEW.request_count >= OLD.request_count
           AND NEW.request_depth >= OLD.request_depth THEN
          NEW.tainted := NEW.tainted OR OLD.tainted OR ludy_kernel.ctx_run_tainted();
          RETURN NEW;
        END IF;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501', DETAIL = TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_write_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ============================================================================
-- 7. Restate ludy_kernel.mcp_write_row_ok adding vy_activity_step & vy_routine_run_proposal
-- ============================================================================
-- migration-lint: cross-module #13418 mcp_write_row_ok restates the full engage write guard from 20270606200000_ludy_crm_multi_carrier_shipping.sql adding ludy_kernel.vy_activity_step and ludy_kernel.vy_routine_run_proposal with strict non-NULL DEFAULT VALUES guards
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_write_row_ok(p_kind text, p_table text, p_op text, p_old jsonb, p_new jsonb, p_grantor uuid) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_changed text[];
BEGIN
  IF p_op NOT IN ('INSERT', 'UPDATE', 'DELETE') THEN
    RETURN false;
  END IF;
  v_changed := CASE WHEN p_op = 'UPDATE' THEN ludy_kernel.mcp_changed_columns(p_old, p_new) ELSE ARRAY[]::text[] END;
  IF p_kind = 'mcp_engage_write' THEN
    RETURN CASE
      WHEN p_table = 'ludy_kernel.conversation' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['assignee_user_id', 'status', 'resolved_at', 'resolved_by', 'party_id', 'intent', 'intent_set_by', 'intent_set_at', 'updated_at']::text[]
        AND p_new ->> 'status' IN ('new', 'pending', 'resolved')
        AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' IS NOT DISTINCT FROM p_old ->> 'resolved_by' OR p_new ->> 'resolved_by' = p_grantor::text)
        AND (p_new ->> 'intent' IS NULL OR p_new ->> 'intent' IN ('question', 'order_or_price', 'complaint', 'invoice_request', 'spam'))
        AND ((p_new ->> 'intent' IS NULL) = (p_new ->> 'intent_set_at' IS NULL))
        AND (NOT (v_changed && ARRAY['intent', 'intent_set_by', 'intent_set_at']::text[])
             OR (p_new ->> 'intent' IS NULL AND p_new ->> 'intent_set_by' IS NULL)
             OR (p_new ->> 'intent' IS NOT NULL AND p_new ->> 'intent_set_by' = p_grantor::text))
      WHEN p_table = 'ludy_kernel.conversation_note' THEN
        p_op = 'INSERT' AND p_new ->> 'author_user_id' = p_grantor::text
      WHEN p_table = 'ludy_kernel.party' THEN
        (p_op = 'INSERT'
          AND p_new ->> 'source_trust' = 'external'
          AND p_new ->> 'erased_at' IS NULL
          AND ((p_new ->> 'email' IS NULL AND p_new ->> 'email_trust' IS NULL)
               OR (p_new ->> 'email' IS NOT NULL AND p_new ->> 'email_trust' = 'unverified'))
          AND p_new ->> 'email_source_conversation_id' IS NULL
          AND ((p_new ->> 'phone' IS NULL AND p_new ->> 'phone_trust' IS NULL)
               OR (p_new ->> 'phone' IS NOT NULL AND p_new ->> 'phone_trust' = 'unverified'))
          AND p_new ->> 'phone_source_conversation_id' IS NULL)
        OR (p_op = 'UPDATE'
            AND v_changed <@ ARRAY['email', 'email_trust', 'email_source_conversation_id', 'phone', 'phone_trust', 'phone_source_conversation_id', 'version', 'updated_at', 'search']::text[]
            AND (p_new ->> 'search' IS NULL OR p_new -> 'search' IS NOT DISTINCT FROM p_old -> 'search')
            AND (p_old ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version') ~ '^[0-9]+$'
            AND (p_new ->> 'version')::int = (p_old ->> 'version')::int + 1
            AND p_old ->> 'duplicate_of' IS NULL
            AND p_old ->> 'erased_at' IS NULL
            AND p_old ->> 'name' IS DISTINCT FROM 'Đã xóa theo yêu cầu'
            AND ((p_new ->> 'email' IS NOT DISTINCT FROM p_old ->> 'email'
                  AND p_new ->> 'email_trust' IS NOT DISTINCT FROM p_old ->> 'email_trust'
                  AND p_new ->> 'email_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'email_source_conversation_id')
                 OR (p_old ->> 'email' IS NULL
                     AND p_new ->> 'email' IS NOT NULL
                     AND p_new ->> 'email_trust' = 'unverified'
                     AND p_new ->> 'email_source_conversation_id' IS NOT NULL))
            AND ((p_new ->> 'phone' IS NOT DISTINCT FROM p_old ->> 'phone'
                  AND p_new ->> 'phone_trust' IS NOT DISTINCT FROM p_old ->> 'phone_trust'
                  AND p_new ->> 'phone_source_conversation_id' IS NOT DISTINCT FROM p_old ->> 'phone_source_conversation_id')
                 OR (p_old ->> 'phone' IS NULL
                     AND p_new ->> 'phone' IS NOT NULL
                     AND p_new ->> 'phone_trust' = 'unverified'
                     AND p_new ->> 'phone_source_conversation_id' IS NOT NULL))
            AND (p_new ->> 'email' IS DISTINCT FROM p_old ->> 'email' OR p_new ->> 'phone' IS DISTINCT FROM p_old ->> 'phone'))
      WHEN p_table = 'ludy_kernel.vy_activity_step' THEN
        p_op = 'INSERT'
        AND p_new ->> 'subject_type' IS NOT NULL
        AND p_new ->> 'subject_type' = 'routine_run'
        AND p_new ->> 'subject_id' IS NOT NULL
        AND p_new ->> 'actor_type' IS NOT NULL
        AND p_new ->> 'actor_type' = 'agent'
        AND p_new ->> 'actor_id' IS NULL
        AND p_new ->> 'summary' IS NOT NULL
      WHEN p_table = 'ludy_kernel.vy_routine_run_proposal' THEN
        p_op = 'INSERT'
        AND p_new ->> 'routine_run_id' IS NOT NULL
        AND p_new ->> 'proposal_id' IS NOT NULL
        AND p_new ->> 'coworker_key' IS NOT NULL
        AND p_new ->> 'coworker_key' IN ('gm', 'finance', 'sales', 'marketing', 'analytics')
      WHEN p_table = 'ludy_crm.booking' THEN
        p_op = 'UPDATE'
        AND p_old ->> 'calendar_event_id' IS NOT NULL
        AND (
          (v_changed <@ ARRAY['status', 'no_show_at', 'no_show_by']::text[]
           AND ((p_old ->> 'status' = 'confirmed'
                 AND p_new ->> 'status' = 'no_show'
                 AND p_new ->> 'no_show_at' IS NOT NULL
                 AND p_new ->> 'no_show_by' = p_grantor::text)
                OR (p_old ->> 'status' = 'no_show'
                    AND p_new ->> 'status' = 'confirmed'
                    AND p_new ->> 'no_show_at' IS NULL
                    AND p_new ->> 'no_show_by' IS NULL)))
          OR (v_changed <@ ARRAY['deal_id', 'deal_link_source']::text[]
              AND p_old ->> 'status' IN ('confirmed', 'cancelled', 'no_show')
              AND p_new ->> 'deal_id' IS NOT NULL
              AND p_new ->> 'deal_link_source' = 'manual')
        )
      WHEN p_table = 'ludy_crm.company_dossier' THEN
        p_op = 'UPDATE'
        AND v_changed <@ ARRAY['public_verified', 'updated_at']::text[]
        AND pg_catalog.jsonb_typeof(p_new -> 'public_verified') = 'object'
        AND ((p_new -> 'public_verified') - 'mcpResearch') IS NOT DISTINCT FROM (COALESCE(p_old -> 'public_verified', '{}'::jsonb) - 'mcpResearch')
        AND pg_catalog.jsonb_typeof((p_new -> 'public_verified') -> 'mcpResearch') = 'array'
        AND pg_catalog.jsonb_array_length((p_new -> 'public_verified') -> 'mcpResearch') BETWEEN 1 AND 50
      WHEN p_table = 'ludy_crm.pipeline' THEN
        p_op = 'INSERT'
        AND p_new ->> 'is_default' = 'true'
        AND p_new ->> 'name' = 'Quy trình bán hàng'
        AND p_new ->> 'position' = '1'
        AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_crm.pipeline_stage' THEN
        p_op = 'INSERT' AND (p_new ->> 'name') || '|' || (p_new ->> 'kind') || '|' || (p_new ->> 'position') = ANY (ARRAY[
          'Mới|open|1', 'Đã liên hệ|open|2', 'Báo giá|open|3', 'Thương lượng|open|4', 'Thắng|won|5', 'Thua|lost|6']::text[])
      WHEN p_table = 'ludy_crm.deal' THEN
        (p_op = 'INSERT' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text AND p_new ->> 'referral_won_at' IS NULL)
        OR (p_op = 'UPDATE' AND v_changed <@ ARRAY['stage_id', 'sort_key', 'closed_at', 'lost_reason', 'referral_won_at', 'version', 'updated_by', 'updated_at']::text[]
            AND (p_new ->> 'referral_won_at' IS NOT DISTINCT FROM p_old ->> 'referral_won_at'
                 OR (p_old ->> 'referral_won_at' IS NULL AND p_old ->> 'referred_by_party_id' IS NOT NULL AND p_new ->> 'closed_at' IS NOT NULL AND p_new ->> 'lost_reason' IS NULL))
            AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND v_changed = ARRAY['sort_key']::text[])
        OR (p_op = 'UPDATE' AND p_old ->> 'actor_origin' = 'mcp' AND p_old ->> 'closed_at' IS NULL
            AND v_changed <@ ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND v_changed && ARRAY['title', 'amount', 'expected_close', 'referred_by_party_id']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
        OR (p_op = 'UPDATE' AND p_old ->> 'closed_at' IS NULL
            AND p_old ->> 'referred_by_party_id' IS NULL AND p_new ->> 'referred_by_party_id' IS NOT NULL
            AND v_changed <@ ARRAY['referred_by_party_id', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text AND (p_new ->> 'version')::integer = (p_old ->> 'version')::integer + 1)
      WHEN p_table = 'ludy_crm.deal_stage_history' THEN
        p_op = 'INSERT'
        AND p_new ->> 'deal_id' IS NOT NULL
        AND p_new ->> 'to_stage_id' IS NOT NULL
        AND p_new ->> 'changed_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.deal_next_step' THEN
        p_op = 'UPDATE' AND v_changed <@ ARRAY['status', 'closed_reason', 'resolved_at', 'resolved_by', 'snoozed_until']::text[]
        AND p_new ->> 'status' IN ('open', 'done', 'closed') AND (p_new ->> 'resolved_by' IS NULL OR p_new ->> 'resolved_by' = p_grantor::text)
      WHEN p_table = 'ludy_crm.dy_action_bundle' THEN
        p_op = 'INSERT'
        AND p_new ->> 'origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'coworker' = 'sales'
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'edited_before_approve' = 'false'
        AND p_new -> 'applied_items' = '[]'::jsonb
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
      WHEN p_table = 'ludy_crm.quote' THEN
        (p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' = p_grantor::text)
        OR (p_op = 'UPDATE' AND p_old ->> 'status' = 'draft' AND p_new ->> 'status' = 'draft'
            AND v_changed <@ ARRAY['valid_until', 'remarks', 'terms', 'subtotal', 'vat_amount', 'total', 'version', 'updated_by', 'updated_at']::text[]
            AND p_new ->> 'updated_by' = p_grantor::text)
      WHEN p_table = 'ludy_email.campaign' THEN
        p_op = 'INSERT' AND p_new ->> 'status' = 'draft' AND p_new ->> 'ai_drafted' = 'true' AND p_new ->> 'revision' = '1'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'updated_by' IS NULL
        AND p_new ->> 'scheduled_at' IS NULL AND p_new ->> 'started_at' IS NULL AND p_new ->> 'sent_at' IS NULL AND p_new ->> 'paused_at' IS NULL
        AND p_new ->> 'pause_reason' IS NULL AND p_new ->> 'cancelled_at' IS NULL AND p_new ->> 'recipient_snapshot_done' = 'false'
        AND p_new ->> 'total_recipients' = '0' AND p_new ->> 'queued_count' = '0' AND p_new ->> 'skipped_count' = '0'
      WHEN p_table = 'ludy_email.template' THEN
        p_op = 'INSERT' AND p_new ->> 'kind' = 'campaign' AND p_new ->> 'slot' IS NULL AND p_new ->> 'ai_drafted' = 'true'
        AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'published_version' IS NULL AND p_new ->> 'archived_at' IS NULL
      WHEN p_table = 'ludy_email.consent_event' THEN
        p_op = 'INSERT'
        AND p_new ->> 'action' = 'opt_out'
        AND p_new ->> 'basis' = 'api'
        AND p_new ->> 'source' = 'chat:opt_out'
        AND p_new -> 'evidence' ->> 'channel' = 'chat'
        AND (p_new -> 'evidence' ->> 'messageId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        AND p_new -> 'evidence' ->> 'recordedBy' = p_grantor::text
      WHEN p_table = 'ludy_email.subscription' THEN
        (p_op = 'INSERT'
         AND p_new ->> 'status' = 'unsubscribed'
         AND p_new ->> 'operator_note' IS NULL
         AND p_new ->> 'welcome_sent_at' IS NULL)
        OR (p_op = 'UPDATE'
            AND p_new ->> 'status' = 'unsubscribed'
            AND v_changed <@ ARRAY['status', 'latest_event_id', 'updated_at']::text[])
      WHEN p_table = 'ludy_crm.quote_line' THEN
        p_op IN ('INSERT', 'DELETE')
      WHEN p_table = 'ludy_crm.sales_order_shipment' THEN
        p_op = 'INSERT'
        AND p_new ->> 'carrier' IN ('ghn', 'ghtk', 'viettel_post')
        AND p_new ->> 'status' = 'quoting'
        AND p_new ->> 'quoted_fee_vnd' ~ '^0(?:\.0+)?$'
        AND p_new ->> 'actual_fee_vnd' IS NULL
        AND p_new ->> 'tracking_code' IS NULL
        AND p_new ->> 'carrier_order_id' IS NULL
        AND p_new ->> 'expected_delivery_at' IS NULL
        AND p_new ->> 'error_code' IS NULL
        AND p_new ->> 'proposal_id' IS NULL
        AND p_new ->> 'quoted_at' IS NULL
        AND p_new ->> 'queued_at' IS NULL
        AND p_new ->> 'claimed_at' IS NULL
        AND p_new ->> 'settled_at' IS NULL
        AND p_new ->> 'pii_redacted_at' IS NULL
        AND p_new ->> 'status_at' IS NULL
        AND p_new -> 'status_history' = '[]'::jsonb
        AND p_new ->> 'cod_collected_vnd' IS NULL
        AND p_new ->> 'last_polled_at' IS NULL
        AND p_new ->> 'next_poll_after' IS NULL
        AND p_new ->> 'poll_backoff_count' = '0'
        AND p_new ->> 'cancel_requested_at' IS NULL
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_crm.enrichment_external_proposal' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'source' = 'mcp_external'
        AND p_new ->> 'connector_id' IS NULL
        AND p_new ->> 'status' = 'pending'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'created_by' = p_grantor::text
      WHEN p_table = 'ludy_social.listening_item' THEN
        p_op = 'INSERT'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'ingest_channel' = 'mcp_external'
        AND p_new ->> 'source_id' IS NULL
        AND p_new ->> 'status' = 'open'
        AND p_new ->> 'sentiment' = 'unclassified'
        AND p_new ->> 'triage_source' = 'rules'
        AND p_new ->> 'decided_by' IS NULL
        AND p_new ->> 'decided_at' IS NULL
        AND p_new ->> 'ai_reply_draft' IS NULL
        AND p_new ->> 'ai_reason' IS NULL
        AND p_new ->> 'ai_triaged_at' IS NULL
        AND p_new ->> 'ai_suggest_crm_followup' = 'false'
        AND p_new ->> 'conversation_id' IS NULL
        AND p_new ->> 'party_id' IS NULL
        AND p_new ->> 'task_id' IS NULL
        AND p_new ->> 'triage_note' IS NULL
        AND p_new -> 'matched_keywords' = '[]'::jsonb
        AND p_new ->> 'created_by' = p_grantor::text
      ELSE false
    END;
  ELSIF p_kind = 'mcp_ads_draft' THEN
    RETURN CASE
      WHEN p_table = 'ludy_ads.ad_campaign_draft' THEN
        p_op = 'INSERT' AND p_new ->> 'origin' = 'ai' AND p_new ->> 'status' = 'draft' AND p_new ->> 'created_by' = p_grantor::text AND p_new ->> 'proposal_id' IS NULL AND p_new ->> 'approved_at' IS NULL
      ELSE false
    END;
  ELSIF p_kind = 'mcp_notes_draft_write' THEN
    RETURN CASE
      -- Create-only unpublished AI draft note for the sealed grantor (#6826, #8181): INSERT only, Uy or Dy, never edit/overwrite/delete/publish, never notebooks/meetings/todos.
      WHEN p_table = 'ludy_notes.note' THEN
        p_op = 'INSERT'
        AND p_new ->> 'author_user_id' = p_grantor::text
        AND p_new ->> 'visibility' = 'private'
        AND p_new ->> 'tainted' = 'true'
        AND p_new ->> 'actor_origin' = 'mcp'
        AND p_new ->> 'ai_coworker' IN ('uy', 'dy')
        AND p_new ->> 'mcp_dedupe_key' IS NOT NULL
        AND p_new ->> 'notebook_id' IS NULL
        AND p_new ->> 'source_meeting_id' IS NULL
        AND p_new ->> 'pinned' = 'false'
        AND p_new ->> 'archived_at' IS NULL
        AND p_new ->> 'deleted_at' IS NULL
        AND p_new ->> 'revision' = '1'
      ELSE false
    END;
  END IF;
  RETURN false;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 8. Extend fixed kernel wake type vy.routine_due (zero-PII 4-key payload)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_body_ok(p_body jsonb, p_id uuid, p_org uuid, p_grant uuid, p_type text)
RETURNS boolean LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  k text;
  v_item jsonb;
  v_items jsonb;
  v_fields jsonb;
  v_kind jsonb;
  v_val text;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
BEGIN
  IF p_body IS NULL OR pg_catalog.jsonb_typeof(p_body) <> 'object' THEN
    RETURN false;
  END IF;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body) LOOP
    IF k NOT IN ('id', 'type', 'created_at', 'org', 'grant', 'data') THEN
      RETURN false;
    END IF;
  END LOOP;
  IF p_body ->> 'id' IS DISTINCT FROM p_id::text OR p_body ->> 'org' IS DISTINCT FROM p_org::text OR p_body ->> 'grant' IS DISTINCT FROM p_grant::text
     OR p_body ->> 'type' IS DISTINCT FROM p_type THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_typeof(p_body -> 'created_at') IS DISTINCT FROM 'string' OR (p_body ->> 'created_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$' THEN
    RETURN false;
  END IF;
  IF pg_catalog.jsonb_typeof(p_body -> 'data') IS DISTINCT FROM 'object' THEN
    RETURN false;
  END IF;
  IF p_type = 'ping' THEN
    RETURN (p_body -> 'data') = '{}'::jsonb;
  ELSIF p_type = 'schedule.due' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k <> 'date' THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN COALESCE(pg_catalog.jsonb_typeof(p_body #> '{data,date}') = 'string' AND (p_body #>> '{data,date}') ~ '^\d{4}-\d{2}-\d{2}$', false);
  ELSIF p_type = 'signal.fired' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k <> 'items' THEN
        RETURN false;
      END IF;
    END LOOP;
    v_items := p_body #> '{data,items}';
    IF pg_catalog.jsonb_typeof(v_items) IS DISTINCT FROM 'array' OR pg_catalog.jsonb_array_length(v_items) NOT BETWEEN 1 AND 20 THEN
      RETURN false;
    END IF;
    FOR v_item IN SELECT * FROM pg_catalog.jsonb_array_elements(v_items) LOOP
      IF pg_catalog.jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
        RETURN false;
      END IF;
      FOR k IN SELECT pg_catalog.jsonb_object_keys(v_item) LOOP
        IF k NOT IN ('rule', 'key', 'severity', 'party_id', 'deal_id', 'invoice_id', 'amount', 'currency', 'due_on', 'days') THEN
          RETURN false;
        END IF;
      END LOOP;
      IF pg_catalog.jsonb_typeof(v_item -> 'rule') IS DISTINCT FROM 'string'
         OR (v_item ->> 'rule') NOT IN ('kernel.signals.deal_without_invoice', 'kernel.signals.receivable_with_open_deal', 'kernel.signals.supplier_bank_changed')
         OR pg_catalog.jsonb_typeof(v_item -> 'key') IS DISTINCT FROM 'string'
         OR (v_item ->> 'key') !~ '^[a-z]+(_[a-z]+)*(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}$'
         OR pg_catalog.jsonb_typeof(v_item -> 'severity') IS DISTINCT FROM 'string' OR (v_item ->> 'severity') NOT IN ('info', 'warn', 'block') THEN
        RETURN false;
      END IF;
      FOREACH k IN ARRAY ARRAY['party_id', 'deal_id', 'invoice_id'] LOOP
        IF v_item ? k AND (pg_catalog.jsonb_typeof(v_item -> k) IS DISTINCT FROM 'string' OR (v_item ->> k) !~ c_uuid) THEN
          RETURN false;
        END IF;
      END LOOP;
      IF v_item ? 'amount' AND (pg_catalog.jsonb_typeof(v_item -> 'amount') IS DISTINCT FROM 'string' OR (v_item ->> 'amount') !~ '^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,4})?$') THEN
        RETURN false;
      END IF;
      IF v_item ? 'currency' AND (NOT (v_item ? 'amount') OR pg_catalog.jsonb_typeof(v_item -> 'currency') IS DISTINCT FROM 'string' OR (v_item ->> 'currency') !~ '^[A-Z]{3}$') THEN
        RETURN false;
      END IF;
      IF v_item ? 'due_on' AND (pg_catalog.jsonb_typeof(v_item -> 'due_on') IS DISTINCT FROM 'string' OR (v_item ->> 'due_on') !~ '^\d{4}-\d{2}-\d{2}$') THEN
        RETURN false;
      END IF;
      IF v_item ? 'days' AND (pg_catalog.jsonb_typeof(v_item -> 'days') IS DISTINCT FROM 'number' OR (v_item ->> 'days') !~ '^[0-9]{1,4}$' OR (v_item ->> 'days')::integer > 3650) THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN true;
  ELSIF p_type = 'meetings.minutes_published' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k NOT IN ('meeting_id', 'published_at') THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN COALESCE(
      pg_catalog.jsonb_typeof(p_body #> '{data,meeting_id}') = 'string'
      AND (p_body #>> '{data,meeting_id}') ~ c_uuid
      AND pg_catalog.jsonb_typeof(p_body #> '{data,published_at}') = 'string'
      AND (p_body #>> '{data,published_at}') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$',
      false
    );
  ELSIF p_type = 'projects.automation_wake' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k NOT IN ('project_id', 'task_id', 'rule_id', 'trigger_event', 'priority', 'status', 'triggered_at') THEN
        RETURN false;
      END IF;
    END LOOP;
    IF pg_catalog.jsonb_typeof(p_body #> '{data,project_id}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,project_id}') !~ c_uuid
       OR pg_catalog.jsonb_typeof(p_body #> '{data,rule_id}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,rule_id}') !~ c_uuid
       OR pg_catalog.jsonb_typeof(p_body #> '{data,trigger_event}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,trigger_event}') NOT IN (
         'task.created',
         'task.status_changed',
         'task.priority_changed',
         'task.subtasks_all_done',
         'github.pr_merged',
         'triage.received',
         'cycle.completed',
         'task.overdue'
       )
       OR pg_catalog.jsonb_typeof(p_body #> '{data,triggered_at}') IS DISTINCT FROM 'string'
       OR (p_body #>> '{data,triggered_at}') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$' THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'task_id'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,task_id}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,task_id}') !~ c_uuid) THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'priority'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,priority}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,priority}') NOT IN ('none', 'low', 'medium', 'high', 'urgent')) THEN
      RETURN false;
    END IF;
    IF (p_body -> 'data') ? 'status'
       AND (pg_catalog.jsonb_typeof(p_body #> '{data,status}') IS DISTINCT FROM 'string' OR (p_body #>> '{data,status}') NOT IN ('todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled')) THEN
      RETURN false;
    END IF;
    RETURN true;
  ELSIF p_type = 'vy.routine_due' THEN
    -- Zero-PII fixed wake hook (#13418, Refs #13366): strictly 4 keys (UUIDs, starter kind enum, YYYY-MM-DD date).
    FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
      IF k NOT IN ('routine_id', 'run_id', 'starter_kind', 'scheduled_on') THEN
        RETURN false;
      END IF;
    END LOOP;
    RETURN COALESCE(
      pg_catalog.jsonb_typeof(p_body #> '{data,routine_id}') = 'string'
      AND (p_body #>> '{data,routine_id}') ~ c_uuid
      AND pg_catalog.jsonb_typeof(p_body #> '{data,run_id}') = 'string'
      AND (p_body #>> '{data,run_id}') ~ c_uuid
      AND pg_catalog.jsonb_typeof(p_body #> '{data,starter_kind}') = 'string'
      AND (p_body #>> '{data,starter_kind}') IN (
        'morning_executive_brief',
        'weekly_pipeline_stale_deals',
        'weekly_receivables_cash_risk',
        'weekly_content_campaign_pace',
        'weekly_teamwork_blockers',
        'custom'
      )
      AND pg_catalog.jsonb_typeof(p_body #> '{data,scheduled_on}') = 'string'
      AND (p_body #>> '{data,scheduled_on}') ~ '^\d{4}-\d{2}-\d{2}$',
      false
    );
  END IF;
  SELECT t.fields INTO v_fields FROM ludy_kernel.mcp_wake_event_type t WHERE t.type = p_type;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(p_body -> 'data') LOOP
    IF NOT (v_fields ? k) THEN
      RETURN false;
    END IF;
  END LOOP;
  FOR k IN SELECT pg_catalog.jsonb_object_keys(v_fields) LOOP
    v_kind := v_fields -> k;
    IF pg_catalog.jsonb_typeof(p_body #> ARRAY['data', k]) IS DISTINCT FROM 'string' THEN
      RETURN false;
    END IF;
    v_val := p_body #>> ARRAY['data', k];
    IF pg_catalog.jsonb_typeof(v_kind) = 'array' THEN
      IF NOT (v_kind @> pg_catalog.to_jsonb(v_val)) THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'id' THEN
      IF v_val !~ c_uuid THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'date' THEN
      IF v_val !~ '^\d{4}-\d{2}-\d{2}$' THEN
        RETURN false;
      END IF;
    ELSIF (v_kind #>> '{}') = 'amount' THEN
      IF v_val !~ '^-?(0|[1-9][0-9]{0,17})(\.[0-9]{1,4})?$' THEN
        RETURN false;
      END IF;
    ELSE
      RETURN false;
    END IF;
  END LOOP;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_body_ok(jsonb, uuid, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_body_ok(jsonb, uuid, uuid, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_type_check;
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_type_shape;
  ALTER TABLE ludy_kernel.agent_wake_delivery ADD CONSTRAINT agent_wake_delivery_type_shape
    CHECK (type IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') OR type ~ '^(social|engage|ads)(\.[a-z_]+){1,3}$') NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_kernel.agent_wake_delivery VALIDATE CONSTRAINT agent_wake_delivery_type_shape;

DO $$
BEGIN
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_check;
  ALTER TABLE ludy_kernel.agent_wake_delivery DROP CONSTRAINT IF EXISTS agent_wake_delivery_body_fixed;
  ALTER TABLE ludy_kernel.agent_wake_delivery ADD CONSTRAINT agent_wake_delivery_body_fixed
    CHECK (type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') OR ludy_kernel.mcp_wake_body_ok(body, id, org_id, grant_id, type) IS TRUE) NOT VALID;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE ludy_kernel.agent_wake_delivery VALIDATE CONSTRAINT agent_wake_delivery_body_fixed;

CREATE OR REPLACE FUNCTION ludy_kernel.agent_wake_delivery_line_body() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due')
     AND ludy_kernel.mcp_wake_body_ok(NEW.body, NEW.id, NEW.org_id, NEW.grant_id, NEW.type) IS NOT TRUE THEN
    RAISE EXCEPTION 'agent_wake_delivery: the body does not fit the registered type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.agent_wake_delivery_line_body() FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.agent_wake_delivery_line_body() FROM %I', r.rolname);
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.mcp_wake_enqueue(p_id uuid, p_grant_id uuid, p_type text, p_body jsonb, p_keys text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.mcp_wake_system();
  v_user uuid;
  v_kind text;
  v_scopes text[];
  v_scope text;
  v_row ludy_kernel.agent_grant_wake%ROWTYPE;
  v_count integer;
  v_hour integer;
  v_same integer;
  v_meeting text;
  v_rule text;
  v_routine text;
  v_since timestamptz;
BEGIN
  SELECT g.user_id, g.kind, g.scopes INTO v_user, v_kind, v_scopes
  FROM ludy_kernel.agent_grant_wake w JOIN ludy_kernel.agent_grant g ON g.org_id = w.org_id AND g.id = w.grant_id
  WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled;
  IF NOT FOUND OR NOT ludy_kernel.mcp_grant_standing(p_grant_id, v_org, v_user) THEN
    RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
  END IF;
  IF p_type IN ('signal.fired', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') AND v_kind = 'member' THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'vy.routine_due' AND (NOT ('ludy.engage.write' = ANY (v_scopes)) OR NOT ('ludy.read' = ANY (v_scopes))) THEN
    RAISE EXCEPTION 'MCP_WAKE_SCOPE' USING ERRCODE = '22023';
  END IF;
  IF p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') THEN
    SELECT t.scope INTO v_scope FROM ludy_kernel.mcp_wake_event_type t WHERE t.type = p_type;
    IF NOT FOUND OR v_kind <> 'company' OR NOT (v_scope = ANY (v_scopes)) OR NOT ('ludy.read' = ANY (v_scopes)) THEN
      RAISE EXCEPTION 'MCP_WAKE_SCOPE' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF p_keys IS NOT NULL AND pg_catalog.cardinality(p_keys) > 20 THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_keys IS NOT NULL AND p_type IN ('schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due')
     AND (pg_catalog.cardinality(p_keys) <> 1 OR p_keys[1] IS NULL
          OR p_keys[1] !~ ('^' || pg_catalog.replace(p_type, '.', '_') || '(:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}){1,3}:[0-9]{4}-[0-9]{2}-[0-9]{2}$')) THEN
    RAISE EXCEPTION 'MCP_WAKE_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_type = 'schedule.due' THEN
    SELECT w.* INTO v_row FROM ludy_kernel.agent_grant_wake w
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.schedule <> 'off' AND w.next_due_at IS NOT NULL AND w.next_due_at <= pg_catalog.clock_timestamp()
    FOR UPDATE;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;
  IF p_keys IS NOT NULL AND p_type NOT IN ('signal.fired', 'schedule.due', 'ping', 'meetings.minutes_published', 'projects.automation_wake', 'vy.routine_due') THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) VALUES (v_org, p_grant_id, p_keys[1])
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count = 0 THEN
      RETURN false;
    END IF;
  END IF;
  IF p_type = 'meetings.minutes_published' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_meeting := p_body #>> '{data,meeting_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,meeting_id}' IS NOT DISTINCT FROM v_meeting))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'meetings.minutes_published' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_meeting IS NOT NULL AND v_same >= 3) THEN
      RETURN false;
    END IF;
  ELSIF p_type = 'projects.automation_wake' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_rule := p_body #>> '{data,rule_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,rule_id}' IS NOT DISTINCT FROM v_rule))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'projects.automation_wake' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_rule IS NOT NULL AND v_same >= 20) THEN
      RETURN false;
    END IF;
  ELSIF p_type = 'vy.routine_due' THEN
    PERFORM 1 FROM ludy_kernel.agent_grant_wake w WHERE w.org_id = v_org AND w.grant_id = p_grant_id AND w.enabled FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'MCP_WAKE_GRANT' USING ERRCODE = '22023';
    END IF;
    v_since := pg_catalog.clock_timestamp() - interval '1 hour';
    v_routine := p_body #>> '{data,routine_id}';
    SELECT pg_catalog.count(*)::integer, (pg_catalog.count(*) FILTER (WHERE d.body #>> '{data,routine_id}' IS NOT DISTINCT FROM v_routine))::integer INTO v_hour, v_same
    FROM ludy_kernel.agent_wake_delivery d
    WHERE d.org_id = v_org AND d.grant_id = p_grant_id AND d.type = 'vy.routine_due' AND d.created_at > v_since;
    IF v_hour >= 60 OR (v_routine IS NOT NULL AND v_same >= 10) THEN
      RETURN false;
    END IF;
  END IF;
  INSERT INTO ludy_kernel.agent_wake_delivery (org_id, id, grant_id, type, body) VALUES (v_org, p_id, p_grant_id, p_type, p_body)
  ON CONFLICT (org_id, id) DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count = 0 THEN
    RETURN false;
  END IF;
  IF p_type = 'schedule.due' THEN
    UPDATE ludy_kernel.agent_grant_wake w SET
      next_due_at = ludy_kernel.mcp_wake_next_due(v_row.schedule, v_row.schedule_minute, v_row.schedule_weekday, pg_catalog.clock_timestamp()),
      updated_at = pg_catalog.clock_timestamp()
    WHERE w.org_id = v_org AND w.grant_id = p_grant_id;
  ELSIF p_keys IS NOT NULL AND p_type = 'signal.fired' THEN
    INSERT INTO ludy_kernel.agent_wake_signal_seen (org_id, grant_id, key) SELECT v_org, p_grant_id, k FROM pg_catalog.unnest(p_keys) AS k
    ON CONFLICT (org_id, grant_id, key) DO NOTHING;
  END IF;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.mcp_wake_enqueue(uuid, uuid, text, jsonb, text[]) TO ludy_worker;

-- ============================================================================
-- 9. Create pg-boss queue vy-routine-sweep
-- ============================================================================
SELECT ludy_jobs.create_queue('vy-routine-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 10. Restate ludy_kernel.org_purge(integer) adding Vy Routines tables
-- ============================================================================
-- migration-lint: cross-module #13418 org_purge restates the full cross-module table list from 20270612150000_ludy_kernel_agent_playbook.sql verbatim, adding ludy_kernel.vy_routine_run_proposal, ludy_kernel.vy_routine_run, and ludy_kernel.vy_routine in child-to-parent order ahead of ludy_kernel.vy_activity_step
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
  v_coworker_attachment_keys text[];
  v_mail_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_mail.thread_link', 'ludy_mail.message_attachment', 'ludy_mail.message',
    'ludy_mail.thread_folder', 'ludy_mail.thread', 'ludy_mail.folder',
    'ludy_mail.mailbox_credential', 'ludy_mail.mailbox_member', 'ludy_mail.mailbox_account',
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.journey_step_log', 'ludy_email.journey_enrollment', 'ludy_email.journey',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.vy_routine_run_proposal', 'ludy_kernel.vy_routine_run', 'ludy_kernel.vy_routine',
    'ludy_kernel.vy_activity_step',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection', 'ludy_sign.member_ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope_post_seal_state', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_creative_request', 'ludy_ads.ad_creative_asset', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.agent_playbook', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_rfi_submittal_entry', 'ludy_projects.project_rfi_submittal',
    'ludy_projects.project_drawing_revisions', 'ludy_projects.project_drawings',
    'ludy_projects.project_equipment_photos', 'ludy_projects.project_equipment_checkouts', 'ludy_projects.project_equipment_assets',
    'ludy_projects.project_punch_item_photos', 'ludy_projects.project_punch_items', 'ludy_projects.project_handovers',
    'ludy_projects.project_material_receipt',
    'ludy_projects.project_subcontract_cert', 'ludy_projects.project_subcontract',
    'ludy_projects.project_site_log_photo', 'ludy_projects.project_site_log',
    'ludy_projects.project_deliverable_proof_pin', 'ludy_projects.project_deliverable_proof_revision', 'ludy_projects.project_deliverable_proof',
    'ludy_projects.project_snag', 'ludy_projects.project_warranty',
    'ludy_projects.project_cash_advance_settlement', 'ludy_projects.project_cash_advance', 'ludy_projects.project_material_return', 'ludy_projects.project_material_issue',
    'ludy_projects.project_work_order_attachment', 'ludy_projects.project_work_order_submission', 'ludy_projects.project_work_order',
    'ludy_projects.project_expense',
    'ludy_projects.project_budget_line',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_notification', 'ludy_projects.portal_zns_consent', 'ludy_projects.portal_messaging_settings', 'ludy_projects.portal_otp', 'ludy_projects.portal_csat_rating', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.project_change_order', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.partner_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_overage_event', 'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.expense_categorization_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.misa_master_catalog', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event_attendee', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.help_article', 'ludy_crm.help_collection', 'ludy_crm.help_center_inquiry', 'ludy_crm.help_center_settings', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.api_key',
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page',
    'ludy_social.campaign_qr_scan_daily', 'ludy_social.campaign_qr',
    'ludy_social.landing_page_catalog_item', 'ludy_social.landing_page_submission', 'ludy_social.landing_page',
    'ludy_social.marketing_campaign_item', 'ludy_social.marketing_campaign',
    'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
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
  DELETE FROM ludy_crm.attribution_touch t WHERE t.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_crm.attribution_touch', v_n);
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
  DELETE FROM ludy_finance.disbursement_webhook_notice dwn WHERE dwn.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_notice', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_event dwe WHERE dwe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_event', v_n);
  DELETE FROM ludy_finance.disbursement_webhook_hook dwh WHERE dwh.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_webhook_hook', v_n);
  DELETE FROM ludy_finance.disbursement_batch_item dbi WHERE dbi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch_item', v_n);
  DELETE FROM ludy_finance.disbursement_batch db WHERE db.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_batch', v_n);
  DELETE FROM ludy_finance.disbursement_limit_policy dlp WHERE dlp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.disbursement_limit_policy', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_invoice_generation rig WHERE rig.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_generation', v_n);
  DELETE FROM ludy_finance.recurring_invoice_template rit WHERE rit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_invoice_template', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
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
  DELETE FROM ludy_hr.commission_statement_line csl WHERE csl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_statement_line', v_n);
  DELETE FROM ludy_hr.commission_plan cp WHERE cp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.commission_plan', v_n);
  DELETE FROM ludy_hr.headcount_budget_line hbl WHERE hbl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.headcount_budget_line', v_n);
  DELETE FROM ludy_hr.payroll_budget_plan pbp WHERE pbp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_budget_plan', v_n);
  DELETE FROM ludy_hr.global_deduction_rule gdr WHERE gdr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.global_deduction_rule', v_n);
  DELETE FROM ludy_hr.staff_expense_claim sec WHERE sec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_claim', v_n);
  DELETE FROM ludy_hr.staff_expense_policy sep WHERE sep.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.staff_expense_policy', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.attendance_bonus_policy abp WHERE abp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_bonus_policy', v_n);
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
  DELETE FROM ludy_hr.payroll_branch_allocation pba WHERE pba.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_branch_allocation', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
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
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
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

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);
  DELETE FROM ludy_finance.cost_object_target WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.cost_object_target', v_n);

  DELETE FROM ludy_ads.ad_manage_change WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_manage_change', v_n);
  DELETE FROM ludy_ads.ad_autopilot_action WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_action', v_n);
  DELETE FROM ludy_ads.ad_autopilot_policy WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_autopilot_policy', v_n);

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
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT wa.storage_key AS k FROM ludy_projects.project_work_order_attachment wa
      WHERE wa.org_id = v_org AND wa.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.photo_storage_key IS NOT NULL AND ps.photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ps.resolved_photo_storage_key AS k FROM ludy_projects.project_snag ps
      WHERE ps.org_id = v_org AND ps.resolved_photo_storage_key IS NOT NULL AND ps.resolved_photo_storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pr.storage_key AS k FROM ludy_projects.project_deliverable_proof_revision pr
      WHERE pr.org_id = v_org AND pr.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT slp.storage_key AS k FROM ludy_projects.project_site_log_photo slp
      WHERE slp.org_id = v_org AND slp.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pip.storage_key AS k FROM ludy_projects.project_punch_item_photos pip
      WHERE pip.org_id = v_org AND pip.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT pep.storage_key AS k FROM ludy_projects.project_equipment_photos pep
      WHERE pep.org_id = v_org AND pep.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT dr.storage_key AS k FROM ludy_projects.project_drawing_revisions dr
      WHERE dr.org_id = v_org AND dr.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);
  v_coworker_attachment_keys := ARRAY(
    SELECT DISTINCT a.storage_key FROM ludy_kernel.member_coworker_attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'coworker/' || v_org::text || '/%' ORDER BY 1);
  v_mail_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT m.sanitized_html_key AS k FROM ludy_mail.message m
      WHERE m.org_id = v_org AND m.sanitized_html_key IS NOT NULL
        AND m.sanitized_html_key LIKE 'mail/' || v_org::text || '/%'
      UNION
      SELECT ma.storage_key AS k FROM ludy_mail.message_attachment ma
      WHERE ma.org_id = v_org
        AND ma.storage_key LIKE 'mail/' || v_org::text || '/%'
    ) s ORDER BY 1);

  INSERT INTO ludy_kernel.coworker_agent_end (org_id, coworker_key, external_agent_id)
  SELECT e.org_id, e.coworker_key, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org
    AND e.coworker_key IN ('gm', 'finance', 'sales', 'marketing')
    AND (e.external_agent_id IS NOT NULL OR e.status = 'active' OR e.removal_pending)
  ON CONFLICT DO NOTHING;

  UPDATE ludy_hr.payroll_employee pe SET manager_employee_id = NULL
  WHERE pe.org_id = v_org AND pe.manager_employee_id IS NOT NULL;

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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys || v_mail_keys;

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

REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;

-- ============================================================================
-- 11. Org-wide routine cap trigger & PDPL child-run cleanup trigger (no runtime EXECUTE)
-- ============================================================================
-- Enforce <= 20 non-archived routines per org across ALL members/legal entities regardless of caller RLS,
-- and block activating or assigning an active routine to a disabled user_account.
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_org_cap_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NEW.status = 'active' AND NEW.owner_user_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
        FROM ludy_kernel.user_account u
       WHERE u.id = NEW.owner_user_id
         AND u.disabled_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'ROUTINE_OWNER_DISABLED' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.status <> 'archived' AND (TG_OP = 'INSERT' OR OLD.status = 'archived') THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('vy_routine_org_cap:' || NEW.org_id::text, 0)
    );
    SELECT pg_catalog.count(*) INTO v_count
      FROM ludy_kernel.vy_routine r
     WHERE r.org_id = NEW.org_id
       AND r.status <> 'archived'
       AND (TG_OP = 'INSERT' OR r.id <> NEW.id);
    IF v_count >= 20 THEN
      RAISE EXCEPTION 'VY_ROUTINE_ORG_CAP' USING ERRCODE = '54000';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_org_cap_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated')) AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_org_cap_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_org_cap_guard_trg ON ludy_kernel.vy_routine;
CREATE TRIGGER vy_routine_org_cap_guard_trg
  BEFORE INSERT OR UPDATE OF status, owner_user_id ON ludy_kernel.vy_routine
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_org_cap_guard();

-- Refuse queuing or starting a routine run when the routine's owner account is disabled (defense-in-depth
-- across both user-context run_now and system-context claim_tick without exposing a ludy_app definer).
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_run_owner_active_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IN ('queued', 'running') THEN
    IF EXISTS (
      SELECT 1
        FROM ludy_kernel.vy_routine r
        JOIN ludy_kernel.user_account u
          ON u.id = r.owner_user_id
       WHERE r.org_id = NEW.org_id
         AND r.id = NEW.routine_id
         AND u.disabled_at IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'ROUTINE_OWNER_DISABLED' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_run_owner_active_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\' OR rolname IN ('anon', 'authenticated')) AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_run_owner_active_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_run_owner_active_guard_trg ON ludy_kernel.vy_routine_run;
CREATE TRIGGER vy_routine_run_owner_active_guard_trg
  BEFORE INSERT ON ludy_kernel.vy_routine_run
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_run_owner_active_guard();

-- When personal-data erasure halts an erased member's routine (owner_user_id cleared + halt_reason = 'pdpl_erased'),
-- also halt and scrub owner_user_id / triggered_by_user_id on all child runs including private_read = true rows
-- hidden from org-owner RLS.
CREATE OR REPLACE FUNCTION ludy_kernel.vy_routine_pdpl_halt_clear_runs()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.halt_reason = 'pdpl_erased' AND OLD.owner_user_id IS NOT NULL AND NEW.owner_user_id IS NULL THEN
    UPDATE ludy_kernel.vy_routine_run
       SET status = CASE WHEN status IN ('queued', 'running') THEN 'halted' ELSE status END,
           error_code = CASE WHEN status IN ('queued', 'running') THEN 'PDPL_ERASED' ELSE error_code END,
           finished_at = CASE WHEN status IN ('queued', 'running') THEN pg_catalog.now() ELSE finished_at END,
           owner_user_id = CASE WHEN owner_user_id = OLD.owner_user_id THEN NULL ELSE owner_user_id END,
           triggered_by_user_id = CASE WHEN triggered_by_user_id = OLD.owner_user_id THEN NULL ELSE triggered_by_user_id END,
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND routine_id = NEW.id
       AND (owner_user_id = OLD.owner_user_id OR triggered_by_user_id = OLD.owner_user_id);
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_pdpl_halt_clear_runs() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.vy_routine_pdpl_halt_clear_runs() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS vy_routine_pdpl_halt_clear_runs_trg ON ludy_kernel.vy_routine;
CREATE TRIGGER vy_routine_pdpl_halt_clear_runs_trg
  AFTER UPDATE OF halt_reason, owner_user_id ON ludy_kernel.vy_routine
  FOR EACH ROW
  EXECUTE FUNCTION ludy_kernel.vy_routine_pdpl_halt_clear_runs();
