-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel conversations (#13812): outbound image, PDF, and short video attachments in Inbox reply composer.
-- Adds ludy_kernel.conversation_outbound_staging (leaving ludy_kernel.conversation_attachment immutable once stored/failed),
-- atomic attach helper ludy_kernel.conversation_outbound_attachment_attach, worker expiry sweep, PDPL erasure extension,
-- web_chat outbound attachment polling/download definers, and org_purge cleanup.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Staged outbound attachments (per org, conversation, uploader; system-only writes)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_kernel.conversation_outbound_staging (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  conversation_id uuid NOT NULL,
  channel_connection_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('comment_thread', 'direct', 'email')),
  uploaded_by uuid NOT NULL,
  media_kind text NOT NULL CHECK (media_kind IN ('image', 'video', 'file')),
  file_name text CHECK (file_name IS NULL OR pg_catalog.length(file_name) BETWEEN 1 AND 255),
  storage_key text NOT NULL CHECK (storage_key ~ '^conversation/[0-9a-f-]{36}/[0-9a-f]{64}$'),
  generation text NOT NULL CHECK ((pg_catalog.length(generation) <= 1030 AND generation ~ '^(?:s3|gcs):[!-~]+$') OR generation ~ '^content:[0-9a-f]{64}$'),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  content_type text NOT NULL CHECK (
    content_type IN (
      'image/jpeg', 'image/png', 'image/webp', 'image/gif',
      'video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp',
      'application/pdf'
    )
  ),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 20971520),
  width integer CHECK (width IS NULL OR width BETWEEN 1 AND 100000),
  height integer CHECK (height IS NULL OR height BETWEEN 1 AND 100000),
  claimed_message_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT conversation_outbound_staging_conversation_fk FOREIGN KEY (org_id, conversation_id, channel_connection_id, kind)
    REFERENCES ludy_kernel.conversation (org_id, id, channel_connection_id, kind) ON DELETE CASCADE,
  CONSTRAINT conversation_outbound_staging_key_org CHECK (storage_key LIKE 'conversation/' || org_id::text || '/%')
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_outbound_staging_key_uq
  ON ludy_kernel.conversation_outbound_staging (org_id, storage_key);
CREATE INDEX IF NOT EXISTS conversation_outbound_staging_fk_idx
  ON ludy_kernel.conversation_outbound_staging (org_id, conversation_id, channel_connection_id, kind);
CREATE INDEX IF NOT EXISTS conversation_outbound_staging_conv_idx
  ON ludy_kernel.conversation_outbound_staging (org_id, conversation_id, uploaded_by)
  WHERE claimed_message_id IS NULL;
CREATE INDEX IF NOT EXISTS conversation_outbound_staging_expiry_idx
  ON ludy_kernel.conversation_outbound_staging (expires_at)
  WHERE claimed_message_id IS NULL;
CREATE INDEX IF NOT EXISTS conversation_outbound_staging_claimed_idx
  ON ludy_kernel.conversation_outbound_staging (created_at, id)
  WHERE claimed_message_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_kernel.conversation_outbound_staging');
REVOKE INSERT, UPDATE, DELETE ON ludy_kernel.conversation_outbound_staging FROM ludy_tenant;

DROP POLICY IF EXISTS conversation_outbound_staging_select ON ludy_kernel.conversation_outbound_staging;
CREATE POLICY conversation_outbound_staging_select ON ludy_kernel.conversation_outbound_staging AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND uploaded_by = (SELECT ludy_kernel.ctx_user_id())
      AND ludy_kernel.conversation_access(kind, channel_connection_id, false)
    )
  );
DROP POLICY IF EXISTS conversation_outbound_staging_write ON ludy_kernel.conversation_outbound_staging;
CREATE POLICY conversation_outbound_staging_write ON ludy_kernel.conversation_outbound_staging AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system');
DROP POLICY IF EXISTS conversation_outbound_staging_update ON ludy_kernel.conversation_outbound_staging;
CREATE POLICY conversation_outbound_staging_update ON ludy_kernel.conversation_outbound_staging AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system')
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system');
DROP POLICY IF EXISTS conversation_outbound_staging_delete ON ludy_kernel.conversation_outbound_staging;
CREATE POLICY conversation_outbound_staging_delete ON ludy_kernel.conversation_outbound_staging AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

-- Queue blob removal ONLY when an unclaimed staged row is deleted (never double-doom after promotion to conversation_attachment).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_outbound_staging_doom() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.claimed_message_id IS NULL THEN
    INSERT INTO ludy_kernel.conversation_blob_doomed (storage_key, not_before)
    VALUES (OLD.storage_key, pg_catalog.now())
    ON CONFLICT (storage_key) DO NOTHING;
  END IF;
  RETURN OLD;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_outbound_staging_doom() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS conversation_outbound_staging_doom ON ludy_kernel.conversation_outbound_staging;
CREATE TRIGGER conversation_outbound_staging_doom AFTER DELETE ON ludy_kernel.conversation_outbound_staging
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.conversation_outbound_staging_doom();

-- ============================================================================
-- 2. Atomic promotion from staging into immutable ludy_kernel.conversation_attachment
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_outbound_attachment_attach(
  p_conversation_id uuid,
  p_message_id uuid,
  p_staging_ids uuid[]
) RETURNS TABLE (
  attachment_id uuid,
  media_kind text,
  content_type text,
  file_name text,
  size_bytes integer
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_count integer;
  v_found integer;
  v_conv_conn uuid;
  v_conv_kind text;
  v_msg_dir text;
  v_msg_conv uuid;
  v_msg_state text;
  v_msg_atts integer;
  v_provider text;
  v_rec record;
  v_att_id uuid;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  v_count := COALESCE(pg_catalog.cardinality(p_staging_ids), 0);
  IF v_count < 1 OR v_count > 5 THEN
    RAISE EXCEPTION 'ATTACHMENT_INVALID_COUNT' USING ERRCODE = '22023';
  END IF;
  IF (SELECT pg_catalog.count(DISTINCT u) FROM pg_catalog.unnest(p_staging_ids) AS u) <> v_count THEN
    RAISE EXCEPTION 'ATTACHMENT_DUPLICATE_ID' USING ERRCODE = '22023';
  END IF;

  SELECT c.channel_connection_id, c.kind, ch.provider INTO v_conv_conn, v_conv_kind, v_provider
  FROM ludy_kernel.conversation c
  JOIN ludy_kernel.channel_connection ch
    ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
  WHERE c.org_id = v_org AND c.id = p_conversation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ATTACHMENT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT ludy_kernel.conversation_access(v_conv_kind, v_conv_conn, true) THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT m.direction, m.conversation_id, m.send_state, COALESCE(pg_catalog.cardinality(m.attachments), 0)
    INTO v_msg_dir, v_msg_conv, v_msg_state, v_msg_atts
  FROM ludy_kernel.conversation_message m
  WHERE m.org_id = v_org AND m.id = p_message_id;
  IF NOT FOUND
     OR v_msg_dir IS DISTINCT FROM 'out'
     OR v_msg_conv IS DISTINCT FROM p_conversation_id
     OR NOT (v_msg_state = 'queued' OR (v_msg_state = 'sent' AND v_provider = 'web_chat'))
     OR (v_msg_atts + v_count) > 5 THEN
    RAISE EXCEPTION 'ATTACHMENT_MESSAGE_INVALID' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*) INTO v_found
  FROM (
    SELECT s.id
    FROM ludy_kernel.conversation_outbound_staging s
    WHERE s.org_id = v_org
      AND s.conversation_id = p_conversation_id
      AND s.channel_connection_id = v_conv_conn
      AND s.kind = v_conv_kind
      AND s.uploaded_by = v_user
      AND s.id = ANY (p_staging_ids)
      AND s.claimed_message_id IS NULL
      AND s.expires_at > v_now
    ORDER BY s.created_at, s.id
    FOR UPDATE
  ) locked;
  IF v_found <> v_count THEN
    RAISE EXCEPTION 'ATTACHMENT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  FOR v_rec IN
    SELECT s.*, u.ord
    FROM ludy_kernel.conversation_outbound_staging s
    JOIN pg_catalog.unnest(p_staging_ids) WITH ORDINALITY AS u(id, ord)
      ON u.id = s.id
    WHERE s.org_id = v_org
      AND s.conversation_id = p_conversation_id
      AND s.channel_connection_id = v_conv_conn
      AND s.kind = v_conv_kind
      AND s.uploaded_by = v_user
      AND s.claimed_message_id IS NULL
      AND s.expires_at > v_now
    ORDER BY u.ord
  LOOP
    v_att_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_kernel.conversation_attachment (
      org_id, id, message_id, channel_connection_id, kind, state,
      source_url, source_ref, media_kind, file_name,
      storage_key, generation, sha256, content_type, size_bytes, width, height,
      created_at, stored_at
    ) VALUES (
      v_org, v_att_id, p_message_id, v_conv_conn, v_conv_kind, 'stored',
      NULL, NULL, v_rec.media_kind, v_rec.file_name,
      v_rec.storage_key, v_rec.generation, v_rec.sha256, v_rec.content_type, v_rec.size_bytes, v_rec.width, v_rec.height,
      v_now + (v_rec.ord - 1) * interval '1 millisecond', v_now
    );
    -- Append one attachment per UPDATE to satisfy conversation_message_update_guard().
    UPDATE ludy_kernel.conversation_message m
    SET attachments = pg_catalog.array_append(m.attachments, v_att_id)
    WHERE m.org_id = v_org AND m.id = p_message_id;

    UPDATE ludy_kernel.conversation_outbound_staging s
    SET claimed_message_id = p_message_id
    WHERE s.org_id = v_org AND s.id = v_rec.id;

    attachment_id := v_att_id;
    media_kind := v_rec.media_kind;
    content_type := v_rec.content_type;
    file_name := v_rec.file_name;
    size_bytes := v_rec.size_bytes;
    RETURN NEXT;
  END LOOP;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_outbound_attachment_attach(uuid, uuid, uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_outbound_attachment_attach(uuid, uuid, uuid[]) TO ludy_tenant;

-- Insert a verified staged outbound attachment inside sealed user context (raw INSERT remains revoked from ludy_tenant).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_outbound_staging_insert(
  p_conversation_id uuid,
  p_channel_connection_id uuid,
  p_kind text,
  p_media_kind text,
  p_file_name text,
  p_storage_key text,
  p_generation text,
  p_sha256 text,
  p_content_type text,
  p_size_bytes integer,
  p_width integer,
  p_height integer
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_conv_conn uuid;
  v_conv_kind text;
  v_pending integer;
  v_id uuid;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_storage_key IS NULL OR p_storage_key NOT LIKE 'conversation/' || v_org::text || '/%' THEN
    RAISE EXCEPTION 'ATTACHMENT_INVALID_KEY' USING ERRCODE = '22023';
  END IF;

  SELECT c.channel_connection_id, c.kind INTO v_conv_conn, v_conv_kind
  FROM ludy_kernel.conversation c
  WHERE c.org_id = v_org AND c.id = p_conversation_id;
  IF NOT FOUND OR v_conv_conn IS DISTINCT FROM p_channel_connection_id OR v_conv_kind IS DISTINCT FROM p_kind THEN
    RAISE EXCEPTION 'ATTACHMENT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT ludy_kernel.conversation_access(v_conv_kind, v_conv_conn, true) THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('outbound_staging:' || v_org::text || ':' || p_conversation_id::text || ':' || v_user::text, 0)
  );
  SELECT pg_catalog.count(*)::integer INTO v_pending
  FROM ludy_kernel.conversation_outbound_staging s
  WHERE s.org_id = v_org
    AND s.conversation_id = p_conversation_id
    AND s.uploaded_by = v_user
    AND s.claimed_message_id IS NULL
    AND s.expires_at > v_now;
  IF v_pending >= 20 THEN
    RAISE EXCEPTION 'ATTACHMENT_RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  INSERT INTO ludy_kernel.conversation_outbound_staging (
    org_id, conversation_id, channel_connection_id, kind, uploaded_by,
    media_kind, file_name, storage_key, generation, sha256,
    content_type, size_bytes, width, height, created_at, expires_at
  ) VALUES (
    v_org, p_conversation_id, v_conv_conn, v_conv_kind, v_user,
    p_media_kind, p_file_name, p_storage_key, p_generation, p_sha256,
    p_content_type, p_size_bytes, p_width, p_height, v_now, v_now + interval '24 hours'
  )
  RETURNING id INTO v_id;

  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_outbound_staging_insert(uuid, uuid, text, text, text, text, text, text, text, integer, integer, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_outbound_staging_insert(uuid, uuid, text, text, text, text, text, text, text, integer, integer, integer) TO ludy_tenant;

-- Delete the caller's own unclaimed staged outbound attachment (raw DELETE remains revoked from ludy_tenant).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_outbound_staging_delete(
  p_conversation_id uuid,
  p_attachment_id uuid
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_conv_conn uuid;
  v_conv_kind text;
  v_deleted integer := 0;
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' OR v_user IS NULL THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT c.channel_connection_id, c.kind INTO v_conv_conn, v_conv_kind
  FROM ludy_kernel.conversation c
  WHERE c.org_id = v_org AND c.id = p_conversation_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  IF NOT ludy_kernel.conversation_access(v_conv_kind, v_conv_conn, true) THEN
    RAISE EXCEPTION 'ATTACHMENT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  DELETE FROM ludy_kernel.conversation_outbound_staging s
  WHERE s.org_id = v_org
    AND s.id = p_attachment_id
    AND s.conversation_id = p_conversation_id
    AND s.uploaded_by = v_user
    AND s.claimed_message_id IS NULL;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  RETURN v_deleted > 0;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_outbound_staging_delete(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_outbound_staging_delete(uuid, uuid) TO ludy_tenant;

-- ============================================================================
-- 3. Worker expiry sweep for abandoned staged outbound uploads
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_outbound_staging_sweep(p_limit integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_deleted integer := 0;
  v_claimed integer := 0;
  v_cap integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000);
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  WITH due AS (
    SELECT s.org_id, s.id
    FROM ludy_kernel.conversation_outbound_staging s
    WHERE s.claimed_message_id IS NULL AND s.expires_at < pg_catalog.now()
    ORDER BY s.expires_at, s.id
    LIMIT v_cap
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ludy_kernel.conversation_outbound_staging s
  USING due
  WHERE s.org_id = due.org_id AND s.id = due.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  WITH old_claimed AS (
    SELECT s.org_id, s.id
    FROM ludy_kernel.conversation_outbound_staging s
    WHERE s.claimed_message_id IS NOT NULL AND s.created_at < pg_catalog.now() - pg_catalog.make_interval(days => 7)
    ORDER BY s.created_at, s.id
    LIMIT v_cap
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ludy_kernel.conversation_outbound_staging s
  USING old_claimed
  WHERE s.org_id = old_claimed.org_id AND s.id = old_claimed.id;
  GET DIAGNOSTICS v_claimed = ROW_COUNT;

  RETURN v_deleted + v_claimed;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.conversation_outbound_staging_sweep(integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_outbound_staging_sweep(integer) TO ludy_worker;

-- ============================================================================
-- 4. Extend PDPL erasure helper to also delete unclaimed staged uploads
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(
  p_party_ids uuid[],
  p_kind text,
  p_value text
) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_party_ids uuid[] := COALESCE(p_party_ids, ARRAY[]::uuid[]);
  v_match_text boolean := false;
  v_rows integer := 0;
  v_staged_rows integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'role') IS DISTINCT FROM 'owner' THEN
    RAISE EXCEPTION 'PERSONAL_DATA_OWNER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_kind IS NOT NULL OR p_value IS NOT NULL THEN
    PERFORM ludy_kernel.text_mention_pattern(p_kind, p_value);
    v_match_text := NOT (p_kind = 'digits' AND pg_catalog.length(p_value) < 10);
  END IF;
  DELETE FROM ludy_kernel.conversation_attachment a
  WHERE a.org_id = v_org
    AND (
      (
        pg_catalog.cardinality(v_party_ids) > 0
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
          LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
          LEFT JOIN ludy_kernel.conversation_identity mi ON mi.org_id = m.org_id AND mi.id = m.author_identity_id
          JOIN ludy_kernel.party lp
            ON lp.org_id = v_org
           AND lp.kind = 'person'
           AND lp.id = ANY (v_party_ids)
           AND (lp.id = c.party_id OR lp.id = ci.party_id OR lp.id = mi.party_id)
          WHERE m.org_id = a.org_id
            AND m.id = a.message_id
        )
      )
      OR (
        v_match_text
        AND (
          (a.file_name IS NOT NULL AND ludy_kernel.text_mentions(a.file_name, p_kind, p_value))
          OR (a.ai_note IS NOT NULL AND ludy_kernel.text_mentions(a.ai_note, p_kind, p_value))
        )
      )
    );
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  DELETE FROM ludy_kernel.conversation_outbound_staging s
  WHERE s.org_id = v_org
    AND (
      (
        pg_catalog.cardinality(v_party_ids) > 0
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.conversation c
          LEFT JOIN ludy_kernel.conversation_identity ci ON ci.org_id = c.org_id AND ci.id = c.identity_id
          JOIN ludy_kernel.party lp
            ON lp.org_id = v_org
           AND lp.kind = 'person'
           AND lp.id = ANY (v_party_ids)
           AND (lp.id = c.party_id OR lp.id = ci.party_id)
          WHERE c.org_id = s.org_id AND c.id = s.conversation_id
        )
      )
      OR (
        v_match_text
        AND s.file_name IS NOT NULL
        AND ludy_kernel.text_mentions(s.file_name, p_kind, p_value)
      )
    );
  GET DIAGNOSTICS v_staged_rows = ROW_COUNT;

  RETURN v_rows + v_staged_rows;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.personal_data_erase_conversation_attachments(uuid[], text, text) TO ludy_app;

-- ============================================================================
-- 5. Web Chat outbound attachment metadata in poll + capability-gated fetch
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_messages_poll(
  p_widget_key text,
  p_token_sha256 text,
  p_after_seq bigint
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_after bigint := GREATEST(coalesce(p_after_seq, 0), 0);
  v_conv_id uuid;
  v_messages jsonb := '[]'::jsonb;
  v_has_more boolean := false;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.* INTO v_session
  FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_widget.org_id
    AND s.widget_id = v_widget.id
    AND s.token_sha256 = p_token_sha256
    AND s.status = 'active'
    AND s.expires_at > v_now;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_conv_id := NULL;
  IF v_session.conversation_id IS NOT NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.id = v_session.conversation_id;
  END IF;
  IF v_conv_id IS NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.kind = 'direct'
      AND c.external_thread_id = 'web_chat:' OPERATOR(pg_catalog.||) v_session.id::text
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1;
  END IF;

  IF v_session.conversation_id IS DISTINCT FROM v_conv_id
     OR v_session.last_seen_at < v_now - interval '60 seconds' THEN
    UPDATE ludy_kernel.web_chat_session
    SET conversation_id = v_conv_id,
        last_seen_at = v_now,
        updated_at = v_now
    WHERE org_id = v_session.org_id
      AND id = v_session.id;
  END IF;

  IF v_conv_id IS NOT NULL THEN
    WITH raw_rows AS (
      SELECT
        m.id,
        m.seq,
        m.direction,
        coalesce(m.body, '') AS body,
        pg_catalog.to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS sent_at,
        CASE
          WHEN m.direction = 'out' AND m.seq <= v_session.visitor_read_seq THEN 'read'
          WHEN m.direction = 'out' THEN coalesce(m.send_state, 'sent')
          ELSE 'sent'
        END AS delivery_state,
        CASE
          WHEN m.external_message_id LIKE 'wc-msg:%' THEN pg_catalog.substr(m.external_message_id, 8)
          ELSE NULL
        END AS client_message_id
      FROM ludy_kernel.conversation_message m
      WHERE m.org_id = v_session.org_id
        AND m.conversation_id = v_conv_id
        AND m.seq > v_after
        AND m.hidden_at IS NULL
        AND m.platform_removed_at IS NULL
        AND m.direction IN ('in', 'out')
      ORDER BY m.seq ASC
      LIMIT 51
    ),
    bounded AS (
      SELECT id, seq, direction, body, sent_at, delivery_state, client_message_id
      FROM raw_rows
      ORDER BY seq ASC
      LIMIT 50
    )
    SELECT
      coalesce(
        (SELECT pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'seq', b.seq,
            'direction', b.direction,
            'body', b.body,
            'sentAt', b.sent_at,
            'deliveryState', b.delivery_state,
            'clientMessageId', b.client_message_id,
            'attachments', coalesce(
              (SELECT pg_catalog.jsonb_agg(
                pg_catalog.jsonb_build_object(
                  'id', a.id,
                  'mediaKind', a.media_kind,
                  'fileName', a.file_name,
                  'contentType', a.content_type,
                  'sizeBytes', a.size_bytes
                ) ORDER BY a.created_at, a.id
              )
              FROM ludy_kernel.conversation_attachment a
              WHERE a.org_id = v_session.org_id
                AND a.message_id = b.id
                AND a.state = 'stored'),
              '[]'::jsonb
            )
          ) ORDER BY b.seq ASC
        ) FROM bounded b),
        '[]'::jsonb
      ),
      (SELECT pg_catalog.count(*) > 50 FROM raw_rows)
    INTO v_messages, v_has_more;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_session.status,
    'visitorReadSeq', v_session.visitor_read_seq,
    'hasMore', v_has_more,
    'messages', v_messages
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_messages_poll(text, text, bigint) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_attachment_get(
  p_widget_key text,
  p_token_sha256 text,
  p_attachment_id uuid
)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_conv_id uuid;
  v_row record;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$'
     OR p_attachment_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT w.* INTO v_widget
  FROM ludy_kernel.web_chat_widget w
  JOIN ludy_kernel.tenant t
    ON t.org_id = w.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE w.widget_key = p_widget_key
    AND w.enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.* INTO v_session
  FROM ludy_kernel.web_chat_session s
  WHERE s.org_id = v_widget.org_id
    AND s.widget_id = v_widget.id
    AND s.token_sha256 = p_token_sha256
    AND s.status = 'active'
    AND s.expires_at > v_now;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_conv_id := NULL;
  IF v_session.conversation_id IS NOT NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.id = v_session.conversation_id;
  END IF;
  IF v_conv_id IS NULL THEN
    SELECT c.id INTO v_conv_id
    FROM ludy_kernel.conversation c
    JOIN ludy_kernel.channel_connection ch
      ON ch.org_id = c.org_id
     AND ch.id = c.channel_connection_id
     AND ch.provider = 'web_chat'
     AND ch.status = 'active'
    WHERE c.org_id = v_session.org_id
      AND c.kind = 'direct'
      AND c.external_thread_id = 'web_chat:' OPERATOR(pg_catalog.||) v_session.id::text
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1;
  END IF;
  IF v_conv_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT
    a.id, a.media_kind, a.content_type, a.file_name,
    a.size_bytes, a.sha256, a.generation, a.storage_key
  INTO v_row
  FROM ludy_kernel.conversation_attachment a
  JOIN ludy_kernel.conversation_message m
    ON m.org_id = a.org_id
   AND m.id = a.message_id
  JOIN ludy_kernel.conversation c
    ON c.org_id = m.org_id
   AND c.id = m.conversation_id
  LEFT JOIN ludy_kernel.party cp
    ON cp.org_id = c.org_id AND cp.id = c.party_id
  LEFT JOIN ludy_kernel.conversation_identity ci
    ON ci.org_id = c.org_id AND ci.id = c.identity_id
  LEFT JOIN ludy_kernel.party cip
    ON cip.org_id = ci.org_id AND cip.id = ci.party_id
  WHERE a.org_id = v_session.org_id
    AND a.id = p_attachment_id
    AND a.state = 'stored'
    AND m.conversation_id = v_conv_id
    AND m.hidden_at IS NULL
    AND m.platform_removed_at IS NULL
    AND cp.erased_at IS NULL
    AND ci.erased_at IS NULL
    AND cip.erased_at IS NULL;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'mediaKind', v_row.media_kind,
    'contentType', v_row.content_type,
    'fileName', v_row.file_name,
    'sizeBytes', v_row.size_bytes,
    'sha256', v_row.sha256,
    'generation', v_row.generation,
    'storageKey', v_row.storage_key
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.web_chat_attachment_get(text, text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_attachment_get(text, text, uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_attachment_get(text, text, uuid) TO ludy_app;

-- ============================================================================
-- 6. Restate ludy_kernel.org_purge (adding ludy_kernel.conversation_outbound_staging)
-- ============================================================================
-- migration-lint: cross-module #13812 org_purge restates the full cross-module table list from 20270613090000_ludy_kernel_summary_mail_briefing_context.sql verbatim, adding ludy_kernel.conversation_outbound_staging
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
    'ludy_mail.hosted_dkim_key', 'ludy_mail.hosted_domain',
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
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.summary_mail_preview', 'ludy_meetings.summary_mail_setting', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.web_chat_session', 'ludy_kernel.web_chat_widget', 'ludy_kernel.conversation_routing_cursor', 'ludy_kernel.conversation_routing_rule', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_outbound_staging', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_comment_log', 'ludy_kernel.conversation_comment_opt_out', 'ludy_kernel.conversation_comment_suggestion', 'ludy_kernel.conversation_faq_hit', 'ludy_kernel.conversation_faq_suggestion', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_comment_rule', 'ludy_kernel.conversation_faq_rule', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_creative_request', 'ludy_ads.ad_creative_asset', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.member_vy_channel', 'ludy_kernel.agent_playbook', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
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

  DELETE FROM ludy_kernel.automation_flow_emitted_event WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.automation_flow_emitted_event', v_n);
  DELETE FROM ludy_kernel.automation_flow_step_run WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.automation_flow_step_run', v_n);
  DELETE FROM ludy_kernel.automation_flow_run WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.automation_flow_run', v_n);
  DELETE FROM ludy_kernel.automation_flow WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.automation_flow', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_kernel.conversation_attachment a
      WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%'
      UNION
      SELECT s.storage_key AS k FROM ludy_kernel.conversation_outbound_staging s
      WHERE s.org_id = v_org AND s.claimed_message_id IS NULL AND s.storage_key LIKE 'conversation/' || v_org::text || '/%'
    ) ck ORDER BY 1);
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

-- org_purge EXECUTE matrix: revoke from PUBLIC
-- migration-lint: cross-module #13812 org_purge execute matrix
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13812 org_purge execute matrix revoke
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13812 org_purge execute matrix grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;

-- ============================================================================
-- 7. Include unclaimed staged outbound attachments in org storage quota (#13812)
-- ============================================================================
-- migration-lint: cross-module sum active tenant blob bytes across persistent module tables (#12738, #13812)
CREATE OR REPLACE FUNCTION ludy_kernel.org_active_storage_bytes()
RETURNS bigint
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN ludy_kernel.ctx_org_id() IS NULL THEN 0::bigint
    ELSE (
      COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.file WHERE org_id = ludy_kernel.ctx_org_id() AND original_deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.conversation_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.conversation_outbound_staging WHERE org_id = ludy_kernel.ctx_org_id() AND claimed_message_id IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_kernel.member_coworker_attachment WHERE org_id = ludy_kernel.ctx_org_id() AND deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_notes.attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(cv_size_bytes) FROM ludy_hr.candidate WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.task_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_comms_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_deliverable_proof_revision WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(byte_size) FROM ludy_projects.project_drawing_revisions WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(byte_size) FROM ludy_projects.project_equipment_photos WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_punch_item_photos WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_site_log_photo WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.project_work_order_attachment WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(size_bytes) FROM ludy_projects.portal_document_request WHERE org_id = ludy_kernel.ctx_org_id()), 0)
      + COALESCE((SELECT pg_catalog.sum(photo_size_bytes) FROM ludy_projects.project_snag WHERE org_id = ludy_kernel.ctx_org_id()), 0)
    )::bigint
  END;
$$;
REVOKE ALL ON FUNCTION ludy_kernel.org_active_storage_bytes() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.org_active_storage_bytes() TO ludy_tenant;

-- ============================================================================
-- 8. Multi-part outbound platform message IDs for echo dedupe & partial delivery failure (#13812)
-- ============================================================================
ALTER TABLE ludy_kernel.conversation_message
  ADD COLUMN IF NOT EXISTS external_message_ids text[] NOT NULL DEFAULT ARRAY[]::text[];
GRANT UPDATE (external_message_ids) ON ludy_kernel.conversation_message TO ludy_tenant;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_kernel.conversation_message'::regclass
      AND conname = 'conversation_message_external_ids_cap'
  ) THEN
    ALTER TABLE ludy_kernel.conversation_message
      ADD CONSTRAINT conversation_message_external_ids_cap
      CHECK (pg_catalog.cardinality(external_message_ids) <= 6) NOT VALID;
  END IF;
END $$;
