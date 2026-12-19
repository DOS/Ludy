-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #10368 (External Email API v1, Slice 1): unified organization API keys
-- (ludy_kernel.api_key) stored as definer-only machinery (SHA-256 digests only,
-- never cleartext secrets) and SECURITY DEFINER management + authentication helpers.
-- Existing ludy_sign.api_key and /api/v1/sign/* remain untouched and backwards-compatible.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Machinery table: ludy_kernel.api_key (definer-only, zero runtime grants)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_kernel.api_key (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  key_prefix text NOT NULL CHECK (key_prefix ~ '^ludy_ak_[A-Za-z0-9_-]{8,16}$'),
  key_sha256 text NOT NULL UNIQUE CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (
    pg_catalog.cardinality(scopes) >= 1
    AND scopes <@ ARRAY['email:send', 'email:read', 'email:contacts']::text[]
  ),
  created_by uuid REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS api_key_org_created_idx
  ON ludy_kernel.api_key (org_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS api_key_created_by_idx
  ON ludy_kernel.api_key (created_by)
  WHERE created_by IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS api_key_org_active_name_uidx
  ON ludy_kernel.api_key (org_id, pg_catalog.lower(name))
  WHERE revoked_at IS NULL;

ALTER TABLE ludy_kernel.api_key ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_kernel.api_key FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON ludy_kernel.api_key FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_kernel.api_key');

-- ---------------------------------------------------------------------------
-- 2. Authenticated owner/admin management definers for ludy_kernel.api_key
-- ---------------------------------------------------------------------------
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

REVOKE ALL ON FUNCTION ludy_kernel.api_key_list() FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.api_key_list() FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_list() TO ludy_tenant;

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
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.api_key_insert(uuid, text, text, text, text[], timestamptz) FROM PUBLIC;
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
      'REVOKE ALL ON FUNCTION ludy_kernel.api_key_insert(uuid, text, text, text, text[], timestamptz) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_insert(uuid, text, text, text, text[], timestamptz) TO ludy_app;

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
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoke(uuid) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.api_key_revoke(uuid) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_revoke(uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. Orgless SECURITY DEFINER authentication lookup (ludy_app only)
--    Verifies digest, active non-expired key, active tenant, and org_app_on(org_id, p_module),
--    updating last_used_at with a 60s throttle to avoid hot-row write amplification.
-- ---------------------------------------------------------------------------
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

  IF v_row.last_used_at IS NULL OR v_row.last_used_at < v_now - interval '60 seconds' THEN
    UPDATE ludy_kernel.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_row.org_id AND id = v_row.key_id;
  END IF;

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

REVOKE ALL ON FUNCTION ludy_kernel.api_key_authenticate(text, text) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.api_key_authenticate(text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.api_key_authenticate(text, text) TO ludy_app;
