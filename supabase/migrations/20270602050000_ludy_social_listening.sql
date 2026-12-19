-- SPDX-License-Identifier: AGPL-3.0-only
-- BYO social listening & review webhook/MCP connector, deterministic + Uy AI triage,
-- CredentialBroker-sealed webhook secrets, worker polling/retention definers, and
-- listening_urgent notification kind (#9894):
--   1. ludy_social.listening_source: org-owned listening source config (webhook, mcp, rss, owned_mentions).
--      No secret keys stored here; only SHA-256 hook_key_hash + non-secret secret_hint.
--   2. ludy_social.listening_source_secret: definer-only MACHINERY table holding AES-GCM sealed envelopes
--      from CredentialBroker; RLS enabled, zero login/tenant role grants, accessed only via narrow
--      SECURITY DEFINER helpers for ludy_app (put/drop) and ludy_worker (reseal).
--   3. ludy_social.listening_item: tainted external mentions/reviews staged by signed webhook definer,
--      MCP ludy.engage.write (INSERT-only, source_id IS NULL, sentiment = 'unclassified'), worker polls,
--      or manual user entry. DELETE revoked from all non-definer runtime roles; closed to member_vy.
--   4. Public webhook ludy_app SECURITY DEFINERs: listening_webhook_lookup(text) and
--      listening_webhook_ingest(...) enforcing org_app_on(s.org_id, 'social'), active tenant,
--      and (org_id, source_id) webhook ownership.
--   5. Worker-only definers for Slice 2 polling (listening_sources_due) and nightly retention
--      (listening_items_purge_expired), so Slice 2 needs zero migrations.
--   6. Extend ludy_social.notification and ludy_social.notification_mute kind CHECK with 'listening_urgent'.
--   7. Restate ludy_kernel.mcp_write_row_ok and ludy_kernel.org_purge whole from
--      20270602030000_ludy_crm_deal_stage_history.sql.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_social.listening_source (org-scoped BYO listening source metadata)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_social.listening_source (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  kind text NOT NULL CHECK (kind IN ('webhook', 'mcp', 'rss', 'owned_mentions')),
  name text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  hook_key_hash text NULL CHECK (hook_key_hash IS NULL OR hook_key_hash ~ '^[0-9a-f]{64}$'),
  secret_hint text NULL CHECK (secret_hint IS NULL OR pg_catalog.char_length(secret_hint) BETWEEN 1 AND 16),
  feed_url text NULL CHECK (
    feed_url IS NULL
    OR (pg_catalog.char_length(feed_url) BETWEEN 8 AND 2000 AND feed_url ~ '^https?://[^[:space:]]+$')
  ),
  connection_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[] CHECK (pg_catalog.cardinality(connection_ids) <= 20),
  keywords text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (pg_catalog.cardinality(keywords) <= 20),
  negative_keywords text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (pg_catalog.cardinality(negative_keywords) <= 20),
  spike_threshold integer NOT NULL DEFAULT 3 CHECK (spike_threshold BETWEEN 1 AND 100),
  enabled boolean NOT NULL DEFAULT true,
  paused boolean NOT NULL DEFAULT false,
  failures integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  last_event_at timestamptz NULL,
  last_checked_at timestamptz NULL,
  last_error text NULL CHECK (last_error IS NULL OR pg_catalog.char_length(last_error) <= 500),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT listening_source_webhook_hash_ck CHECK (kind <> 'webhook' OR hook_key_hash IS NOT NULL),
  CONSTRAINT listening_source_rss_url_ck CHECK (kind <> 'rss' OR feed_url IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS listening_source_hook_key_hash_uq
  ON ludy_social.listening_source (hook_key_hash)
  WHERE hook_key_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS listening_source_org_created_idx
  ON ludy_social.listening_source (org_id, created_at, id);

CREATE INDEX IF NOT EXISTS listening_source_due_idx
  ON ludy_social.listening_source (kind, last_checked_at NULLS FIRST, id)
  WHERE enabled IS TRUE AND paused IS FALSE;

SELECT ludy_kernel.apply_tenant_rls('ludy_social.listening_source');
REVOKE ALL ON TABLE ludy_social.listening_source FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_social.listening_source FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_social.listening_source FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_social.listening_source TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_social.listening_source_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Defer cross-org org_id moves to RLS WITH CHECK (rls-matrix.db.test.ts asserts RLS_DENIED),
  -- while unconditionally enforcing id, kind, created_at, and created_by immutability.
  IF (
       NOT (ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id())
       AND NEW.org_id IS DISTINCT FROM OLD.org_id
     )
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.kind IS DISTINCT FROM OLD.kind
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'LISTENING_SOURCE_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_social.listening_source_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_listening_source_immutable_guard ON ludy_social.listening_source;
CREATE TRIGGER b_listening_source_immutable_guard
  BEFORE UPDATE ON ludy_social.listening_source
  FOR EACH ROW EXECUTE FUNCTION ludy_social.listening_source_immutable_guard();

DROP POLICY IF EXISTS listening_source_select ON ludy_social.listening_source;
CREATE POLICY listening_source_select ON ludy_social.listening_source
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS listening_source_insert ON ludy_social.listening_source;
CREATE POLICY listening_source_insert ON ludy_social.listening_source
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND listening_source.created_by = (SELECT ludy_kernel.ctx_user_id())
      AND listening_source.updated_by = (SELECT ludy_kernel.ctx_user_id())
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_source.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS listening_source_update ON ludy_social.listening_source;
CREATE POLICY listening_source_update ON ludy_social.listening_source
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_source.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_source.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS listening_source_delete ON ludy_social.listening_source;
CREATE POLICY listening_source_delete ON ludy_social.listening_source
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_source.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

-- ============================================================================
-- 2. ludy_social.listening_source_secret (definer-only sealed credentials)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_social.listening_source_secret (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid NOT NULL,
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 8192),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_by uuid NULL,
  PRIMARY KEY (org_id, id),
  CONSTRAINT listening_source_secret_source_uq UNIQUE (org_id, source_id),
  CONSTRAINT listening_source_secret_source_fk FOREIGN KEY (org_id, source_id)
    REFERENCES ludy_social.listening_source (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_social.listening_source_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_social.listening_source_secret FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_social.listening_source_secret FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_social.listening_source_secret');

CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_put(
  p_source_id uuid,
  p_key_id text,
  p_envelope bytea
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.user_id = v_user
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE t.org_id = v_org
      AND t.status = 'active'
      AND m.role IN ('owner', 'admin')
      AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM 1
  FROM ludy_social.listening_source s
  WHERE s.org_id = v_org AND s.id = p_source_id AND s.kind = 'webhook'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'LISTENING_SOURCE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO ludy_social.listening_source_secret (org_id, source_id, key_id, envelope, updated_by)
  VALUES (v_org, p_source_id, p_key_id, p_envelope, v_user)
  ON CONFLICT ON CONSTRAINT listening_source_secret_source_uq DO UPDATE
    SET key_id = EXCLUDED.key_id,
        envelope = EXCLUDED.envelope,
        sealed_at = pg_catalog.now(),
        updated_by = v_user;
END $$;

CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_drop(
  p_source_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.user_id = v_user
    JOIN ludy_kernel.user_account u ON u.id = m.user_id
    WHERE t.org_id = v_org
      AND t.status = 'active'
      AND m.role IN ('owner', 'admin')
      AND u.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_social.listening_source_secret s
  WHERE s.org_id = v_org AND s.source_id = p_source_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_social.listening_source_secret_put(uuid, text, bytea),
  ludy_social.listening_source_secret_drop(uuid)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_social.listening_source_secret_put(uuid, text, bytea), '
      'ludy_social.listening_source_secret_drop(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_social.listening_source_secret_put(uuid, text, bytea),
  ludy_social.listening_source_secret_drop(uuid)
TO ludy_app;

-- Worker-only credential-reseal helpers for CREDENTIAL_KEY rotation (#776, #9894).
-- Never granted to ludy_app or tenant roles; callable solely by ludy_worker inside worker reseal passes.
CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, source_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.org_id, k.source_id, k.key_id, k.sealed_at
  FROM ludy_social.listening_source_secret k
  JOIN ludy_social.listening_source s
    ON s.org_id = k.org_id AND s.id = k.source_id AND s.kind = 'webhook'
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.source_id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.source_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (WHERE s.kind = 'webhook' AND t.status IN ('active', 'offboarding')),
    pg_catalog.count(*) FILTER (WHERE s.kind IS DISTINCT FROM 'webhook' OR t.status IS NULL OR t.status NOT IN ('active', 'offboarding'))
  FROM ludy_social.listening_source_secret k
  LEFT JOIN ludy_social.listening_source s ON s.org_id = k.org_id AND s.id = k.source_id
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_reseal_get(
  p_org uuid,
  p_source_id uuid
)
RETURNS TABLE (source_id uuid, key_id text, envelope bytea)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.source_id, k.key_id, k.envelope
  FROM ludy_social.listening_source_secret k
  JOIN ludy_social.listening_source s
    ON s.org_id = k.org_id AND s.id = k.source_id AND s.kind = 'webhook'
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.org_id = p_org AND k.source_id = p_source_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_social.listening_source_secret_reseal(
  p_org uuid,
  p_source_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_envelope bytea
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_secret ludy_social.listening_source_secret%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_secret
  FROM ludy_social.listening_source_secret k
  WHERE k.org_id = p_org AND k.source_id = p_source_id
  FOR UPDATE;
  IF NOT FOUND
     OR v_secret.key_id IS DISTINCT FROM p_from_key_id
     OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_secret.envelope), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_social.listening_source s
       JOIN ludy_kernel.tenant t ON t.org_id = s.org_id
       WHERE s.org_id = p_org
         AND s.id = p_source_id
         AND s.kind = 'webhook'
         AND t.status IN ('active', 'offboarding')
     ) THEN
    RETURN false;
  END IF;
  UPDATE ludy_social.listening_source_secret k
  SET key_id = p_key_id,
      envelope = p_envelope,
      sealed_at = pg_catalog.now()
  WHERE k.org_id = p_org AND k.source_id = p_source_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  ludy_social.listening_source_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_social.listening_source_secret_key_counts(),
  ludy_social.listening_source_secret_reseal_get(uuid, uuid),
  ludy_social.listening_source_secret_reseal(uuid, uuid, text, text, text, bytea)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_social.listening_source_secret_reseal_due(text, integer, timestamptz, uuid), '
      'ludy_social.listening_source_secret_key_counts(), '
      'ludy_social.listening_source_secret_reseal_get(uuid, uuid), '
      'ludy_social.listening_source_secret_reseal(uuid, uuid, text, text, text, bytea) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_social.listening_source_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_social.listening_source_secret_key_counts(),
  ludy_social.listening_source_secret_reseal_get(uuid, uuid),
  ludy_social.listening_source_secret_reseal(uuid, uuid, text, text, text, bytea)
TO ludy_worker;

-- ============================================================================
-- 3. ludy_social.listening_item (tainted listening & review inbox items)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_social.listening_item (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  source_id uuid NULL,
  ingest_channel text NOT NULL CHECK (ingest_channel IN ('webhook', 'mcp_external', 'rss', 'owned_scan', 'manual')),
  source_label text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(source_label)) BETWEEN 1 AND 160),
  external_id text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(external_id)) BETWEEN 1 AND 255),
  platform text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(platform)) BETWEEN 1 AND 64),
  item_kind text NOT NULL CHECK (item_kind IN ('mention', 'review', 'news', 'owned_comment')),
  author_name text NULL CHECK (author_name IS NULL OR pg_catalog.char_length(author_name) <= 160),
  author_handle text NULL CHECK (author_handle IS NULL OR pg_catalog.char_length(author_handle) <= 160),
  title text NULL CHECK (title IS NULL OR pg_catalog.char_length(title) <= 300),
  body text NOT NULL CHECK (pg_catalog.char_length(body) BETWEEN 1 AND 4000),
  external_url text NULL CHECK (
    external_url IS NULL
    OR (pg_catalog.char_length(external_url) BETWEEN 8 AND 2000 AND external_url ~ '^https?://[^[:space:]]+$')
  ),
  rating smallint NULL CHECK (rating IS NULL OR rating BETWEEN 1 AND 5),
  published_at timestamptz NOT NULL,
  sentiment text NOT NULL DEFAULT 'unclassified' CHECK (
    sentiment IN ('unclassified', 'positive', 'neutral', 'negative', 'urgent_complaint')
  ),
  triage_source text NOT NULL DEFAULT 'rules' CHECK (triage_source IN ('rules', 'uy_ai', 'human')),
  matched_keywords text[] NOT NULL DEFAULT ARRAY[]::text[] CHECK (pg_catalog.cardinality(matched_keywords) <= 20),
  ai_reason text NULL CHECK (ai_reason IS NULL OR pg_catalog.char_length(ai_reason) <= 500),
  ai_reply_draft text NULL CHECK (ai_reply_draft IS NULL OR pg_catalog.char_length(ai_reply_draft) <= 2000),
  ai_suggest_crm_followup boolean NOT NULL DEFAULT false,
  ai_triaged_at timestamptz NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  triage_note text NULL CHECK (triage_note IS NULL OR pg_catalog.char_length(triage_note) <= 2000),
  decided_by uuid NULL,
  decided_at timestamptz NULL,
  conversation_id uuid NULL,
  party_id uuid NULL,
  task_id uuid NULL,
  tainted boolean NOT NULL DEFAULT true CHECK (tainted IS TRUE),
  actor_origin text NOT NULL CHECK (actor_origin IN ('user', 'mcp', 'webhook', 'system')),
  ai_grant_id uuid NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT listening_item_source_fk FOREIGN KEY (org_id, source_id)
    REFERENCES ludy_social.listening_source (org_id, id) ON DELETE SET NULL (source_id),
  CONSTRAINT listening_item_conversation_fk FOREIGN KEY (org_id, conversation_id)
    REFERENCES ludy_kernel.conversation (org_id, id) ON DELETE SET NULL (conversation_id),
  CONSTRAINT listening_item_party_fk FOREIGN KEY (org_id, party_id)
    REFERENCES ludy_kernel.party (org_id, id) ON DELETE SET NULL (party_id),
  CONSTRAINT listening_item_task_fk FOREIGN KEY (org_id, task_id)
    REFERENCES ludy_kernel.task (org_id, id) ON DELETE SET NULL (task_id),
  CONSTRAINT listening_item_mcp_source_ck CHECK (ingest_channel <> 'mcp_external' OR source_id IS NULL),
  CONSTRAINT listening_item_origin_ck CHECK (
    (actor_origin = 'mcp' AND ingest_channel = 'mcp_external' AND source_id IS NULL)
    OR actor_origin IN ('user', 'webhook', 'system')
  ),
  CONSTRAINT listening_item_status_ck CHECK (
    (status = 'open' AND decided_by IS NULL AND decided_at IS NULL)
    OR (status IN ('acknowledged', 'resolved', 'dismissed') AND decided_at IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS listening_item_source_ext_uq
  ON ludy_social.listening_item (org_id, source_id, external_id)
  WHERE source_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS listening_item_orphan_ext_uq
  ON ludy_social.listening_item (org_id, ingest_channel, source_label, external_id)
  WHERE source_id IS NULL AND ingest_channel = 'mcp_external';

CREATE INDEX IF NOT EXISTS listening_item_org_status_pub_idx
  ON ludy_social.listening_item (org_id, status, published_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS listening_item_org_source_neg_idx
  ON ludy_social.listening_item (org_id, source_id, created_at DESC)
  WHERE sentiment IN ('negative', 'urgent_complaint');

CREATE INDEX IF NOT EXISTS listening_item_org_party_idx
  ON ludy_social.listening_item (org_id, party_id)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS listening_item_org_conversation_idx
  ON ludy_social.listening_item (org_id, conversation_id)
  WHERE conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS listening_item_org_task_idx
  ON ludy_social.listening_item (org_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS listening_item_created_at_idx
  ON ludy_social.listening_item (created_at, id);

SELECT ludy_kernel.apply_tenant_rls('ludy_social.listening_item');
REVOKE ALL ON TABLE ludy_social.listening_item FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user AND rolname <> 'ludy_definer_tenant')
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_social.listening_item FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT ON TABLE ludy_social.listening_item TO ludy_tenant;
GRANT UPDATE (
  sentiment,
  triage_source,
  matched_keywords,
  ai_reason,
  ai_reply_draft,
  ai_suggest_crm_followup,
  ai_triaged_at,
  status,
  triage_note,
  decided_by,
  decided_at,
  conversation_id,
  party_id,
  task_id,
  author_name,
  author_handle,
  title,
  body,
  external_url,
  updated_at
) ON TABLE ludy_social.listening_item TO ludy_tenant;

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_social.listening_item;
CREATE POLICY member_vy_sealed_closed ON ludy_social.listening_item
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS listening_item_select ON ludy_social.listening_item;
CREATE POLICY listening_item_select ON ludy_social.listening_item
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

DROP POLICY IF EXISTS listening_item_insert ON ludy_social.listening_item;
CREATE POLICY listening_item_insert ON ludy_social.listening_item
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_item.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS listening_item_update ON ludy_social.listening_item;
CREATE POLICY listening_item_update ON ludy_social.listening_item
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_item.org_id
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
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = listening_item.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin', 'member')
      )
    )
  );

DROP POLICY IF EXISTS listening_item_delete ON ludy_social.listening_item;
CREATE POLICY listening_item_delete ON ludy_social.listening_item
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (false);

CREATE OR REPLACE FUNCTION ludy_social.listening_item_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_actor text;
  v_same ludy_social.listening_item;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- Allow Postgres FK ON DELETE SET NULL cascades (source, conversation, party, or task removed).
    v_same := NEW;
    IF OLD.source_id IS NOT NULL AND NEW.source_id IS NULL THEN
      v_same.source_id := OLD.source_id;
    END IF;
    IF OLD.conversation_id IS NOT NULL AND NEW.conversation_id IS NULL THEN
      v_same.conversation_id := OLD.conversation_id;
    END IF;
    IF OLD.party_id IS NOT NULL AND NEW.party_id IS NULL THEN
      v_same.party_id := OLD.party_id;
    END IF;
    IF OLD.task_id IS NOT NULL AND NEW.task_id IS NULL THEN
      v_same.task_id := OLD.task_id;
    END IF;
    IF pg_catalog.pg_trigger_depth() > 1 AND v_same IS NOT DISTINCT FROM OLD THEN
      RETURN NEW;
    END IF;
  END IF;

  IF v_ctx IS NULL THEN
    RETURN NEW;
  END IF;
  v_actor := v_ctx ->> 'actor';

  IF TG_OP = 'INSERT' THEN
    -- Defer cross-org org_id inserts to RLS WITH CHECK.
    IF NEW.org_id IS DISTINCT FROM (v_ctx ->> 'org')::uuid THEN
      RETURN NEW;
    END IF;
    IF v_actor = 'user' THEN
      IF NEW.actor_origin IS DISTINCT FROM 'user'
         OR NEW.tainted IS NOT TRUE
         OR NEW.ingest_channel IS DISTINCT FROM 'manual'
         OR NEW.ai_grant_id IS NOT NULL
         OR NEW.status IS DISTINCT FROM 'open'
         OR NEW.decided_by IS NOT NULL
         OR NEW.decided_at IS NOT NULL
         OR NEW.created_by IS DISTINCT FROM (v_ctx ->> 'user')::uuid THEN
        RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF v_actor = 'agent' THEN
      IF NOT ludy_kernel.ctx_mcp_engage_write()
         OR NEW.actor_origin IS DISTINCT FROM 'mcp'
         OR NEW.tainted IS NOT TRUE
         OR NEW.ingest_channel IS DISTINCT FROM 'mcp_external'
         OR NEW.source_id IS NOT NULL
         OR NEW.sentiment IS DISTINCT FROM 'unclassified'
         OR NEW.triage_source IS DISTINCT FROM 'rules'
         OR NEW.ai_grant_id IS DISTINCT FROM ludy_kernel.ctx_agent_id()
         OR NEW.created_by IS DISTINCT FROM (v_ctx ->> 'grantor')::uuid
         OR NEW.status IS DISTINCT FROM 'open'
         OR NEW.decided_by IS NOT NULL
         OR NEW.decided_at IS NOT NULL
         OR NEW.ai_reply_draft IS NOT NULL
         OR NEW.ai_reason IS NOT NULL
         OR NEW.ai_triaged_at IS NOT NULL
         OR NEW.ai_suggest_crm_followup IS NOT FALSE
         OR NEW.conversation_id IS NOT NULL
         OR NEW.party_id IS NOT NULL
         OR NEW.task_id IS NOT NULL
         OR NEW.triage_note IS NOT NULL
         OR NEW.matched_keywords IS DISTINCT FROM ARRAY[]::text[] THEN
        RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF v_actor = 'system' THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- UPDATE guards: defer cross-org org_id moves to RLS WITH CHECK, enforce immutable provenance columns.
  IF (
       NOT (ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id())
       AND NEW.org_id IS DISTINCT FROM OLD.org_id
     )
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.source_id IS DISTINCT FROM OLD.source_id
     OR NEW.ingest_channel IS DISTINCT FROM OLD.ingest_channel
     OR NEW.source_label IS DISTINCT FROM OLD.source_label
     OR NEW.external_id IS DISTINCT FROM OLD.external_id
     OR NEW.platform IS DISTINCT FROM OLD.platform
     OR NEW.item_kind IS DISTINCT FROM OLD.item_kind
     OR NEW.published_at IS DISTINCT FROM OLD.published_at
     OR NEW.rating IS DISTINCT FROM OLD.rating
     OR NEW.tainted IS DISTINCT FROM OLD.tainted
     OR NEW.actor_origin IS DISTINCT FROM OLD.actor_origin
     OR NEW.ai_grant_id IS DISTINCT FROM OLD.ai_grant_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'LISTENING_ITEM_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;

  IF v_actor = 'system' THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op updates (such as rls-matrix updated_at = updated_at probes).
  v_same := NEW;
  v_same.updated_at := OLD.updated_at;
  IF v_same IS NOT DISTINCT FROM OLD THEN
    RETURN NEW;
  END IF;

  -- Normal human triage / Uy AI save / CRM link / task link: ingested content fields stay immutable.
  IF NEW.author_name IS NOT DISTINCT FROM OLD.author_name
     AND NEW.author_handle IS NOT DISTINCT FROM OLD.author_handle
     AND NEW.title IS NOT DISTINCT FROM OLD.title
     AND NEW.body IS NOT DISTINCT FROM OLD.body
     AND NEW.external_url IS NOT DISTINCT FROM OLD.external_url THEN
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NEW.status = 'open' THEN
        IF NEW.decided_by IS NOT NULL OR NEW.decided_at IS NOT NULL THEN
          RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
        END IF;
      ELSIF NEW.decided_by IS DISTINCT FROM (v_ctx ->> 'user')::uuid OR NEW.decided_at IS NULL THEN
        RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
      RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- PDPL erasure redaction (owner/admin only via kernel.personal_data.erase).
  IF (v_ctx ->> 'role') IN ('owner', 'admin')
     AND (NEW.body = '[đã xóa]' OR NEW.body IS NOT DISTINCT FROM OLD.body)
     AND (NEW.author_name IS NULL OR NEW.author_name = '[đã xóa]' OR NEW.author_name IS NOT DISTINCT FROM OLD.author_name)
     AND (NEW.author_handle IS NULL OR NEW.author_handle = '[đã xóa]' OR NEW.author_handle IS NOT DISTINCT FROM OLD.author_handle)
     AND (NEW.title IS NULL OR NEW.title = '[đã xóa]' OR NEW.title IS NOT DISTINCT FROM OLD.title)
     AND (NEW.external_url IS NULL OR NEW.external_url IS NOT DISTINCT FROM OLD.external_url)
     AND (NEW.triage_note IS NULL OR NEW.triage_note = '[đã xóa]' OR NEW.triage_note IS NOT DISTINCT FROM OLD.triage_note)
     AND (NEW.ai_reason IS NULL OR NEW.ai_reason = '[đã xóa]' OR NEW.ai_reason IS NOT DISTINCT FROM OLD.ai_reason)
     AND (NEW.ai_reply_draft IS NULL OR NEW.ai_reply_draft = '[đã xóa]' OR NEW.ai_reply_draft IS NOT DISTINCT FROM OLD.ai_reply_draft)
     AND NEW.status IS NOT DISTINCT FROM OLD.status
     AND NEW.decided_by IS NOT DISTINCT FROM OLD.decided_by
     AND NEW.decided_at IS NOT DISTINCT FROM OLD.decided_at THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'LISTENING_ITEM_FORBIDDEN' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_social.listening_item_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_listening_item_guard ON ludy_social.listening_item;
CREATE TRIGGER b_listening_item_guard
  BEFORE INSERT OR UPDATE ON ludy_social.listening_item
  FOR EACH ROW EXECUTE FUNCTION ludy_social.listening_item_guard();

-- ============================================================================
-- 4. Public webhook ludy_app SECURITY DEFINERs (#9894)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_social.listening_webhook_lookup(
  p_hook_key_hash text
)
RETURNS TABLE (
  org_id uuid,
  source_id uuid,
  name text,
  keywords text[],
  negative_keywords text[],
  spike_threshold integer,
  key_id text,
  envelope bytea
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_hook_key_hash IS NULL OR p_hook_key_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT
    s.org_id,
    s.id AS source_id,
    s.name,
    s.keywords,
    s.negative_keywords,
    s.spike_threshold,
    k.key_id,
    k.envelope
  FROM ludy_social.listening_source s
  JOIN ludy_social.listening_source_secret k
    ON k.org_id = s.org_id AND k.source_id = s.id
  JOIN ludy_kernel.tenant t
    ON t.org_id = s.org_id
  WHERE s.hook_key_hash = p_hook_key_hash
    AND s.kind = 'webhook'
    AND s.enabled IS TRUE
    AND s.paused IS FALSE
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(s.org_id, 'social')
  LIMIT 1;
END $$;

-- migration-lint: cross-module #9894 listening_webhook_ingest writes metadata-only audit_event and zero-PII urgent alert outbox_event/outbox_pending inside a SECURITY DEFINER webhook intake
CREATE OR REPLACE FUNCTION ludy_social.listening_webhook_ingest(
  p_org_id uuid,
  p_source_id uuid,
  p_external_id text,
  p_platform text,
  p_item_kind text,
  p_author_name text,
  p_author_handle text,
  p_title text,
  p_body text,
  p_external_url text,
  p_rating smallint,
  p_published_at timestamptz,
  p_sentiment text,
  p_matched_keywords text[]
)
RETURNS TABLE (
  item_id uuid,
  inserted boolean,
  urgent boolean,
  spiked boolean,
  negative_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_source record;
  v_now timestamptz := pg_catalog.now();
  v_item_id uuid;
  v_existing_id uuid;
  v_neg_count integer := 0;
  v_spiked boolean := false;
  v_urgent boolean := false;
  v_event_id uuid;
  v_keywords text[] := COALESCE(p_matched_keywords, ARRAY[]::text[]);
BEGIN
  IF p_org_id IS NULL OR p_source_id IS NULL THEN
    RAISE EXCEPTION 'LISTENING_SOURCE_INACTIVE' USING ERRCODE = 'P0002';
  END IF;
  IF p_item_kind NOT IN ('mention', 'review', 'news', 'owned_comment') THEN
    RAISE EXCEPTION 'LISTENING_INVALID_ITEM_KIND' USING ERRCODE = '22023';
  END IF;
  IF p_sentiment NOT IN ('unclassified', 'positive', 'neutral', 'negative', 'urgent_complaint') THEN
    RAISE EXCEPTION 'LISTENING_INVALID_SENTIMENT' USING ERRCODE = '22023';
  END IF;

  SELECT s.id, s.org_id, s.name, s.spike_threshold
  INTO v_source
  FROM ludy_social.listening_source s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id
  WHERE s.org_id = p_org_id
    AND s.id = p_source_id
    AND s.kind = 'webhook'
    AND s.enabled IS TRUE
    AND s.paused IS FALSE
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(s.org_id, 'social')
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'LISTENING_SOURCE_INACTIVE' USING ERRCODE = 'P0002';
  END IF;

  UPDATE ludy_social.listening_source s
  SET last_event_at = v_now,
      failures = 0,
      last_error = NULL,
      updated_at = v_now
  WHERE s.org_id = p_org_id
    AND s.id = p_source_id;

  INSERT INTO ludy_social.listening_item (
    org_id,
    source_id,
    ingest_channel,
    source_label,
    external_id,
    platform,
    item_kind,
    author_name,
    author_handle,
    title,
    body,
    external_url,
    rating,
    published_at,
    sentiment,
    triage_source,
    matched_keywords,
    status,
    tainted,
    actor_origin,
    ai_grant_id,
    created_by,
    created_at,
    updated_at
  )
  VALUES (
    p_org_id,
    p_source_id,
    'webhook',
    v_source.name,
    p_external_id,
    p_platform,
    p_item_kind,
    p_author_name,
    p_author_handle,
    p_title,
    p_body,
    p_external_url,
    p_rating,
    COALESCE(p_published_at, v_now),
    p_sentiment,
    'rules',
    v_keywords,
    'open',
    true,
    'webhook',
    NULL,
    NULL,
    v_now,
    v_now
  )
  ON CONFLICT (org_id, source_id, external_id) WHERE source_id IS NOT NULL DO NOTHING
  RETURNING id INTO v_item_id;

  IF v_item_id IS NULL THEN
    SELECT i.id INTO v_existing_id
    FROM ludy_social.listening_item i
    WHERE i.org_id = p_org_id
      AND i.source_id = p_source_id
      AND i.external_id = p_external_id
    LIMIT 1;
    item_id := v_existing_id;
    inserted := false;
    urgent := false;
    spiked := false;
    negative_count := 0;
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_sentiment IN ('negative', 'urgent_complaint') THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_neg_count
    FROM ludy_social.listening_item i
    WHERE i.org_id = p_org_id
      AND i.source_id = p_source_id
      AND i.sentiment IN ('negative', 'urgent_complaint')
      AND i.created_at >= v_now - interval '24 hours';
    v_spiked := (v_neg_count = v_source.spike_threshold);
  END IF;

  v_urgent := (p_sentiment = 'urgent_complaint' OR v_spiked);

  INSERT INTO ludy_kernel.audit_event (
    org_id,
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
    p_org_id,
    'system',
    NULL,
    'social.listening.webhook_ingest',
    ludy_kernel.uuid_v7(),
    'ok',
    'social.listening_item',
    v_item_id,
    pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(p_source_id::text || ':' || p_external_id, 'UTF8')),
      'hex'
    ),
    pg_catalog.jsonb_build_object(
      'sourceId', p_source_id,
      'ingestChannel', 'webhook',
      'platform', p_platform,
      'itemKind', p_item_kind,
      'sentiment', p_sentiment,
      'spiked', v_spiked,
      'urgent', v_urgent,
      'negativeCount', v_neg_count
    )
  );

  IF v_urgent THEN
    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (
      p_org_id,
      'social.listening.urgent_alert',
      pg_catalog.jsonb_build_object(
        'item_id', v_item_id,
        'source_id', p_source_id,
        'platform', p_platform,
        'item_kind', p_item_kind,
        'sentiment', p_sentiment,
        'spiked', v_spiked,
        'spike_count', v_neg_count,
        'spike_threshold', v_source.spike_threshold
      ),
      'system'
    )
    RETURNING id INTO v_event_id;
    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
    VALUES (p_org_id, v_event_id);
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;

  item_id := v_item_id;
  inserted := true;
  urgent := v_urgent;
  spiked := v_spiked;
  negative_count := v_neg_count;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION
  ludy_social.listening_webhook_lookup(text),
  ludy_social.listening_webhook_ingest(uuid, uuid, text, text, text, text, text, text, text, text, smallint, timestamptz, text, text[])
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_social.listening_webhook_lookup(text), '
      'ludy_social.listening_webhook_ingest(uuid, uuid, text, text, text, text, text, text, text, text, smallint, timestamptz, text, text[]) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_social.listening_webhook_lookup(text),
  ludy_social.listening_webhook_ingest(uuid, uuid, text, text, text, text, text, text, text, text, smallint, timestamptz, text, text[])
TO ludy_app;

-- ============================================================================
-- 5. Worker-only definers for Slice 2 polling and nightly retention (#9894)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_social.listening_sources_due(
  p_kind text,
  p_limit integer
)
RETURNS TABLE (org_id uuid, source_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_kind NOT IN ('rss', 'owned_mentions') THEN
    RETURN;
  END IF;
  RETURN QUERY
  SELECT s.org_id, s.id AS source_id
  FROM ludy_social.listening_source s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id
  WHERE s.kind = p_kind
    AND s.enabled IS TRUE
    AND s.paused IS FALSE
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(s.org_id, 'social')
    AND (s.last_checked_at IS NULL OR s.last_checked_at <= pg_catalog.now() - interval '15 minutes')
  ORDER BY s.last_checked_at NULLS FIRST, s.id
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

CREATE OR REPLACE FUNCTION ludy_social.listening_items_purge_expired(
  p_keep_days integer,
  p_limit integer
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_days integer := GREATEST(COALESCE(p_keep_days, 90), 1);
  v_lim integer := LEAST(GREATEST(COALESCE(p_limit, 500), 1), 2000);
  v_deleted integer := 0;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SOCIAL_LISTENING_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  WITH doomed AS (
    SELECT i.org_id, i.id
    FROM ludy_social.listening_item i
    WHERE i.created_at < pg_catalog.now() - pg_catalog.make_interval(days => v_days)
    ORDER BY i.created_at, i.id
    LIMIT v_lim
  )
  DELETE FROM ludy_social.listening_item i
  USING doomed d
  WHERE i.org_id = d.org_id AND i.id = d.id;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;

REVOKE ALL ON FUNCTION
  ludy_social.listening_sources_due(text, integer),
  ludy_social.listening_items_purge_expired(integer, integer)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      'ludy_social.listening_sources_due(text, integer), '
      'ludy_social.listening_items_purge_expired(integer, integer) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_social.listening_sources_due(text, integer),
  ludy_social.listening_items_purge_expired(integer, integer)
TO ludy_worker;

-- ============================================================================
-- 6. Extend ludy_social.notification & notification_mute kind CHECK ('listening_urgent')
-- ============================================================================
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['notification', 'notification_mute'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid = pg_catalog.format('ludy_social.%I', t)::regclass
        AND conname = t || '_kind_check'
        AND pg_catalog.pg_get_constraintdef(oid) LIKE '%listening_urgent%'
    ) THEN
      EXECUTE pg_catalog.format('ALTER TABLE ludy_social.%I DROP CONSTRAINT IF EXISTS %I', t, t || '_kind_check');
      EXECUTE pg_catalog.format(
        'ALTER TABLE ludy_social.%I ADD CONSTRAINT %I CHECK (kind IN (''review_requested'', ''decided'', ''failed'', ''needs_attention'', ''channel_expired'', ''comment'', ''client_answer'', ''assigned'', ''review_reminder'', ''feed_paused'', ''mention'', ''publishing_hold'', ''queue_low'', ''weekly_digest'', ''post_outperforming'', ''assignment_due'', ''listening_urgent'')) NOT VALID',
        t, t || '_kind_check'
      );
    END IF;
  END LOOP;
END $$;
ALTER TABLE ludy_social.notification VALIDATE CONSTRAINT notification_kind_check;
ALTER TABLE ludy_social.notification_mute VALIDATE CONSTRAINT notification_mute_kind_check;

-- ============================================================================
-- 7. Restate ludy_kernel.mcp_write_row_ok adding ludy_social.listening_item (INSERT-only)
-- ============================================================================
-- migration-lint: cross-module #9894 mcp_write_row_ok restates the full engage write guard from 20270602030000_ludy_crm_deal_stage_history.sql to allow INSERT-only staging into ludy_social.listening_item under mcp_engage_write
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
        AND p_new ->> 'carrier' = 'ghn'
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
-- migration-lint: cross-module #9894 restated mcp_write_row_ok EXECUTE matrix: revoke from all non-owner roles
REVOKE ALL ON FUNCTION ludy_kernel.mcp_write_row_ok(text, text, text, jsonb, jsonb, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ============================================================================
-- 8. Restate ludy_kernel.org_purge(integer) verbatim from 20270602030000_ludy_crm_deal_stage_history.sql
--    adding ludy_social.listening_item, ludy_social.listening_source_secret, and ludy_social.listening_source.
-- ============================================================================
-- migration-lint: cross-module #9894 org_purge restates the full cross-module table list from 20270602030000_ludy_crm_deal_stage_history.sql to include ludy_social.listening_item, ludy_social.listening_source_secret, and ludy_social.listening_source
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
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.attendance_log', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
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
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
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
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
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
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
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

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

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

-- migration-lint: cross-module #9894 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #9894 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #9894 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #9894 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
