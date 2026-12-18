-- SPDX-License-Identifier: AGPL-3.0-only
-- Event-driven Dy pre-staged action bundles on published deal-linked meetings and inbound deal emails (#9313):
-- 1. ludy_crm.dy_action_bundle: tenant-isolated staging table holding bounded Dy proposals
--    (deal note/next step, follow-up reply draft, proposed task) strictly in 'pending' state until human approval.
-- 2. Partial indexes for pending deal bundles, deduplication per (org_id, idempotency_key), TTL expiry sweep,
--    and decided_at telemetry readiness (#9315).
-- 3. Strict write confinement: apply_tenant_rls (agent_write_guard), RESTRICTIVE member_vy_sealed_closed,
--    dy_action_bundle_read (conversation RLS on deal_inbound threads),
--    INSERT restricted to system worker or sealed mcp_engage_write (via mcp_write_row_ok), UPDATE restricted to
--    human editors or system/owner PDPL redaction via b_dy_action_bundle_guard, DELETE revoked.
-- 4. Worker-only definer ludy_crm.dy_bundle_expired_orgs for expired pending bundle cleanup.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_crm.dy_action_bundle (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  deal_id uuid NOT NULL,
  party_id uuid NOT NULL,
  conversation_id uuid,
  source_kind text NOT NULL CHECK (source_kind IN ('meeting_published', 'deal_inbound')),
  source_id uuid NOT NULL,
  source_occurred_at timestamptz NOT NULL,
  source_version text CHECK (source_version IS NULL OR pg_catalog.length(source_version) BETWEEN 1 AND 128),
  context_message_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  idempotency_key text CHECK (idempotency_key IS NULL OR pg_catalog.length(idempotency_key) BETWEEN 1 AND 256),
  origin text NOT NULL CHECK (origin IN ('builtin', 'mcp')),
  coworker text NOT NULL DEFAULT 'sales' CHECK (coworker IN ('sales')),
  tainted boolean NOT NULL DEFAULT false,
  ai_grant_id uuid,
  agent_run_ref text CHECK (agent_run_ref IS NULL OR pg_catalog.length(agent_run_ref) BETWEEN 1 AND 200),
  wake_event_id text CHECK (wake_event_id IS NULL OR pg_catalog.length(wake_event_id) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'partially_applied', 'dismissed', 'expired')),
  applied_items text[] NOT NULL DEFAULT '{}'::text[],
  edited_before_approve boolean NOT NULL DEFAULT false,
  items jsonb NOT NULL CHECK ((pg_catalog.jsonb_typeof(items) = 'object' OR pg_catalog.jsonb_typeof(items) = 'array') AND pg_catalog.pg_column_size(items) <= 16384),
  decided_by uuid,
  decided_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT dy_action_bundle_deal_fk FOREIGN KEY (org_id, deal_id) REFERENCES ludy_crm.deal (org_id, id) ON DELETE CASCADE,
  CONSTRAINT dy_action_bundle_party_fk FOREIGN KEY (org_id, party_id) REFERENCES ludy_kernel.party (org_id, id),
  CONSTRAINT dy_action_bundle_conversation_fk FOREIGN KEY (org_id, conversation_id) REFERENCES ludy_kernel.conversation (org_id, id) ON DELETE SET NULL (conversation_id),
  CONSTRAINT dy_action_bundle_decider_fk FOREIGN KEY (org_id, decided_by) REFERENCES ludy_kernel.tenant_member (org_id, user_id) ON DELETE SET NULL (decided_by),
  CONSTRAINT dy_action_bundle_applied_items_ck CHECK (applied_items <@ ARRAY['deal_note', 'reply_draft', 'proposed_task']::text[]),
  CONSTRAINT dy_action_bundle_context_msgs_ck CHECK (
    pg_catalog.cardinality(context_message_ids) <= 20
    AND (source_kind = 'deal_inbound' OR pg_catalog.cardinality(context_message_ids) = 0)
  ),
  CONSTRAINT dy_action_bundle_origin_ck CHECK (origin <> 'mcp' OR (tainted IS TRUE AND coworker = 'sales')),
  CONSTRAINT dy_action_bundle_state_ck CHECK (
    (status IN ('applied', 'partially_applied') = (pg_catalog.cardinality(applied_items) > 0))
    AND (status <> 'pending' OR (decided_by IS NULL AND decided_at IS NULL AND edited_before_approve IS FALSE))
    AND (status <> 'expired' OR (decided_by IS NULL AND decided_at IS NULL AND edited_before_approve IS FALSE))
    AND (decided_by IS NULL OR status IN ('applied', 'partially_applied', 'dismissed'))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS dy_action_bundle_idempotency_uidx
  ON ludy_crm.dy_action_bundle (org_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS dy_action_bundle_deal_idx
  ON ludy_crm.dy_action_bundle (org_id, deal_id, created_at DESC);

CREATE INDEX IF NOT EXISTS dy_action_bundle_party_idx
  ON ludy_crm.dy_action_bundle (org_id, party_id);

CREATE INDEX IF NOT EXISTS dy_action_bundle_decider_idx
  ON ludy_crm.dy_action_bundle (org_id, decided_by)
  WHERE decided_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS dy_action_bundle_pending_idx
  ON ludy_crm.dy_action_bundle (org_id, deal_id, created_at DESC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS dy_action_bundle_conv_idx
  ON ludy_crm.dy_action_bundle (org_id, conversation_id, created_at DESC)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS dy_action_bundle_decided_idx
  ON ludy_crm.dy_action_bundle (org_id, decided_at)
  WHERE decided_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS dy_action_bundle_expires_idx
  ON ludy_crm.dy_action_bundle (org_id, expires_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS dy_action_bundle_source_idx
  ON ludy_crm.dy_action_bundle (org_id, source_kind, source_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_crm.dy_action_bundle');

REVOKE DELETE ON ludy_crm.dy_action_bundle FROM ludy_tenant;
REVOKE UPDATE ON ludy_crm.dy_action_bundle FROM ludy_tenant;
GRANT UPDATE (status, applied_items, edited_before_approve, items, conversation_id, decided_by, decided_at, updated_at)
  ON ludy_crm.dy_action_bundle TO ludy_tenant;

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_crm.dy_action_bundle;
CREATE POLICY member_vy_sealed_closed ON ludy_crm.dy_action_bundle AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

-- migration-lint: cross-module #9313 enforce ludy_kernel.conversation RLS directly on deal_inbound dy_action_bundle rows
DROP POLICY IF EXISTS dy_action_bundle_read ON ludy_crm.dy_action_bundle;
-- migration-lint: cross-module #9313 enforce ludy_kernel.conversation RLS directly on deal_inbound dy_action_bundle rows
CREATE POLICY dy_action_bundle_read ON ludy_crm.dy_action_bundle AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    source_kind <> 'deal_inbound'
    OR (
      conversation_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.conversation c
        WHERE c.org_id = dy_action_bundle.org_id
          AND c.id = dy_action_bundle.conversation_id
      )
    )
    OR (
      conversation_id IS NULL
      AND status <> 'pending'
      AND items = '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}'::jsonb
    )
  );

DROP POLICY IF EXISTS dy_action_bundle_insert ON ludy_crm.dy_action_bundle;
CREATE POLICY dy_action_bundle_insert ON ludy_crm.dy_action_bundle AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent'));

DROP POLICY IF EXISTS dy_action_bundle_update ON ludy_crm.dy_action_bundle;
CREATE POLICY dy_action_bundle_update ON ludy_crm.dy_action_bundle AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = dy_action_bundle.org_id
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
        WHERE m.org_id = dy_action_bundle.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS dy_action_bundle_delete ON ludy_crm.dy_action_bundle;
CREATE POLICY dy_action_bundle_delete ON ludy_crm.dy_action_bundle AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (false);

CREATE OR REPLACE FUNCTION ludy_crm.dy_action_bundle_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_actor text;
  v_same ludy_crm.dy_action_bundle;
  v_clearer oid;
  v_stack text;
  v_lines text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Allow Postgres FK ON DELETE SET NULL cascades from conversation / user cleanup even when no runtime context is set.
    v_same := NEW;
    IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL THEN
      v_same.conversation_id := OLD.conversation_id;
    END IF;
    IF OLD.decided_by IS NOT NULL AND NEW.decided_by IS NULL THEN
      v_same.decided_by := OLD.decided_by;
    END IF;
    IF pg_catalog.pg_trigger_depth() > 1 AND v_same IS NOT DISTINCT FROM OLD THEN
      IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL THEN
        IF NEW.source_kind = 'deal_inbound' THEN
          NEW.items := pg_catalog.jsonb_build_object(
            'dealNote', pg_catalog.jsonb_build_object('summary', '[đã xóa]', 'nextStep', NULL, 'dueOn', NULL),
            'replyDraft', NULL,
            'proposedTask', NULL
          );
          IF NEW.status = 'pending' THEN
            NEW.status := 'dismissed';
            NEW.decided_at := pg_catalog.now();
          END IF;
          NEW.updated_at := pg_catalog.now();
        ELSIF pg_catalog.jsonb_typeof(NEW.items -> 'replyDraft') = 'object' THEN
          NEW.items := pg_catalog.jsonb_set(NEW.items, ARRAY['replyDraft', 'conversationId'], 'null'::jsonb, false);
          NEW.updated_at := pg_catalog.now();
        END IF;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF v_ctx IS NULL THEN
    RETURN NEW;
  END IF;
  v_actor := v_ctx ->> 'actor';
  IF TG_OP = 'INSERT' THEN
    IF NEW.org_id IS DISTINCT FROM (v_ctx ->> 'org')::uuid THEN
      RETURN NEW;
    END IF;
    IF v_actor NOT IN ('system', 'agent') THEN
      RETURN NEW;
    END IF;
    IF pg_catalog.jsonb_typeof(NEW.items) <> 'object' THEN
      RAISE EXCEPTION 'DY_BUNDLE_INVALID_ITEMS' USING ERRCODE = '22023';
    END IF;
    IF NEW.expires_at <= NEW.created_at
       OR NEW.expires_at > NEW.created_at + interval '30 days' THEN
      RAISE EXCEPTION 'DY_BUNDLE_INVALID_EXPIRY' USING ERRCODE = '22023';
    END IF;
    IF NEW.source_kind = 'deal_inbound' AND NEW.conversation_id IS NULL THEN
      RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.coworker IS DISTINCT FROM 'sales' OR NEW.status IS DISTINCT FROM 'pending'
       OR NEW.applied_items IS DISTINCT FROM '{}'::text[] OR NEW.edited_before_approve IS NOT FALSE
       OR NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL THEN
      RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF v_actor = 'agent' THEN
      IF NEW.origin IS DISTINCT FROM 'mcp' OR NEW.tainted IS NOT TRUE THEN
        RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      NEW.ai_grant_id := (v_ctx ->> 'agent')::uuid;
      IF NEW.ai_grant_id IS NULL THEN
        RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.origin IS DISTINCT FROM 'builtin' OR NEW.tainted IS NOT TRUE THEN
      RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    NEW.ai_grant_id := NULL;
    RETURN NEW;
  END IF;

  IF NEW IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.deal_id, NEW.party_id, NEW.source_kind, NEW.source_id,
      NEW.source_occurred_at, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key,
      NEW.origin, NEW.coworker, NEW.tainted, NEW.ai_grant_id, NEW.agent_run_ref, NEW.wake_event_id,
      NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.org_id, OLD.id, OLD.deal_id, OLD.party_id, OLD.source_kind, OLD.source_id,
      OLD.source_occurred_at, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key,
      OLD.origin, OLD.coworker, OLD.tainted, OLD.ai_grant_id, OLD.agent_run_ref, OLD.wake_event_id,
      OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'DY_BUNDLE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF v_actor = 'system'
     AND OLD.status = 'pending' AND NEW.status = 'expired'
     AND NEW.items IS NOT DISTINCT FROM OLD.items
     AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
     AND NEW.decided_by IS NULL AND NEW.decided_at IS NULL
     AND NEW.edited_before_approve IS FALSE AND NEW.applied_items = '{}'::text[] THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user'
     AND OLD.status = 'pending'
     AND NEW.items IS NOT DISTINCT FROM OLD.items
     AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
     AND NEW.decided_by = (v_ctx ->> 'user')::uuid
     AND NEW.decided_at IS NOT NULL
     AND (
       (NEW.status = 'dismissed' AND NEW.applied_items = '{}'::text[] AND NEW.edited_before_approve IS FALSE)
       OR (NEW.status IN ('applied', 'partially_applied')
           AND pg_catalog.cardinality(NEW.applied_items) BETWEEN 1 AND 3
           AND NEW.applied_items <@ ARRAY['deal_note', 'reply_draft', 'proposed_task']::text[])
     ) THEN
    RETURN NEW;
  END IF;

  -- PDPL erasure (Pass 1 full sentinel + optional conversation unlink/dismissal; Pass 2 in-place string redaction),
  -- inbound message removal/purge scrub, and ludy_meetings.meeting_copies_clear(uuid) (including member-recorder redact/delete):
  IF NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.applied_items IS NOT DISTINCT FROM OLD.applied_items
     AND NEW.edited_before_approve IS NOT DISTINCT FROM OLD.edited_before_approve THEN
    IF NEW.items = '{"dealNote":{"summary":"[đã xóa]","nextStep":null,"dueOn":null},"replyDraft":null,"proposedTask":null}'::jsonb
       AND (NEW.conversation_id IS NULL OR NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id)
       AND (
         (OLD.status = 'pending' AND NEW.status = 'dismissed' AND NEW.decided_at IS NOT NULL)
         OR (OLD.status <> 'pending' AND NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at)
       ) THEN
      IF v_actor = 'system' OR (v_actor = 'user' AND (v_ctx ->> 'role') IN ('owner', 'admin')) THEN
        RETURN NEW;
      END IF;
      IF v_actor = 'user'
         AND OLD.source_kind = 'meeting_published'
         AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id THEN
        v_clearer := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_meetings.meeting_copies_clear(uuid)'::pg_catalog.regprocedure);
        GET DIAGNOSTICS v_stack = PG_CONTEXT;
        v_lines := pg_catalog.string_to_array(coalesce(v_stack, ''), E'\n');
        IF (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER) IS NOT DISTINCT FROM v_clearer
           AND coalesce(v_lines[1], '') ~ '^PL/pgSQL function ludy_crm\.dy_action_bundle_guard\(\) line [0-9]+ at GET DIAGNOSTICS$'
           AND coalesce(v_lines[2], '') ~ '^SQL statement "UPDATE ludy_crm\.dy_action_bundle b SET .*"$'
           AND coalesce(v_lines[3], '') ~ '^PL/pgSQL function ludy_meetings\.meeting_copies_clear\(uuid\) line [0-9]+ at SQL statement$' THEN
          RETURN NEW;
        END IF;
      END IF;
    END IF;
    IF (v_actor = 'system' OR (v_actor = 'user' AND (v_ctx ->> 'role') IN ('owner', 'admin')))
       AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND pg_catalog.jsonb_typeof(NEW.items) = 'object'
       AND pg_catalog.strpos(NEW.items::text, '[đã xóa]') > 0 THEN
      RETURN NEW;
    END IF;
  END IF;

  RAISE EXCEPTION 'DY_BUNDLE_FORBIDDEN' USING ERRCODE = '42501';
END $$;

REVOKE ALL ON FUNCTION ludy_crm.dy_action_bundle_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.dy_action_bundle_guard() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS b_dy_action_bundle_guard ON ludy_crm.dy_action_bundle;
CREATE TRIGGER b_dy_action_bundle_guard BEFORE INSERT OR UPDATE ON ludy_crm.dy_action_bundle
  FOR EACH ROW EXECUTE FUNCTION ludy_crm.dy_action_bundle_guard();

-- Worker-only definer listing active CRM orgs with expired pending Dy bundles (keyset paginated).
CREATE OR REPLACE FUNCTION ludy_crm.dy_bundle_expired_orgs(p_after uuid DEFAULT NULL, p_limit integer DEFAULT 500)
RETURNS TABLE (org_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'CRM_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT DISTINCT b.org_id
  FROM ludy_crm.dy_action_bundle b
  JOIN ludy_kernel.tenant t ON t.org_id = b.org_id AND t.status = 'active'
  WHERE b.status = 'pending'
    AND b.expires_at <= pg_catalog.now()
    AND (p_after IS NULL OR b.org_id > p_after)
    AND ludy_kernel.org_app_on(b.org_id, 'crm')
  ORDER BY b.org_id ASC
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 500), 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_crm.dy_bundle_expired_orgs(uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.dy_bundle_expired_orgs(uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.dy_bundle_expired_orgs(uuid, integer) TO ludy_worker;
