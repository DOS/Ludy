-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 9a (#6346): Pre-send Internal Approval Workflow.
-- Adds approval columns to ludy_sign.envelope and ludy_sign.template,
-- ludy_sign.envelope_approval_step, ludy_sign.template_approver, strict RLS (no agent access),
-- guard triggers locking draft content while approval is pending or approved,
-- and PDPL erasure support in ludy_sign.personal_erase_unsealed_signers.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend ludy_sign.envelope and ludy_sign.template
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope
  ADD COLUMN IF NOT EXISTS approval_mode text NOT NULL DEFAULT 'sequential'
    CHECK (approval_mode IN ('sequential', 'all', 'any')),
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'none'
    CHECK (approval_status IN ('none', 'pending', 'approved', 'changes_requested')),
  ADD COLUMN IF NOT EXISTS approval_round integer NOT NULL DEFAULT 0
    CHECK (approval_round >= 0),
  ADD COLUMN IF NOT EXISTS approval_content_hash text NULL,
  ADD COLUMN IF NOT EXISTS approval_requested_at timestamptz NULL,
  ADD COLUMN IF NOT EXISTS approval_requested_by uuid NULL REFERENCES ludy_kernel.user_account (id),
  ADD COLUMN IF NOT EXISTS approval_decided_at timestamptz NULL;

CREATE INDEX IF NOT EXISTS envelope_approval_requested_by_idx
  ON ludy_sign.envelope (approval_requested_by)
  WHERE approval_requested_by IS NOT NULL;

ALTER TABLE ludy_sign.template
  ADD COLUMN IF NOT EXISTS approval_mode text NOT NULL DEFAULT 'sequential'
    CHECK (approval_mode IN ('sequential', 'all', 'any'));

-- ---------------------------------------------------------------------------
-- 2. ludy_sign.envelope_approval_step and ludy_sign.template_approver
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_approval_step (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  round integer NOT NULL CHECK (round >= 0),
  step_order integer NOT NULL CHECK (step_order BETWEEN 1 AND 5),
  approver_user_id uuid NOT NULL REFERENCES ludy_kernel.user_account (id),
  status text NOT NULL CHECK (status IN ('configured', 'waiting', 'pending', 'approved', 'changes_requested', 'skipped', 'withdrawn')),
  decision_note text NULL CHECK (decision_note IS NULL OR pg_catalog.char_length(decision_note) <= 1000),
  decided_at timestamptz NULL,
  decided_by uuid NULL REFERENCES ludy_kernel.user_account (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_approval_step_envelope_fk
    FOREIGN KEY (org_id, envelope_id) REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_approval_step_approver_uq
    UNIQUE (org_id, envelope_id, round, approver_user_id)
);

CREATE INDEX IF NOT EXISTS envelope_approval_step_round_idx
  ON ludy_sign.envelope_approval_step (org_id, envelope_id, round, step_order);
CREATE INDEX IF NOT EXISTS envelope_approval_step_inbox_idx
  ON ludy_sign.envelope_approval_step (org_id, approver_user_id, status);
CREATE INDEX IF NOT EXISTS envelope_approval_step_decided_by_idx
  ON ludy_sign.envelope_approval_step (decided_by)
  WHERE decided_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ludy_sign.template_approver (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  template_id uuid NOT NULL,
  step_order integer NOT NULL CHECK (step_order BETWEEN 1 AND 5),
  approver_user_id uuid NOT NULL REFERENCES ludy_kernel.user_account (id),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT template_approver_template_fk
    FOREIGN KEY (org_id, template_id) REFERENCES ludy_sign.template (org_id, id) ON DELETE CASCADE,
  CONSTRAINT template_approver_uq
    UNIQUE (org_id, template_id, approver_user_id)
);

CREATE INDEX IF NOT EXISTS template_approver_order_idx
  ON ludy_sign.template_approver (org_id, template_id, step_order);
CREATE INDEX IF NOT EXISTS template_approver_user_idx
  ON ludy_sign.template_approver (approver_user_id);

-- ---------------------------------------------------------------------------
-- 3. RLS and restrictive policies (user & system only, zero agent access)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6346).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_approval_step');
-- migration-lint: cross-module apply tenant RLS helper from ludy_kernel (#6346).
SELECT ludy_kernel.apply_tenant_rls('ludy_sign.template_approver');

DROP POLICY IF EXISTS envelope_approval_step_select ON ludy_sign.envelope_approval_step;
CREATE POLICY envelope_approval_step_select ON ludy_sign.envelope_approval_step
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_approval_step.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_sign.envelope e
        WHERE e.org_id = envelope_approval_step.org_id
          AND e.id = envelope_approval_step.envelope_id
      )
    )
  );

DROP POLICY IF EXISTS envelope_approval_step_writer_insert ON ludy_sign.envelope_approval_step;
CREATE POLICY envelope_approval_step_writer_insert ON ludy_sign.envelope_approval_step
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_approval_step.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_approval_step_writer_update ON ludy_sign.envelope_approval_step;
CREATE POLICY envelope_approval_step_writer_update ON ludy_sign.envelope_approval_step
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_approval_step.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_approval_step.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS envelope_approval_step_writer_delete ON ludy_sign.envelope_approval_step;
CREATE POLICY envelope_approval_step_writer_delete ON ludy_sign.envelope_approval_step
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = envelope_approval_step.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS template_approver_select ON ludy_sign.template_approver;
CREATE POLICY template_approver_select ON ludy_sign.template_approver
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = template_approver.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member', 'viewer')
      )
    )
  );

DROP POLICY IF EXISTS template_approver_writer_insert ON ludy_sign.template_approver;
CREATE POLICY template_approver_writer_insert ON ludy_sign.template_approver
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = template_approver.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS template_approver_writer_update ON ludy_sign.template_approver;
CREATE POLICY template_approver_writer_update ON ludy_sign.template_approver
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = template_approver.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = template_approver.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS template_approver_writer_delete ON ludy_sign.template_approver;
CREATE POLICY template_approver_writer_delete ON ludy_sign.template_approver
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = template_approver.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 4. Guard triggers for envelope_approval_step and template_approver
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.envelope_approval_step_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_env_status text;
  v_env_approval_mode text;
  v_env_approval_status text;
  v_env_approval_round integer;
  v_env_requested_by uuid;
  v_env_sealed_file_id uuid;
  v_step_count integer := 0;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor = 'agent' OR (v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NOT NULL) THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor <> 'user'
     OR v_user IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin', 'member')
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only active non-viewer members can modify approval steps';
  END IF;

  SELECT
    e.status,
    e.approval_mode,
    e.approval_status,
    e.approval_round,
    e.approval_requested_by,
    e.sealed_file_id
  INTO
    v_env_status,
    v_env_approval_mode,
    v_env_approval_status,
    v_env_approval_round,
    v_env_requested_by,
    v_env_sealed_file_id
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = v_env_id
  FOR SHARE;

  IF TG_OP = 'DELETE' THEN
    IF (OLD.round = 0 AND v_env_status = 'draft' AND v_env_approval_status IN ('none', 'changes_requested'))
       OR (v_env_status = 'draft' AND v_env_approval_status = 'none' AND v_env_approval_round = 0) THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'decided or historical approval steps cannot be deleted';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = v_user AND m.role = 'owner'
     )
     AND NEW.decision_note IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['decision_note', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['decision_note', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_org
        AND m.user_id = NEW.approver_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_APPROVER' USING ERRCODE = '42501', DETAIL = 'approver must be an active non-viewer organization member';
    END IF;

    SELECT pg_catalog.count(*)::integer
    INTO v_step_count
    FROM ludy_sign.envelope_approval_step st
    WHERE st.org_id = NEW.org_id
      AND st.envelope_id = NEW.envelope_id
      AND st.round = NEW.round;

    IF v_step_count >= 5 THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_MAX_STEPS' USING ERRCODE = '23514', DETAIL = 'at most 5 approvers may be configured per envelope round';
    END IF;

    IF NEW.round >= 1
       AND v_env_requested_by IS NOT NULL
       AND NEW.round = COALESCE(v_env_approval_round, 0)
       AND NEW.approver_user_id = v_env_requested_by THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_SELF_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'requester cannot approve their own approval request';
    END IF;

    IF NEW.round = 0 THEN
      IF v_env_status IS DISTINCT FROM 'draft'
         OR v_env_approval_status NOT IN ('none', 'changes_requested')
         OR NEW.status IS DISTINCT FROM 'configured'
         OR NEW.decision_note IS NOT NULL
         OR NEW.decided_at IS NOT NULL
         OR NEW.decided_by IS NOT NULL THEN
        RAISE EXCEPTION 'SIGN_APPROVAL_STEP_INVALID' USING ERRCODE = '42501', DETAIL = 'configured pre-send approvers require draft status and configured state';
      END IF;
      RETURN NEW;
    END IF;

    IF v_env_status IS DISTINCT FROM 'draft'
       OR NEW.round IS DISTINCT FROM (COALESCE(v_env_approval_round, 0) + 1)
       OR v_env_approval_status NOT IN ('none', 'changes_requested')
       OR NEW.status NOT IN ('waiting', 'pending')
       OR NEW.decision_note IS NOT NULL
       OR NEW.decided_at IS NOT NULL
       OR NEW.decided_by IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_STEP_INVALID' USING ERRCODE = '42501', DETAIL = 'new round approval steps must start waiting or pending on the next draft round';
    END IF;

    RETURN NEW;
  END IF;

  -- UPDATE on envelope_approval_step
  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.round, NEW.step_order, NEW.approver_user_id, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.round, OLD.step_order, OLD.approver_user_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'approval step identity, round, order, and approver are immutable';
  END IF;

  IF OLD.round = 0 THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'round 0 configured steps are replaced rather than updated';
  END IF;

  IF OLD.status IN ('approved', 'changes_requested', 'skipped', 'withdrawn') THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'decided, skipped, or withdrawn approval steps are immutable';
  END IF;

  IF v_env_requested_by IS NOT NULL AND NEW.approver_user_id = v_env_requested_by THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_SELF_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'requester cannot act on their own approval step';
  END IF;

  IF OLD.status = 'waiting' THEN
    IF v_env_status = 'draft'
       AND NEW.status = 'pending'
       AND NEW.decision_note IS NULL
       AND NEW.decided_at IS NULL
       AND NEW.decided_by IS NULL THEN
      RETURN NEW;
    END IF;
    IF v_env_status IN ('draft', 'voided')
       AND NEW.status IN ('skipped', 'withdrawn')
       AND NEW.decision_note IS NULL
       AND NEW.decided_by IS NULL THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'waiting approval step can only advance to pending, skipped, or withdrawn';
  END IF;

  -- OLD.status = 'pending'
  IF NEW.status IN ('approved', 'changes_requested') THEN
    IF v_env_status IS DISTINCT FROM 'draft'
       OR v_env_approval_status IS DISTINCT FROM 'pending'
       OR v_user IS DISTINCT FROM OLD.approver_user_id
       OR NEW.decided_by IS DISTINCT FROM OLD.approver_user_id
       OR NEW.decided_at IS NULL THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the assigned pending approver can decide this step';
    END IF;
    IF NEW.status = 'changes_requested'
       AND pg_catalog.char_length(pg_catalog.btrim(COALESCE(NEW.decision_note, ''))) NOT BETWEEN 1 AND 1000 THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_NOTE_REQUIRED' USING ERRCODE = '23514', DETAIL = 'requesting changes requires a decision note between 1 and 1000 characters';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status IN ('skipped', 'withdrawn')
     AND v_env_status IN ('draft', 'voided')
     AND NEW.decision_note IS NULL
     AND NEW.decided_by IS NULL THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'SIGN_APPROVAL_STEP_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'invalid transition for envelope approval step';
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.template_approver_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_tpl_id uuid := COALESCE(OLD.template_id, NEW.template_id);
  v_tpl_status text;
  v_count integer := 0;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor = 'agent' OR (v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NOT NULL) THEN
    RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor <> 'user'
     OR v_user IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin', 'member')
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only active non-viewer members can manage template approvers';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE'
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text THEN
    RETURN OLD;
  END IF;

  SELECT t.status
  INTO v_tpl_status
  FROM ludy_sign.template t
  WHERE t.org_id = v_org
    AND t.id = v_tpl_id
  FOR SHARE;

  IF v_tpl_status = 'archived' THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'archived template approvers cannot change';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
     AND u.disabled_at IS NULL
    WHERE m.org_id = v_org
      AND m.user_id = NEW.approver_user_id
      AND m.role IN ('owner', 'admin', 'member')
  ) THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_APPROVER' USING ERRCODE = '42501', DETAIL = 'template approver must be an active non-viewer organization member';
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_count
    FROM ludy_sign.template_approver ta
    WHERE ta.org_id = NEW.org_id
      AND ta.template_id = NEW.template_id;

    IF v_count >= 5 THEN
      RAISE EXCEPTION 'SIGN_APPROVAL_MAX_STEPS' USING ERRCODE = '23514', DETAIL = 'at most 5 default approvers may be configured on a template';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.template_id, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.template_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_APPROVER_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS envelope_approval_step_guard ON ludy_sign.envelope_approval_step;
CREATE TRIGGER envelope_approval_step_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.envelope_approval_step
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.envelope_approval_step_guard();

DROP TRIGGER IF EXISTS template_approver_guard ON ludy_sign.template_approver;
CREATE TRIGGER template_approver_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.template_approver
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_approver_guard();

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_no_approvers_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (
       TG_OP = 'INSERT'
       OR OLD.enabled IS DISTINCT FROM NEW.enabled
       OR OLD.template_id IS DISTINCT FROM NEW.template_id
       OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
     )
     AND NEW.enabled IS TRUE
     AND NEW.revoked_at IS NULL
     AND EXISTS (
       SELECT 1
       FROM ludy_sign.template_approver ta
       WHERE ta.org_id = NEW.org_id
         AND ta.template_id = NEW.template_id
     ) THEN
    RAISE EXCEPTION 'SIGN_APPROVAL_REQUIRED' USING ERRCODE = '42501', DETAIL = 'templates with default pre-send approvers cannot enable direct signing links';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS template_direct_link_no_approvers_guard ON ludy_sign.template_direct_link;
CREATE TRIGGER template_direct_link_no_approvers_guard
  BEFORE INSERT OR UPDATE ON ludy_sign.template_direct_link
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_direct_link_no_approvers_guard();

CREATE OR REPLACE FUNCTION ludy_sign.template_approver_revoke_direct_link() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
BEGIN
  UPDATE ludy_sign.template_direct_link
  SET enabled = false,
      listed_on_public_hub = false,
      revoked_at = v_now,
      revoked_by = ludy_kernel.ctx_user_id(),
      updated_at = v_now
  WHERE org_id = NEW.org_id
    AND template_id = NEW.template_id
    AND revoked_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = NEW.org_id
    AND o.direct_link_id IN (
      SELECT l.id
      FROM ludy_sign.template_direct_link l
      WHERE l.org_id = NEW.org_id
        AND l.template_id = NEW.template_id
    )
    AND o.invalidated_at IS NULL;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS template_approver_revoke_direct_link ON ludy_sign.template_approver;
CREATE TRIGGER template_approver_revoke_direct_link
  AFTER INSERT ON ludy_sign.template_approver
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_approver_revoke_direct_link();

-- ---------------------------------------------------------------------------
-- 5. Restate existing guard triggers to enforce draft approval lock and gate
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.envelope_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_at'];
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
  v_inherit_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.template_inherit_inspect(uuid,uuid)'::pg_catalog.regprocedure);
  v_correct_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamptz)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_doc_sync_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.envelope_document_sync()'::pg_catalog.regprocedure);
  v_packet_pages integer := 0;
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only a draft envelope can be deleted';
    END IF;
    IF OLD.approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'draft envelope cannot be deleted while internal approval is pending or approved';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
    IF NEW.bulk_send_id IS NOT NULL AND NEW.source_kind <> 'standalone' THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'bulk_send_id requires standalone source_kind';
    END IF;
    IF NEW.approval_status <> 'none' OR NEW.approval_round <> 0
       OR NEW.approval_content_hash IS NOT NULL
       OR NEW.approval_requested_at IS NOT NULL
       OR NEW.approval_requested_by IS NOT NULL
       OR NEW.approval_decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'a new envelope starts without an active pre-send approval round';
    END IF;
    IF NEW.status <> 'draft' OR NEW.inspect_status <> 'pending' OR NEW.inspect_error IS NOT NULL
       OR NEW.direct_link_id IS NOT NULL
       OR NEW.page_count IS NOT NULL OR NEW.page_dimensions_json IS NOT NULL OR NEW.detected_tags_json IS NOT NULL
       OR NEW.seal_status IS NOT NULL
       OR NEW.sealed_file_id IS NOT NULL OR NEW.sealed_storage_key IS NOT NULL
       OR NEW.sealed_generation IS NOT NULL OR NEW.sealed_sha256 IS NOT NULL
       OR NEW.certificate_file_id IS NOT NULL OR NEW.certificate_storage_key IS NOT NULL
       OR NEW.certificate_generation IS NOT NULL OR NEW.certificate_sha256 IS NOT NULL
       OR NEW.certificate_code IS NOT NULL OR NEW.sent_at IS NOT NULL OR NEW.completed_at IS NOT NULL
       OR NEW.declined_at IS NOT NULL OR NEW.decline_acknowledged_at IS NOT NULL OR NEW.decline_acknowledged_by IS NOT NULL
       OR NEW.voided_at IS NOT NULL OR NEW.voided_by IS NOT NULL
       OR NEW.void_reason IS NOT NULL OR NEW.expired_at IS NOT NULL
       OR NEW.retained_org_visible IS NOT NULL OR NEW.retained_reader_ids IS NOT NULL THEN
      RAISE EXCEPTION 'ENVELOPE_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'an envelope starts as an uninspected draft without sealing or completion data';
    END IF;
    IF NEW.parent_envelope_id IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope p
        WHERE p.org_id = NEW.org_id
          AND p.id = NEW.parent_envelope_id
          AND p.source_kind <> 'meeting_minutes'
          AND (
            (NEW.relationship_kind = 'revision' AND p.status IN ('draft', 'sent', 'in_progress', 'declined', 'voided', 'expired'))
            OR (NEW.relationship_kind IN ('renewal', 'addendum', 'termination') AND p.status = 'completed')
          )
          AND (
            p.source_kind <> 'hr_contract'
            OR (NEW.source_kind = 'hr_contract' AND NEW.source_id IS NOT DISTINCT FROM p.source_id)
          )
      ) THEN
        RAISE EXCEPTION 'SIGN_INVALID_PARENT' USING ERRCODE = '42501', DETAIL = 'parent envelope is invalid for this relationship kind in the organization';
      END IF;
    END IF;
    IF NEW.share_summary_with_signers IS TRUE OR NEW.shared_summary_json IS NOT NULL THEN
      IF v_actor <> 'user'
         OR ludy_kernel.ctx_agent_id() IS NOT NULL
         OR ludy_kernel.ctx_user_id() IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.tenant_member m
           WHERE m.org_id = NEW.org_id
             AND m.user_id = ludy_kernel.ctx_user_id()
             AND m.role IN ('owner', 'admin', 'member')
             AND (m.role IN ('owner', 'admin') OR m.user_id = NEW.created_by)
         ) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can set the counterparty summary';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.created_by, NEW.created_at,
      NEW.source_kind, NEW.source_id, NEW.source_revision, NEW.direct_link_id, NEW.bulk_send_id,
      NEW.source_file_id, NEW.source_storage_key, NEW.source_generation, NEW.source_sha256,
      NEW.parent_envelope_id, NEW.relationship_kind)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.created_by, OLD.created_at,
      OLD.source_kind, OLD.source_id, OLD.source_revision, OLD.direct_link_id, OLD.bulk_send_id,
      OLD.source_file_id, OLD.source_storage_key, OLD.source_generation, OLD.source_sha256,
      OLD.parent_envelope_id, OLD.relationship_kind) THEN
    RAISE EXCEPTION 'ENVELOPE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'envelope identity, lineage, bulk_send_id, and source document columns are immutable';
  END IF;
  IF OLD.status = 'draft'
     AND NEW.status = 'draft'
     AND v_inherit_owner IS NOT NULL
     AND v_cur_role = v_inherit_owner
     AND pg_catalog.current_setting('ludy.sign_template_inherit', true) IS NOT DISTINCT FROM NEW.id::text
     AND OLD.inspect_status = 'pending'
     AND NEW.inspect_status = 'passed'
     AND NEW.page_count IS NOT NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft'
     AND NEW.status = 'draft'
     AND v_doc_sync_owner IS NOT NULL
     AND v_cur_role = v_doc_sync_owner
     AND pg_catalog.current_setting('ludy.sign_doc_sync', true) = NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'completed'
     AND NEW.status = 'completed'
     AND NEW.sealed_file_id IS NULL
     AND OLD.sealed_file_id IS NULL
     AND v_correct_owner IS NOT NULL
     AND v_cur_role = v_correct_owner
     AND pg_catalog.current_setting('ludy.sign_correct_signer', true) = NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['completed_at', 'version', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['completed_at', 'version', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_cleanup_owner IS NOT NULL
     AND v_cur_role = v_cleanup_owner
     AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = NEW.org_id::text
     AND OLD.source_kind = 'meeting_minutes' THEN
    IF OLD.status = 'completed'
       AND NEW.status = 'completed'
       AND OLD.retained_org_visible IS NULL
       AND OLD.retained_reader_ids IS NULL
       AND NEW.retained_org_visible IS NOT NULL
       AND NEW.retained_reader_ids IS NOT NULL
       AND (pg_catalog.to_jsonb(OLD) - ARRAY['retained_org_visible', 'retained_reader_ids', 'updated_at'])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['retained_org_visible', 'retained_reader_ids', 'updated_at']) THEN
      RETURN NEW;
    END IF;
    IF OLD.status <> 'completed'
       AND OLD.sealed_file_id IS NULL
       AND (
         (OLD.status IN ('draft', 'sent', 'in_progress')
          AND NEW.status = 'voided'
          AND NEW.voided_at IS NOT NULL
          AND NEW.void_reason = 'meeting_deleted')
         OR (OLD.status IN ('voided', 'expired', 'declined')
             AND NEW.status = OLD.status
             AND NEW.voided_at IS NOT DISTINCT FROM OLD.voided_at
             AND NEW.void_reason IS NULL)
       )
       AND NEW.title = '[Erased meeting minutes]'
       AND NEW.subject IS NULL
       AND NEW.message IS NULL
       AND NEW.inspect_error IS NULL
       AND NEW.detected_tags_json IS NULL
       AND NEW.share_summary_with_signers IS FALSE
       AND NEW.shared_summary_json IS NULL
       AND NEW.retained_org_visible IS NULL
       AND NEW.retained_reader_ids IS NULL
       AND (pg_catalog.to_jsonb(OLD) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'version', 'updated_at'
           ])
           IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
             'status', 'voided_at', 'void_reason', 'title', 'subject', 'message',
             'inspect_error', 'detected_tags_json', 'share_summary_with_signers',
             'shared_summary_json', 'version', 'updated_at'
           ]) THEN
      RETURN NEW;
    END IF;
  END IF;
  IF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json,
      NEW.seal_status, NEW.sealed_file_id, NEW.sealed_storage_key, NEW.sealed_generation, NEW.sealed_sha256,
      NEW.certificate_file_id, NEW.certificate_storage_key, NEW.certificate_generation, NEW.certificate_sha256,
      NEW.certificate_code, NEW.completed_at, NEW.declined_at, NEW.expired_at,
      NEW.retained_org_visible, NEW.retained_reader_ids)
     IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json,
      OLD.seal_status, OLD.sealed_file_id, OLD.sealed_storage_key, OLD.sealed_generation, OLD.sealed_sha256,
      OLD.certificate_file_id, OLD.certificate_storage_key, OLD.certificate_generation, OLD.certificate_sha256,
      OLD.certificate_code, OLD.completed_at, OLD.declined_at, OLD.expired_at,
      OLD.retained_org_visible, OLD.retained_reader_ids) THEN
    RAISE EXCEPTION 'ENVELOPE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'inspection, sealed, and completion metadata are system-managed';
  END IF;
  IF (NEW.share_summary_with_signers, NEW.shared_summary_json)
     IS DISTINCT FROM (OLD.share_summary_with_signers, OLD.shared_summary_json) THEN
    IF v_actor <> 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR ludy_kernel.ctx_user_id() IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = NEW.org_id
           AND m.user_id = ludy_kernel.ctx_user_id()
           AND m.role IN ('owner', 'admin', 'member')
           AND (m.role IN ('owner', 'admin') OR m.user_id = OLD.created_by)
       ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can update the counterparty summary';
    END IF;
  END IF;
  IF OLD.status = 'declined' AND NEW.status = 'declined' THEN
    IF OLD.decline_acknowledged_at IS NOT NULL
       OR NEW.decline_acknowledged_at IS NULL
       OR NEW.decline_acknowledged_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
       OR (pg_catalog.to_jsonb(OLD) - ARRAY['decline_acknowledged_at', 'decline_acknowledged_by', 'version', 'updated_at'])
          IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['decline_acknowledged_at', 'decline_acknowledged_by', 'version', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only decline acknowledgment metadata can change once on a declined envelope';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('draft', 'sent', 'in_progress') AND NEW.status = 'voided' THEN
    IF NEW.voided_at IS NULL OR (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'version', 'updated_at'])
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'voided_at', 'voided_by', 'void_reason', 'version', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only void metadata can change when voiding';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status = 'draft' THEN
    IF NEW.status = 'draft' THEN
      IF (NEW.sent_at, NEW.voided_at, NEW.voided_by, NEW.void_reason, NEW.decline_acknowledged_at, NEW.decline_acknowledged_by)
         IS DISTINCT FROM (OLD.sent_at, OLD.voided_at, OLD.voided_by, OLD.void_reason, OLD.decline_acknowledged_at, OLD.decline_acknowledged_by) THEN
        RAISE EXCEPTION 'ENVELOPE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'lifecycle timestamps cannot be modified on a draft';
      END IF;
      IF OLD.approval_status IN ('pending', 'approved') THEN
        IF (NEW.title, NEW.subject, NEW.message, NEW.routing_mode, NEW.allow_delegation,
            NEW.expires_at, NEW.auto_remind_before_expiry,
            NEW.share_summary_with_signers, NEW.shared_summary_json, NEW.approval_mode)
           IS DISTINCT FROM (OLD.title, OLD.subject, OLD.message, OLD.routing_mode, OLD.allow_delegation,
            OLD.expires_at, OLD.auto_remind_before_expiry,
            OLD.share_summary_with_signers, OLD.shared_summary_json, OLD.approval_mode) THEN
          RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'draft envelope content is locked while internal approval is pending or approved';
        END IF;
      END IF;
      IF (NEW.approval_status, NEW.approval_round, NEW.approval_content_hash,
          NEW.approval_requested_at, NEW.approval_requested_by, NEW.approval_decided_at)
         IS DISTINCT FROM (OLD.approval_status, OLD.approval_round, OLD.approval_content_hash,
          OLD.approval_requested_at, OLD.approval_requested_by, OLD.approval_decided_at) THEN
        IF OLD.approval_status IN ('none', 'changes_requested') AND NEW.approval_status = 'pending' THEN
          IF NEW.approval_round IS DISTINCT FROM (OLD.approval_round + 1)
             OR NEW.approval_content_hash IS NULL
             OR NEW.approval_requested_at IS NULL
             OR NEW.approval_requested_by IS DISTINCT FROM ludy_kernel.ctx_user_id()
             OR NEW.approval_decided_at IS NOT NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'starting an approval round must advance approval_round and record content hash and requester';
          END IF;
          IF NOT EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.status = 'pending'
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'approval round requires at least one pending approver step';
          END IF;
          IF EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.approver_user_id = NEW.approval_requested_by
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_SELF_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'requester cannot be an approver in the requested round';
          END IF;
        ELSIF OLD.approval_status = 'pending' AND NEW.approval_status IN ('approved', 'changes_requested') THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS DISTINCT FROM OLD.approval_content_hash
             OR NEW.approval_requested_at IS DISTINCT FROM OLD.approval_requested_at
             OR NEW.approval_requested_by IS DISTINCT FROM OLD.approval_requested_by
             OR NEW.approval_decided_at IS NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'completing approval cannot mutate round metadata';
          END IF;
          IF NEW.approval_status = 'approved' THEN
            IF NOT EXISTS (
              SELECT 1 FROM ludy_sign.envelope_approval_step st
              WHERE st.org_id = NEW.org_id
                AND st.envelope_id = NEW.id
                AND st.round = NEW.approval_round
                AND st.status = 'approved'
            ) OR EXISTS (
              SELECT 1 FROM ludy_sign.envelope_approval_step st
              WHERE st.org_id = NEW.org_id
                AND st.envelope_id = NEW.id
                AND st.round = NEW.approval_round
                AND st.status IN ('waiting', 'pending', 'changes_requested')
            ) OR (
              NEW.approval_mode IN ('all', 'sequential')
              AND EXISTS (
                SELECT 1 FROM ludy_sign.envelope_approval_step st
                WHERE st.org_id = NEW.org_id
                  AND st.envelope_id = NEW.id
                  AND st.round = NEW.approval_round
                  AND st.status <> 'approved'
              )
            ) THEN
              RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'envelope approval status requires all required round steps approved';
            END IF;
          ELSIF NOT EXISTS (
            SELECT 1 FROM ludy_sign.envelope_approval_step st
            WHERE st.org_id = NEW.org_id
              AND st.envelope_id = NEW.id
              AND st.round = NEW.approval_round
              AND st.status = 'changes_requested'
          ) THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'envelope approval status requires matching step outcome';
          END IF;
        ELSIF OLD.approval_status = 'pending' AND NEW.approval_status = 'none' THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS NOT NULL
             OR NEW.approval_decided_at IS NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'withdrawing approval must clear content hash and record timestamp';
          END IF;
        ELSIF OLD.approval_status = 'approved' AND NEW.approval_status = 'none' THEN
          IF NEW.approval_round IS DISTINCT FROM OLD.approval_round
             OR NEW.approval_content_hash IS NOT NULL
             OR NEW.approval_decided_at IS NOT NULL THEN
            RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'reopening an approved draft must clear approval content hash and decision timestamp';
          END IF;
        ELSE
          RAISE EXCEPTION 'SIGN_APPROVAL_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'invalid pre-send approval status transition';
        END IF;
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status = 'sent' THEN
      IF OLD.approval_status IN ('pending', 'changes_requested') THEN
        RAISE EXCEPTION 'SIGN_APPROVAL_NOT_APPROVED' USING ERRCODE = '42501', DETAIL = 'envelope requires completed internal approval before sending';
      END IF;
      IF OLD.approval_status = 'none' AND EXISTS (
        SELECT 1 FROM ludy_sign.envelope_approval_step st
        WHERE st.org_id = NEW.org_id
          AND st.envelope_id = NEW.id
          AND st.round = 0
          AND st.status = 'configured'
      ) THEN
        RAISE EXCEPTION 'SIGN_APPROVAL_NOT_APPROVED' USING ERRCODE = '42501', DETAIL = 'configured pre-send approvers must approve before sending';
      END IF;
      IF OLD.inspect_status <> 'passed' THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'source PDF must pass inspection before sending';
      END IF;
      IF EXISTS (
        SELECT 1 FROM ludy_sign.envelope_document ed
        WHERE ed.org_id = NEW.org_id
          AND ed.envelope_id = NEW.id
          AND (ed.inspect_status <> 'passed' OR ed.page_count IS NULL)
      ) THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'all packet documents must pass inspection before sending';
      END IF;
      SELECT COALESCE(pg_catalog.sum(ed.page_count)::integer, 0)
      INTO v_packet_pages
      FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = NEW.org_id
        AND ed.envelope_id = NEW.id;
      IF v_packet_pages > 200 THEN
        RAISE EXCEPTION 'ENVELOPE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'packet page count exceeds 200 pages';
      END IF;
      IF NEW.sent_at IS NULL OR (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'sent_at', 'version', 'updated_at'])
         IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'sent_at', 'version', 'updated_at']) THEN
        RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'only status and sent_at can change when sending';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'draft envelope can only move to sent or voided';
  END IF;
  IF OLD.status IN ('sent', 'in_progress') AND NEW.status = OLD.status THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['share_summary_with_signers', 'shared_summary_json', 'version', 'updated_at'])
       IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['share_summary_with_signers', 'shared_summary_json', 'version', 'updated_at']) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'envelope is frozen after leaving draft';
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.signer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_approval_status text;
  v_env_sealed_file_id uuid;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_correct_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamptz)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  SELECT e.status, e.approval_status, e.sealed_file_id
  INTO v_env_status, v_env_approval_status, v_env_sealed_file_id
  FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = v_env_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
       AND v_env_sealed_file_id IS NULL
       AND v_erase_owner IS NOT NULL
       AND v_cur_role = v_erase_owner
       AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
       AND v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
       ) THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF v_env_status = 'draft' THEN
      IF v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be removed while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
    END IF;
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be added while internal approval is pending or approved';
    END IF;
    IF NEW.status <> 'waiting' THEN
      RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'new signers on a draft envelope must start in waiting status';
    END IF;
    IF NEW.token_last_reminded_at IS NOT NULL OR NEW.pre_expiry_reminded_at IS NOT NULL
       OR NEW.viewed_at IS NOT NULL OR NEW.signed_at IS NOT NULL
       OR NEW.declined_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.otp_verified_at IS NOT NULL
       OR NEW.signature_kind IS NOT NULL OR NEW.signature_typed_text IS NOT NULL
       OR NEW.signer_user_agent IS NOT NULL OR NEW.signer_ip_hash IS NOT NULL
       OR NEW.consent_accepted_at IS NOT NULL
       OR NEW.delegated_from_name IS NOT NULL OR NEW.delegated_from_email IS NOT NULL
       OR NEW.delegation_reason IS NOT NULL OR NEW.delegation_count <> 0 THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE by tenant user
  IF (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGNER_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND NEW.name = 'Erased signer'
     AND NEW.email IS NULL
     AND NEW.phone IS NULL
     AND NEW.delivery_mode = 'link'
     AND NEW.require_email_otp = false
     AND NEW.token_last_reminded_at IS NULL
     AND NEW.pre_expiry_reminded_at IS NULL
     AND NEW.viewed_at IS NULL
     AND NEW.signed_at IS NULL
     AND NEW.declined_at IS NULL
     AND NEW.decline_reason IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.signature_kind IS NULL
     AND NEW.signature_typed_text IS NULL
     AND NEW.signer_user_agent IS NULL
     AND NEW.signer_ip_hash IS NULL
     AND NEW.consent_accepted_at IS NULL
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ]) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress')
     AND v_correct_owner IS NOT NULL
     AND v_cur_role = v_correct_owner
     AND pg_catalog.current_setting('ludy.sign_correct_signer', true) = OLD.id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND OLD.status IN ('waiting', 'pending', 'viewed')
     AND NEW.status = (CASE WHEN OLD.status = 'viewed' THEN 'pending' ELSE OLD.status END)
     AND NEW.viewed_at IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.token_last_reminded_at IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF (NEW.pre_expiry_reminded_at, NEW.viewed_at, NEW.signed_at, NEW.declined_at, NEW.decline_reason, NEW.otp_verified_at,
      NEW.signature_kind, NEW.signature_typed_text, NEW.signer_user_agent, NEW.signer_ip_hash, NEW.consent_accepted_at,
      NEW.delegated_from_name, NEW.delegated_from_email, NEW.delegation_reason, NEW.delegation_count)
     IS DISTINCT FROM (OLD.pre_expiry_reminded_at, OLD.viewed_at, OLD.signed_at, OLD.declined_at, OLD.decline_reason, OLD.otp_verified_at,
      OLD.signature_kind, OLD.signature_typed_text, OLD.signer_user_agent, OLD.signer_ip_hash, OLD.consent_accepted_at,
      OLD.delegated_from_name, OLD.delegated_from_email, OLD.delegation_reason, OLD.delegation_count) THEN
    RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
  END IF;
  IF v_env_status = 'draft' THEN
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be updated while internal approval is pending or approved';
    END IF;
    IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'reminder timestamp cannot be set while envelope is draft';
    END IF;
    IF (NEW.routing_order, NEW.role_label, NEW.name, NEW.email, NEW.phone, NEW.delivery_mode, NEW.require_email_otp, NEW.status)
       IS DISTINCT FROM (OLD.routing_order, OLD.role_label, OLD.name, OLD.email, OLD.phone, OLD.delivery_mode, OLD.require_email_otp, OLD.status) THEN
      IF NEW.status <> 'waiting' THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress', 'voided') THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'token_last_reminded_at', 'updated_at'])
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'token_last_reminded_at', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signer identity and delivery cannot change after send';
    END IF;
    IF v_env_status = 'voided' THEN
      IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at
         OR NOT (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided') THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT ((OLD.status = 'waiting' AND NEW.status = 'pending')
              OR (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided')) THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers are frozen after envelope leaves active state';
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.field_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_approval_status text;
  v_env_sealed_file_id uuid;
  v_doc_env_id uuid;
  v_doc_page_count integer;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_kyc_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_data_erase_kyc_check_summary(text,text)'::pg_catalog.regprocedure);
  v_preserve_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.preserve_draft_field_text_defaults(uuid,jsonb)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'FIELD_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  SELECT e.status, e.approval_status, e.sealed_file_id
  INTO v_env_status, v_env_approval_status, v_env_sealed_file_id
  FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = v_env_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
       AND v_env_sealed_file_id IS NULL
       AND v_erase_owner IS NOT NULL
       AND v_cur_role = v_erase_owner
       AND (
         pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
         OR pg_catalog.current_setting('crove.sign_personal_erase', true) = OLD.org_id::text
       )
       AND v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
       ) THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF v_env_status = 'draft' THEN
      IF v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'fields cannot be removed while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'fields cannot change after envelope is sent';
  END IF;
  IF TG_OP = 'UPDATE'
     AND v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
     AND v_kyc_erase_owner IS NOT NULL
     AND v_cur_role = v_kyc_erase_owner
     AND pg_catalog.current_setting('ludy.sign_kyc_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND OLD.field_type = 'attachment'
     AND NEW.field_type = 'attachment'
     AND NEW.attachment_file_id IS NULL
     AND NEW.attachment_filename IS NULL
     AND NEW.attachment_content_type IS NULL
     AND NEW.attachment_size_bytes IS NULL
     AND NEW.attachment_sha256 IS NULL
     AND NEW.filled_at IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY[
       'attachment_file_id', 'attachment_filename', 'attachment_content_type',
       'attachment_size_bytes', 'attachment_sha256', 'filled_at', 'updated_at'
     ]) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
       'attachment_file_id', 'attachment_filename', 'attachment_content_type',
       'attachment_size_bytes', 'attachment_sha256', 'filled_at', 'updated_at'
     ]) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'fields cannot change after envelope is sent';
  END IF;
  IF v_env_approval_status IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'fields cannot change while internal approval is pending or approved';
  END IF;
  IF NEW.document_id IS NOT NULL THEN
    SELECT ed.envelope_id, ed.page_count
    INTO v_doc_env_id, v_doc_page_count
    FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = v_org
      AND ed.id = NEW.document_id
    FOR SHARE;
    IF NOT FOUND OR v_doc_env_id IS DISTINCT FROM v_env_id THEN
      RAISE EXCEPTION 'FIELD_INVALID_DOCUMENT' USING ERRCODE = '23514', DETAIL = 'field document_id must belong to the same envelope';
    END IF;
    IF v_doc_page_count IS NOT NULL AND NEW.page_number > v_doc_page_count THEN
      RAISE EXCEPTION 'FIELD_PAGE_OUT_OF_RANGE' USING ERRCODE = '23514', DETAIL = 'field page_number exceeds inspected document page_count';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.field_type = 'text'
     AND OLD.field_type = 'text'
     AND NEW.filled_at IS NULL
     AND NEW.value_checked IS NULL
     AND NEW.signature_png_base64 IS NULL
     AND NEW.attachment_file_id IS NULL
     AND v_cur_role = v_preserve_owner
     AND pg_catalog.current_setting('ludy.sign_preserve_text_defaults', true) = NEW.envelope_id::text THEN
    RETURN NEW;
  END IF;
  IF NEW.value_text IS NOT NULL
     OR NEW.value_checked IS NOT NULL
     OR NEW.signature_png_base64 IS NOT NULL
     OR NEW.attachment_file_id IS NOT NULL
     OR NEW.attachment_filename IS NOT NULL
     OR NEW.attachment_content_type IS NOT NULL
     OR NEW.attachment_size_bytes IS NOT NULL
     OR NEW.attachment_sha256 IS NOT NULL
     OR NEW.filled_at IS NOT NULL THEN
    RAISE EXCEPTION 'FIELD_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'field values and attachments are filled only through public signing';
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_document_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_env_status text;
  v_env_approval_status text;
  v_env_sealed_file_id uuid;
  v_env_source_file_id uuid;
  v_env_source_storage_key text;
  v_env_source_generation text;
  v_env_source_sha256 text;
  v_env_inspect_status text;
  v_env_inspect_error text;
  v_env_page_count integer;
  v_env_page_dimensions_json jsonb;
  v_env_detected_tags_json jsonb;
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_doc_inherit_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.template_inherit_inspect_document(uuid,uuid)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  SELECT
    e.status,
    e.approval_status,
    e.sealed_file_id,
    e.source_file_id,
    e.source_storage_key,
    e.source_generation,
    e.source_sha256,
    e.inspect_status,
    e.inspect_error,
    e.page_count,
    e.page_dimensions_json,
    e.detected_tags_json
  INTO
    v_env_status,
    v_env_approval_status,
    v_env_sealed_file_id,
    v_env_source_file_id,
    v_env_source_storage_key,
    v_env_source_generation,
    v_env_source_sha256,
    v_env_inspect_status,
    v_env_inspect_error,
    v_env_page_count,
    v_env_page_dimensions_json,
    v_env_detected_tags_json
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = v_env_id
  FOR UPDATE;

  IF TG_OP = 'DELETE' THEN
    IF v_env_status = 'draft' THEN
      IF v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'documents cannot be removed while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'documents cannot change after envelope leaves draft';
  END IF;

  IF v_env_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'documents cannot change after envelope leaves draft';
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.inspect_status = 'pending'
     AND NEW.inspect_status = 'passed'
     AND NEW.page_count IS NOT NULL
     AND v_doc_inherit_owner IS NOT NULL
     AND v_cur_role = v_doc_inherit_owner
     AND pg_catalog.current_setting('ludy.sign_tpl_doc_inherit', true) IS NOT DISTINCT FROM NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  IF v_env_approval_status IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'documents cannot change while internal approval is pending or approved';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF (
      NEW.doc_index = 1
      AND NEW.file_id = v_env_source_file_id
      AND NEW.storage_key = v_env_source_storage_key
      AND NEW.generation = v_env_source_generation
      AND NEW.source_sha256 = v_env_source_sha256
      AND (
        (
          NEW.inspect_status = 'pending'
          AND NEW.inspect_error IS NULL
          AND NEW.page_count IS NULL
          AND NEW.page_dimensions_json IS NULL
          AND NEW.detected_tags_json IS NULL
        )
        OR (
          NEW.inspect_status IS NOT DISTINCT FROM v_env_inspect_status
          AND NEW.inspect_error IS NOT DISTINCT FROM v_env_inspect_error
          AND NEW.page_count IS NOT DISTINCT FROM v_env_page_count
          AND NEW.page_dimensions_json IS NOT DISTINCT FROM v_env_page_dimensions_json
          AND NEW.detected_tags_json IS NOT DISTINCT FROM v_env_detected_tags_json
        )
      )
    ) THEN
      RETURN NEW;
    END IF;

    IF NOT (
      NEW.inspect_status = 'pending'
      AND NEW.inspect_error IS NULL
      AND NEW.page_count IS NULL
      AND NEW.page_dimensions_json IS NULL
      AND NEW.detected_tags_json IS NULL
    ) THEN
      RAISE EXCEPTION 'ENVELOPE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'new packet documents start pending inspection unless lazily materialized from the draft envelope';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.file f
      WHERE f.org_id = NEW.org_id
        AND f.id = NEW.file_id
        AND f.source = 'sign_document'
        AND f.content_type = 'application/pdf'
        AND f.storage_key = NEW.storage_key
        AND f.generation = NEW.generation
        AND f.sha256 = NEW.source_sha256
    ) THEN
      RAISE EXCEPTION 'ENVELOPE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'envelope document must match an uploaded PDF sign_document file row';
    END IF;

    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.file_id, NEW.storage_key, NEW.generation, NEW.source_sha256, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.file_id, OLD.storage_key, OLD.generation, OLD.source_sha256, OLD.created_at) THEN
    RAISE EXCEPTION 'ENVELOPE_DOCUMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'document identity and source file columns are immutable';
  END IF;

  IF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json)
     IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json) THEN
    RAISE EXCEPTION 'ENVELOPE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'document inspection metadata is system-managed';
  END IF;

  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.envelope_deposit_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_approval_status text;
  v_env_source_kind text;
  v_env_sealed_file_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.updated_at := pg_catalog.now();
  END IF;

  IF v_actor IS NOT NULL AND v_actor <> 'system' THEN
    IF v_actor = 'agent' THEN
      RAISE EXCEPTION 'AGENT_FORBIDDEN' USING ERRCODE = '42501';
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
      RETURN NEW;
    END IF;
  END IF;

  SELECT e.status, e.approval_status, e.source_kind, e.sealed_file_id
  INTO v_env_status, v_env_approval_status, v_env_source_kind, v_env_sealed_file_id
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org AND e.id = v_env_id
  FOR SHARE;

  IF TG_OP IN ('INSERT', 'UPDATE') AND v_env_source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RAISE EXCEPTION 'SIGN_CONFIDENTIAL_DEPOSIT_FORBIDDEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit requests are forbidden on hr_contract and meeting_minutes envelopes';
  END IF;

  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' AND (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_env_source_kind = 'meeting_minutes'
       AND v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF OLD.snapshot_frozen_at IS NULL AND (v_env_status = 'draft' OR v_env_status IS NULL) THEN
      IF v_env_status = 'draft' AND v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED'
          USING ERRCODE = '42501',
                DETAIL = 'deposit configuration cannot be deleted while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit configuration cannot be deleted once sent or frozen';
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.snapshot_frozen_at IS NOT NULL
     AND OLD.signer_notice_at IS NULL
     AND pg_catalog.current_setting('ludy.sign_deposit_notice', true) = OLD.envelope_id::text THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY[
          'signer_notice_at', 'signer_notice_note', 'signer_proof_file_id',
          'signer_proof_filename', 'signer_proof_sha256', 'signer_ip_hash', 'updated_at'
        ])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(NEW) - ARRAY[
          'signer_notice_at', 'signer_notice_note', 'signer_proof_file_id',
          'signer_proof_filename', 'signer_proof_sha256', 'signer_ip_hash', 'updated_at'
        ]) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit terms and snapshot cannot mutate when recording signer notice';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.amount_mode = 'formula'
     AND OLD.amount IS NULL
     AND OLD.snapshot_frozen_at IS NOT NULL
     AND v_env_status = 'completed'
     AND pg_catalog.current_setting('ludy.sign_deposit_resolve', true) = OLD.envelope_id::text THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['amount', 'snapshot_emvco_payload', 'updated_at'])
       IS DISTINCT FROM
       (pg_catalog.to_jsonb(NEW) - ARRAY['amount', 'snapshot_emvco_payload', 'updated_at'])
       OR NEW.amount IS NULL
       OR NEW.snapshot_vietqr_file_id IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'only formula deposit amount and EMVCo payload may resolve upon completion';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND OLD.snapshot_frozen_at IS NULL
     AND NEW.snapshot_frozen_at IS NOT NULL
     AND v_env_status = 'sent'
     AND pg_catalog.current_setting('ludy.sign_deposit_freeze', true) = OLD.envelope_id::text THEN
    IF (NEW.amount, NEW.amount_mode, NEW.formula_field_key, NEW.deposit_percent, NEW.currency,
        NEW.memo_token, NEW.due_days, NEW.deposit_profile_id, NEW.note,
        NEW.signer_notice_at, NEW.signer_notice_note, NEW.signer_proof_file_id,
        NEW.signer_proof_filename, NEW.signer_proof_sha256, NEW.signer_ip_hash)
       IS DISTINCT FROM
       (OLD.amount, OLD.amount_mode, OLD.formula_field_key, OLD.deposit_percent, OLD.currency,
        OLD.memo_token, OLD.due_days, OLD.deposit_profile_id, OLD.note,
        OLD.signer_notice_at, OLD.signer_notice_note, OLD.signer_proof_file_id,
        OLD.signer_proof_filename, OLD.signer_proof_sha256, OLD.signer_ip_hash) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit terms cannot change when freezing snapshot';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.signer_notice_at, NEW.signer_notice_note, NEW.signer_proof_file_id, NEW.signer_proof_filename, NEW.signer_proof_sha256, NEW.signer_ip_hash)
     IS DISTINCT FROM
     (CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_notice_at ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_notice_note ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_file_id ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_filename ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_proof_sha256 ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.signer_ip_hash ELSE NULL END) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'signer notice and proof fields are recorded only through the public signing link';
  END IF;

  IF (NEW.snapshot_frozen_at, NEW.snapshot_bank_code, NEW.snapshot_bank_name, NEW.snapshot_account_number,
      NEW.snapshot_account_holder, NEW.snapshot_finance_bank_account, NEW.snapshot_vietqr_file_id,
      NEW.snapshot_vietqr_storage_key, NEW.snapshot_vietqr_generation, NEW.snapshot_vietqr_sha256, NEW.snapshot_emvco_payload)
     IS DISTINCT FROM
     (CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_frozen_at ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_bank_code ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_bank_name ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_account_number ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_account_holder ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_finance_bank_account ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_file_id ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_storage_key ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_generation ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_vietqr_sha256 ELSE NULL END,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.snapshot_emvco_payload ELSE NULL END) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'deposit snapshot columns can only be frozen by send workflow';
  END IF;

  IF NEW.amount_mode = 'formula' AND NEW.amount IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_SYSTEM_ONLY'
      USING ERRCODE = '42501',
            DETAIL = 'formula deposit amount is resolved only upon final signer completion';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
        USING ERRCODE = '42501',
              DETAIL = 'deposit request can only be configured while envelope is draft';
    END IF;
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED'
        USING ERRCODE = '42501',
              DETAIL = 'deposit request cannot be configured while internal approval is pending or approved';
    END IF;
    IF NEW.deposit_profile_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM ludy_sign.deposit_profile dp
         WHERE dp.org_id = NEW.org_id AND dp.id = NEW.deposit_profile_id
       ) THEN
      RAISE EXCEPTION 'SIGN_DEPOSIT_PROFILE_NOT_FOUND'
        USING ERRCODE = '23503',
              DETAIL = 'deposit_profile_id does not belong to this organization';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.snapshot_frozen_at IS NOT NULL OR v_env_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_FROZEN'
      USING ERRCODE = '42501',
            DETAIL = 'deposit request cannot be modified after send';
  END IF;

  IF v_env_approval_status IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED'
      USING ERRCODE = '42501',
            DETAIL = 'deposit request cannot be modified while internal approval is pending or approved';
  END IF;

  IF NEW.deposit_profile_id IS NOT NULL
     AND NEW.deposit_profile_id IS DISTINCT FROM OLD.deposit_profile_id
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.deposit_profile dp
       WHERE dp.org_id = NEW.org_id AND dp.id = NEW.deposit_profile_id
     ) THEN
    RAISE EXCEPTION 'SIGN_DEPOSIT_PROFILE_NOT_FOUND'
      USING ERRCODE = '23503',
            DETAIL = 'deposit_profile_id does not belong to this organization';
  END IF;

  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Restate ludy_sign.personal_erase_unsealed_signers(text, text)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.personal_erase_unsealed_signers(
  p_kind text,
  p_value text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_email text;
  v_erase_email_hash text;
  v_digits text;
  v_local_phone text;
  v_intl_phone text;
  v_env_ids uuid[];
  v_signer_ids uuid[];
  v_preserve_signer_ids uuid[];
  v_delete_signer_ids uuid[];
  v_delegator_only_ids uuid[];
  v_target_comment_ids uuid[];
  v_touched_env_ids uuid[];
  v_pres_env_ids uuid[];
  v_delegator_env_ids uuid[];
  v_comment_env_ids uuid[];
  v_approval_note_env_ids uuid[];
  v_bulk_recipient_ids uuid[];
  v_approval_step_ids uuid[];
  v_otps integer := 0;
  v_signers integer := 0;
  v_emails integer := 0;
  v_phones integer := 0;
  v_typed integer := 0;
  v_uas integer := 0;
  v_field_sigs integer := 0;
  v_del_names integer := 0;
  v_del_emails integer := 0;
  v_del_reasons integer := 0;
  v_pres_signers integer := 0;
  v_pres_emails integer := 0;
  v_pres_phones integer := 0;
  v_pres_typed integer := 0;
  v_pres_uas integer := 0;
  v_pres_del_names integer := 0;
  v_pres_del_emails integer := 0;
  v_pres_del_reasons integer := 0;
  v_del_only_names integer := 0;
  v_del_only_emails integer := 0;
  v_del_only_reasons integer := 0;
  v_erased_comments integer := 0;
  v_fixed_roles integer := 0;
  v_template_approvers integer := 0;
  v_approval_decision_notes integer := 0;
  v_bulk_names integer := 0;
  v_bulk_emails integer := 0;
  v_bulk_phones integer := 0;
  v_bulk_merge_values integer := 0;
  v_row_cnt integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR ludy_kernel.ctx_user_id() IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_kind = 'email' THEN
    v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_value, '')));
    IF v_email = '' THEN
      RETURN pg_catalog.jsonb_build_object(
        'signers', 0, 'emails', 0, 'phones', 0,
        'typedSignatures', 0, 'userAgents', 0, 'fieldSignatures', 0, 'otps', 0,
        'delegatedNames', 0, 'delegatedEmails', 0, 'delegationReasons', 0,
        'comments', 0, 'fixedRoles', 0, 'templateApprovers', 0, 'approvalDecisionNotes', 0,
        'bulkRecipientNames', 0, 'bulkRecipientEmails', 0, 'bulkRecipientPhones', 0, 'bulkRecipientMergeValues', 0
      );
    END IF;
    v_erase_email_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_org::text || '|' || v_email, 'UTF8')),
      'hex'
    );
  ELSIF p_kind = 'digits' THEN
    v_digits := pg_catalog.regexp_replace(COALESCE(p_value, ''), '[^0-9]', '', 'g');
    IF v_digits !~ '^[0-9]{8,20}$' THEN
      RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
    END IF;
    v_local_phone := CASE WHEN v_digits LIKE '84%' THEN '0' || pg_catalog.substr(v_digits, 3) ELSE v_digits END;
    v_intl_phone := CASE WHEN v_local_phone LIKE '0%' THEN '84' || pg_catalog.substr(v_local_phone, 2) ELSE v_local_phone END;
  ELSE
    RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', v_org::text, true);

  IF p_kind = 'email' THEN
    PERFORM 1
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY r.id
    FOR UPDATE OF r;

    UPDATE ludy_sign.template_role r
    SET fixed_user_id = NULL,
        updated_at = pg_catalog.now()
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_fixed_roles = ROW_COUNT;

    PERFORM 1
    FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_org
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = ta.approver_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY ta.id
    FOR UPDATE OF ta;

    DELETE FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_org
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = ta.approver_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_template_approvers = ROW_COUNT;
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> envelope_comment -> envelope_approval_step -> bulk_send_recipient.
  v_env_ids := ARRAY(
    SELECT e.id
    FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.status IN ('draft', 'voided', 'expired', 'declined')
      AND e.sealed_file_id IS NULL
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_sign.signer s
          WHERE s.org_id = e.org_id
            AND s.envelope_id = e.id
            AND (
              (p_kind = 'email' AND (
                (s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
                OR (s.delegated_from_email IS NOT NULL AND pg_catalog.lower(s.delegated_from_email) = v_email)
              ))
              OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
            )
        )
        OR (
          p_kind = 'email'
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = e.org_id
              AND c.envelope_id = e.id
              AND c.author_type = 'signer'
              AND c.author_email_hash = v_erase_email_hash
          )
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_sign.envelope_approval_step st
          WHERE st.org_id = e.org_id
            AND st.envelope_id = e.id
            AND st.decision_note IS NOT NULL
            AND (
              ludy_kernel.text_mentions(st.decision_note, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END)
              OR (p_kind = 'email' AND EXISTS (
                SELECT 1
                FROM ludy_kernel.user_account u
                WHERE (u.id = st.approver_user_id OR u.id = st.decided_by)
                  AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
              ))
            )
        )
      )
    ORDER BY e.id
    FOR UPDATE OF e
  );

  IF COALESCE(pg_catalog.array_length(v_env_ids, 1), 0) > 0 THEN
    PERFORM 1
    FROM ludy_sign.signer s
    WHERE s.org_id = v_org
      AND s.envelope_id = ANY (v_env_ids)
    ORDER BY s.id
    FOR UPDATE OF s;

    v_signer_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND (
          (p_kind = 'email' AND s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
          OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        )
      ORDER BY s.id
    );

    v_delegator_only_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND p_kind = 'email'
        AND s.delegated_from_email IS NOT NULL
        AND pg_catalog.lower(s.delegated_from_email) = v_email
        AND NOT (s.id = ANY (COALESCE(v_signer_ids, '{}'::uuid[])))
      ORDER BY s.id
    );

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.signer_id = ANY (v_signer_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = v_org AND f.signer_id = ANY (v_signer_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.signing_otp o WHERE o.org_id = v_org AND o.signer_id = ANY (v_signer_ids) ORDER BY o.id FOR UPDATE;
    END IF;

    PERFORM 1
    FROM ludy_sign.envelope_comment c
    WHERE c.org_id = v_org
      AND c.envelope_id = ANY (v_env_ids)
    ORDER BY c.id
    FOR UPDATE;

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      v_preserve_signer_ids := ARRAY(
        SELECT s.id
        FROM ludy_sign.signer s
        WHERE s.org_id = v_org
          AND s.id = ANY (v_signer_ids)
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = s.org_id
              AND c.signer_id = s.id
              AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    s.org_id::text
                      || '|' || s.id::text
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                      || '|' || s.delegation_count::text,
                    'UTF8'
                  )
                ),
                'hex'
              )
          )
        ORDER BY s.id
      );

      v_delete_signer_ids := ARRAY(
        SELECT x
        FROM pg_catalog.unnest(v_signer_ids) AS x
        WHERE NOT (x = ANY (COALESCE(v_preserve_signer_ids, '{}'::uuid[])))
        ORDER BY x
      );

      DELETE FROM ludy_sign.signing_otp o
      WHERE o.org_id = v_org
        AND o.signer_id = ANY (v_signer_ids);
      GET DIAGNOSTICS v_otps = ROW_COUNT;

      DELETE FROM ludy_sign.signing_token t
      WHERE t.org_id = v_org
        AND t.signer_id = ANY (v_signer_ids);

      WITH removed_fields AS (
        DELETE FROM ludy_sign.field f
        WHERE f.org_id = v_org
          AND f.signer_id = ANY (v_signer_ids)
        RETURNING (f.signature_png_base64 IS NOT NULL) AS has_sig
      )
      SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE has_sig), 0)::integer
      INTO v_field_sigs
      FROM removed_fields;

      IF COALESCE(pg_catalog.array_length(v_delete_signer_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids)
          AND c.parent_comment_id IS NOT NULL;
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        WITH removed_signers AS (
          DELETE FROM ludy_sign.signer s
          WHERE s.org_id = v_org
            AND s.id = ANY (v_delete_signer_ids)
          RETURNING
            s.envelope_id,
            (s.email IS NOT NULL) AS has_email,
            (s.phone IS NOT NULL) AS has_phone,
            (s.signature_typed_text IS NOT NULL) AS has_typed,
            (s.signer_user_agent IS NOT NULL) AS has_ua,
            (s.delegated_from_name IS NOT NULL) AS has_del_name,
            (s.delegated_from_email IS NOT NULL) AS has_del_email,
            (s.delegation_reason IS NOT NULL) AS has_del_reason
        )
        SELECT
          pg_catalog.count(*)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM removed_signers r ORDER BY r.envelope_id)
        INTO v_signers, v_emails, v_phones, v_typed, v_uas, v_del_names, v_del_emails, v_del_reasons, v_touched_env_ids
        FROM removed_signers;
      END IF;

      IF COALESCE(pg_catalog.array_length(v_preserve_signer_ids, 1), 0) > 0 THEN
        v_target_comment_ids := ARRAY(
          SELECT c.id
          FROM ludy_sign.envelope_comment c
          JOIN ludy_sign.signer s
            ON s.org_id = c.org_id
           AND s.id = c.signer_id
          WHERE c.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
            AND c.parent_comment_id IS NULL
            AND (
              c.signer_identity_hash IS NOT DISTINCT FROM pg_catalog.encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    s.org_id::text
                      || '|' || s.id::text
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                      || '|' || s.delegation_count::text,
                    'UTF8'
                  )
                ),
                'hex'
              )
              OR (p_kind = 'email' AND c.author_type = 'signer' AND c.author_email_hash = v_erase_email_hash)
            )
          ORDER BY c.id
        );

        IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;

          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;
        END IF;

        WITH scrubbed_pres AS (
          UPDATE ludy_sign.signer s
          SET name = 'Erased signer',
              email = NULL,
              phone = NULL,
              delivery_mode = 'link',
              require_email_otp = false,
              token_last_reminded_at = NULL,
              pre_expiry_reminded_at = NULL,
              viewed_at = NULL,
              signed_at = NULL,
              declined_at = NULL,
              decline_reason = NULL,
              otp_verified_at = NULL,
              signature_kind = NULL,
              signature_typed_text = NULL,
              signer_user_agent = NULL,
              signer_ip_hash = NULL,
              consent_accepted_at = NULL,
              delegated_from_name = NULL,
              delegated_from_email = NULL,
              delegation_reason = NULL,
              updated_at = pg_catalog.now()
          FROM ludy_sign.signer prev
          WHERE prev.org_id = s.org_id
            AND prev.id = s.id
            AND s.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
          RETURNING
            s.envelope_id,
            (prev.name IS DISTINCT FROM 'Erased signer') AS had_name,
            (prev.email IS NOT NULL) AS had_email,
            (prev.phone IS NOT NULL) AS had_phone,
            (prev.signature_typed_text IS NOT NULL) AS had_typed,
            (prev.signer_user_agent IS NOT NULL) AS had_ua,
            (prev.delegated_from_name IS NOT NULL) AS had_del_name,
            (prev.delegated_from_email IS NOT NULL) AS had_del_email,
            (prev.delegation_reason IS NOT NULL) AS had_del_reason
        )
        SELECT
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed_pres r ORDER BY r.envelope_id)
        INTO v_pres_signers, v_pres_emails, v_pres_phones, v_pres_typed, v_pres_uas, v_pres_del_names, v_pres_del_emails, v_pres_del_reasons, v_pres_env_ids
        FROM scrubbed_pres;
      END IF;
    END IF;

    IF COALESCE(pg_catalog.array_length(v_delegator_only_ids, 1), 0) > 0 THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        JOIN ludy_sign.signer s
          ON s.org_id = c.org_id
         AND s.id = c.signer_id
        WHERE c.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
            pg_catalog.sha256(
              pg_catalog.convert_to(
                s.org_id::text
                  || '|' || s.id::text
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                  || '|' || s.delegation_count::text,
                'UTF8'
              )
            ),
            'hex'
          )
          AND c.signer_identity_hash IN (
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|0',
                  'UTF8'
                )
              ),
              'hex'
            ),
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|1',
                  'UTF8'
                )
              ),
              'hex'
            )
          )
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.parent_comment_id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;

      WITH scrubbed AS (
        UPDATE ludy_sign.signer s
        SET delegated_from_name = NULL,
            delegated_from_email = NULL,
            delegation_reason = NULL,
            updated_at = pg_catalog.now()
        FROM ludy_sign.signer prev
        WHERE prev.org_id = s.org_id
          AND prev.id = s.id
          AND s.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
        RETURNING
          s.envelope_id,
          (prev.delegated_from_name IS NOT NULL) AS had_del_name,
          (prev.delegated_from_email IS NOT NULL) AS had_del_email,
          (prev.delegation_reason IS NOT NULL) AS had_del_reason
      )
      SELECT
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
        ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed r ORDER BY r.envelope_id)
      INTO v_del_only_names, v_del_only_emails, v_del_only_reasons, v_delegator_env_ids
      FROM scrubbed;
    END IF;

    IF p_kind = 'email' THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.envelope_id = ANY (v_env_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.author_email_hash = v_erase_email_hash
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        WITH erased_replies AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        erased_roots AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        all_erased AS (
          SELECT envelope_id FROM erased_replies
          UNION ALL
          SELECT envelope_id FROM erased_roots
        )
        SELECT
          pg_catalog.count(*)::integer,
          ARRAY(SELECT DISTINCT ae.envelope_id FROM all_erased ae ORDER BY ae.envelope_id)
        INTO v_row_cnt, v_comment_env_ids
        FROM all_erased;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;
    END IF;

    v_approval_step_ids := ARRAY(
      SELECT st.id
      FROM ludy_sign.envelope_approval_step st
      WHERE st.org_id = v_org
        AND st.envelope_id = ANY (v_env_ids)
        AND st.decision_note IS NOT NULL
        AND (
          ludy_kernel.text_mentions(st.decision_note, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END)
          OR (p_kind = 'email' AND EXISTS (
            SELECT 1
            FROM ludy_kernel.user_account u
            WHERE (u.id = st.approver_user_id OR u.id = st.decided_by)
              AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
          ))
        )
      ORDER BY st.id
      FOR UPDATE OF st
    );

    IF COALESCE(pg_catalog.array_length(v_approval_step_ids, 1), 0) > 0 THEN
      WITH scrubbed_notes AS (
        UPDATE ludy_sign.envelope_approval_step st
        SET decision_note = NULL,
            updated_at = pg_catalog.now()
        WHERE st.org_id = v_org
          AND st.id = ANY (v_approval_step_ids)
        RETURNING st.envelope_id
      )
      SELECT
        pg_catalog.count(*)::integer,
        ARRAY(SELECT DISTINCT sn.envelope_id FROM scrubbed_notes sn ORDER BY sn.envelope_id)
      INTO v_approval_decision_notes, v_approval_note_env_ids
      FROM scrubbed_notes;
    END IF;

    v_touched_env_ids := ARRAY(
      SELECT DISTINCT x
      FROM pg_catalog.unnest(
        COALESCE(v_touched_env_ids, '{}'::uuid[])
        || COALESCE(v_pres_env_ids, '{}'::uuid[])
        || COALESCE(v_delegator_env_ids, '{}'::uuid[])
        || COALESCE(v_comment_env_ids, '{}'::uuid[])
        || COALESCE(v_approval_note_env_ids, '{}'::uuid[])
      ) AS x
      ORDER BY x
    );

    IF COALESCE(pg_catalog.array_length(v_touched_env_ids, 1), 0) > 0 THEN
      UPDATE ludy_sign.envelope e
      SET version = e.version + 1,
          updated_at = pg_catalog.now()
      WHERE e.org_id = v_org
        AND e.id = ANY (v_touched_env_ids)
        AND e.status IN ('draft', 'voided', 'expired', 'declined')
        AND e.sealed_file_id IS NULL;
    END IF;
  END IF;

  -- Redact matching bulk_send_recipient staging rows (executed legal signer evidence remains on ludy_sign.signer).
  v_bulk_recipient_ids := ARRAY(
    SELECT r.id
    FROM ludy_sign.bulk_send_recipient r
    WHERE r.org_id = v_org
      AND (
        r.recipient_name IS DISTINCT FROM '[erased]'
        OR r.recipient_email IS NOT NULL
        OR r.recipient_phone IS NOT NULL
        OR r.merge_values_json IS NOT NULL
      )
      AND (
        (p_kind = 'email' AND r.recipient_email IS NOT NULL AND pg_catalog.lower(r.recipient_email) = v_email)
        OR (p_kind = 'digits' AND r.recipient_phone IS NOT NULL AND pg_catalog.regexp_replace(r.recipient_phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        OR (r.merge_values_json IS NOT NULL AND ludy_kernel.text_mentions(r.merge_values_json::text, p_kind, CASE WHEN p_kind = 'email' THEN v_email ELSE v_digits END))
      )
    ORDER BY r.id
    FOR UPDATE OF r
  );

  IF COALESCE(pg_catalog.array_length(v_bulk_recipient_ids, 1), 0) > 0 THEN
    WITH scrubbed_bulk AS (
      UPDATE ludy_sign.bulk_send_recipient r
      SET recipient_name = '[erased]',
          recipient_email = NULL,
          recipient_phone = NULL,
          merge_values_json = NULL,
          updated_at = pg_catalog.now()
      FROM ludy_sign.bulk_send_recipient prev
      WHERE prev.org_id = r.org_id
        AND prev.id = r.id
        AND r.org_id = v_org
        AND r.id = ANY (v_bulk_recipient_ids)
      RETURNING
        (prev.recipient_name IS DISTINCT FROM '[erased]') AS had_name,
        (prev.recipient_email IS NOT NULL) AS had_email,
        (prev.recipient_phone IS NOT NULL) AS had_phone,
        (prev.merge_values_json IS NOT NULL) AS had_merge
    )
    SELECT
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
      COALESCE(pg_catalog.count(*) FILTER (WHERE had_merge), 0)::integer
    INTO v_bulk_names, v_bulk_emails, v_bulk_phones, v_bulk_merge_values
    FROM scrubbed_bulk;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', '', true);

  RETURN pg_catalog.jsonb_build_object(
    'signers', v_signers + v_pres_signers,
    'emails', v_emails + v_pres_emails,
    'phones', v_phones + v_pres_phones,
    'typedSignatures', v_typed + v_pres_typed,
    'userAgents', v_uas + v_pres_uas,
    'fieldSignatures', v_field_sigs,
    'otps', v_otps,
    'delegatedNames', v_del_names + v_pres_del_names + v_del_only_names,
    'delegatedEmails', v_del_emails + v_pres_del_emails + v_del_only_emails,
    'delegationReasons', v_del_reasons + v_pres_del_reasons + v_del_only_reasons,
    'comments', v_erased_comments,
    'fixedRoles', v_fixed_roles,
    'templateApprovers', v_template_approvers,
    'approvalDecisionNotes', v_approval_decision_notes,
    'bulkRecipientNames', v_bulk_names,
    'bulkRecipientEmails', v_bulk_emails,
    'bulkRecipientPhones', v_bulk_phones,
    'bulkRecipientMergeValues', v_bulk_merge_values
  );
END $$;

-- ---------------------------------------------------------------------------
-- 7. Active non-disabled member & meeting-minutes approver eligibility helpers
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant_member and ludy_kernel.user_account to verify active non-disabled non-viewer org members for pre-send approvals (#6346).
CREATE OR REPLACE FUNCTION ludy_sign.active_member_roles_for_users(
  p_org_id uuid,
  p_user_ids uuid[]
) RETURNS TABLE (user_id uuid, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_caller uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_user_ids IS NULL THEN
    RETURN;
  END IF;
  IF v_actor = 'user' THEN
    IF ludy_kernel.ctx_agent_id() IS NOT NULL OR v_caller IS NULL THEN
      RETURN;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member caller_m
      JOIN ludy_kernel.user_account caller_u
        ON caller_u.id = caller_m.user_id
       AND caller_u.disabled_at IS NULL
      WHERE caller_m.org_id = v_org
        AND caller_m.user_id = v_caller
        AND caller_m.role IN ('owner', 'admin', 'member', 'viewer')
    ) THEN
      RETURN;
    END IF;
  ELSIF v_actor IS DISTINCT FROM 'system' THEN
    RETURN;
  END IF;

  RETURN QUERY
  SELECT m.user_id, m.role
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.user_account u
    ON u.id = m.user_id
   AND u.disabled_at IS NULL
  WHERE m.org_id = v_org
    AND m.user_id = ANY (p_user_ids)
    AND m.role IN ('owner', 'admin', 'member');
END $$;

-- migration-lint: cross-module reads ludy_kernel.tenant_member, ludy_kernel.user_account, ludy_kernel.role_assignment, ludy_meetings.meeting, and ludy_meetings.meeting_reader for pre-send meeting_minutes approver eligibility (#6346).
CREATE OR REPLACE FUNCTION ludy_sign.is_meeting_minutes_reader_for_user(
  p_org_id uuid,
  p_meeting_id uuid,
  p_user_id uuid
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_target_role text;
  v_vis text;
  v_recorder uuid;
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_meeting_id IS NULL OR p_user_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor = 'user' THEN
    IF ludy_kernel.ctx_agent_id() IS NOT NULL THEN
      RETURN false;
    END IF;
    -- Caller must already have live read access to this meeting's shared minutes so no existence oracle leaks.
    IF NOT (
      ludy_sign.is_meeting_minutes_reader(p_org_id, p_meeting_id)
      AND ludy_sign.has_shared_meeting_minutes(p_org_id, p_meeting_id)
    ) THEN
      RETURN false;
    END IF;
  ELSIF v_actor IS DISTINCT FROM 'system' THEN
    RETURN false;
  END IF;

  SELECT m.role
  INTO v_target_role
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.user_account u
    ON u.id = m.user_id
   AND u.disabled_at IS NULL
  WHERE m.org_id = p_org_id
    AND m.user_id = p_user_id
    AND m.role IN ('owner', 'admin', 'member');

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT mtg.visibility, mtg.recorder_user_id
  INTO v_vis, v_recorder
  FROM ludy_meetings.meeting mtg
  WHERE mtg.org_id = p_org_id
    AND mtg.id = p_meeting_id
    AND (
      mtg.text_retention_date IS NULL
      OR mtg.text_retention_date > (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
    );

  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF NOT ludy_sign.has_shared_meeting_minutes(p_org_id, p_meeting_id) THEN
    RETURN false;
  END IF;
  IF v_recorder = p_user_id THEN
    RETURN true;
  END IF;
  IF v_vis = 'org' AND (
    v_target_role IN ('owner', 'admin')
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = p_org_id
        AND ra.user_id = p_user_id
    )
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = p_org_id
        AND ra.user_id = p_user_id
        AND ra.legal_entity_id IS NULL
    )
  ) THEN
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_meetings.meeting_reader r
    WHERE r.org_id = p_org_id
      AND r.meeting_id = p_meeting_id
      AND r.user_id = p_user_id
  );
END $$;

-- ---------------------------------------------------------------------------
-- 8. REST API template draft instantiation: preserve default pre-send approvers
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to enforce org status, fixed signers, and default pre-send approvers (restates #5466, #6346).
CREATE OR REPLACE FUNCTION ludy_sign.api_key_create_draft_from_template(
  p_key_sha256 text,
  p_template_id uuid,
  p_title text DEFAULT NULL,
  p_subject text DEFAULT NULL,
  p_message text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_allow_delegation boolean DEFAULT NULL,
  p_recipients jsonb DEFAULT '[]'::jsonb,
  p_text_defaults jsonb DEFAULT NULL,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_tpl record;
  v_creator uuid;
  v_title text;
  v_subject text;
  v_message text;
  v_env_expires_at timestamptz;
  v_rec jsonb;
  v_rec_key text;
  v_seen_keys text[] := ARRAY[]::text[];
  v_role record;
  v_approver record;
  v_fixed_user record;
  v_bound_email text;
  v_supplied_email text;
  v_name text;
  v_email text;
  v_phone text;
  v_fixed_uid uuid;
  v_delivery_mode text;
  v_require_otp boolean;
  v_env_id uuid;
  v_signer_id uuid;
  v_field record;
  v_default_val text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    ak.created_by,
    ak.last_used_at,
    t.slug AS org_slug,
    t.status AS tenant_status,
    t.created_by AS tenant_created_by,
    ludy_kernel.org_app_on(ak.org_id, 'sign') AS app_on
  INTO v_ak
  FROM ludy_sign.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('sign:draft' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_sign.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  IF p_template_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  SELECT tpl.*
  INTO v_tpl
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_ak.org_id
    AND tpl.id = p_template_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  IF v_tpl.status = 'archived' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_TEMPLATE_ARCHIVED',
      'httpStatus', 409,
      'message', 'Archived templates cannot instantiate envelopes'
    );
  END IF;

  IF v_tpl.status IS DISTINCT FROM 'active' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_TEMPLATE_NOT_ACTIVE',
      'httpStatus', 409,
      'message', 'Only active templates can instantiate envelopes'
    );
  END IF;

  IF v_tpl.inspect_status = 'failed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INSPECT_FAILED',
      'httpStatus', 409,
      'message', 'Template PDF failed inspection and cannot create envelopes'
    );
  END IF;

  IF v_tpl.inspect_status <> 'passed' OR v_tpl.page_count IS NULL OR v_tpl.page_count < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DOCUMENT_NOT_INSPECTED',
      'httpStatus', 409,
      'message', 'Template PDF must pass inspection before creating envelopes'
    );
  END IF;

  IF p_expires_at IS NOT NULL THEN
    IF p_expires_at <= v_now OR p_expires_at > v_now + interval '720 hours' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_EXPIRY',
        'httpStatus', 422,
        'message', 'Envelope expiry must be in the future and at most 30 days ahead'
      );
    END IF;
    v_env_expires_at := p_expires_at;
  ELSIF v_tpl.expires_in_hours IS NOT NULL THEN
    v_env_expires_at := v_now + pg_catalog.make_interval(hours => LEAST(v_tpl.expires_in_hours, 720));
  ELSE
    v_env_expires_at := NULL;
  END IF;

  IF p_recipients IS NULL OR pg_catalog.jsonb_typeof(p_recipients) <> 'array' OR pg_catalog.jsonb_array_length(p_recipients) > 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'recipients must be an array of at most 20 items'
    );
  END IF;

  IF p_text_defaults IS NOT NULL AND pg_catalog.jsonb_typeof(p_text_defaults) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'textDefaults must be an object mapping field labels to strings'
    );
  END IF;

  FOR v_rec IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_recipients) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_rec) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Each recipient entry must be an object'
      );
    END IF;
    v_rec_key := pg_catalog.btrim(COALESCE(v_rec->>'roleKey', ''));
    IF v_rec_key = '' OR NOT EXISTS (
      SELECT 1 FROM ludy_sign.template_role r
      WHERE r.org_id = v_ak.org_id AND r.template_id = v_tpl.id AND r.role_key = v_rec_key
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_UNKNOWN_ROLE_KEY',
        'httpStatus', 422,
        'message', 'Unknown template roleKey'
      );
    END IF;
    IF v_rec_key = ANY (v_seen_keys) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_DUPLICATE_ROLE_KEY',
        'httpStatus', 422,
        'message', 'Duplicate roleKey in recipients'
      );
    END IF;
    v_seen_keys := array_append(v_seen_keys, v_rec_key);
  END LOOP;

  FOR v_role IN
    SELECT r.role_key, r.role_label, r.fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id
      AND r.template_id = v_tpl.id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL
    ORDER BY r.routing_order ASC, r.created_at ASC, r.id ASC
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_role.fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_SIGNER',
        'httpStatus', 422,
        'message', 'Assigned member is no longer an active writer in this organization'
      );
    END IF;
  END LOOP;

  FOR v_approver IN
    SELECT ta.approver_user_id
    FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_ak.org_id
      AND ta.template_id = v_tpl.id
    ORDER BY ta.step_order ASC, ta.created_at ASC, ta.id ASC
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_approver.approver_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_APPROVAL_INVALID_APPROVER',
        'httpStatus', 422,
        'message', 'Default template approver is no longer an active writer in this organization'
      );
    END IF;
  END LOOP;

  FOR v_role IN
    SELECT r.role_key
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id
      AND r.template_id = v_tpl.id
      AND r.signer_role IN ('signer', 'approver')
      AND r.fixed_user_id IS NULL
  LOOP
    IF NOT (v_role.role_key = ANY (v_seen_keys)) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_RECIPIENT_REQUIRED',
        'httpStatus', 422,
        'message', 'Recipient is required for every unfixed signer and approver role'
      );
    END IF;
  END LOOP;

  v_title := COALESCE(
    NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_title, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
    v_tpl.title
  );
  IF pg_catalog.length(v_title) < 1 OR pg_catalog.length(v_title) > 300 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope title must be between 1 and 300 characters'
    );
  END IF;

  v_subject := CASE
    WHEN p_subject IS NOT NULL THEN NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(p_subject, '[[:cntrl:]]+', ' ', 'g')), '')
    ELSE v_tpl.subject
  END;
  IF v_subject IS NOT NULL AND pg_catalog.length(v_subject) > 300 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope subject must be at most 300 characters'
    );
  END IF;

  v_message := CASE
    WHEN p_message IS NOT NULL THEN NULLIF(pg_catalog.btrim(p_message), '')
    ELSE v_tpl.message
  END;
  IF v_message IS NOT NULL AND pg_catalog.length(v_message) > 5000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope message must be at most 5000 characters'
    );
  END IF;

  v_creator := COALESCE(v_ak.created_by, v_tpl.created_by, v_ak.tenant_created_by);

  INSERT INTO ludy_sign.envelope (
    org_id, title, subject, message, status, routing_mode, approval_mode, allow_delegation,
    source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256,
    inspect_status, inspect_error, page_count, page_dimensions_json, detected_tags_json,
    share_summary_with_signers, shared_summary_json, expires_at, sent_at, version,
    created_by, created_at, updated_at
  )
  VALUES (
    v_ak.org_id, v_title, v_subject, v_message, 'draft', v_tpl.routing_mode, v_tpl.approval_mode,
    COALESCE(p_allow_delegation, v_tpl.allow_delegation),
    'standalone', NULL, v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    'passed', NULL, v_tpl.page_count, v_tpl.page_dimensions_json, v_tpl.detected_tags_json,
    (v_tpl.share_summary_with_signers AND v_tpl.shared_summary_json IS NOT NULL),
    CASE WHEN v_tpl.share_summary_with_signers THEN v_tpl.shared_summary_json ELSE NULL END,
    v_env_expires_at, NULL, 1, v_creator, v_now, v_now
  )
  RETURNING id INTO v_env_id;

  INSERT INTO ludy_sign.envelope_approval_step (
    org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at
  )
  SELECT
    v_ak.org_id, v_env_id, 0, ta.step_order, ta.approver_user_id, 'configured', v_now, v_now
  FROM ludy_sign.template_approver ta
  WHERE ta.org_id = v_ak.org_id
    AND ta.template_id = v_tpl.id
  ORDER BY ta.step_order ASC, ta.created_at ASC, ta.id ASC;

  FOR v_role IN
    SELECT r.id, r.role_key, r.signer_role, r.role_label, r.routing_order, r.delivery_mode, r.require_email_otp, r.fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id AND r.template_id = v_tpl.id
    ORDER BY r.routing_order ASC, r.created_at ASC, r.id ASC
  LOOP
    SELECT elem INTO v_rec
    FROM pg_catalog.jsonb_array_elements(p_recipients) AS elem
    WHERE pg_catalog.btrim(COALESCE(elem->>'roleKey', '')) = v_role.role_key
    LIMIT 1;

    IF v_role.signer_role <> 'cc' AND v_role.fixed_user_id IS NOT NULL THEN
      SELECT m.user_id, u.display_name, u.email
      INTO v_fixed_user
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_role.fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
      FOR SHARE OF u;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
      END IF;

      v_bound_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fixed_user.email, ''))), '');
      IF v_rec IS NOT NULL THEN
        v_supplied_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_rec->>'email', ''))), '');
        IF v_supplied_email IS NOT NULL AND v_bound_email IS NOT NULL AND v_supplied_email <> v_bound_email THEN
          RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
        END IF;
        v_delivery_mode := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_rec->>'deliveryMode', '')), ''), v_role.delivery_mode);
        v_require_otp := CASE
          WHEN v_rec ? 'requireEmailOtp' AND pg_catalog.jsonb_typeof(v_rec->'requireEmailOtp') = 'boolean'
            THEN (v_rec->>'requireEmailOtp')::boolean
          ELSE v_role.require_email_otp
        END;
      ELSE
        v_delivery_mode := v_role.delivery_mode;
        v_require_otp := v_role.require_email_otp;
      END IF;

      IF v_delivery_mode NOT IN ('email', 'link') THEN
        RAISE EXCEPTION 'SIGN_INVALID_DELIVERY_MODE' USING ERRCODE = '22023';
      END IF;
      IF (v_delivery_mode = 'email' OR v_require_otp) AND v_bound_email IS NULL THEN
        RAISE EXCEPTION 'SIGN_EMAIL_REQUIRED' USING ERRCODE = '22023';
      END IF;

      v_name := pg_catalog.left(
        COALESCE(
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_fixed_user.display_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_role.role_label, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          NULLIF(pg_catalog.split_part(COALESCE(v_bound_email, ''), '@', 1), ''),
          'Signer'
        ),
        200
      );
      v_email := v_bound_email;
      v_phone := NULL;
      v_fixed_uid := v_role.fixed_user_id;
    ELSE
      IF v_rec IS NULL THEN
        CONTINUE;
      END IF;

      v_name := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_rec->>'name', ''), '[[:cntrl:]]+', ' ', 'g'));
      IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_NAME' USING ERRCODE = '22023';
      END IF;

      v_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_rec->>'email', ''))), '');
      IF v_email IS NOT NULL AND NOT ludy_sign.is_single_mail_address(v_email) THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_EMAIL' USING ERRCODE = '22023';
      END IF;

      v_phone := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_rec->>'phone', ''), '[[:cntrl:]]+', ' ', 'g')), '');
      IF v_phone IS NOT NULL AND NOT (pg_catalog.length(v_phone) BETWEEN 6 AND 32) THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_PHONE' USING ERRCODE = '22023';
      END IF;

      v_delivery_mode := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_rec->>'deliveryMode', '')), ''), v_role.delivery_mode);
      IF v_delivery_mode NOT IN ('email', 'link') THEN
        RAISE EXCEPTION 'SIGN_INVALID_DELIVERY_MODE' USING ERRCODE = '22023';
      END IF;

      v_require_otp := CASE
        WHEN v_rec ? 'requireEmailOtp' AND pg_catalog.jsonb_typeof(v_rec->'requireEmailOtp') = 'boolean'
          THEN (v_rec->>'requireEmailOtp')::boolean
        ELSE v_role.require_email_otp
      END;

      IF v_role.signer_role = 'cc' AND v_require_otp THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_OTP' USING ERRCODE = '22023';
      END IF;

      IF (v_delivery_mode = 'email' OR v_require_otp) AND v_email IS NULL THEN
        RAISE EXCEPTION 'SIGN_EMAIL_REQUIRED' USING ERRCODE = '22023';
      END IF;

      v_fixed_uid := NULL;
    END IF;

    INSERT INTO ludy_sign.signer (
      org_id, envelope_id, role_key, routing_order, signer_role, role_label,
      name, email, phone, delivery_mode, require_email_otp, user_id,
      status, created_at, updated_at
    )
    VALUES (
      v_ak.org_id, v_env_id, v_role.role_key, v_role.routing_order, v_role.signer_role, v_role.role_label,
      v_name, v_email, v_phone, v_delivery_mode, v_require_otp, v_fixed_uid,
      'waiting', v_now, v_now
    )
    RETURNING id INTO v_signer_id;

    FOR v_field IN
      SELECT
        f.id, f.field_key, f.field_type, f.page_number, f.x_norm, f.y_norm, f.w_norm, f.h_norm,
        f.label, f.required, f.font_size_pt, f.options_json, f.condition_json, f.formula_json
      FROM ludy_sign.template_field f
      WHERE f.org_id = v_ak.org_id
        AND f.template_id = v_tpl.id
        AND f.template_role_id = v_role.id
      ORDER BY f.page_number ASC, f.id ASC
    LOOP
      v_default_val := NULL;
      IF v_field.field_type = 'text' AND p_text_defaults IS NOT NULL AND v_field.label IS NOT NULL THEN
        IF p_text_defaults ? (v_role.role_key || ':' || v_field.label)
           AND pg_catalog.jsonb_typeof(p_text_defaults->(v_role.role_key || ':' || v_field.label)) = 'string' THEN
          v_default_val := NULLIF(
            pg_catalog.btrim(pg_catalog.regexp_replace(p_text_defaults->>(v_role.role_key || ':' || v_field.label), '[[:cntrl:]]+', ' ', 'g')),
            ''
          );
        ELSIF p_text_defaults ? v_field.label
              AND pg_catalog.jsonb_typeof(p_text_defaults->v_field.label) = 'string' THEN
          v_default_val := NULLIF(
            pg_catalog.btrim(pg_catalog.regexp_replace(p_text_defaults->>v_field.label, '[[:cntrl:]]+', ' ', 'g')),
            ''
          );
        END IF;
        IF v_default_val IS NOT NULL AND pg_catalog.length(v_default_val) > 2000 THEN
          RAISE EXCEPTION 'SIGN_TEXT_DEFAULT_TOO_LONG' USING ERRCODE = '22023';
        END IF;
      END IF;

      INSERT INTO ludy_sign.field (
        org_id, envelope_id, signer_id, field_key, field_type, page_number,
        x_norm, y_norm, w_norm, h_norm, label, required, proposed_by_ai,
        font_size_pt, options_json, condition_json, formula_json, value_text,
        created_at, updated_at
      )
      VALUES (
        v_ak.org_id, v_env_id, v_signer_id, v_field.field_key, v_field.field_type, v_field.page_number,
        v_field.x_norm, v_field.y_norm, v_field.w_norm, v_field.h_norm, v_field.label, v_field.required, false,
        v_field.font_size_pt, v_field.options_json, v_field.condition_json, v_field.formula_json, v_default_val,
        v_now, v_now
      );
    END LOOP;
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_ak.org_id, p_ip_hash);

  PERFORM ludy_sign.public_append_event(
    v_ak.org_id,
    v_env_id,
    NULL,
    'envelope_created',
    'system',
    'api_key:' || v_ak.key_prefix,
    v_tpl.source_sha256,
    pg_catalog.jsonb_build_object(
      'templateId', v_tpl.id::text,
      'apiKeyId', v_ak.key_id::text,
      'routingMode', v_tpl.routing_mode,
      'sourceKind', 'standalone',
      'templatePageCount', v_tpl.page_count,
      'preMergeDetectedTags', COALESCE(v_tpl.detected_tags_json, '[]'::jsonb)
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'id', v_env_id,
    'orgSlug', v_ak.org_slug
  );
EXCEPTION
  WHEN SQLSTATE '22023' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', SQLERRM,
      'httpStatus', 422,
      'message', 'Invalid draft envelope request: ' || SQLERRM
    );
END $$;

-- ---------------------------------------------------------------------------
-- 9. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.envelope_approval_step_guard(),
  ludy_sign.template_approver_guard(),
  ludy_sign.template_direct_link_no_approvers_guard(),
  ludy_sign.template_approver_revoke_direct_link(),
  ludy_sign.active_member_roles_for_users(uuid, uuid[]),
  ludy_sign.is_meeting_minutes_reader_for_user(uuid, uuid, uuid),
  ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.envelope_approval_step_guard(), '
      || 'ludy_sign.template_approver_guard(), '
      || 'ludy_sign.template_direct_link_no_approvers_guard(), '
      || 'ludy_sign.template_approver_revoke_direct_link(), '
      || 'ludy_sign.active_member_roles_for_users(uuid, uuid[]), '
      || 'ludy_sign.is_meeting_minutes_reader_for_user(uuid, uuid, uuid), '
      || 'ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text) '
      || 'FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION ludy_sign.active_member_roles_for_users(uuid, uuid[]) TO ludy_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.is_meeting_minutes_reader_for_user(uuid, uuid, uuid) TO ludy_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text) TO ludy_app;
