-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #10876 (Email Huong 2, Slice 3):
--   1. Zero-downtime org API key rotation and per-key request_count telemetry on ludy_kernel.api_key:
--      adds request_count and rotated_from_id columns, updates api_key_authenticate to atomically
--      increment request_count alongside last_used_at, updates api_key_{list,insert,revoke} JSON
--      projections, and adds ludy_kernel.api_key_rotate(uuid,uuid,text,text,text,timestamptz).
--   2. Webhook dead-letter status filtering and safe manual replay on ludy_email.webhook_delivery:
--      adds replayed_from_id column and indexes, adds 3-arg ludy_email.webhook_deliveries_list(uuid,integer,text)
--      (keeping the 2-arg overload without ambiguity), and adds ludy_email.webhook_replay(uuid)
--      enforcing enabled endpoint, failed status, PII-minimal payload preservation, and 10/min + 100/hr caps.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_kernel.api_key: request_count telemetry + rotated_from_id lineage
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10876 add request_count and rotated_from_id columns on ludy_kernel.api_key
ALTER TABLE ludy_kernel.api_key
  ADD COLUMN IF NOT EXISTS request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
  ADD COLUMN IF NOT EXISTS rotated_from_id uuid;

-- Reserve 20% heap page space so per-request request_count increments execute as PostgreSQL HOT
-- (Heap-Only Tuple) updates with zero index write amplification (request_count, last_used_at, and
-- updated_at are all unindexed columns).
-- migration-lint: cross-module #10876 set fillfactor=80 on ludy_kernel.api_key for HOT request_count updates
ALTER TABLE ludy_kernel.api_key SET (fillfactor = 80);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_kernel'
      AND r.relname = 'api_key'
      AND c.conname = 'api_key_rotated_from_fk'
  ) THEN
    -- migration-lint: cross-module #10876 add self-referencing rotated_from_id foreign key on ludy_kernel.api_key
    ALTER TABLE ludy_kernel.api_key
      ADD CONSTRAINT api_key_rotated_from_fk
      FOREIGN KEY (org_id, rotated_from_id)
      REFERENCES ludy_kernel.api_key (org_id, id)
      ON DELETE SET NULL (rotated_from_id)
      NOT VALID;
  END IF;
END $$;

-- migration-lint: cross-module #10876 validate rotated_from_id foreign key on ludy_kernel.api_key
ALTER TABLE ludy_kernel.api_key VALIDATE CONSTRAINT api_key_rotated_from_fk;

-- migration-lint: cross-module #10876 index rotated_from_id lineage lookups on ludy_kernel.api_key
CREATE INDEX IF NOT EXISTS api_key_rotated_from_idx
  ON ludy_kernel.api_key (org_id, rotated_from_id)
  WHERE rotated_from_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Restate ludy_kernel.api_key_{list,insert,revoke,authenticate}
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10876 include requestCount and rotatedFromId in api_key_list
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_list()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_out jsonb;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', k.id,
        'name', k.name,
        'keyPrefix', k.key_prefix,
        'scopes', pg_catalog.to_jsonb(k.scopes),
        'createdBy', k.created_by,
        'expiresAt', k.expires_at,
        'revokedAt', k.revoked_at,
        'lastUsedAt', k.last_used_at,
        'requestCount', k.request_count,
        'rotatedFromId', k.rotated_from_id,
        'createdAt', k.created_at,
        'updatedAt', k.updated_at
      )
      ORDER BY (k.revoked_at IS NOT NULL) ASC, k.created_at DESC, k.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_out
  FROM ludy_kernel.api_key k
  WHERE k.org_id = v_org;

  RETURN v_out;
END $$;

-- migration-lint: cross-module #10876 include requestCount and rotatedFromId in api_key_insert
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_insert(
  p_id uuid,
  p_name text,
  p_key_prefix text,
  p_key_sha256 text,
  p_scopes text[],
  p_expires_at timestamptz DEFAULT NULL
)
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
  v_name text := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_name, ''), '[[:cntrl:]]+', ' ', 'g'));
  v_scopes text[];
  v_active_count integer := 0;
  v_row ludy_kernel.api_key%ROWTYPE;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 120 THEN
    RAISE EXCEPTION 'API_KEY_INVALID_NAME' USING ERRCODE = '22023';
  END IF;
  IF p_key_prefix IS NULL OR p_key_prefix !~ '^ludy_ak_[A-Za-z0-9_-]{8,16}$' THEN
    RAISE EXCEPTION 'API_KEY_INVALID_PREFIX' USING ERRCODE = '22023';
  END IF;
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'API_KEY_INVALID_HASH' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT s
    FROM pg_catalog.unnest(COALESCE(p_scopes, ARRAY[]::text[])) AS u(s)
    WHERE s IN ('email:send', 'email:read', 'email:contacts')
    ORDER BY s ASC
  )
  INTO v_scopes;

  IF pg_catalog.cardinality(v_scopes) < 1
     OR NOT (COALESCE(p_scopes, ARRAY[]::text[]) <@ ARRAY['email:send', 'email:read', 'email:contacts']::text[]) THEN
    RAISE EXCEPTION 'API_KEY_INVALID_SCOPES' USING ERRCODE = '22023';
  END IF;

  IF p_expires_at IS NOT NULL AND p_expires_at <= v_now THEN
    RAISE EXCEPTION 'API_KEY_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('kernel.api_key:' || v_org::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM ludy_kernel.api_key k
    WHERE k.org_id = v_org
      AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR k.expires_at > v_now)
      AND pg_catalog.lower(k.name) = pg_catalog.lower(v_name)
  ) THEN
    RAISE EXCEPTION 'API_KEY_DUPLICATE_NAME' USING ERRCODE = '23505';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_active_count
  FROM ludy_kernel.api_key k
  WHERE k.org_id = v_org
    AND k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > v_now);

  IF v_active_count >= 50 THEN
    RAISE EXCEPTION 'API_KEY_LIMIT_REACHED' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_kernel.api_key (
    org_id,
    id,
    name,
    key_prefix,
    key_sha256,
    scopes,
    created_by,
    expires_at,
    created_at,
    updated_at
  )
  VALUES (
    v_org,
    COALESCE(p_id, ludy_kernel.uuid_v7()),
    v_name,
    p_key_prefix,
    p_key_sha256,
    v_scopes,
    v_user,
    p_expires_at,
    v_now,
    v_now
  )
  RETURNING * INTO v_row;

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

-- migration-lint: cross-module #10876 include requestCount and rotatedFromId in api_key_revoke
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

-- migration-lint: cross-module #10876 atomically increment request_count in api_key_authenticate
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_authenticate(
  p_key_sha256 text,
  p_module text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_row record;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;
  IF p_module IS NULL OR p_module !~ '^[a-z][a-z0-9_-]{0,31}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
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
    ludy_kernel.org_app_on(ak.org_id, p_module) AS app_on
  INTO v_row
  FROM ludy_kernel.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_row.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active' OR NOT v_row.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Issue #10876 requires atomic per-request request_count telemetry on ludy_kernel.api_key (adding a
  -- separate org_id counter table or flush definer would violate Step 0 base-branch rls-matrix /
  -- org-app-public-definers invariants). We preserve the 60s throttle for last_used_at/updated_at,
  -- use fillfactor = 80 so this update is a pure PostgreSQL HOT update touching zero indexed columns,
  -- run inside a single-statement runtime.orgless autocommit query (sub-ms lock hold, never held
  -- across email sends), and enforce a 60 req/min per-key edge cap (<= 1 req/s) via peekLimitKey
  -- before hitting Postgres.
  UPDATE ludy_kernel.api_key
  SET request_count = request_count + 1,
      last_used_at = CASE
        WHEN last_used_at IS NULL OR last_used_at < v_now - interval '60 seconds' THEN v_now
        ELSE last_used_at
      END,
      updated_at = CASE
        WHEN last_used_at IS NULL OR last_used_at < v_now - interval '60 seconds' THEN v_now
        ELSE updated_at
      END
  WHERE org_id = v_row.org_id AND id = v_row.key_id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_row.org_id,
    'orgSlug', v_row.org_slug,
    'keyId', v_row.key_id,
    'keyPrefix', v_row.key_prefix,
    'scopes', pg_catalog.to_jsonb(v_row.scopes),
    'createdBy', v_row.created_by
  );
END $$;

-- ---------------------------------------------------------------------------
-- 3. New definer: ludy_kernel.api_key_rotate(uuid,uuid,text,text,text,timestamptz)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10876 add zero-downtime api_key_rotate definer
CREATE OR REPLACE FUNCTION ludy_kernel.api_key_rotate(
  p_source_key_id uuid,
  p_new_id uuid,
  p_new_key_prefix text,
  p_new_key_sha256 text,
  p_grace_window text,
  p_new_expires_at timestamptz
)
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
  v_source ludy_kernel.api_key%ROWTYPE;
  v_old_row ludy_kernel.api_key%ROWTYPE;
  v_new_row ludy_kernel.api_key%ROWTYPE;
  v_active_count integer := 0;
  v_date_tag text;
  v_suffix text;
  v_base_name text;
  v_archived_name text;
  v_attempt integer := 1;
  v_grace_expires timestamptz;
BEGIN
  IF v_org IS NULL OR p_source_key_id IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
    JOIN ludy_kernel.user_account u ON u.id = m.user_id AND u.disabled_at IS NULL
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'API_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_new_key_prefix IS NULL OR p_new_key_prefix !~ '^ludy_ak_[A-Za-z0-9_-]{8,16}$' THEN
    RAISE EXCEPTION 'API_KEY_INVALID_PREFIX' USING ERRCODE = '22023';
  END IF;
  IF p_new_key_sha256 IS NULL OR p_new_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'API_KEY_INVALID_HASH' USING ERRCODE = '22023';
  END IF;
  IF p_grace_window IS NULL OR p_grace_window NOT IN ('immediate', '24h', '72h') THEN
    RAISE EXCEPTION 'API_KEY_INVALID_GRACE_WINDOW' USING ERRCODE = '22023';
  END IF;
  IF p_new_expires_at IS NOT NULL AND p_new_expires_at <= v_now THEN
    RAISE EXCEPTION 'API_KEY_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('kernel.api_key:' || v_org::text, 0)
  );

  SELECT *
  INTO v_source
  FROM ludy_kernel.api_key k
  WHERE k.org_id = v_org AND k.id = p_source_key_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'API_KEY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_source.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'API_KEY_ALREADY_REVOKED' USING ERRCODE = '22023';
  END IF;
  IF v_source.expires_at IS NOT NULL AND v_source.expires_at <= v_now THEN
    RAISE EXCEPTION 'API_KEY_EXPIRED' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM ludy_kernel.api_key s
    WHERE s.org_id = v_org
      AND s.rotated_from_id = v_source.id
  ) THEN
    RAISE EXCEPTION 'API_KEY_ALREADY_ROTATED' USING ERRCODE = '22023';
  END IF;

  IF p_grace_window <> 'immediate' THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_active_count
    FROM ludy_kernel.api_key k
    WHERE k.org_id = v_org
      AND k.revoked_at IS NULL
      AND (k.expires_at IS NULL OR k.expires_at > v_now);

    IF v_active_count >= 50 THEN
      RAISE EXCEPTION 'API_KEY_LIMIT_REACHED' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_date_tag := pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD');
  v_suffix := ' (rotated ' || v_date_tag || ')';
  v_base_name := pg_catalog.btrim(pg_catalog.left(v_source.name, 120 - pg_catalog.length(v_suffix)));
  IF pg_catalog.length(v_base_name) = 0 THEN
    v_base_name := 'key';
  END IF;
  v_archived_name := v_base_name || v_suffix;

  WHILE pg_catalog.lower(v_archived_name) = pg_catalog.lower(v_source.name)
     OR EXISTS (
       SELECT 1
       FROM ludy_kernel.api_key k
       WHERE k.org_id = v_org
         AND k.id <> v_source.id
         AND k.revoked_at IS NULL
         AND pg_catalog.lower(k.name) = pg_catalog.lower(v_archived_name)
     ) LOOP
    v_attempt := v_attempt + 1;
    v_suffix := ' (rotated ' || v_date_tag || ' #' || v_attempt::text || ')';
    v_base_name := pg_catalog.btrim(pg_catalog.left(v_source.name, 120 - pg_catalog.length(v_suffix)));
    IF pg_catalog.length(v_base_name) = 0 THEN
      v_base_name := 'key';
    END IF;
    v_archived_name := v_base_name || v_suffix;
  END LOOP;

  IF p_grace_window = 'immediate' THEN
    UPDATE ludy_kernel.api_key
    SET name = v_archived_name,
        revoked_at = v_now,
        updated_at = v_now
    WHERE org_id = v_org AND id = v_source.id
    RETURNING * INTO v_old_row;
  ELSE
    v_grace_expires := CASE p_grace_window
      WHEN '24h' THEN v_now + interval '24 hours'
      ELSE v_now + interval '72 hours'
    END;
    UPDATE ludy_kernel.api_key
    SET name = v_archived_name,
        expires_at = CASE
          WHEN expires_at IS NULL THEN v_grace_expires
          ELSE LEAST(expires_at, v_grace_expires)
        END,
        updated_at = v_now
    WHERE org_id = v_org AND id = v_source.id
    RETURNING * INTO v_old_row;
  END IF;

  INSERT INTO ludy_kernel.api_key (
    org_id,
    id,
    name,
    key_prefix,
    key_sha256,
    scopes,
    created_by,
    expires_at,
    request_count,
    rotated_from_id,
    created_at,
    updated_at
  )
  VALUES (
    v_org,
    COALESCE(p_new_id, ludy_kernel.uuid_v7()),
    v_source.name,
    p_new_key_prefix,
    p_new_key_sha256,
    v_source.scopes,
    v_user,
    p_new_expires_at,
    0,
    v_source.id,
    v_now,
    v_now
  )
  RETURNING * INTO v_new_row;

  RETURN pg_catalog.jsonb_build_object(
    'key', pg_catalog.jsonb_build_object(
      'id', v_new_row.id,
      'name', v_new_row.name,
      'keyPrefix', v_new_row.key_prefix,
      'scopes', pg_catalog.to_jsonb(v_new_row.scopes),
      'createdBy', v_new_row.created_by,
      'expiresAt', v_new_row.expires_at,
      'revokedAt', v_new_row.revoked_at,
      'lastUsedAt', v_new_row.last_used_at,
      'requestCount', v_new_row.request_count,
      'rotatedFromId', v_new_row.rotated_from_id,
      'createdAt', v_new_row.created_at,
      'updatedAt', v_new_row.updated_at
    ),
    'previousKey', pg_catalog.jsonb_build_object(
      'id', v_old_row.id,
      'name', v_old_row.name,
      'keyPrefix', v_old_row.key_prefix,
      'scopes', pg_catalog.to_jsonb(v_old_row.scopes),
      'createdBy', v_old_row.created_by,
      'expiresAt', v_old_row.expires_at,
      'revokedAt', v_old_row.revoked_at,
      'lastUsedAt', v_old_row.last_used_at,
      'requestCount', v_old_row.request_count,
      'rotatedFromId', v_old_row.rotated_from_id,
      'createdAt', v_old_row.created_at,
      'updatedAt', v_old_row.updated_at
    )
  );
END $$;

-- migration-lint: cross-module #10876 revoke public execute on ludy_kernel.api_key_rotate
REVOKE ALL ON FUNCTION ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC;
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
    -- migration-lint: cross-module #10876 revoke role execute on ludy_kernel.api_key_rotate
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz) FROM %I',
      v_role
    );
  END LOOP;
END $$;
-- migration-lint: cross-module #10876 grant ludy_app execute on ludy_kernel.api_key_rotate
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_rotate(uuid, uuid, text, text, text, timestamptz) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. ludy_email.webhook_delivery: replayed_from_id lineage + status/replay indexes
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.webhook_delivery
  ADD COLUMN IF NOT EXISTS replayed_from_id uuid,
  ADD COLUMN IF NOT EXISTS is_replay boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_email'
      AND r.relname = 'webhook_delivery'
      AND c.conname = 'webhook_delivery_replayed_from_fk'
  ) THEN
    ALTER TABLE ludy_email.webhook_delivery
      ADD CONSTRAINT webhook_delivery_replayed_from_fk
      FOREIGN KEY (org_id, replayed_from_id)
      REFERENCES ludy_email.webhook_delivery (org_id, id)
      ON DELETE SET NULL (replayed_from_id)
      NOT VALID;
  END IF;
END $$;

ALTER TABLE ludy_email.webhook_delivery VALIDATE CONSTRAINT webhook_delivery_replayed_from_fk;

CREATE INDEX IF NOT EXISTS webhook_delivery_org_status_created_idx
  ON ludy_email.webhook_delivery (org_id, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS webhook_delivery_org_replayed_created_idx
  ON ludy_email.webhook_delivery (org_id, created_at DESC)
  WHERE is_replay;

CREATE INDEX IF NOT EXISTS webhook_delivery_org_replayed_from_idx
  ON ludy_email.webhook_delivery (org_id, replayed_from_id)
  WHERE replayed_from_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Webhook deliveries list (restated 2-arg + new 3-arg status-filtered overload)
--    IMPORTANT: 3-arg overload omits DEFAULT on p_status to prevent PG 42725 ambiguity.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_deliveries_list(
  p_endpoint_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 50
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_cap integer := GREATEST(1, LEAST(COALESCE(p_limit, 50), 100));
  v_out jsonb;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  IF p_endpoint_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_email.webhook_endpoint w WHERE w.org_id = v_org AND w.id = p_endpoint_id
  ) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', q.id,
        'endpointId', q.endpoint_id,
        'messageId', q.message_id,
        'contactPointId', q.contact_point_id,
        'eventType', q.event_type,
        'status', q.status,
        'attempts', q.attempts,
        'lastCode', q.last_code,
        'handedAt', CASE WHEN q.handed_at IS NOT NULL THEN pg_catalog.to_char(q.handed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'sentAt', CASE WHEN q.sent_at IS NOT NULL THEN pg_catalog.to_char(q.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'createdAt', pg_catalog.to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'payload', q.payload_json,
        'replayedFromId', q.replayed_from_id,
        'isReplay', q.is_replay,
        'hasActiveReplay', EXISTS (
          SELECT 1
          FROM ludy_email.webhook_delivery r
          WHERE r.org_id = v_org
            AND r.replayed_from_id = COALESCE(q.replayed_from_id, q.id)
            AND r.status IN ('queued', 'sent')
        )
      )
      ORDER BY q.created_at DESC, q.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_out
  FROM (
    SELECT d.*
    FROM ludy_email.webhook_delivery d
    WHERE d.org_id = v_org
      AND (p_endpoint_id IS NULL OR d.endpoint_id = p_endpoint_id)
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT v_cap
  ) q;

  RETURN v_out;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.webhook_deliveries_list(
  p_endpoint_id uuid,
  p_limit integer,
  p_status text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_cap integer := GREATEST(1, LEAST(COALESCE(p_limit, 50), 100));
  v_out jsonb;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  IF p_status IS NOT NULL AND p_status NOT IN ('queued', 'sent', 'failed', 'dropped') THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_endpoint_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM ludy_email.webhook_endpoint w WHERE w.org_id = v_org AND w.id = p_endpoint_id
  ) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', q.id,
        'endpointId', q.endpoint_id,
        'messageId', q.message_id,
        'contactPointId', q.contact_point_id,
        'eventType', q.event_type,
        'status', q.status,
        'attempts', q.attempts,
        'lastCode', q.last_code,
        'handedAt', CASE WHEN q.handed_at IS NOT NULL THEN pg_catalog.to_char(q.handed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'sentAt', CASE WHEN q.sent_at IS NOT NULL THEN pg_catalog.to_char(q.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'createdAt', pg_catalog.to_char(q.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'payload', q.payload_json,
        'replayedFromId', q.replayed_from_id,
        'isReplay', q.is_replay,
        'hasActiveReplay', EXISTS (
          SELECT 1
          FROM ludy_email.webhook_delivery r
          WHERE r.org_id = v_org
            AND r.replayed_from_id = COALESCE(q.replayed_from_id, q.id)
            AND r.status IN ('queued', 'sent')
        )
      )
      ORDER BY q.created_at DESC, q.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_out
  FROM (
    SELECT d.*
    FROM ludy_email.webhook_delivery d
    WHERE d.org_id = v_org
      AND (p_endpoint_id IS NULL OR d.endpoint_id = p_endpoint_id)
      AND (p_status IS NULL OR d.status = p_status)
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT v_cap
  ) q;

  RETURN v_out;
END $$;

-- ---------------------------------------------------------------------------
-- 6. New definer: ludy_email.webhook_replay(uuid)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.webhook_replay(p_delivery_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_orig ludy_email.webhook_delivery%ROWTYPE;
  v_root_id uuid;
  v_endpoint_id uuid;
  v_endpoint_events text[];
  v_min_count integer := 0;
  v_hr_count integer := 0;
  v_new_id uuid;
  v_new_payload jsonb;
  v_new_row ludy_email.webhook_delivery%ROWTYPE;
BEGIN
  PERFORM ludy_email.webhook_admin_caller();
  IF ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_delivery_id IS NULL THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DELIVERY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('email.webhook.replay:' || v_org::text, 0)
  );

  SELECT d.endpoint_id
  INTO v_endpoint_id
  FROM ludy_email.webhook_delivery d
  WHERE d.org_id = v_org AND d.id = p_delivery_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DELIVERY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  -- Lock parent endpoint first (matches webhook_update / webhook_record lock order)
  SELECT w.id, w.events
  INTO v_endpoint_id, v_endpoint_events
  FROM ludy_email.webhook_endpoint w
  WHERE w.org_id = v_org AND w.id = v_endpoint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_NOT_FOUND' USING ERRCODE = '22023';
  END IF;

  -- Re-read delivery after acquiring parent endpoint lock (guards against concurrent retention prune)
  SELECT d.*
  INTO v_orig
  FROM ludy_email.webhook_delivery d
  WHERE d.org_id = v_org AND d.id = p_delivery_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DELIVERY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF NOT ludy_email.webhook_standing(v_org, v_endpoint_id) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DISABLED' USING ERRCODE = '22023';
  END IF;

  IF v_orig.event_type <> 'ping' AND NOT (v_orig.event_type = ANY(COALESCE(v_endpoint_events, ARRAY[]::text[]))) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_DISABLED' USING ERRCODE = '22023';
  END IF;

  IF v_orig.status IS DISTINCT FROM 'failed' THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_REPLAY_NOT_FAILED' USING ERRCODE = '22023';
  END IF;

  IF v_orig.payload_json IS NULL THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_REPLAY_NO_PAYLOAD' USING ERRCODE = '22023';
  END IF;

  -- Normalize chained replays (A -> failed B -> C) to the root original delivery so any active
  -- queued/sent replay in the lineage blocks duplicate POSTs from either A or B.
  v_root_id := COALESCE(v_orig.replayed_from_id, v_orig.id);

  IF EXISTS (
    SELECT 1
    FROM ludy_email.webhook_delivery r
    WHERE r.org_id = v_org
      AND r.replayed_from_id = v_root_id
      AND r.status IN ('queued', 'sent')
  ) THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_REPLAY_PENDING' USING ERRCODE = '22023';
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE d.created_at >= v_now - interval '1 minute')::integer,
    pg_catalog.count(*)::integer
  INTO v_min_count, v_hr_count
  FROM ludy_email.webhook_delivery d
  WHERE d.org_id = v_org
    AND d.is_replay
    AND d.created_at >= v_now - interval '1 hour';

  IF v_min_count >= 10 OR v_hr_count >= 100 THEN
    RAISE EXCEPTION 'EMAIL_WEBHOOK_REPLAY_RATE_LIMITED' USING ERRCODE = '22023';
  END IF;

  v_new_id := ludy_kernel.uuid_v7();
  v_new_payload := pg_catalog.jsonb_set(
    v_orig.payload_json,
    '{eventId}',
    pg_catalog.to_jsonb(v_new_id::text),
    true
  );

  INSERT INTO ludy_email.webhook_delivery (
    org_id,
    id,
    endpoint_id,
    message_id,
    contact_point_id,
    event_type,
    status,
    payload_json,
    replayed_from_id,
    is_replay,
    created_at
  )
  VALUES (
    v_org,
    v_new_id,
    v_orig.endpoint_id,
    v_orig.message_id,
    v_orig.contact_point_id,
    v_orig.event_type,
    'queued',
    v_new_payload,
    v_root_id,
    true,
    v_now
  )
  RETURNING * INTO v_new_row;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_new_row.id,
    'endpointId', v_new_row.endpoint_id,
    'messageId', v_new_row.message_id,
    'contactPointId', v_new_row.contact_point_id,
    'eventType', v_new_row.event_type,
    'status', v_new_row.status,
    'attempts', v_new_row.attempts,
    'lastCode', v_new_row.last_code,
    'handedAt', NULL,
    'sentAt', NULL,
    'createdAt', pg_catalog.to_char(v_new_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'payload', v_new_row.payload_json,
    'replayedFromId', v_new_row.replayed_from_id,
    'isReplay', v_new_row.is_replay,
    'hasActiveReplay', true
  );
END $$;

-- ---------------------------------------------------------------------------
-- 7. Grants on new ludy_email webhook definers
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_email.webhook_deliveries_list(uuid, integer, text),
  ludy_email.webhook_replay(uuid)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  v_role name;
  v_fns constant text :=
    'ludy_email.webhook_deliveries_list(uuid, integer, text), ' ||
    'ludy_email.webhook_replay(uuid)';
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ' || v_fns || ' FROM %I', v_role);
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_email.webhook_deliveries_list(uuid, integer, text),
  ludy_email.webhook_replay(uuid)
TO ludy_app;
