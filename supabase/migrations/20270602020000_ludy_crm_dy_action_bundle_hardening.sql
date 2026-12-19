-- SPDX-License-Identifier: AGPL-3.0-only
-- Hardening for ludy_crm.dy_action_bundle (#9691):
-- 1. Permit Pass 1 PDPL erasure (system or org owner/admin) to scrub residual source handles
--    (source_id -> nil UUID, source_version -> NULL, context_message_ids -> '{}', idempotency_key -> NULL,
--    including MCP-staged bundles) strictly alongside full sentinel items wipe and conversation_id unlink,
--    keeping all four provenance columns immutable on every other update path.
-- 2. Add composite org-wide index (org_id, status, created_at DESC, id DESC) on ludy_crm.dy_action_bundle
--    (non-hot table) to back crm.dy_bundle.list queries without full-org sorts.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

GRANT UPDATE (source_id, source_version, context_message_ids, idempotency_key) ON ludy_crm.dy_action_bundle TO ludy_tenant;

CREATE INDEX IF NOT EXISTS dy_action_bundle_org_status_created_idx
  ON ludy_crm.dy_action_bundle (org_id, status, created_at DESC, id DESC);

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

  IF (NEW.org_id, NEW.id, NEW.deal_id, NEW.party_id, NEW.source_kind,
      NEW.source_occurred_at,
      NEW.origin, NEW.coworker, NEW.tainted, NEW.ai_grant_id, NEW.agent_run_ref, NEW.wake_event_id,
      NEW.expires_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.org_id, OLD.id, OLD.deal_id, OLD.party_id, OLD.source_kind,
      OLD.source_occurred_at,
      OLD.origin, OLD.coworker, OLD.tainted, OLD.ai_grant_id, OLD.agent_run_ref, OLD.wake_event_id,
      OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'DY_BUNDLE_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF v_actor = 'system'
     AND OLD.status = 'pending' AND NEW.status = 'expired'
     AND (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
         IS NOT DISTINCT FROM
         (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key)
     AND NEW.items IS NOT DISTINCT FROM OLD.items
     AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
     AND NEW.decided_by IS NULL AND NEW.decided_at IS NULL
     AND NEW.edited_before_approve IS FALSE AND NEW.applied_items = '{}'::text[] THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user'
     AND OLD.status = 'pending'
     AND (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
         IS NOT DISTINCT FROM
         (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key)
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

  -- PDPL erasure (Pass 1 full sentinel + conversation unlink + optional source-handle scrub; Pass 2 in-place string redaction),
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
      IF (v_actor = 'system' OR (v_actor = 'user' AND (v_ctx ->> 'role') IN ('owner', 'admin')))
         AND (
           (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
             IS NOT DISTINCT FROM
             (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key)
           OR (
             NEW.source_id = '00000000-0000-0000-0000-000000000000'::uuid
             AND NEW.source_version IS NULL
             AND NEW.context_message_ids = '{}'::uuid[]
             AND NEW.idempotency_key IS NULL
             AND NEW.conversation_id IS NULL
           )
         ) THEN
        RETURN NEW;
      END IF;
      IF v_actor = 'user'
         AND OLD.source_kind = 'meeting_published'
         AND (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
             IS NOT DISTINCT FROM
             (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key)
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
       AND (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
           IS NOT DISTINCT FROM
           (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key)
       AND NEW.conversation_id IS NOT DISTINCT FROM OLD.conversation_id
       AND NEW.status IS NOT DISTINCT FROM OLD.status
       AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at
       AND pg_catalog.jsonb_typeof(NEW.items) = 'object'
       AND pg_catalog.strpos(NEW.items::text, '[đã xóa]') > 0 THEN
      RETURN NEW;
    END IF;
  END IF;

  IF (NEW.source_id, NEW.source_version, NEW.context_message_ids, NEW.idempotency_key)
     IS DISTINCT FROM
     (OLD.source_id, OLD.source_version, OLD.context_message_ids, OLD.idempotency_key) THEN
    RAISE EXCEPTION 'DY_BUNDLE_IMMUTABLE' USING ERRCODE = '42501';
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
