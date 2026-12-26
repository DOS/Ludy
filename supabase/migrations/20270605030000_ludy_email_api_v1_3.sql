-- SPDX-License-Identifier: AGPL-3.0-only
-- External Email API v1.3 (#11819):
--   1. Extend ludy_kernel.mail_message with scheduled_at, tags (0..5 validated ASCII key-value pairs),
--      and scheduled / cancelled lifecycle statuses, guarded by ludy_kernel.mail_message_guard() and
--      indexed for due scheduled dispatch in ludy_kernel.mail_queued_due().
--   2. Update ludy_email.webhook_payload_ok() and ludy_email.webhook_enqueue_internal() so signed
--      outbound delivery webhooks include validated message tags without allowing raw PII.
--   3. Update ludy_email.api_v1_message_get(text, uuid) to expose scheduledAt and tags.
--   4. Add 5 ludy_app-executable SECURITY DEFINER procedures (matching Step 0 pre-registration):
--        - ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text, timestamptz, jsonb)
--        - ludy_email.api_v1_resolve_batch_context(text, text[], uuid[], text[])
--        - ludy_email.api_v1_send_batch(text, text, text, jsonb)
--        - ludy_email.api_v1_message_cancel(text, uuid)
--        - ludy_email.api_v1_suppressions_list(text, text, text, integer, integer)
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_kernel.mail_message: scheduled_at, tags, scheduled/cancelled status
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11819 add scheduled_at and tags columns on ludy_kernel.mail_message for External Email API v1.3
ALTER TABLE ludy_kernel.mail_message
  ADD COLUMN IF NOT EXISTS scheduled_at timestamptz,
  ADD COLUMN IF NOT EXISTS tags jsonb NOT NULL DEFAULT '[]'::jsonb;

-- migration-lint: cross-module #11819 replace ludy_kernel.mail_message status CHECK to include scheduled and cancelled
ALTER TABLE ludy_kernel.mail_message
  DROP CONSTRAINT IF EXISTS mail_message_status_check;

-- migration-lint: cross-module #11819 add ludy_kernel.mail_message status CHECK with scheduled and cancelled
ALTER TABLE ludy_kernel.mail_message
  ADD CONSTRAINT mail_message_status_check
  CHECK (status IN ('queued', 'scheduled', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous', 'cancelled'))
  NOT VALID;

-- migration-lint: cross-module #11819 add scheduled_at and tags shape CHECK constraints on ludy_kernel.mail_message
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.mail_message'::pg_catalog.regclass
       AND conname = 'mail_message_scheduled_ck'
  ) THEN
    -- migration-lint: cross-module #11819 require scheduled_at when mail_message.status = scheduled
    ALTER TABLE ludy_kernel.mail_message
      ADD CONSTRAINT mail_message_scheduled_ck
      CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL)
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_kernel.mail_message'::pg_catalog.regclass
       AND conname = 'mail_message_tags_array_ck'
  ) THEN
    -- migration-lint: cross-module #11819 bound mail_message.tags to a JSON array of at most 5 items
    ALTER TABLE ludy_kernel.mail_message
      ADD CONSTRAINT mail_message_tags_array_ck
      CHECK (pg_catalog.jsonb_typeof(tags) = 'array' AND pg_catalog.jsonb_array_length(tags) <= 5)
      NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Updated ludy_kernel.mail_message_guard(): validate tags, scheduled_at,
--    and scheduled -> sending / suppressed / failed / cancelled transitions.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11819 update ludy_kernel.mail_message_guard for scheduled_at, tags validation, and scheduled/cancelled transitions
CREATE OR REPLACE FUNCTION ludy_kernel.mail_message_guard()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_payload_stripped boolean := false;
  v_tag jsonb;
  v_tag_name text;
  v_tag_value text;
  v_seen_names text[] := ARRAY[]::text[];
  v_key_count integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('queued', 'scheduled', 'sending', 'suppressed')
       OR (NEW.status = 'scheduled' AND NEW.scheduled_at IS NULL)
       OR NEW.sent_at IS NOT NULL
       OR NEW.provider_message_id IS NOT NULL THEN
      RAISE EXCEPTION 'MAIL_MESSAGE_INSERT' USING ERRCODE = '23514';
    END IF;

    IF NEW.tags IS NULL
       OR pg_catalog.jsonb_typeof(NEW.tags) <> 'array'
       OR pg_catalog.jsonb_array_length(NEW.tags) > 5 THEN
      RAISE EXCEPTION 'MAIL_MESSAGE_TAGS' USING ERRCODE = '23514';
    END IF;

    FOR v_tag IN SELECT elem FROM pg_catalog.jsonb_array_elements(NEW.tags) AS elem LOOP
      IF pg_catalog.jsonb_typeof(v_tag) <> 'object' THEN
        RAISE EXCEPTION 'MAIL_MESSAGE_TAGS' USING ERRCODE = '23514';
      END IF;
      SELECT pg_catalog.count(*)::integer INTO v_key_count FROM pg_catalog.jsonb_object_keys(v_tag);
      IF v_key_count <> 2
         OR NOT (v_tag ? 'name')
         OR NOT (v_tag ? 'value')
         OR pg_catalog.jsonb_typeof(v_tag -> 'name') <> 'string'
         OR pg_catalog.jsonb_typeof(v_tag -> 'value') <> 'string' THEN
        RAISE EXCEPTION 'MAIL_MESSAGE_TAGS' USING ERRCODE = '23514';
      END IF;
      v_tag_name := v_tag ->> 'name';
      v_tag_value := v_tag ->> 'value';
      IF v_tag_name !~ '^[A-Za-z0-9_-]{1,64}$'
         OR v_tag_value !~ '^[A-Za-z0-9_.:/-]{1,64}$'
         OR v_tag_name = ANY (v_seen_names) THEN
        RAISE EXCEPTION 'MAIL_MESSAGE_TAGS' USING ERRCODE = '23514';
      END IF;
      v_seen_names := pg_catalog.array_append(v_seen_names, v_tag_name);
    END LOOP;

    RETURN NEW;
  END IF;

  v_payload_stripped := (
    OLD.stream = 'marketing'
    AND OLD.payload IS NOT NULL
    AND NEW.payload IS NOT NULL
    AND pg_catalog.jsonb_typeof(OLD.payload) = 'object'
    AND pg_catalog.jsonb_typeof(OLD.payload->'contactPointId') = 'string'
    AND pg_catalog.jsonb_typeof(OLD.payload->'topicId') = 'string'
    AND (OLD.payload->>'contactPointId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND (OLD.payload->>'topicId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND NEW.payload = pg_catalog.jsonb_build_object(
      'contactPointId', OLD.payload->>'contactPointId',
      'topicId', OLD.payload->>'topicId'
    )
  );

  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.stream IS DISTINCT FROM OLD.stream
     OR NEW.source IS DISTINCT FROM OLD.source OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.template_key IS DISTINCT FROM OLD.template_key OR NEW.template_version IS DISTINCT FROM OLD.template_version
     OR NEW.to_hash IS DISTINCT FROM OLD.to_hash OR NEW.message_id_header IS DISTINCT FROM OLD.message_id_header
     OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.scheduled_at IS DISTINCT FROM OLD.scheduled_at
     OR NEW.tags IS DISTINCT FROM OLD.tags
     OR (NEW.to_address IS DISTINCT FROM OLD.to_address AND NEW.to_address IS NOT NULL)
     OR (NEW.subject IS DISTINCT FROM OLD.subject AND NEW.subject IS NOT NULL)
     OR (NEW.payload IS DISTINCT FROM OLD.payload AND NEW.payload IS NOT NULL AND NOT v_payload_stripped)
     OR (OLD.provider_message_id IS NOT NULL
         AND (NEW.provider_message_id IS DISTINCT FROM OLD.provider_message_id OR NEW.provider IS DISTINCT FROM OLD.provider)) THEN
    RAISE EXCEPTION 'MAIL_MESSAGE_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'MAIL_MESSAGE_ATTEMPTS' USING ERRCODE = '23514';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'queued' AND NEW.status IN ('sending', 'suppressed', 'failed'))
    OR (OLD.status = 'scheduled' AND NEW.status IN ('sending', 'suppressed', 'failed', 'cancelled'))
    OR (OLD.status = 'sending' AND NEW.status IN ('sent', 'failed', 'ambiguous'))
    OR (OLD.status = 'ambiguous' AND NEW.status IN ('sending', 'sent', 'failed'))
    OR (OLD.status = 'sent' AND NEW.status IN ('delivered', 'bounced', 'complained'))
    OR (OLD.status = 'delivered' AND NEW.status IN ('bounced', 'complained'))) THEN
    RAISE EXCEPTION 'MAIL_MESSAGE_STATUS' USING ERRCODE = '23514', DETAIL = OLD.status || ' -> ' || NEW.status;
  END IF;
  RETURN NEW;
END $$;
-- migration-lint: cross-module #11819 keep mail_message_guard trigger function revoked from runtime roles
REVOKE ALL ON FUNCTION ludy_kernel.mail_message_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 3. Updated ludy_kernel.mail_queued_due(): include due scheduled rows
--    (status = 'scheduled' AND scheduled_at <= now()) while respecting
--    api_guard_paused_at for email.api_v1 rows.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11819 update ludy_kernel.mail_queued_due to dispatch due scheduled messages
CREATE OR REPLACE FUNCTION ludy_kernel.mail_queued_due(p_limit int, p_stale_seconds int, p_retry_ambiguous boolean)
RETURNS TABLE (org_id uuid, message_id uuid, stream text, state text, attempts int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.org_id, d.id, d.stream, d.state, d.attempts FROM (
    SELECT m.org_id, m.id, m.stream, 'queued'::text AS state, m.attempts, COALESCE(m.scheduled_at, m.created_at) AS due_at
    FROM ludy_kernel.mail_message m
    WHERE (
      m.status = 'queued'
      OR (m.status = 'scheduled' AND m.scheduled_at IS NOT NULL AND m.scheduled_at <= pg_catalog.now())
    )
      AND (
        m.source IS DISTINCT FROM 'email.api_v1'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.marketing_setting ms
          WHERE ms.org_id = m.org_id
            AND ms.api_guard_paused_at IS NOT NULL
        )
      )
    UNION ALL
    SELECT m.org_id, m.id, m.stream, 'stale', m.attempts, m.created_at AS due_at
    FROM ludy_kernel.mail_message m
    JOIN ludy_kernel.external_call e ON e.org_id = m.org_id AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text
    WHERE m.status = 'sending' AND e.state = 'started'
      AND e.started_at < pg_catalog.now() - pg_catalog.make_interval(secs => GREATEST(COALESCE(p_stale_seconds, 600), 60))
    UNION ALL
    SELECT m.org_id, m.id, m.stream, 'ambiguous', m.attempts, m.created_at AS due_at
    FROM ludy_kernel.mail_message m
    WHERE COALESCE(p_retry_ambiguous, false) AND m.status = 'ambiguous' AND m.stream <> 'marketing' AND m.attempts < 3
      AND m.updated_at < pg_catalog.now() - interval '5 minutes'
      AND EXISTS (SELECT 1 FROM ludy_kernel.external_call e WHERE e.org_id = m.org_id AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text)
      AND (
        m.source IS DISTINCT FROM 'email.api_v1'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.marketing_setting ms
          WHERE ms.org_id = m.org_id
            AND ms.api_guard_paused_at IS NOT NULL
        )
      )
  ) d
  JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
  ORDER BY (d.state = 'queued' AND d.stream = 'marketing'), d.due_at
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$$;

-- migration-lint: cross-module #11819 restated mail_queued_due EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM PUBLIC;
-- migration-lint: cross-module #11819 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11819 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11819 restated mail_queued_due EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 3b. Updated ludy_kernel.mail_retention_purge(int): include 'cancelled' in
--     30-day payload purge so cancelled bodies/variables are never kept forever.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11819 update ludy_kernel.mail_retention_purge to purge cancelled payloads after 30 days
CREATE OR REPLACE FUNCTION ludy_kernel.mail_retention_purge(p_batch int DEFAULT 10000)
RETURNS TABLE (store text, deleted int, more boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_batch int := LEAST(GREATEST(COALESCE(p_batch, 10000), 1), 10000);
  v_now timestamptz := pg_catalog.now();
  v_stripped int := 0;
  v_nulled int := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'RETENTION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  store := 'kernel.mail_message.address';
  UPDATE ludy_kernel.mail_message m SET to_address = NULL, subject = NULL
  WHERE (m.org_id, m.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.mail_message e
    WHERE (e.to_address IS NOT NULL OR e.subject IS NOT NULL) AND e.created_at < v_now - interval '13 months'
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.mail_message e
    WHERE (e.to_address IS NOT NULL OR e.subject IS NOT NULL) AND e.created_at < v_now - interval '13 months'
  );
  RETURN NEXT;

  -- Strip extra PII merge keys at 30 days on marketing messages while keeping { contactPointId, topicId } up to 400 days
  -- so E6 one-click / mailto unsubscribe links keep resolving across the 12-month key rotation window (#543, #544).
  store := 'kernel.mail_message.payload';
  UPDATE ludy_kernel.mail_message m
     SET payload = pg_catalog.jsonb_build_object(
       'contactPointId', m.payload->>'contactPointId',
       'topicId', m.payload->>'topicId'
     )
  WHERE (m.org_id, m.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.mail_message e
    WHERE e.payload IS NOT NULL
      AND e.stream = 'marketing'
      AND e.updated_at < v_now - interval '30 days'
      AND e.updated_at >= v_now - interval '400 days'
      AND e.status IN ('sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous', 'cancelled')
      AND pg_catalog.jsonb_typeof(e.payload) = 'object'
      AND pg_catalog.jsonb_typeof(e.payload->'contactPointId') = 'string'
      AND pg_catalog.jsonb_typeof(e.payload->'topicId') = 'string'
      AND (e.payload->>'contactPointId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (e.payload->>'topicId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND (e.payload - 'contactPointId' - 'topicId') <> '{}'::jsonb
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS v_stripped = ROW_COUNT;

  UPDATE ludy_kernel.mail_message m SET payload = NULL
  WHERE (m.org_id, m.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.mail_message e
    WHERE e.payload IS NOT NULL
      AND e.updated_at < v_now - interval '30 days'
      AND e.status IN ('sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous', 'cancelled')
      AND (
        e.stream <> 'marketing'
        OR e.updated_at < v_now - interval '400 days'
        OR COALESCE(
          pg_catalog.jsonb_typeof(e.payload) = 'object'
          AND pg_catalog.jsonb_typeof(e.payload->'contactPointId') = 'string'
          AND pg_catalog.jsonb_typeof(e.payload->'topicId') = 'string'
          AND (e.payload->>'contactPointId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (e.payload->>'topicId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
          false
        ) IS NOT TRUE
      )
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS v_nulled = ROW_COUNT;
  deleted := v_stripped + v_nulled;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.mail_message e
    WHERE e.payload IS NOT NULL
      AND e.updated_at < v_now - interval '30 days'
      AND e.status IN ('sent', 'delivered', 'bounced', 'complained', 'suppressed', 'failed', 'ambiguous', 'cancelled')
      AND (
        e.stream <> 'marketing'
        OR e.updated_at < v_now - interval '400 days'
        OR COALESCE(
          pg_catalog.jsonb_typeof(e.payload) = 'object'
          AND pg_catalog.jsonb_typeof(e.payload->'contactPointId') = 'string'
          AND pg_catalog.jsonb_typeof(e.payload->'topicId') = 'string'
          AND (e.payload->>'contactPointId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (e.payload->>'topicId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          AND (e.payload - 'contactPointId' - 'topicId') = '{}'::jsonb,
          false
        ) IS NOT TRUE
      )
  );
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #11819 restated mail_retention_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_retention_purge(int) FROM PUBLIC;
-- migration-lint: cross-module #11819 restated mail_retention_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11819 restated mail_retention_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_retention_purge(int) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11819 restated mail_retention_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_retention_purge(int) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 3c. Revoking an API key atomically cancels still-scheduled API emails created
--     by that key (refunding their target UTC day quota), and worker dispatch
--     re-checks whether the key was revoked without rotation.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11819 cancel scheduled email.api_v1 rows and refund quota on explicit api_key_revoke
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_revoke(p_key_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_row ludy_kernel.api_key%ROWTYPE;
  v_has_live_successor boolean := false;
BEGIN
  IF v_org IS NULL OR p_key_id IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_kernel.api_key
  SET revoked_at = COALESCE(revoked_at, v_now),
      updated_at = v_now
  WHERE org_id = v_org AND id = p_key_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'API_KEY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- Check whether p_key_id still has a non-revoked successor anywhere forward in its rotation chain.
  WITH RECURSIVE fwd(id, revoked_at) AS (
    SELECT k.id, k.revoked_at
    FROM ludy_kernel.api_key k
    WHERE k.org_id = v_org
      AND k.rotated_from_id = p_key_id
    UNION
    SELECT k.id, k.revoked_at
    FROM ludy_kernel.api_key k
    JOIN fwd f ON k.org_id = v_org AND k.rotated_from_id = f.id
  )
  SELECT EXISTS (SELECT 1 FROM fwd WHERE revoked_at IS NULL)
    INTO v_has_live_successor;

  -- Cancel all still-scheduled External Email API messages minted by this revoked key
  -- (and its rotation predecessors when this revocation terminates the chain) and refund
  -- target UTC day quota in deterministic ascending day order to prevent deadlocks.
  -- Routine key rotation (api_key_rotate) does not call api_key_revoke, so active rotated chains keep scheduled mail.
  WITH RECURSIVE pred(id, rotated_from_id) AS (
    SELECT k.id, k.rotated_from_id
    FROM ludy_kernel.api_key k
    WHERE k.org_id = v_org
      AND k.id = p_key_id
    UNION
    SELECT k.id, k.rotated_from_id
    FROM ludy_kernel.api_key k
    JOIN pred p ON k.org_id = v_org AND k.id = p.rotated_from_id
    WHERE NOT v_has_live_successor
  ),
  cancelled_days AS (
    UPDATE ludy_kernel.mail_message m
    SET status = 'cancelled',
        updated_at = v_now
    WHERE m.org_id = v_org
      AND m.source = 'email.api_v1'
      AND m.source_id IN (SELECT id FROM pred)
      AND m.status = 'scheduled'
    RETURNING (m.scheduled_at AT TIME ZONE 'UTC')::date AS day
  ),
  per_day AS (
    SELECT cd.day, pg_catalog.count(*)::integer AS cnt
    FROM cancelled_days cd
    WHERE cd.day IS NOT NULL
    GROUP BY cd.day
  ),
  locked_usage AS (
    SELECT u.org_id, u.day, pd.cnt
    FROM ludy_email.api_daily_usage u
    JOIN per_day pd ON pd.day = u.day
    WHERE u.org_id = v_org
    ORDER BY u.day ASC
    FOR UPDATE OF u
  )
  UPDATE ludy_email.api_daily_usage u
  SET sent_count = GREATEST(0, u.sent_count - lu.cnt),
      updated_at = v_now
  FROM locked_usage lu
  WHERE u.org_id = lu.org_id
    AND u.day = lu.day;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'keyPrefix', v_row.key_prefix,
    'scopes', pg_catalog.to_jsonb(v_row.scopes),
    'createdBy', v_row.created_by,
    'expiresAt', v_row.expires_at,
    'revokedAt', v_row.revoked_at,
    'lastUsedAt', v_row.last_used_at,
    'requestCount', v_row.request_count,
    'rotatedFromId', v_row.rotated_from_id,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

-- migration-lint: cross-module #11819 restated api_key_revoke EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoke(uuid) FROM PUBLIC;
-- migration-lint: cross-module #11819 restated api_key_revoke EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11819 restated api_key_revoke EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoke(uuid) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11819 restated api_key_revoke EXECUTE matrix: grant to ludy_app
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_revoke(uuid) TO ludy_app;

-- migration-lint: cross-module #11819 worker-only helper to detect keys revoked without an active rotated successor before dispatch
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_revoked_without_rotation(p_org uuid, p_key_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH RECURSIVE chain(id, revoked_at) AS (
    SELECT ak.id, ak.revoked_at
    FROM ludy_kernel.api_key ak
    WHERE ak.org_id = p_org
      AND ak.id = p_key_id
      AND ak.revoked_at IS NOT NULL
    UNION
    SELECT succ.id, succ.revoked_at
    FROM ludy_kernel.api_key succ
    JOIN chain c ON succ.org_id = p_org AND succ.rotated_from_id = c.id
  )
  SELECT EXISTS (SELECT 1 FROM chain)
     AND NOT EXISTS (SELECT 1 FROM chain WHERE revoked_at IS NULL);
$$;

-- migration-lint: cross-module #11819 api_key_revoked_without_rotation EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoked_without_rotation(uuid, uuid) FROM PUBLIC;
-- migration-lint: cross-module #11819 api_key_revoked_without_rotation EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11819 api_key_revoked_without_rotation EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoked_without_rotation(uuid, uuid) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11819 api_key_revoked_without_rotation EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_revoked_without_rotation(uuid, uuid) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 4. Shared strict ASCII tag validator helper in ludy_email
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_tags_valid(p_tags jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tag jsonb;
  v_name text;
  v_value text;
  v_seen text[] := ARRAY[]::text[];
  v_key_count integer;
BEGIN
  IF p_tags IS NULL
     OR pg_catalog.jsonb_typeof(p_tags) <> 'array'
     OR pg_catalog.jsonb_array_length(p_tags) > 5 THEN
    RETURN false;
  END IF;

  FOR v_tag IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_tags) AS elem LOOP
    IF pg_catalog.jsonb_typeof(v_tag) <> 'object' THEN
      RETURN false;
    END IF;
    SELECT pg_catalog.count(*)::integer INTO v_key_count FROM pg_catalog.jsonb_object_keys(v_tag);
    IF v_key_count <> 2
       OR NOT (v_tag ? 'name')
       OR NOT (v_tag ? 'value')
       OR pg_catalog.jsonb_typeof(v_tag -> 'name') <> 'string'
       OR pg_catalog.jsonb_typeof(v_tag -> 'value') <> 'string' THEN
      RETURN false;
    END IF;
    v_name := v_tag ->> 'name';
    v_value := v_tag ->> 'value';
    IF v_name !~ '^[A-Za-z0-9_-]{1,64}$'
       OR v_value !~ '^[A-Za-z0-9_.:/-]{1,64}$'
       OR v_name = ANY (v_seen) THEN
      RETURN false;
    END IF;
    v_seen := pg_catalog.array_append(v_seen, v_name);
  END LOOP;

  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_tags_valid(jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.api_v1_tags_valid(jsonb) FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Updated ludy_email.webhook_payload_ok() and webhook_enqueue_internal():
--    allow and forward validated custom ASCII tags on mail delivery events.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_payload_ok(
  p_payload jsonb,
  p_id uuid,
  p_org uuid,
  p_event_type text,
  p_message_id uuid,
  p_contact_point_id uuid,
  p_status text
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_instant constant text := '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$';
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_key text;
BEGIN
  IF p_status = 'queued' AND p_payload IS NULL THEN
    RETURN false;
  END IF;
  IF p_status IS DISTINCT FROM 'queued' AND p_payload IS NULL THEN
    RETURN true;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN false;
  END IF;

  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_payload) LOOP
    IF v_key NOT IN (
      'eventId',
      'eventType',
      'occurredAt',
      'orgId',
      'status',
      'messageId',
      'bounceType',
      'tags',
      'contactId',
      'topicId'
    ) THEN
      RETURN false;
    END IF;
  END LOOP;

  IF NOT (p_payload ?& ARRAY['eventId', 'eventType', 'occurredAt', 'orgId', 'status']) THEN
    RETURN false;
  END IF;

  IF pg_catalog.jsonb_typeof(p_payload -> 'eventId') <> 'string'
     OR p_payload ->> 'eventId' <> p_id::text
     OR pg_catalog.jsonb_typeof(p_payload -> 'orgId') <> 'string'
     OR p_payload ->> 'orgId' <> p_org::text
     OR pg_catalog.jsonb_typeof(p_payload -> 'eventType') <> 'string'
     OR p_payload ->> 'eventType' <> p_event_type
     OR pg_catalog.jsonb_typeof(p_payload -> 'occurredAt') <> 'string'
     OR p_payload ->> 'occurredAt' !~ c_instant
     OR pg_catalog.jsonb_typeof(p_payload -> 'status') <> 'string' THEN
    RETURN false;
  END IF;

  IF p_event_type = 'ping' THEN
    IF p_message_id IS NOT NULL
       OR p_contact_point_id IS NOT NULL
       OR p_payload ->> 'status' <> 'ok'
       OR (p_payload ?| ARRAY['messageId', 'bounceType', 'tags', 'contactId', 'topicId']) THEN
      RETURN false;
    END IF;
    RETURN true;
  END IF;

  IF p_event_type IN ('email.delivered', 'email.bounced', 'email.complained') THEN
    IF p_message_id IS NULL OR p_contact_point_id IS NOT NULL THEN
      RETURN false;
    END IF;
    IF NOT (p_payload ? 'messageId')
       OR pg_catalog.jsonb_typeof(p_payload -> 'messageId') <> 'string'
       OR p_payload ->> 'messageId' <> p_message_id::text
       OR (p_payload ?| ARRAY['contactId', 'topicId']) THEN
      RETURN false;
    END IF;
    IF (p_payload ? 'tags') THEN
      IF NOT ludy_email.api_v1_tags_valid(p_payload -> 'tags') THEN
        RETURN false;
      END IF;
    END IF;
    IF p_event_type = 'email.delivered' THEN
      IF p_payload ->> 'status' <> 'delivered' OR (p_payload ? 'bounceType') THEN
        RETURN false;
      END IF;
    ELSIF p_event_type = 'email.bounced' THEN
      IF p_payload ->> 'status' <> 'bounced' THEN
        RETURN false;
      END IF;
      IF (p_payload ? 'bounceType')
         AND (pg_catalog.jsonb_typeof(p_payload -> 'bounceType') <> 'string'
              OR (p_payload ->> 'bounceType') NOT IN ('hard', 'soft')) THEN
        RETURN false;
      END IF;
    ELSIF p_event_type = 'email.complained' THEN
      IF p_payload ->> 'status' <> 'complained' OR (p_payload ? 'bounceType') THEN
        RETURN false;
      END IF;
    END IF;
    RETURN true;
  END IF;

  IF p_event_type = 'email.unsubscribed' THEN
    IF p_message_id IS NOT NULL OR p_contact_point_id IS NULL THEN
      RETURN false;
    END IF;
    IF p_payload ->> 'status' <> 'unsubscribed'
       OR NOT (p_payload ? 'contactId')
       OR pg_catalog.jsonb_typeof(p_payload -> 'contactId') <> 'string'
       OR p_payload ->> 'contactId' <> p_contact_point_id::text
       OR (p_payload ?| ARRAY['messageId', 'bounceType', 'tags']) THEN
      RETURN false;
    END IF;
    IF (p_payload ? 'topicId')
       AND (pg_catalog.jsonb_typeof(p_payload -> 'topicId') <> 'string'
            OR (p_payload ->> 'topicId') !~ c_uuid) THEN
      RETURN false;
    END IF;
    RETURN true;
  END IF;

  RETURN false;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_enqueue_internal(
  p_org uuid,
  p_event_type text,
  p_message_id uuid DEFAULT NULL,
  p_bounce_type text DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL,
  p_contact_point_id uuid DEFAULT NULL,
  p_topic_id uuid DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', COALESCE(p_occurred_at, pg_catalog.clock_timestamp()));
  v_occurred text := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_mail_source text;
  v_mail_tags jsonb;
  v_payload_tags jsonb := NULL;
  v_status text;
  v_bounce text := CASE WHEN p_event_type = 'email.bounced' AND p_bounce_type IN ('hard', 'soft') THEN p_bounce_type ELSE NULL END;
  v_hook record;
  v_id uuid;
  v_payload jsonb;
  v_count integer := 0;
BEGIN
  IF p_org IS NULL OR p_event_type IS NULL THEN
    RETURN 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = p_org AND t.status = 'active'
  ) OR NOT ludy_kernel.org_app_on(p_org, 'email') THEN
    RETURN 0;
  END IF;

  IF p_event_type IN ('email.delivered', 'email.bounced', 'email.complained') THEN
    IF p_message_id IS NULL OR p_contact_point_id IS NOT NULL THEN
      RETURN 0;
    END IF;
    SELECT m.source, m.tags
    INTO v_mail_source, v_mail_tags
    FROM ludy_kernel.mail_message m
    WHERE m.org_id = p_org AND m.id = p_message_id;

    -- Strict event isolation: emit only for External Email API v1 sends (never HR/eSign/Finance/auth/meetings/projects/campaigns/DOI).
    IF NOT FOUND OR v_mail_source IS DISTINCT FROM 'email.api_v1' THEN
      RETURN 0;
    END IF;

    IF v_mail_tags IS NOT NULL
       AND pg_catalog.jsonb_typeof(v_mail_tags) = 'array'
       AND pg_catalog.jsonb_array_length(v_mail_tags) > 0
       AND ludy_email.api_v1_tags_valid(v_mail_tags) THEN
      v_payload_tags := v_mail_tags;
    END IF;

    v_status := CASE p_event_type
      WHEN 'email.delivered' THEN 'delivered'
      WHEN 'email.bounced' THEN 'bounced'
      WHEN 'email.complained' THEN 'complained'
    END;
  ELSIF p_event_type = 'email.unsubscribed' THEN
    IF p_message_id IS NOT NULL OR p_contact_point_id IS NULL THEN
      RETURN 0;
    END IF;
    IF NOT ludy_email.contact_is_api_managed(p_org, p_contact_point_id) THEN
      RETURN 0;
    END IF;
    v_status := 'unsubscribed';
  ELSE
    RETURN 0;
  END IF;

  FOR v_hook IN
    SELECT w.id
    FROM ludy_email.webhook_endpoint w
    WHERE w.org_id = p_org
      AND w.enabled = true
      AND p_event_type = ANY(w.events)
    ORDER BY w.created_at ASC, w.id ASC
  LOOP
    v_id := ludy_kernel.uuid_v7();
    IF p_event_type = 'email.unsubscribed' THEN
      v_payload := pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'eventId', v_id::text,
          'eventType', p_event_type,
          'occurredAt', v_occurred,
          'orgId', p_org::text,
          'status', v_status,
          'contactId', p_contact_point_id::text,
          'topicId', CASE WHEN p_topic_id IS NOT NULL THEN p_topic_id::text ELSE NULL END
        )
      );
    ELSE
      v_payload := pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'eventId', v_id::text,
          'eventType', p_event_type,
          'occurredAt', v_occurred,
          'orgId', p_org::text,
          'status', v_status,
          'messageId', p_message_id::text,
          'bounceType', v_bounce,
          'tags', v_payload_tags
        )
      );
    END IF;

    INSERT INTO ludy_email.webhook_delivery (
      org_id, id, endpoint_id, message_id, contact_point_id, event_type, status, payload_json, created_at
    )
    VALUES (
      p_org,
      v_id,
      v_hook.id,
      CASE WHEN p_event_type = 'email.unsubscribed' THEN NULL ELSE p_message_id END,
      CASE WHEN p_event_type = 'email.unsubscribed' THEN p_contact_point_id ELSE NULL END,
      p_event_type,
      'queued',
      v_payload,
      pg_catalog.clock_timestamp()
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION ludy_email.webhook_enqueue_internal(uuid, text, uuid, text, timestamptz, uuid, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.webhook_enqueue_internal(uuid, text, uuid, text, timestamptz, uuid, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 6. Updated ludy_email.api_v1_message_get(text, uuid): expose scheduledAt & tags
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_message_get(
  p_key_sha256 text,
  p_message_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_msg record;
  v_events jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_message_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'message_not_found');
  END IF;

  SELECT
    m.id,
    m.status,
    m.attempts,
    m.error_code,
    m.created_at,
    m.scheduled_at,
    m.sent_at,
    m.updated_at,
    m.tags
  INTO v_msg
  FROM ludy_kernel.mail_message m
  WHERE m.org_id = v_ak.org_id
    AND m.id = p_message_id
    AND m.source = 'email.api_v1';

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'message_not_found');
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'kind', e.kind,
        'occurredAt', pg_catalog.to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY e.occurred_at ASC, e.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_events
  FROM ludy_kernel.mail_event e
  WHERE e.org_id = v_ak.org_id
    AND e.message_id = v_msg.id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'message', pg_catalog.jsonb_build_object(
      'id', v_msg.id,
      'status', v_msg.status,
      'attempts', v_msg.attempts,
      'errorCode', v_msg.error_code,
      'createdAt', pg_catalog.to_char(v_msg.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'scheduledAt', CASE WHEN v_msg.scheduled_at IS NOT NULL
        THEN pg_catalog.to_char(v_msg.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'sentAt', CASE WHEN v_msg.sent_at IS NOT NULL
        THEN pg_catalog.to_char(v_msg.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'updatedAt', pg_catalog.to_char(v_msg.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'tags', COALESCE(v_msg.tags, '[]'::jsonb),
      'events', v_events
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_message_get(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_message_get(text, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_message_get(text, uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. New 10-arg overload: ludy_email.api_v1_send(..., p_scheduled_at, p_tags)
--    No DEFAULTs on the 2 new params so existing 8-arg callers stay unambiguous.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_send(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_sha256 text,
  p_to_address text,
  p_subject text,
  p_message_id_domain text,
  p_payload jsonb,
  p_template_key text,
  p_scheduled_at timestamptz,
  p_tags jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_today date := (v_now AT TIME ZONE 'UTC')::date;
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_setting record;
  v_idem_key text := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_idem_actor text;
  v_existing record;
  v_to_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_to_address, '')));
  v_to_hash text;
  v_subject text := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_subject, ''), '[[:cntrl:]]+', ' ', 'g')), 998);
  v_domain text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_message_id_domain, '')));
  v_tags jsonb := COALESCE(p_tags, '[]'::jsonb);
  v_suppressed boolean := false;
  v_daily_cap integer := 1000;
  v_quota_day date := (COALESCE(p_scheduled_at, v_now) AT TIME ZONE 'UTC')::date;
  v_sent_today integer := 0;
  v_msg_id uuid := ludy_kernel.uuid_v7();
  v_status text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now)
  FOR SHARE OF ak;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:send' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF pg_catalog.length(v_idem_key) < 1 OR pg_catalog.length(v_idem_key) > 128 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'httpStatus', 400, 'message', 'Idempotency-Key header is required (1 to 128 characters)');
  END IF;

  IF p_request_sha256 IS NULL OR p_request_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
  END IF;

  IF pg_catalog.length(v_to_email) < 3 OR pg_catalog.length(v_to_email) > 320 OR v_to_email NOT LIKE '_%@_%' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid recipient email address');
  END IF;

  IF pg_catalog.length(v_subject) < 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Subject is required');
  END IF;

  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid email payload');
  END IF;

  IF p_template_key IS DISTINCT FROM 'email.api_v1' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid template key');
  END IF;

  IF NOT ludy_email.api_v1_tags_valid(v_tags) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_TAGS', 'httpStatus', 422, 'message', 'tags must be at most 5 unique safe ASCII key-value pairs (max 64 chars each)');
  END IF;

  IF v_domain = '' OR v_domain !~ '^[a-z0-9.-]{1,120}$' THEN
    v_domain := 'ludy.local';
  END IF;

  v_idem_actor := 'api_key:' || v_ak.key_id::text;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
  );

  SELECT ik.request_sha256, ik.response
  INTO v_existing
  FROM ludy_kernel.idempotency_key ik
  WHERE ik.org_id = v_ak.org_id
    AND ik.actor_key = v_idem_actor
    AND ik.key = v_idem_key;

  IF FOUND THEN
    IF v_existing.request_sha256 IS DISTINCT FROM p_request_sha256 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'replayed', true,
      'response', v_existing.response
    );
  END IF;

  -- Enforce the scheduling window only on fresh (non-replayed) requests so retries after sendAt replay cleanly.
  IF p_scheduled_at IS NOT NULL THEN
    IF p_scheduled_at <= v_now THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_SEND_AT', 'httpStatus', 422, 'message', 'sendAt must be a future ISO-8601 timestamp');
    END IF;
    IF p_scheduled_at > v_now + interval '30 days' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_SEND_AT', 'httpStatus', 422, 'message', 'sendAt cannot be more than 30 days in the future');
    END IF;
  END IF;

  SELECT ms.api_daily_send_cap, ms.api_guard_paused_at, ms.api_guard_pause_reason
  INTO v_setting
  FROM ludy_email.marketing_setting ms
  WHERE ms.org_id = v_ak.org_id;

  IF FOUND AND v_setting.api_guard_paused_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'api_sending_paused_health_guard',
      'reason', v_setting.api_guard_pause_reason,
      'pausedAt', pg_catalog.to_char(v_setting.api_guard_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  END IF;

  v_daily_cap := COALESCE(v_setting.api_daily_send_cap, 1000);

  v_to_hash := ludy_kernel.mail_address_hash(v_to_email);
  IF v_to_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid recipient email address');
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.to_hash = v_to_hash
      AND ms.scope = 'all'
      AND ms.lifted_at IS NULL
  )
  INTO v_suppressed;

  IF NOT v_suppressed THEN
    INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count, updated_at)
    VALUES (v_ak.org_id, v_quota_day, 0, v_now)
    ON CONFLICT (org_id, day) DO NOTHING;

    UPDATE ludy_email.api_daily_usage u
    SET sent_count = u.sent_count + 1,
        updated_at = v_now
    WHERE u.org_id = v_ak.org_id
      AND u.day = v_quota_day
      AND u.sent_count < v_daily_cap
    RETURNING u.sent_count INTO v_sent_today;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'daily_cap_exceeded',
        'dailyCap', v_daily_cap
      );
    END IF;
  END IF;

  v_status := CASE
    WHEN v_suppressed THEN 'suppressed'
    WHEN p_scheduled_at IS NOT NULL THEN 'scheduled'
    ELSE 'queued'
  END;

  INSERT INTO ludy_kernel.mail_message (
    org_id,
    id,
    stream,
    source,
    source_id,
    template_key,
    template_version,
    to_address,
    to_hash,
    subject,
    payload,
    message_id_header,
    status,
    scheduled_at,
    tags,
    created_by,
    created_at,
    updated_at
  )
  VALUES (
    v_ak.org_id,
    v_msg_id,
    'transactional',
    'email.api_v1',
    v_ak.key_id,
    'email.api_v1',
    1,
    v_to_email,
    v_to_hash,
    v_subject,
    p_payload,
    '<' || v_msg_id::text || '@' || v_domain || '>',
    v_status,
    CASE WHEN v_suppressed THEN NULL ELSE p_scheduled_at END,
    v_tags,
    NULL,
    v_now,
    v_now
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.send',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_msg_id,
    p_request_sha256,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'status', v_status,
      'suppressed', v_suppressed,
      'scheduled', (v_status = 'scheduled'),
      'tagCount', pg_catalog.jsonb_array_length(v_tags)
    )
  );

  v_response := pg_catalog.jsonb_strip_nulls(
    pg_catalog.jsonb_build_object(
      'messageId', v_msg_id,
      'status', v_status,
      'suppressed', v_suppressed,
      'queuedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'scheduledAt', CASE WHEN v_status = 'scheduled' AND p_scheduled_at IS NOT NULL
        THEN pg_catalog.to_char(p_scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'tags', CASE WHEN pg_catalog.jsonb_array_length(v_tags) > 0 THEN v_tags ELSE NULL END
    )
  );

  INSERT INTO ludy_kernel.idempotency_key (
    org_id,
    actor_key,
    key,
    command,
    request_sha256,
    response,
    created_at
  )
  VALUES (
    v_ak.org_id,
    v_idem_actor,
    v_idem_key,
    'email.api_v1.send',
    p_request_sha256,
    v_response,
    v_now
  )
  ON CONFLICT (org_id, actor_key, key) DO NOTHING;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'replayed', false,
    'response', v_response
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text, timestamptz, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text, timestamptz, jsonb) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text, timestamptz, jsonb) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 8. Batch send context resolver: ludy_email.api_v1_resolve_batch_context
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_resolve_batch_context(
  p_key_sha256 text,
  p_template_slugs text[],
  p_template_ids uuid[],
  p_from_domains text[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_setting record;
  v_default_domain record;
  v_default_domain_json jsonb := NULL;
  v_verified_domains jsonb := '[]'::jsonb;
  v_templates jsonb := '[]'::jsonb;
  v_daily_cap integer := 1000;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.name AS org_name,
    t.slug AS org_slug,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:send' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT ms.api_daily_send_cap, ms.api_guard_paused_at, ms.api_guard_pause_reason
  INTO v_setting
  FROM ludy_email.marketing_setting ms
  WHERE ms.org_id = v_ak.org_id;
  v_daily_cap := COALESCE(v_setting.api_daily_send_cap, 1000);

  SELECT sd.id, sd.domain, sd.dkim_selector
  INTO v_default_domain
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id
    AND sd.status = 'verified'
  ORDER BY sd.is_default DESC, sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
  LIMIT 1;

  IF FOUND THEN
    v_default_domain_json := pg_catalog.jsonb_build_object(
      'id', v_default_domain.id,
      'domain', v_default_domain.domain,
      'dkimSelector', v_default_domain.dkim_selector
    );
  END IF;

  IF p_from_domains IS NOT NULL AND pg_catalog.array_length(p_from_domains, 1) > 0 THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', sd.id,
          'domain', sd.domain,
          'dkimSelector', sd.dkim_selector
        )
        ORDER BY sd.domain ASC
      ),
      '[]'::jsonb
    )
    INTO v_verified_domains
    FROM ludy_email.sender_domain sd
    WHERE sd.org_id = v_ak.org_id
      AND sd.status = 'verified'
      AND sd.domain = ANY (p_from_domains);
  END IF;

  IF (p_template_slugs IS NOT NULL AND pg_catalog.array_length(p_template_slugs, 1) > 0)
     OR (p_template_ids IS NOT NULL AND pg_catalog.array_length(p_template_ids, 1) > 0) THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', tpl.id,
          'apiSlug', tpl.api_slug,
          'slot', tpl.slot,
          'locale', tpl.locale,
          'publishedVersion', tpl.published_version,
          'version', tv.version,
          'subject', tv.subject,
          'preheader', tv.preheader,
          'blocks', tv.blocks
        )
        ORDER BY tpl.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_templates
    FROM ludy_email.template tpl
    LEFT JOIN ludy_email.template_version tv
      ON tv.org_id = tpl.org_id
     AND tv.template_id = tpl.id
     AND tv.version = tpl.published_version
    WHERE tpl.org_id = v_ak.org_id
      AND tpl.kind = 'transactional'
      AND tpl.api_slug IS NOT NULL
      AND tpl.archived_at IS NULL
      AND (
        (p_template_ids IS NOT NULL AND tpl.id = ANY (p_template_ids))
        OR (p_template_slugs IS NOT NULL AND tpl.api_slug = ANY (p_template_slugs))
      );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_ak.org_id,
    'orgName', v_ak.org_name,
    'orgSlug', v_ak.org_slug,
    'keyId', v_ak.key_id,
    'apiDailySendCap', v_daily_cap,
    'defaultSenderDomain', v_default_domain_json,
    'verifiedDomains', v_verified_domains,
    'templates', v_templates
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_batch_context(text, text[], uuid[], text[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_batch_context(text, text[], uuid[], text[]) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_resolve_batch_context(text, text[], uuid[], text[]) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 9. Batch transactional send: ludy_email.api_v1_send_batch
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_send_batch(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_sha256 text,
  p_items jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_today date := (v_now AT TIME ZONE 'UTC')::date;
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_setting record;
  v_idem_key text := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_idem_actor text;
  v_existing record;
  v_item_count integer;
  v_daily_cap integer := 1000;
  v_target_days date[] := ARRAY[v_today];
  v_day date;
  v_usage_row record;
  v_day_counts jsonb := '{}'::jsonb;
  v_day_initial jsonb := '{}'::jsonb;
  v_quota_day date;
  v_day_key text;
  v_day_used integer := 0;
  v_item jsonb;
  v_pos integer := 0;
  v_idx integer;
  v_to_email text;
  v_to_hash text;
  v_subject text;
  v_domain text;
  v_payload jsonb;
  v_template_key text;
  v_scheduled_raw text;
  v_scheduled_at timestamptz;
  v_tags jsonb;
  v_suppressed boolean;
  v_msg_id uuid;
  v_item_status text;
  v_results jsonb := '[]'::jsonb;
  v_accepted integer := 0;
  v_scheduled_count integer := 0;
  v_suppressed_count integer := 0;
  v_failed integer := 0;
  v_cap_failed integer := 0;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now)
  FOR SHARE OF ak;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:send' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF pg_catalog.length(v_idem_key) < 1 OR pg_catalog.length(v_idem_key) > 128 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'httpStatus', 400, 'message', 'Idempotency-Key header is required (1 to 128 characters)');
  END IF;

  IF p_request_sha256 IS NULL OR p_request_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
  END IF;

  IF p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'items must be a JSON array of 1 to 100 transactional email objects');
  END IF;

  v_item_count := pg_catalog.jsonb_array_length(p_items);
  IF v_item_count < 1 OR v_item_count > 100 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'BATCH_SIZE_INVALID', 'httpStatus', 422, 'message', 'Batch send accepts between 1 and 100 email items per request');
  END IF;

  v_idem_actor := 'api_key:' || v_ak.key_id::text;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
  );

  SELECT ik.request_sha256, ik.response
  INTO v_existing
  FROM ludy_kernel.idempotency_key ik
  WHERE ik.org_id = v_ak.org_id
    AND ik.actor_key = v_idem_actor
    AND ik.key = v_idem_key;

  IF FOUND THEN
    IF v_existing.request_sha256 IS DISTINCT FROM p_request_sha256 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'replayed', true,
      'response', v_existing.response
    );
  END IF;

  SELECT ms.api_daily_send_cap, ms.api_guard_paused_at, ms.api_guard_pause_reason
  INTO v_setting
  FROM ludy_email.marketing_setting ms
  WHERE ms.org_id = v_ak.org_id;

  IF FOUND AND v_setting.api_guard_paused_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'api_sending_paused_health_guard',
      'reason', v_setting.api_guard_pause_reason,
      'pausedAt', pg_catalog.to_char(v_setting.api_guard_paused_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    );
  END IF;

  v_daily_cap := COALESCE(v_setting.api_daily_send_cap, 1000);

  -- Collect all distinct target UTC days (scheduled_at UTC day or today) and lock them in ascending day order.
  FOR v_item IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_items) AS elem LOOP
    IF pg_catalog.jsonb_typeof(v_item) = 'object' AND COALESCE((v_item ->> 'valid')::boolean, false) = true THEN
      v_scheduled_raw := NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'scheduledAt', '')), '');
      IF v_scheduled_raw IS NOT NULL THEN
        BEGIN
          v_scheduled_at := v_scheduled_raw::timestamptz;
          IF v_scheduled_at > v_now AND v_scheduled_at <= v_now + interval '30 days' THEN
            v_target_days := pg_catalog.array_append(v_target_days, (v_scheduled_at AT TIME ZONE 'UTC')::date);
          END IF;
        EXCEPTION WHEN OTHERS THEN
          NULL;
        END;
      END IF;
    END IF;
  END LOOP;

  SELECT pg_catalog.array_agg(DISTINCT d ORDER BY d ASC)
  INTO v_target_days
  FROM pg_catalog.unnest(v_target_days) AS d;

  FOREACH v_day IN ARRAY v_target_days LOOP
    INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count, updated_at)
    VALUES (v_ak.org_id, v_day, 0, v_now)
    ON CONFLICT (org_id, day) DO NOTHING;
  END LOOP;

  FOR v_usage_row IN
    SELECT u.day, u.sent_count
    FROM ludy_email.api_daily_usage u
    WHERE u.org_id = v_ak.org_id
      AND u.day = ANY (v_target_days)
    ORDER BY u.day ASC
    FOR UPDATE
  LOOP
    v_day_counts := pg_catalog.jsonb_set(
      v_day_counts,
      ARRAY[v_usage_row.day::text],
      pg_catalog.to_jsonb(COALESCE(v_usage_row.sent_count, 0)),
      true
    );
  END LOOP;
  v_day_initial := v_day_counts;

  FOR v_item IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_items) AS elem LOOP
    v_idx := CASE
      WHEN pg_catalog.jsonb_typeof(v_item) = 'object'
       AND pg_catalog.jsonb_typeof(v_item -> 'index') = 'number'
      THEN (v_item ->> 'index')::integer
      ELSE v_pos
    END;
    v_pos := v_pos + 1;

    IF pg_catalog.jsonb_typeof(v_item) <> 'object'
       OR COALESCE((v_item ->> 'valid')::boolean, false) = false THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object(
            'code', COALESCE(NULLIF(v_item ->> 'errorCode', ''), 'VALIDATION'),
            'message', COALESCE(NULLIF(v_item ->> 'errorMessage', ''), 'Invalid email item')
          )
        )
      );
      CONTINUE;
    END IF;

    v_to_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'toAddress', '')));
    v_subject := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_item ->> 'subject', ''), '[[:cntrl:]]+', ' ', 'g')), 998);
    v_domain := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'messageIdDomain', '')));
    v_payload := v_item -> 'payload';
    v_template_key := v_item ->> 'templateKey';
    v_scheduled_raw := NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'scheduledAt', '')), '');
    v_tags := COALESCE(v_item -> 'tags', '[]'::jsonb);

    IF pg_catalog.length(v_to_email) < 3 OR pg_catalog.length(v_to_email) > 320 OR v_to_email NOT LIKE '_%@_%' THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object('code', 'VALIDATION', 'message', 'Invalid recipient email address')
        )
      );
      CONTINUE;
    END IF;

    IF pg_catalog.length(v_subject) < 1 THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object('code', 'VALIDATION', 'message', 'Subject is required')
        )
      );
      CONTINUE;
    END IF;

    IF v_payload IS NULL OR pg_catalog.jsonb_typeof(v_payload) <> 'object' OR v_template_key IS DISTINCT FROM 'email.api_v1' THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object('code', 'VALIDATION', 'message', 'Invalid email payload')
        )
      );
      CONTINUE;
    END IF;

    v_scheduled_at := NULL;
    IF v_scheduled_raw IS NOT NULL THEN
      BEGIN
        v_scheduled_at := v_scheduled_raw::timestamptz;
      EXCEPTION WHEN OTHERS THEN
        v_failed := v_failed + 1;
        v_results := v_results || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'index', v_idx,
            'id', NULL,
            'status', 'error',
            'error', pg_catalog.jsonb_build_object('code', 'INVALID_SEND_AT', 'message', 'sendAt must be a valid ISO-8601 timestamp')
          )
        );
        CONTINUE;
      END;
      IF v_scheduled_at <= v_now THEN
        v_failed := v_failed + 1;
        v_results := v_results || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'index', v_idx,
            'id', NULL,
            'status', 'error',
            'error', pg_catalog.jsonb_build_object('code', 'INVALID_SEND_AT', 'message', 'sendAt must be a future ISO-8601 timestamp')
          )
        );
        CONTINUE;
      END IF;
      IF v_scheduled_at > v_now + interval '30 days' THEN
        v_failed := v_failed + 1;
        v_results := v_results || pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'index', v_idx,
            'id', NULL,
            'status', 'error',
            'error', pg_catalog.jsonb_build_object('code', 'INVALID_SEND_AT', 'message', 'sendAt cannot be more than 30 days in the future')
          )
        );
        CONTINUE;
      END IF;
    END IF;

    IF NOT ludy_email.api_v1_tags_valid(v_tags) THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object('code', 'INVALID_TAGS', 'message', 'tags must be at most 5 unique safe ASCII key-value pairs (max 64 chars each)')
        )
      );
      CONTINUE;
    END IF;

    IF v_domain = '' OR v_domain !~ '^[a-z0-9.-]{1,120}$' THEN
      v_domain := 'ludy.local';
    END IF;

    v_to_hash := ludy_kernel.mail_address_hash(v_to_email);
    IF v_to_hash IS NULL THEN
      v_failed := v_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object('code', 'VALIDATION', 'message', 'Invalid recipient email address')
        )
      );
      CONTINUE;
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_suppression ms
      WHERE ms.org_id = v_ak.org_id
        AND ms.to_hash = v_to_hash
        AND ms.scope = 'all'
        AND ms.lifted_at IS NULL
    )
    INTO v_suppressed;

    IF v_suppressed THEN
      v_msg_id := ludy_kernel.uuid_v7();
      INSERT INTO ludy_kernel.mail_message (
        org_id, id, stream, source, source_id, template_key, template_version,
        to_address, to_hash, subject, payload, message_id_header,
        status, scheduled_at, tags, created_by, created_at, updated_at
      )
      VALUES (
        v_ak.org_id, v_msg_id, 'transactional', 'email.api_v1', v_ak.key_id, 'email.api_v1', 1,
        v_to_email, v_to_hash, v_subject, v_payload, '<' || v_msg_id::text || '@' || v_domain || '>',
        'suppressed', NULL, v_tags, NULL, v_now, v_now
      );
      v_suppressed_count := v_suppressed_count + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', v_msg_id,
          'status', 'suppressed',
          'error', NULL
        )
      );
      CONTINUE;
    END IF;

    v_quota_day := (COALESCE(v_scheduled_at, v_now) AT TIME ZONE 'UTC')::date;
    v_day_key := v_quota_day::text;
    v_day_used := COALESCE((v_day_counts ->> v_day_key)::integer, 0);

    IF v_day_used >= v_daily_cap THEN
      v_failed := v_failed + 1;
      v_cap_failed := v_cap_failed + 1;
      v_results := v_results || pg_catalog.jsonb_build_array(
        pg_catalog.jsonb_build_object(
          'index', v_idx,
          'id', NULL,
          'status', 'error',
          'error', pg_catalog.jsonb_build_object(
            'code', 'DAILY_CAP_EXCEEDED',
            'message', 'Organization daily transactional API send cap reached'
          )
        )
      );
      CONTINUE;
    END IF;

    v_day_counts := pg_catalog.jsonb_set(
      v_day_counts,
      ARRAY[v_day_key],
      pg_catalog.to_jsonb(v_day_used + 1),
      true
    );
    v_msg_id := ludy_kernel.uuid_v7();
    v_item_status := CASE WHEN v_scheduled_at IS NOT NULL THEN 'scheduled' ELSE 'queued' END;

    INSERT INTO ludy_kernel.mail_message (
      org_id, id, stream, source, source_id, template_key, template_version,
      to_address, to_hash, subject, payload, message_id_header,
      status, scheduled_at, tags, created_by, created_at, updated_at
    )
    VALUES (
      v_ak.org_id, v_msg_id, 'transactional', 'email.api_v1', v_ak.key_id, 'email.api_v1', 1,
      v_to_email, v_to_hash, v_subject, v_payload, '<' || v_msg_id::text || '@' || v_domain || '>',
      v_item_status, v_scheduled_at, v_tags, NULL, v_now, v_now
    );

    v_accepted := v_accepted + 1;
    IF v_item_status = 'scheduled' THEN
      v_scheduled_count := v_scheduled_count + 1;
    END IF;

    v_results := v_results || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'index', v_idx,
        'id', v_msg_id,
        'status', v_item_status,
        'error', NULL
      )
    );
  END LOOP;

  IF v_accepted = 0 AND v_suppressed_count = 0 AND v_cap_failed > 0 AND v_cap_failed = v_failed THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'daily_cap_exceeded',
      'dailyCap', v_daily_cap
    );
  END IF;

  FOREACH v_day IN ARRAY v_target_days LOOP
    v_day_key := v_day::text;
    v_day_used := COALESCE((v_day_counts ->> v_day_key)::integer, 0);
    IF v_day_used > COALESCE((v_day_initial ->> v_day_key)::integer, 0) THEN
      UPDATE ludy_email.api_daily_usage u
      SET sent_count = v_day_used,
          updated_at = v_now
      WHERE u.org_id = v_ak.org_id
        AND u.day = v_day;
    END IF;
  END LOOP;

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.send_batch',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_ak.key_id,
    p_request_sha256,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'total', v_item_count,
      'accepted', v_accepted,
      'scheduled', v_scheduled_count,
      'suppressed', v_suppressed_count,
      'failed', v_failed
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'results', v_results,
    'total', v_item_count,
    'accepted', v_accepted,
    'scheduled', v_scheduled_count,
    'suppressed', v_suppressed_count,
    'failed', v_failed,
    'queuedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );

  INSERT INTO ludy_kernel.idempotency_key (
    org_id,
    actor_key,
    key,
    command,
    request_sha256,
    response,
    created_at
  )
  VALUES (
    v_ak.org_id,
    v_idem_actor,
    v_idem_key,
    'email.api_v1.send_batch',
    p_request_sha256,
    v_response,
    v_now
  )
  ON CONFLICT (org_id, actor_key, key) DO NOTHING;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'replayed', false,
    'response', v_response
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_send_batch(text, text, text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_send_batch(text, text, text, jsonb) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_send_batch(text, text, text, jsonb) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 10. Atomic scheduled message cancel: ludy_email.api_v1_message_cancel
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_message_cancel(
  p_key_sha256 text,
  p_message_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_msg record;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now)
  FOR SHARE OF ak;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('email:send' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_message_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'message_not_found');
  END IF;

  SELECT m.id, m.status, m.scheduled_at
  INTO v_msg
  FROM ludy_kernel.mail_message m
  WHERE m.org_id = v_ak.org_id
    AND m.id = p_message_id
    AND m.source = 'email.api_v1'
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'message_not_found');
  END IF;

  IF v_msg.status IS DISTINCT FROM 'scheduled' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'conflict',
      'currentStatus', v_msg.status
    );
  END IF;

  UPDATE ludy_kernel.mail_message m
  SET status = 'cancelled',
      updated_at = v_now
  WHERE m.org_id = v_ak.org_id
    AND m.id = v_msg.id;

  IF v_msg.scheduled_at IS NOT NULL THEN
    UPDATE ludy_email.api_daily_usage u
    SET sent_count = GREATEST(0, u.sent_count - 1),
        updated_at = v_now
    WHERE u.org_id = v_ak.org_id
      AND u.day = (v_msg.scheduled_at AT TIME ZONE 'UTC')::date;
  END IF;

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.message_cancel',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_msg.id,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_msg.id::text, 'UTF8')), 'hex'),
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'previousStatus', 'scheduled',
      'status', 'cancelled'
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'message', pg_catalog.jsonb_build_object(
      'id', v_msg.id,
      'status', 'cancelled',
      'scheduledAt', CASE WHEN v_msg.scheduled_at IS NOT NULL
        THEN pg_catalog.to_char(v_msg.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'cancelledAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_message_cancel(text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_message_cancel(text, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_message_cancel(text, uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 11. Org-scoped suppression list read: ludy_email.api_v1_suppressions_list
--     Returns masked hash prefixes only (never raw PII or full to_hash).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_suppressions_list(
  p_key_sha256 text,
  p_scope text,
  p_reason text,
  p_limit integer,
  p_offset integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_scope text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_scope, ''))), '');
  v_reason text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_reason, ''))), '');
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_offset integer := LEAST(GREATEST(COALESCE(p_offset, 0), 0), 5000);
  v_total integer := 0;
  v_suppressions jsonb := '[]'::jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_scope IS NOT NULL AND v_scope NOT IN ('all', 'marketing') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'scope must be "all" or "marketing"');
  END IF;

  IF v_reason IS NOT NULL AND v_reason NOT IN ('hard_bounce', 'complaint', 'unsubscribe_all', 'manual', 'provider', 'erasure') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid suppression reason filter');
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_total
  FROM ludy_kernel.mail_suppression ms
  WHERE ms.org_id = v_ak.org_id
    AND ms.lifted_at IS NULL
    AND (v_scope IS NULL OR ms.scope = v_scope)
    AND (v_reason IS NULL OR ms.reason = v_reason);

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', q.id,
        'recipientHashPrefix',
          pg_catalog.left(
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to('ludy.email.suppression.v1|' || v_ak.org_id::text || '|' || q.to_hash, 'UTF8')
              ),
              'hex'
            ),
            12
          ) || '...',
        'scope', q.scope,
        'reason', q.reason,
        'createdAt', pg_catalog.to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY q.created_at DESC, q.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_suppressions
  FROM (
    SELECT ms.id, ms.to_hash, ms.scope, ms.reason, ms.created_at
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.lifted_at IS NULL
      AND (v_scope IS NULL OR ms.scope = v_scope)
      AND (v_reason IS NULL OR ms.reason = v_reason)
    ORDER BY ms.created_at DESC, ms.id DESC
    LIMIT v_limit
    OFFSET v_offset
  ) q;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'suppressions', v_suppressions,
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_suppressions_list(text, text, text, integer, integer) TO ludy_app;
