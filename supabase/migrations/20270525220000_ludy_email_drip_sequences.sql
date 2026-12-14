-- SPDX-License-Identifier: AGPL-3.0-only
-- Email multi-step drip automation sequences with R2 human approval and auto-stop (#8770, email plan v1.x).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.sequence: multi-step drip sequence header
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.sequence (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (
    pg_catalog.char_length(name) BETWEEN 1 AND 160
    AND name = pg_catalog.btrim(name)
    AND name !~ '[[:cntrl:]]'
  ),
  topic_id uuid NOT NULL,
  trigger_kind text NOT NULL DEFAULT 'topic_subscribed'
    CHECK (trigger_kind IN ('topic_subscribed')),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_approval', 'active', 'paused', 'archived')),
  stop_on_reply boolean NOT NULL DEFAULT true,
  stop_on_unsubscribe boolean NOT NULL DEFAULT true,
  approved_content_hash text
    CHECK (approved_content_hash IS NULL OR approved_content_hash ~ '^[0-9a-f]{64}$'),
  approved_by uuid,
  approved_at timestamptz,
  ai_drafted boolean NOT NULL DEFAULT false,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sequence_topic_fk FOREIGN KEY (org_id, topic_id)
    REFERENCES ludy_email.topic (org_id, id),
  CONSTRAINT sequence_approved_state_ck CHECK (
    status <> 'active'
    OR (approved_content_hash IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
  )
);

-- Non-partial supporting FK index on (org_id, topic_id) + active lookup for topic subscribe enrollment.
CREATE INDEX IF NOT EXISTS sequence_topic_status_idx
  ON ludy_email.sequence (org_id, topic_id, status);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.sequence', true);

REVOKE ALL ON TABLE ludy_email.sequence
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT ON TABLE ludy_email.sequence TO ludy_tenant;
GRANT UPDATE (
  name,
  topic_id,
  trigger_kind,
  status,
  stop_on_reply,
  stop_on_unsubscribe,
  approved_content_hash,
  approved_by,
  approved_at,
  ai_drafted,
  updated_by,
  updated_at
) ON TABLE ludy_email.sequence TO ludy_tenant;

-- Guard enforcing draft-only creation, immutable identity fields, and human owner/admin R2 approval
-- before activation or approval-field mutation.
CREATE OR REPLACE FUNCTION ludy_email.sequence_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_admin boolean := false;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR NEW.approved_content_hash IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL THEN
      RAISE EXCEPTION 'SEQUENCE_MUST_START_DRAFT' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'SEQUENCE_IMMUTABLE_FIELD' USING ERRCODE = '42501';
  END IF;

  -- Any mutation to an active, paused, or archived sequence (resetting to draft, pausing,
  -- archiving, or editing metadata) requires a human owner/admin in the matching org context.
  IF OLD.status IN ('active', 'paused', 'archived') THEN
    IF v_org IS NULL
       OR v_org IS DISTINCT FROM NEW.org_id
       OR v_actor IS DISTINCT FROM 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR v_user IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_HUMAN_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;

    IF NOT COALESCE(v_is_admin, false) THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Clearing prior approval when resetting back to draft (e.g., editing steps) is allowed
  -- (already gated to human owner/admin above when OLD.status IN ('active', 'paused', 'archived')).
  IF NEW.status = 'draft'
     AND NEW.approved_content_hash IS NULL
     AND NEW.approved_by IS NULL
     AND NEW.approved_at IS NULL THEN
    RETURN NEW;
  END IF;

  IF NEW.status = 'active'
     OR NEW.approved_content_hash IS DISTINCT FROM OLD.approved_content_hash
     OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
     OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
    IF v_org IS NULL
       OR v_org IS DISTINCT FROM NEW.org_id
       OR v_actor IS DISTINCT FROM 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR v_user IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_HUMAN_ONLY' USING ERRCODE = '42501';
    END IF;

    SELECT EXISTS (
      SELECT 1
        FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id
         AND m.user_id = v_user
         AND m.role IN ('owner', 'admin')
    ) INTO v_is_admin;

    IF NOT COALESCE(v_is_admin, false) THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_ADMIN_ONLY' USING ERRCODE = '42501';
    END IF;

    IF NEW.approved_content_hash IS NULL
       OR NEW.approved_by IS NULL
       OR NEW.approved_at IS NULL THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_REQUIRED' USING ERRCODE = '42501';
    END IF;

    -- Changing approval fields must stamp the acting reviewer; resuming paused -> active keeps prior approval intact.
    IF NEW.approved_content_hash IS DISTINCT FROM OLD.approved_content_hash
       OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
       OR NEW.approved_at IS DISTINCT FROM OLD.approved_at THEN
      IF NEW.approved_by IS DISTINCT FROM v_user THEN
        RAISE EXCEPTION 'SEQUENCE_APPROVER_MISMATCH' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.status NOT IN ('paused', 'active') THEN
      RAISE EXCEPTION 'SEQUENCE_APPROVAL_REQUIRED' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_sequence_guard ON ludy_email.sequence;
CREATE TRIGGER b_sequence_guard
  BEFORE INSERT OR UPDATE ON ludy_email.sequence
  FOR EACH ROW EXECUTE FUNCTION ludy_email.sequence_guard();
ALTER TABLE ludy_email.sequence ENABLE ALWAYS TRIGGER b_sequence_guard;

-- Refuse direct DELETE on ludy_email.sequence by non-owner roles (defense in depth alongside revoked DELETE).
-- Runs as SECURITY INVOKER checking CURRENT_USER so owner-context org_purge deletes cleanly.
CREATE OR REPLACE FUNCTION ludy_email.sequence_delete_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = CURRENT_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'SEQUENCE_DELETE_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_delete_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_sequence_delete_guard ON ludy_email.sequence;
CREATE TRIGGER b_sequence_delete_guard
  BEFORE DELETE ON ludy_email.sequence
  FOR EACH ROW EXECUTE FUNCTION ludy_email.sequence_delete_guard();
ALTER TABLE ludy_email.sequence ENABLE ALWAYS TRIGGER b_sequence_delete_guard;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.sequence_step: ordered steps (1..10) belonging to a sequence
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.sequence_step (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  sequence_id uuid NOT NULL,
  step_order smallint NOT NULL CHECK (step_order BETWEEN 1 AND 10),
  delay_hours integer NOT NULL CHECK (delay_hours BETWEEN 0 AND 2160),
  locale text NOT NULL DEFAULT 'vi' CHECK (locale IN ('vi', 'en')),
  subject text NOT NULL CHECK (
    pg_catalog.char_length(subject) BETWEEN 1 AND 200
    AND subject = pg_catalog.btrim(subject)
    AND subject !~ '[[:cntrl:]]'
  ),
  preheader text CHECK (
    preheader IS NULL
    OR (pg_catalog.char_length(preheader) <= 200 AND preheader !~ '[[:cntrl:]]')
  ),
  blocks jsonb NOT NULL CHECK (
    pg_catalog.jsonb_typeof(blocks) = 'array'
    AND pg_catalog.jsonb_array_length(blocks) BETWEEN 1 AND 100
    AND pg_catalog.pg_column_size(blocks) <= 262144
  ),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sequence_step_sequence_fk FOREIGN KEY (org_id, sequence_id)
    REFERENCES ludy_email.sequence (org_id, id) ON DELETE CASCADE,
  CONSTRAINT sequence_step_order_uq UNIQUE (org_id, sequence_id, step_order)
);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.sequence_step', true);

REVOKE ALL ON TABLE ludy_email.sequence_step
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_email.sequence_step TO ludy_tenant;
GRANT UPDATE (
  step_order,
  delay_hours,
  locale,
  subject,
  preheader,
  blocks,
  content_hash,
  updated_at
) ON TABLE ludy_email.sequence_step TO ludy_tenant;

-- Prevent mutating steps while the parent sequence is not in draft (so approved content cannot be tampered with post-R2).
CREATE OR REPLACE FUNCTION ludy_email.sequence_step_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_org_id uuid;
  v_seq_id uuid;
  v_status text;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = CURRENT_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    v_org_id := OLD.org_id;
    v_seq_id := OLD.sequence_id;
  ELSE
    v_org_id := NEW.org_id;
    v_seq_id := NEW.sequence_id;
  END IF;

  SELECT s.status
    INTO v_status
    FROM ludy_email.sequence s
   WHERE s.org_id = v_org_id
     AND s.id = v_seq_id;

  IF v_status IS NOT NULL AND v_status <> 'draft' THEN
    RAISE EXCEPTION 'SEQUENCE_STEP_EDIT_REQUIRES_DRAFT' USING ERRCODE = '42501';
  END IF;

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_step_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_sequence_step_guard ON ludy_email.sequence_step;
CREATE TRIGGER b_sequence_step_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_email.sequence_step
  FOR EACH ROW EXECUTE FUNCTION ludy_email.sequence_step_guard();
ALTER TABLE ludy_email.sequence_step ENABLE ALWAYS TRIGGER b_sequence_step_guard;

-- ---------------------------------------------------------------------------
-- 3. ludy_email.sequence_enrollment: per-contact enrollment and cursor
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.sequence_enrollment (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  sequence_id uuid NOT NULL,
  contact_point_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (
    status IN (
      'active',
      'completed',
      'stopped_unsubscribed',
      'stopped_replied',
      'stopped_suppressed',
      'stopped_manual',
      'paused'
    )
  ),
  current_step smallint NOT NULL DEFAULT 0 CHECK (current_step BETWEEN 0 AND 10),
  next_send_at timestamptz,
  enrolled_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  completed_at timestamptz,
  stopped_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT sequence_enrollment_sequence_fk FOREIGN KEY (org_id, sequence_id)
    REFERENCES ludy_email.sequence (org_id, id) ON DELETE CASCADE,
  CONSTRAINT sequence_enrollment_contact_point_fk FOREIGN KEY (org_id, contact_point_id)
    REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE
);

-- At most one active enrollment per (org, sequence, contact_point).
CREATE UNIQUE INDEX IF NOT EXISTS sequence_enrollment_active_uniq
  ON ludy_email.sequence_enrollment (org_id, sequence_id, contact_point_id)
  WHERE status = 'active';

-- Cross-org worker due-enrollment lookup index (matches sequence_enrollments_due_claim ORDER BY next_send_at, id).
CREATE INDEX IF NOT EXISTS sequence_enrollment_due_idx
  ON ludy_email.sequence_enrollment (next_send_at, id)
  WHERE status = 'active' AND next_send_at IS NOT NULL;

-- Non-partial supporting FK indexes for conformance and fast org/sequence/contact lookups.
CREATE INDEX IF NOT EXISTS sequence_enrollment_sequence_status_idx
  ON ludy_email.sequence_enrollment (org_id, sequence_id, status);
CREATE INDEX IF NOT EXISTS sequence_enrollment_contact_point_idx
  ON ludy_email.sequence_enrollment (org_id, contact_point_id, sequence_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.sequence_enrollment', true);

REVOKE ALL ON TABLE ludy_email.sequence_enrollment
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT SELECT, INSERT, DELETE ON TABLE ludy_email.sequence_enrollment TO ludy_tenant;
GRANT UPDATE (
  status,
  current_step,
  next_send_at,
  completed_at,
  stopped_at,
  updated_at
) ON TABLE ludy_email.sequence_enrollment TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 4. Worker sweep helper for due active enrollments (ludy_worker only)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.sequence_enrollments_due_claim(p_limit integer DEFAULT 50)
RETURNS TABLE (org_id uuid, enrollment_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT e.org_id, e.id
    FROM ludy_email.sequence_enrollment e
    JOIN ludy_email.sequence s
      ON s.org_id = e.org_id AND s.id = e.sequence_id
    JOIN ludy_kernel.tenant t
      ON t.org_id = e.org_id AND t.status = 'active'
   WHERE ludy_kernel.org_app_on(e.org_id, 'email')
     AND s.status = 'active'
     AND e.status = 'active'
     AND e.next_send_at IS NOT NULL
     AND e.next_send_at <= pg_catalog.now()
   ORDER BY e.next_send_at ASC, e.id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200)
$$;

REVOKE ALL ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.sequence_enrollments_due_claim(integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 5. Automatic sequence enrollment & opt-out stop on subscription transitions
-- ---------------------------------------------------------------------------
-- Runs as a deferred constraint trigger on ludy_email.subscription so every write path
-- (public signup_form_submit / signup_form_confirm / RFC 8058 unsubscribe_apply running
-- under ludy_app, plus operator commands & imports) atomically enrolls newly subscribed
-- contacts after suppression lifts complete and immediately stops enrollments on opt-out.
CREATE OR REPLACE FUNCTION ludy_email.sequence_subscription_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_cur_status text;
  v_email_norm text;
BEGIN
  SELECT s.status
    INTO v_cur_status
    FROM ludy_email.subscription s
   WHERE s.org_id = NEW.org_id
     AND s.id = NEW.id;

  IF v_cur_status = 'subscribed'
     AND NEW.status = 'subscribed'
     AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'subscribed') THEN
    IF NOT ludy_kernel.org_app_on(NEW.org_id, 'email') THEN
      RETURN NEW;
    END IF;

    SELECT cp.value_norm
      INTO v_email_norm
      FROM ludy_kernel.contact_point cp
     WHERE cp.org_id = NEW.org_id
       AND cp.id = NEW.contact_point_id
       AND cp.kind = 'email'
       AND cp.erased_at IS NULL
       AND cp.value_norm IS NOT NULL;

    IF v_email_norm IS NULL THEN
      RETURN NEW;
    END IF;

    IF EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = NEW.org_id
         AND ms.to_hash = ludy_kernel.mail_address_hash(v_email_norm)
         AND ms.lifted_at IS NULL
    ) THEN
      RETURN NEW;
    END IF;

    INSERT INTO ludy_email.sequence_enrollment (
      org_id,
      sequence_id,
      contact_point_id,
      status,
      current_step,
      next_send_at,
      enrolled_at,
      completed_at,
      stopped_at,
      updated_at
    )
    SELECT
      NEW.org_id,
      s.id,
      NEW.contact_point_id,
      'active',
      0,
      v_now + pg_catalog.make_interval(hours => st.delay_hours),
      v_now,
      NULL,
      NULL,
      v_now
    FROM ludy_email.sequence s
    JOIN LATERAL (
      SELECT ss.delay_hours
        FROM ludy_email.sequence_step ss
       WHERE ss.org_id = s.org_id
         AND ss.sequence_id = s.id
       ORDER BY ss.step_order ASC
       LIMIT 1
    ) st ON true
    WHERE s.org_id = NEW.org_id
      AND s.topic_id = NEW.topic_id
      AND s.trigger_kind = 'topic_subscribed'
      AND s.status = 'active'
      AND s.approved_content_hash IS NOT NULL
    ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING;
  ELSIF v_cur_status = 'unsubscribed'
        AND NEW.status = 'unsubscribed'
        AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'unsubscribed') THEN
    UPDATE ludy_email.sequence_enrollment e
       SET status = 'stopped_unsubscribed',
           next_send_at = NULL,
           stopped_at = v_now,
           updated_at = v_now
      FROM ludy_email.sequence s
     WHERE e.org_id = NEW.org_id
       AND s.org_id = e.org_id
       AND s.id = e.sequence_id
       AND e.contact_point_id = NEW.contact_point_id
       AND s.topic_id = NEW.topic_id
       AND s.stop_on_unsubscribe = true
       AND e.status IN ('active', 'paused');
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sequence_subscription_sync()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS z_sequence_subscription_sync ON ludy_email.subscription;
CREATE CONSTRAINT TRIGGER z_sequence_subscription_sync
  AFTER INSERT OR UPDATE OF status ON ludy_email.subscription
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_email.sequence_subscription_sync();
