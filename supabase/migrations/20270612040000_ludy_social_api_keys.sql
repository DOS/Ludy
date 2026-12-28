-- SPDX-License-Identifier: AGPL-3.0-only
-- Scoped organization API keys for /api/v1/social/* external REST endpoints (#13453):
-- definer-only machinery table ludy_social.api_key storing SHA-256 digests only,
-- owner/admin management definers, orgless SECURITY DEFINER procedures for the
-- 5 /api/v1/social/* routes (with org_app_on('social') opaque 404 gating), and
-- ludy_kernel.org_purge update to delete ludy_social.api_key on org purge.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Machinery table: ludy_social.api_key (definer-only, zero runtime grants)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_social.api_key (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  key_prefix text NOT NULL CHECK (key_prefix ~ '^ludy_sk_[A-Za-z0-9_-]{8,16}$'),
  key_sha256 text NOT NULL UNIQUE CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (
    pg_catalog.cardinality(scopes) >= 1
    AND scopes <@ ARRAY['social:read', 'social:media', 'social:draft', 'social:publish']::text[]
  ),
  allowed_channel_set_ids uuid[] CHECK (
    allowed_channel_set_ids IS NULL
    OR (pg_catalog.cardinality(allowed_channel_set_ids) >= 1 AND pg_catalog.cardinality(allowed_channel_set_ids) <= 50)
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
  ON ludy_social.api_key (org_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS api_key_org_active_name_uidx
  ON ludy_social.api_key (org_id, pg_catalog.lower(pg_catalog.btrim(name)))
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS api_key_created_by_idx
  ON ludy_social.api_key (created_by)
  WHERE created_by IS NOT NULL;

ALTER TABLE ludy_social.api_key ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_social.api_key FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
SELECT ludy_kernel.agent_write_guard_install('ludy_social.api_key');

-- ---------------------------------------------------------------------------
-- 2. Authenticated owner/admin management definers for ludy_social.api_key
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.api_key_list()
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
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'social') THEN
    RAISE EXCEPTION 'SOCIAL_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', k.id,
        'name', k.name,
        'keyPrefix', k.key_prefix,
        'scopes', pg_catalog.to_jsonb(k.scopes),
        'allowedChannelSetIds', CASE WHEN k.allowed_channel_set_ids IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(k.allowed_channel_set_ids) END,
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
  FROM ludy_social.api_key k
  WHERE k.org_id = v_org;

  RETURN v_out;
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_list()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_list() TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_social.api_key_insert(
  p_id uuid,
  p_name text,
  p_key_prefix text,
  p_key_sha256 text,
  p_scopes text[],
  p_allowed_channel_set_ids uuid[] DEFAULT NULL,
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
  v_set_ids uuid[];
  v_found_sets integer := 0;
  v_active_count integer := 0;
  v_row ludy_social.api_key%ROWTYPE;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'social') THEN
    RAISE EXCEPTION 'SOCIAL_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 120 THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_NAME' USING ERRCODE = '22023';
  END IF;
  IF p_key_prefix IS NULL OR p_key_prefix !~ '^ludy_sk_[A-Za-z0-9_-]{8,16}$' THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_PREFIX' USING ERRCODE = '22023';
  END IF;
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_HASH' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT s
    FROM pg_catalog.unnest(COALESCE(p_scopes, ARRAY[]::text[])) AS u(s)
    WHERE s IN ('social:read', 'social:media', 'social:draft', 'social:publish')
    ORDER BY s ASC
  )
  INTO v_scopes;

  IF pg_catalog.cardinality(v_scopes) < 1
     OR NOT (COALESCE(p_scopes, ARRAY[]::text[]) <@ ARRAY['social:read', 'social:media', 'social:draft', 'social:publish']::text[]) THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_SCOPES' USING ERRCODE = '22023';
  END IF;

  IF p_allowed_channel_set_ids IS NOT NULL AND pg_catalog.cardinality(p_allowed_channel_set_ids) > 0 THEN
    SELECT ARRAY(
      SELECT DISTINCT sid
      FROM pg_catalog.unnest(p_allowed_channel_set_ids) AS u(sid)
      WHERE sid IS NOT NULL
      ORDER BY sid ASC
    )
    INTO v_set_ids;
    IF pg_catalog.cardinality(v_set_ids) > 50 THEN
      RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_CHANNEL_SETS' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.cardinality(v_set_ids) = 0 THEN
      v_set_ids := NULL;
    ELSE
      SELECT pg_catalog.count(*)::integer
      INTO v_found_sets
      FROM ludy_social.channel_set cs
      WHERE cs.org_id = v_org AND cs.id = ANY (v_set_ids);
      IF v_found_sets <> pg_catalog.cardinality(v_set_ids) THEN
        RAISE EXCEPTION 'SOCIAL_CHANNEL_SET_NOT_FOUND' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  ELSE
    v_set_ids := NULL;
  END IF;

  IF p_expires_at IS NOT NULL AND p_expires_at <= v_now THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('social.api_key:' || v_org::text, 0)
  );

  SELECT pg_catalog.count(*)::integer
  INTO v_active_count
  FROM ludy_social.api_key k
  WHERE k.org_id = v_org
    AND k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > v_now);

  IF v_active_count >= 50 THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_LIMIT_REACHED' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_social.api_key (
    org_id,
    id,
    name,
    key_prefix,
    key_sha256,
    scopes,
    allowed_channel_set_ids,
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
    v_set_ids,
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
    'allowedChannelSetIds', CASE WHEN v_row.allowed_channel_set_ids IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(v_row.allowed_channel_set_ids) END,
    'createdBy', v_row.created_by,
    'expiresAt', v_row.expires_at,
    'revokedAt', v_row.revoked_at,
    'lastUsedAt', v_row.last_used_at,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_insert(uuid, text, text, text, text[], uuid[], timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_insert(uuid, text, text, text, text[], uuid[], timestamptz)
  TO ludy_app, ludy_worker;

CREATE OR REPLACE FUNCTION ludy_social.api_key_revoke(p_key_id uuid)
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
  v_row ludy_social.api_key%ROWTYPE;
BEGIN
  IF v_org IS NULL OR p_key_id IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'social') THEN
    RAISE EXCEPTION 'SOCIAL_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'SOCIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_social.api_key
  SET revoked_at = COALESCE(revoked_at, v_now),
      updated_at = v_now
  WHERE org_id = v_org AND id = p_key_id
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SOCIAL_API_KEY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'keyPrefix', v_row.key_prefix,
    'scopes', pg_catalog.to_jsonb(v_row.scopes),
    'allowedChannelSetIds', CASE WHEN v_row.allowed_channel_set_ids IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(v_row.allowed_channel_set_ids) END,
    'createdBy', v_row.created_by,
    'expiresAt', v_row.expires_at,
    'revokedAt', v_row.revoked_at,
    'lastUsedAt', v_row.last_used_at,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_revoke(uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_revoke(uuid)
  TO ludy_app, ludy_worker;

-- ---------------------------------------------------------------------------
-- 3. Orgless SECURITY DEFINER procedures for /api/v1/social/* (ludy_app only)
--    Every orgless lookup checks ludy_kernel.org_app_on(ak.org_id, 'social').
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_social.api_key_authenticate(p_key_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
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

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    ak.allowed_channel_set_ids,
    ak.created_by,
    t.slug AS org_slug,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_row
  FROM ludy_social.api_key ak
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

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_row.org_id,
    'orgSlug', v_row.org_slug,
    'keyId', v_row.key_id,
    'keyPrefix', v_row.key_prefix,
    'scopes', pg_catalog.to_jsonb(v_row.scopes),
    'allowedChannelSetIds', CASE WHEN v_row.allowed_channel_set_ids IS NULL THEN '[]'::jsonb ELSE pg_catalog.to_jsonb(v_row.allowed_channel_set_ids) END,
    'createdBy', v_row.created_by
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_authenticate(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_authenticate(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_channels_list(p_key_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_allowed_conns uuid[];
  v_items jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    ak.allowed_channel_set_ids,
    ak.last_used_at,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF NOT ('social:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  IF v_ak.allowed_channel_set_ids IS NOT NULL THEN
    SELECT COALESCE(ARRAY(
      SELECT DISTINCT cid
      FROM ludy_social.channel_set cs
      CROSS JOIN LATERAL pg_catalog.unnest(cs.connection_ids) AS u(cid)
      WHERE cs.org_id = v_ak.org_id
        AND cs.id = ANY (v_ak.allowed_channel_set_ids)
    ), ARRAY[]::uuid[])
    INTO v_allowed_conns;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', cc.id,
        'provider', cc.provider,
        'displayName', cc.display_name,
        'status', cc.status,
        'fourEyes', COALESCE(cp.four_eyes, false),
        'clientApproval', COALESCE(cp.client_approval, false),
        'approvalsRequired', COALESCE(cp.approvals_required, 1)
      )
      ORDER BY cc.connected_at ASC, cc.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM ludy_kernel.channel_connection cc
  LEFT JOIN ludy_social.channel_policy cp
    ON cp.org_id = cc.org_id AND cp.channel_connection_id = cc.id
  WHERE cc.org_id = v_ak.org_id
    AND cc.status <> 'revoked'
    AND cc.provider IN ('sandbox', 'facebook_page', 'instagram', 'zalo_oa', 'tiktok', 'youtube', 'threads', 'linkedin', 'linkedin_page', 'x', 'bluesky', 'google_business', 'telegram', 'mastodon', 'pinterest', 'discord', 'wordpress')
    AND (v_ak.allowed_channel_set_ids IS NULL OR cc.id = ANY (v_allowed_conns));

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'items', v_items
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_channels_list(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_channels_list(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_channel_sets_list(p_key_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_items jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    ak.allowed_channel_set_ids,
    ak.last_used_at,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF NOT ('social:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', cs.id,
        'name', cs.name,
        'connectionIds', COALESCE(
          (
            SELECT pg_catalog.jsonb_agg(u.cid ORDER BY u.ord ASC)
            FROM pg_catalog.unnest(cs.connection_ids) WITH ORDINALITY AS u(cid, ord)
            JOIN ludy_kernel.channel_connection cc
              ON cc.org_id = v_ak.org_id
             AND cc.id = u.cid
             AND cc.status <> 'revoked'
             AND cc.provider IN ('sandbox', 'facebook_page', 'instagram', 'zalo_oa', 'tiktok', 'youtube', 'threads', 'linkedin', 'linkedin_page', 'x', 'bluesky', 'google_business', 'telegram', 'mastodon', 'pinterest', 'discord', 'wordpress')
          ),
          '[]'::jsonb
        )
      )
      ORDER BY pg_catalog.lower(cs.name) ASC, cs.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM ludy_social.channel_set cs
  WHERE cs.org_id = v_ak.org_id
    AND (v_ak.allowed_channel_set_ids IS NULL OR cs.id = ANY (v_ak.allowed_channel_set_ids));

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'items', v_items
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_channel_sets_list(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_channel_sets_list(text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_media_admit(
  p_key_sha256 text,
  p_size_bytes bigint,
  p_sha256 text,
  p_limit_bytes bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_existing record;
  v_used numeric := 0;
  v_wait integer := NULL;
  v_hard_raw text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('ludy_billing.storage_quota_hard', true)), '');
  v_soft_raw text := NULLIF(pg_catalog.btrim(pg_catalog.current_setting('ludy_billing.storage_quota_soft', true)), '');
  v_hard_bytes bigint := NULL;
  v_soft_bytes bigint := NULL;
  v_current_storage bigint := 0;
  v_projected_storage bigint := 0;
  v_period text;
  v_event_id uuid;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    ak.last_used_at,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF NOT ('social:media' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_size_bytes IS NULL OR p_size_bytes < 1 OR p_limit_bytes IS NULL OR p_limit_bytes < 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid upload size');
  END IF;

  IF p_sha256 IS NOT NULL AND p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid file SHA-256');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy.upload_limit:' || v_ak.org_id::text, 0)
  );

  IF p_sha256 IS NOT NULL THEN
    SELECT f.id, f.source, f.original_deleted_at
    INTO v_existing
    FROM ludy_kernel.file f
    WHERE f.org_id = v_ak.org_id
      AND f.sha256 = p_sha256
    LIMIT 1;
    IF FOUND THEN
      IF v_existing.source <> 'social' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'FILE_IS_DOCUMENT',
          'httpStatus', 409,
          'message', 'File already exists in this workspace under another source'
        );
      END IF;
      IF v_existing.original_deleted_at IS NULL THEN
        RETURN pg_catalog.jsonb_build_object('status', 'ok', 'counted', false);
      END IF;
    END IF;
  END IF;

  IF v_hard_raw IS NOT NULL AND v_hard_raw ~ '^[0-9]+$' THEN
    v_hard_bytes := v_hard_raw::bigint;
  END IF;
  IF v_soft_raw IS NOT NULL AND v_soft_raw ~ '^[0-9]+$' THEN
    v_soft_bytes := v_soft_raw::bigint;
  END IF;

  IF v_hard_bytes IS NOT NULL OR v_soft_bytes IS NOT NULL THEN
    SELECT (
      COALESCE((SELECT pg_catalog.sum(f.size_bytes) FROM ludy_kernel.file f WHERE f.org_id = v_ak.org_id AND f.original_deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(ca.size_bytes) FROM ludy_kernel.conversation_attachment ca WHERE ca.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(mc.size_bytes) FROM ludy_kernel.member_coworker_attachment mc WHERE mc.org_id = v_ak.org_id AND mc.deleted_at IS NULL), 0)
      + COALESCE((SELECT pg_catalog.sum(na.size_bytes) FROM ludy_notes.attachment na WHERE na.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(hc.cv_size_bytes) FROM ludy_hr.candidate hc WHERE hc.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pta.size_bytes) FROM ludy_projects.task_attachment pta WHERE pta.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pca.size_bytes) FROM ludy_projects.project_comms_attachment pca WHERE pca.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pdp.size_bytes) FROM ludy_projects.project_deliverable_proof_revision pdp WHERE pdp.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pdr.byte_size) FROM ludy_projects.project_drawing_revisions pdr WHERE pdr.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pep.byte_size) FROM ludy_projects.project_equipment_photos pep WHERE pep.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(ppp.size_bytes) FROM ludy_projects.project_punch_item_photos ppp WHERE ppp.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(psl.size_bytes) FROM ludy_projects.project_site_log_photo psl WHERE psl.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pwo.size_bytes) FROM ludy_projects.project_work_order_attachment pwo WHERE pwo.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(pdrq.size_bytes) FROM ludy_projects.portal_document_request pdrq WHERE pdrq.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(psn.photo_size_bytes) FROM ludy_projects.project_snag psn WHERE psn.org_id = v_ak.org_id), 0)
      + COALESCE((SELECT pg_catalog.sum(r.size_bytes) FROM ludy_kernel.org_storage_reservation r WHERE r.org_id = v_ak.org_id AND r.expires_at > v_now), 0)
    )::bigint
    INTO v_current_storage;
    v_projected_storage := v_current_storage + p_size_bytes;

    IF v_hard_bytes IS NOT NULL AND (v_current_storage >= v_hard_bytes OR v_projected_storage > v_hard_bytes) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'QUOTA_EXCEEDED',
        'httpStatus', 403,
        'message', 'Workspace storage quota exceeded',
        'details', pg_catalog.jsonb_build_object(
          'resource', 'storage_bytes',
          'limit', v_hard_bytes,
          'current', v_current_storage,
          'requested', p_size_bytes
        )
      );
    END IF;
  END IF;

  WITH w AS (
    SELECT created_at, amount,
           pg_catalog.sum(amount) OVER (ORDER BY created_at, id) AS prefix,
           pg_catalog.sum(amount) OVER () AS total
    FROM ludy_kernel.org_usage
    WHERE org_id = v_ak.org_id
      AND metric = 'upload_bytes'
      AND created_at > v_now - interval '24 hours'
  )
  SELECT
    (SELECT COALESCE(pg_catalog.max(total), 0) FROM w),
    (SELECT pg_catalog.ceil(EXTRACT(EPOCH FROM created_at + interval '24 hours' - v_now))::integer
     FROM w
     WHERE total - prefix + p_size_bytes::numeric <= p_limit_bytes::numeric
     ORDER BY created_at ASC
     LIMIT 1)
  INTO v_used, v_wait;

  IF p_size_bytes::numeric > p_limit_bytes::numeric THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'UPLOAD_LIMIT_REACHED',
      'httpStatus', 429,
      'message', 'File exceeds the workspace 24-hour upload limit'
    );
  END IF;

  IF COALESCE(v_used, 0) + p_size_bytes::numeric > p_limit_bytes::numeric THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'UPLOAD_LIMIT_REACHED',
      'httpStatus', 429,
      'retryAfterSeconds', GREATEST(1, COALESCE(v_wait, 86400)),
      'message', 'Workspace 24-hour upload quota reached'
    );
  END IF;

  INSERT INTO ludy_kernel.org_usage (org_id, metric, amount)
  VALUES (v_ak.org_id, 'upload_bytes', p_size_bytes::numeric);

  IF v_hard_bytes IS NOT NULL OR v_soft_bytes IS NOT NULL THEN
    DELETE FROM ludy_kernel.org_storage_reservation
    WHERE org_id = v_ak.org_id AND expires_at <= v_now;

    INSERT INTO ludy_kernel.org_storage_reservation (org_id, size_bytes, sha256, expires_at)
    VALUES (v_ak.org_id, p_size_bytes, p_sha256, v_now + interval '15 minutes');

    IF v_soft_bytes IS NOT NULL
       AND ((v_current_storage < v_soft_bytes AND v_projected_storage >= v_soft_bytes) OR (v_soft_bytes = 0 AND v_current_storage = 0)) THEN
      v_period := pg_catalog.to_char(v_now AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM');
      IF NOT EXISTS (
        SELECT 1
        FROM ludy_kernel.notification n
        WHERE n.org_id = v_ak.org_id
          AND n.kind = 'kernel.quota_warning'
          AND n.dedupe_key = 'quota_warning:storage_bytes:' || v_period
      ) THEN
        INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
        VALUES (
          v_ak.org_id,
          'kernel.quota.soft_reached',
          pg_catalog.jsonb_build_object(
            'resource', 'storage_bytes',
            'period', v_period,
            'limit', v_soft_bytes::text,
            'current', v_projected_storage::text
          ),
          'system'
        )
        RETURNING id INTO v_event_id;
        INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
        VALUES (v_ak.org_id, v_event_id);
        PERFORM pg_catalog.pg_notify('ludy_outbox', '');
      END IF;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'counted', true);
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_media_admit(text, bigint, text, bigint)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_media_admit(text, bigint, text, bigint) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_media_record(
  p_key_sha256 text,
  p_filename text,
  p_content_type text,
  p_size_bytes bigint,
  p_sha256 text,
  p_storage_key text,
  p_generation text,
  p_duration_ms integer,
  p_image_width integer,
  p_image_height integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_filename text := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_filename, 'media'), '[[:cntrl:]]+', ' ', 'g')), 255);
  v_file_id uuid;
  v_existing record;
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
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF NOT ('social:media' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid file SHA-256');
  END IF;

  IF p_storage_key IS DISTINCT FROM ('org/' || v_ak.org_id::text || '/' || p_sha256) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_STORAGE_KEY', 'httpStatus', 400, 'message', 'Invalid storage key');
  END IF;

  IF p_content_type IS NULL OR p_content_type NOT IN ('video/mp4', 'video/quicktime', 'image/jpeg', 'image/png') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'UNSUPPORTED_TYPE', 'httpStatus', 415, 'message', 'Only video/mp4, video/quicktime, image/jpeg, and image/png are accepted');
  END IF;

  IF p_size_bytes IS NULL OR p_size_bytes < 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'NO_FILE', 'httpStatus', 400, 'message', 'Empty file');
  END IF;

  IF v_filename = '' THEN
    v_filename := 'media';
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  INSERT INTO ludy_kernel.file (
    org_id,
    sha256,
    storage_key,
    generation,
    filename,
    content_type,
    size_bytes,
    source,
    duration_ms,
    image_width,
    image_height,
    created_by
  )
  VALUES (
    v_ak.org_id,
    p_sha256,
    p_storage_key,
    p_generation,
    v_filename,
    p_content_type,
    p_size_bytes,
    'social',
    p_duration_ms,
    p_image_width,
    p_image_height,
    v_ak.created_by
  )
  ON CONFLICT (org_id, sha256) DO NOTHING
  RETURNING id INTO v_file_id;

  DELETE FROM ludy_kernel.org_storage_reservation
  WHERE org_id = v_ak.org_id
    AND id = (
      SELECT r.id
      FROM ludy_kernel.org_storage_reservation r
      WHERE r.org_id = v_ak.org_id
        AND (r.sha256 = p_sha256 OR (r.sha256 IS NULL AND r.size_bytes = p_size_bytes))
      ORDER BY (r.sha256 IS NOT DISTINCT FROM p_sha256) DESC, r.created_at ASC
      LIMIT 1
    );

  IF v_file_id IS NULL THEN
    SELECT f.id, f.source, f.content_type, f.size_bytes, f.image_width, f.image_height, f.duration_ms
    INTO v_existing
    FROM ludy_kernel.file f
    WHERE f.org_id = v_ak.org_id AND f.sha256 = p_sha256
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INTERNAL', 'httpStatus', 500, 'message', 'Could not record media file');
    END IF;

    IF v_existing.source <> 'social' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'FILE_IS_DOCUMENT',
        'httpStatus', 409,
        'message', 'File already exists in this workspace under another source'
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'fileId', v_existing.id,
      'duplicate', true,
      'mime', v_existing.content_type,
      'sizeBytes', v_existing.size_bytes,
      'width', v_existing.image_width,
      'height', v_existing.image_height,
      'durationMs', v_existing.duration_ms
    );
  END IF;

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
    v_ak.org_id,
    'system',
    NULL,
    'social.api_v1.media.upload',
    ludy_kernel.uuid_v7(),
    'ok',
    'kernel.file',
    v_file_id,
    p_sha256,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'contentType', p_content_type,
      'sizeBytes', p_size_bytes
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'fileId', v_file_id,
    'duplicate', false,
    'mime', p_content_type,
    'sizeBytes', p_size_bytes,
    'width', p_image_width,
    'height', p_image_height,
    'durationMs', p_duration_ms
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_media_record(text, text, text, bigint, text, text, text, integer, integer, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_media_record(text, text, text, bigint, text, text, text, integer, integer, integer) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_post_preflight(
  p_key_sha256 text,
  p_publish_mode text,
  p_idempotency_key text,
  p_request_sha256 text,
  p_channel_set_id uuid,
  p_channel_ids uuid[],
  p_media_file_ids uuid[],
  p_cover_file_id uuid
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
  v_required_scope text;
  v_idem_key text := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_idem_actor text;
  v_existing_idem record;
  v_set_conns uuid[];
  v_target_conns uuid[];
  v_allowed_conns uuid[];
  v_channels jsonb;
  v_found_channels integer := 0;
  v_blocked_policy boolean := false;
  v_media_ids uuid[];
  v_media jsonb := '[]'::jsonb;
  v_found_media integer := 0;
  v_archived_media boolean := false;
  v_cover jsonb := NULL;
  v_cover_row record;
  v_banned jsonb := '[]'::jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    ak.allowed_channel_set_ids,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF p_publish_mode = 'draft' THEN
    v_required_scope := 'social:draft';
  ELSIF p_publish_mode IN ('schedule', 'immediate') THEN
    v_required_scope := 'social:publish';
  ELSE
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'publishMode must be draft, schedule, or immediate');
  END IF;

  IF NOT (v_required_scope = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden', 'requiredScope', v_required_scope);
  END IF;

  IF pg_catalog.length(v_idem_key) < 1 OR pg_catalog.length(v_idem_key) > 200 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'httpStatus', 422, 'message', 'A non-empty idempotencyKey (or Idempotency-Key header) is required');
  END IF;

  v_idem_actor := 'social_api_key:' || v_ak.key_id::text;
  SELECT ik.request_sha256, ik.response
  INTO v_existing_idem
  FROM ludy_kernel.idempotency_key ik
  WHERE ik.org_id = v_ak.org_id
    AND ik.actor_key = v_idem_actor
    AND ik.key = v_idem_key;

  IF FOUND THEN
    IF v_existing_idem.request_sha256 IS DISTINCT FROM p_request_sha256 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
    END IF;
    RETURN pg_catalog.jsonb_build_object('status', 'replayed', 'response', v_existing_idem.response);
  END IF;

  IF p_channel_set_id IS NOT NULL THEN
    IF v_ak.allowed_channel_set_ids IS NOT NULL AND NOT (p_channel_set_id = ANY (v_ak.allowed_channel_set_ids)) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'forbidden',
        'code', 'CHANNEL_SET_NOT_ALLOWED',
        'message', 'API key is not permitted to target this channel set'
      );
    END IF;
    SELECT COALESCE(ARRAY(
      SELECT u.cid
      FROM pg_catalog.unnest(cs.connection_ids) WITH ORDINALITY AS u(cid, ord)
      JOIN ludy_kernel.channel_connection cc
        ON cc.org_id = v_ak.org_id
       AND cc.id = u.cid
       AND cc.status <> 'revoked'
       AND cc.provider IN ('sandbox', 'facebook_page', 'instagram', 'zalo_oa', 'tiktok', 'youtube', 'threads', 'linkedin', 'linkedin_page', 'x', 'bluesky', 'google_business', 'telegram', 'mastodon', 'pinterest', 'discord', 'wordpress')
      ORDER BY u.ord ASC
    ), ARRAY[]::uuid[])
    INTO v_set_conns
    FROM ludy_social.channel_set cs
    WHERE cs.org_id = v_ak.org_id AND cs.id = p_channel_set_id;
    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CHANNEL_SET_NOT_FOUND', 'httpStatus', 404, 'message', 'Channel set not found');
    END IF;
  END IF;

  SELECT ARRAY(
    SELECT cid
    FROM (
      SELECT cid, pg_catalog.min(ord) AS first_ord
      FROM (
        SELECT u.cid, u.ord
        FROM pg_catalog.unnest(COALESCE(v_set_conns, ARRAY[]::uuid[])) WITH ORDINALITY AS u(cid, ord)
        UNION ALL
        SELECT u2.cid, 10000 + u2.ord
        FROM pg_catalog.unnest(COALESCE(p_channel_ids, ARRAY[]::uuid[])) WITH ORDINALITY AS u2(cid, ord)
      ) combined
      WHERE cid IS NOT NULL
      GROUP BY cid
    ) dedup
    ORDER BY first_ord ASC
  )
  INTO v_target_conns;

  IF v_target_conns IS NULL OR pg_catalog.cardinality(v_target_conns) < 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'At least one target channel is required via channelSetId or connectionIds');
  END IF;

  IF pg_catalog.cardinality(v_target_conns) > 20 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'At most 20 target channels per post are allowed');
  END IF;

  IF v_ak.allowed_channel_set_ids IS NOT NULL THEN
    SELECT COALESCE(ARRAY(
      SELECT DISTINCT cid
      FROM ludy_social.channel_set cs
      CROSS JOIN LATERAL pg_catalog.unnest(cs.connection_ids) AS u(cid)
      WHERE cs.org_id = v_ak.org_id
        AND cs.id = ANY (v_ak.allowed_channel_set_ids)
    ), ARRAY[]::uuid[])
    INTO v_allowed_conns;

    IF NOT (v_target_conns <@ v_allowed_conns) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'forbidden',
        'code', 'CHANNEL_NOT_ALLOWED',
        'message', 'API key is restricted to channels inside its allowed channel sets'
      );
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('ludy_social.review_check:' || v_ak.org_id::text, 0)
  );

  SELECT
    pg_catalog.count(*)::integer,
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', cc.id,
          'provider', cc.provider,
          'status', cc.status,
          'fourEyes', COALESCE(cp.four_eyes, false),
          'clientApproval', COALESCE(cp.client_approval, false),
          'approvalsRequired', COALESCE(cp.approvals_required, 1),
          'signature', cp.signature
        )
        ORDER BY t.ord ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(
      pg_catalog.bool_or(
        COALESCE(cp.four_eyes, false)
        OR COALESCE(cp.client_approval, false)
        OR COALESCE(cp.approvals_required, 1) > 1
        OR EXISTS (
          SELECT 1
          FROM ludy_social.review_check rc
          WHERE rc.org_id = v_ak.org_id
            AND (rc.channel_connection_id IS NULL OR rc.channel_connection_id = cc.id)
        )
      ),
      false
    )
  INTO v_found_channels, v_channels, v_blocked_policy
  FROM pg_catalog.unnest(v_target_conns) WITH ORDINALITY AS t(cid, ord)
  JOIN ludy_kernel.channel_connection cc
    ON cc.org_id = v_ak.org_id
   AND cc.id = t.cid
   AND cc.status <> 'revoked'
   AND cc.provider IN ('sandbox', 'facebook_page', 'instagram', 'zalo_oa', 'tiktok', 'youtube', 'threads', 'linkedin', 'linkedin_page', 'x', 'bluesky', 'google_business', 'telegram', 'mastodon', 'pinterest', 'discord', 'wordpress')
  LEFT JOIN ludy_social.channel_policy cp
    ON cp.org_id = cc.org_id AND cp.channel_connection_id = cc.id;

  IF v_found_channels <> pg_catalog.cardinality(v_target_conns) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CHANNEL_NOT_FOUND', 'httpStatus', 404, 'message', 'One or more target channels do not exist or are disconnected');
  END IF;

  IF p_publish_mode IN ('schedule', 'immediate') AND v_blocked_policy THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'forbidden',
      'code', 'SOCIAL_APPROVAL_POLICY_BLOCKED',
      'message', 'Direct API publishing is refused for channels requiring human approval (four-eyes, client approval, multi-approver policy, or mandatory review checklist)'
    );
  END IF;

  IF p_media_file_ids IS NOT NULL AND pg_catalog.cardinality(p_media_file_ids) > 0 THEN
    IF pg_catalog.cardinality(p_media_file_ids) > 20 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'At most 20 media files per post are allowed');
    END IF;
    v_media_ids := p_media_file_ids;
    SELECT
      pg_catalog.count(*)::integer,
      COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_object(
            'fileId', f.id,
            'generation', f.generation,
            'mime', f.content_type,
            'sizeBytes', f.size_bytes,
            'durationMs', f.duration_ms,
            'width', f.image_width,
            'height', f.image_height
          )
          ORDER BY m.ord ASC
        ),
        '[]'::jsonb
      ),
      COALESCE(pg_catalog.bool_or(ma.id IS NOT NULL), false)
    INTO v_found_media, v_media, v_archived_media
    FROM pg_catalog.unnest(v_media_ids) WITH ORDINALITY AS m(fid, ord)
    JOIN ludy_kernel.file f
      ON f.org_id = v_ak.org_id
     AND f.id = m.fid
     AND f.source = 'social'
     AND f.original_deleted_at IS NULL
     AND (
       v_ak.allowed_channel_set_ids IS NULL
       OR NOT (
         (
           EXISTS (
             SELECT 1
             FROM ludy_social.post_media pm
             JOIN ludy_social.post_variant pv
               ON pv.org_id = pm.org_id AND pv.post_id = pm.post_id
             WHERE pm.org_id = f.org_id
               AND (pm.file_id = f.id OR pm.thumb_file_id = f.id)
               AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
           )
           OR EXISTS (
             SELECT 1
             FROM ludy_social.post_variant pv
             WHERE pv.org_id = f.org_id
               AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
               AND (
                 pv.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                 OR pg_catalog.lower(pv.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                 OR pg_catalog.lower(pv.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
               )
           )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM ludy_social.post_media pm2
           JOIN ludy_social.post_variant pv2
             ON pv2.org_id = pm2.org_id AND pv2.post_id = pm2.post_id
           WHERE pm2.org_id = f.org_id
             AND (pm2.file_id = f.id OR pm2.thumb_file_id = f.id)
             AND pv2.channel_connection_id = ANY (v_allowed_conns)
         )
         AND NOT EXISTS (
           SELECT 1
           FROM ludy_social.post_variant pv2
           WHERE pv2.org_id = f.org_id
             AND pv2.channel_connection_id = ANY (v_allowed_conns)
             AND (
               pv2.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
               OR pg_catalog.lower(pv2.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
               OR pg_catalog.lower(pv2.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
             )
         )
       )
     )
    LEFT JOIN ludy_social.media_archive ma
      ON ma.org_id = f.org_id AND ma.file_id = f.id;

    IF v_found_media <> pg_catalog.cardinality(v_media_ids) THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_NOT_FOUND', 'httpStatus', 404, 'message', 'One or more media files were not found');
    END IF;
    IF v_archived_media THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_ARCHIVED', 'httpStatus', 409, 'message', 'One or more media files are archived');
    END IF;
  END IF;

  IF p_cover_file_id IS NOT NULL THEN
    SELECT f.id, f.content_type, f.size_bytes, (ma.id IS NOT NULL) AS is_archived
    INTO v_cover_row
    FROM ludy_kernel.file f
    LEFT JOIN ludy_social.media_archive ma
      ON ma.org_id = f.org_id AND ma.file_id = f.id
    WHERE f.org_id = v_ak.org_id
      AND f.id = p_cover_file_id
      AND f.source = 'social'
      AND f.original_deleted_at IS NULL
      AND (
        v_ak.allowed_channel_set_ids IS NULL
        OR NOT (
          (
            EXISTS (
              SELECT 1
              FROM ludy_social.post_media pm
              JOIN ludy_social.post_variant pv
                ON pv.org_id = pm.org_id AND pv.post_id = pm.post_id
              WHERE pm.org_id = f.org_id
                AND (pm.file_id = f.id OR pm.thumb_file_id = f.id)
                AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
            )
            OR EXISTS (
              SELECT 1
              FROM ludy_social.post_variant pv
              WHERE pv.org_id = f.org_id
                AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
                AND (
                  pv.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                  OR pg_catalog.lower(pv.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                  OR pg_catalog.lower(pv.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
                )
            )
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_social.post_media pm2
            JOIN ludy_social.post_variant pv2
              ON pv2.org_id = pm2.org_id AND pv2.post_id = pm2.post_id
            WHERE pm2.org_id = f.org_id
              AND (pm2.file_id = f.id OR pm2.thumb_file_id = f.id)
              AND pv2.channel_connection_id = ANY (v_allowed_conns)
          )
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_social.post_variant pv2
            WHERE pv2.org_id = f.org_id
              AND pv2.channel_connection_id = ANY (v_allowed_conns)
              AND (
                pv2.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                OR pg_catalog.lower(pv2.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                OR pg_catalog.lower(pv2.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
              )
          )
        )
      );

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_NOT_FOUND', 'httpStatus', 404, 'message', 'Cover image file not found');
    END IF;
    IF v_cover_row.is_archived THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_ARCHIVED', 'httpStatus', 409, 'message', 'Cover image file is archived');
    END IF;
    v_cover := pg_catalog.jsonb_build_object(
      'fileId', v_cover_row.id,
      'mime', v_cover_row.content_type,
      'sizeBytes', v_cover_row.size_bytes
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', bw.id,
        'phrase', bw.phrase,
        'level', bw.level,
        'reason', bw.reason,
        'connectionIds', pg_catalog.to_jsonb(bw.connection_ids)
      )
      ORDER BY bw.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_banned
  FROM ludy_social.banned_word bw
  WHERE bw.org_id = v_ak.org_id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'channels', v_channels,
    'media', v_media,
    'cover', v_cover,
    'bannedWords', v_banned
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_post_preflight(text, text, text, text, uuid, uuid[], uuid[], uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_post_preflight(text, text, text, text, uuid, uuid[], uuid[], uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_post_create(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_sha256 text,
  p_publish_mode text,
  p_body text,
  p_title text,
  p_link_url text,
  p_time_zone text,
  p_scheduled_at timestamptz,
  p_media jsonb,
  p_variants jsonb,
  p_cover_file_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_required_scope text;
  v_idem_key text := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_idem_actor text;
  v_existing_idem record;
  v_allowed_conns uuid[];
  v_post_id uuid := ludy_kernel.uuid_v7();
  v_post_status text;
  v_post_scheduled_at timestamptz;
  v_variant_status text;
  v_variant_scheduled_at timestamptz;
  v_tz text := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_time_zone, '')), ''), 'Asia/Ho_Chi_Minh');
  v_item jsonb;
  v_pos integer := 0;
  v_conn_id uuid;
  v_provider text;
  v_conn_row record;
  v_variant_id uuid;
  v_created_variants jsonb := '[]'::jsonb;
  v_media_id uuid;
  v_media_ok boolean;
  v_cover_ok boolean;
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
    ak.allowed_channel_set_ids,
    ak.created_by,
    ak.last_used_at,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF p_publish_mode = 'draft' THEN
    v_required_scope := 'social:draft';
  ELSIF p_publish_mode IN ('schedule', 'immediate') THEN
    v_required_scope := 'social:publish';
  ELSE
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid publishMode');
  END IF;

  IF NOT (v_required_scope = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden', 'requiredScope', v_required_scope);
  END IF;

  IF pg_catalog.length(v_idem_key) < 1 OR pg_catalog.length(v_idem_key) > 200 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_REQUIRED', 'httpStatus', 422, 'message', 'A non-empty idempotencyKey is required');
  END IF;

  IF p_request_sha256 IS NULL OR p_request_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request hash');
  END IF;

  IF p_variants IS NULL OR pg_catalog.jsonb_typeof(p_variants) <> 'array' OR pg_catalog.jsonb_array_length(p_variants) < 1 OR pg_catalog.jsonb_array_length(p_variants) > 20 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Between 1 and 20 variants are required');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  v_idem_actor := 'social_api_key:' || v_ak.key_id::text;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('social.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
  );

  SELECT ik.request_sha256, ik.response
  INTO v_existing_idem
  FROM ludy_kernel.idempotency_key ik
  WHERE ik.org_id = v_ak.org_id
    AND ik.actor_key = v_idem_actor
    AND ik.key = v_idem_key;

  IF FOUND THEN
    IF v_existing_idem.request_sha256 IS DISTINCT FROM p_request_sha256 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
    END IF;
    RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', true, 'response', v_existing_idem.response);
  END IF;

  IF p_publish_mode = 'schedule' AND (p_scheduled_at IS NULL OR p_scheduled_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SCHEDULE_IN_PAST', 'httpStatus', 422, 'message', 'scheduledAt must be a future timestamp when publishMode is schedule');
  END IF;

  IF v_ak.allowed_channel_set_ids IS NOT NULL THEN
    SELECT COALESCE(ARRAY(
      SELECT DISTINCT cid
      FROM ludy_social.channel_set cs
      CROSS JOIN LATERAL pg_catalog.unnest(cs.connection_ids) AS u(cid)
      WHERE cs.org_id = v_ak.org_id
        AND cs.id = ANY (v_ak.allowed_channel_set_ids)
    ), ARRAY[]::uuid[])
    INTO v_allowed_conns;
  END IF;

  -- Defense-in-depth re-check of cover and media ownership + channel-scope visibility before writing.
  IF p_cover_file_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.file f
      LEFT JOIN ludy_social.media_archive ma ON ma.org_id = f.org_id AND ma.file_id = f.id
      WHERE f.org_id = v_ak.org_id
        AND f.id = p_cover_file_id
        AND f.source = 'social'
        AND f.original_deleted_at IS NULL
        AND ma.id IS NULL
        AND (
          v_ak.allowed_channel_set_ids IS NULL
          OR NOT (
            (
              EXISTS (
                SELECT 1
                FROM ludy_social.post_media pm
                JOIN ludy_social.post_variant pv
                  ON pv.org_id = pm.org_id AND pv.post_id = pm.post_id
                WHERE pm.org_id = f.org_id
                  AND (pm.file_id = f.id OR pm.thumb_file_id = f.id)
                  AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
              )
              OR EXISTS (
                SELECT 1
                FROM ludy_social.post_variant pv
                WHERE pv.org_id = f.org_id
                  AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
                  AND (
                    pv.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                    OR pg_catalog.lower(pv.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                    OR pg_catalog.lower(pv.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
                  )
              )
            )
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_social.post_media pm2
              JOIN ludy_social.post_variant pv2
                ON pv2.org_id = pm2.org_id AND pv2.post_id = pm2.post_id
              WHERE pm2.org_id = f.org_id
                AND (pm2.file_id = f.id OR pm2.thumb_file_id = f.id)
                AND pv2.channel_connection_id = ANY (v_allowed_conns)
            )
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_social.post_variant pv2
              WHERE pv2.org_id = f.org_id
                AND pv2.channel_connection_id = ANY (v_allowed_conns)
                AND (
                  pv2.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                  OR pg_catalog.lower(pv2.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                  OR pg_catalog.lower(pv2.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
                )
            )
          )
        )
    ) INTO v_cover_ok;
    IF NOT v_cover_ok THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_NOT_FOUND', 'httpStatus', 404, 'message', 'Cover image file not found or archived');
    END IF;
  END IF;

  IF p_media IS NOT NULL AND pg_catalog.jsonb_typeof(p_media) = 'array' THEN
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_media)
    LOOP
      v_media_id := (v_item ->> 'fileId')::uuid;
      SELECT EXISTS (
        SELECT 1
        FROM ludy_kernel.file f
        LEFT JOIN ludy_social.media_archive ma ON ma.org_id = f.org_id AND ma.file_id = f.id
        WHERE f.org_id = v_ak.org_id
          AND f.id = v_media_id
          AND f.source = 'social'
          AND f.original_deleted_at IS NULL
          AND ma.id IS NULL
          AND (
            v_ak.allowed_channel_set_ids IS NULL
            OR NOT (
              (
                EXISTS (
                  SELECT 1
                  FROM ludy_social.post_media pm
                  JOIN ludy_social.post_variant pv
                    ON pv.org_id = pm.org_id AND pv.post_id = pm.post_id
                  WHERE pm.org_id = f.org_id
                    AND (pm.file_id = f.id OR pm.thumb_file_id = f.id)
                    AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
                )
                OR EXISTS (
                  SELECT 1
                  FROM ludy_social.post_variant pv
                  WHERE pv.org_id = f.org_id
                    AND NOT (pv.channel_connection_id = ANY (v_allowed_conns))
                    AND (
                      pv.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                      OR pg_catalog.lower(pv.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                      OR pg_catalog.lower(pv.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
                    )
                )
              )
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_social.post_media pm2
                JOIN ludy_social.post_variant pv2
                  ON pv2.org_id = pm2.org_id AND pv2.post_id = pm2.post_id
                WHERE pm2.org_id = f.org_id
                  AND (pm2.file_id = f.id OR pm2.thumb_file_id = f.id)
                  AND pv2.channel_connection_id = ANY (v_allowed_conns)
              )
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_social.post_variant pv2
                WHERE pv2.org_id = f.org_id
                  AND pv2.channel_connection_id = ANY (v_allowed_conns)
                  AND (
                    pv2.media @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('fileId', f.id::text))
                    OR pg_catalog.lower(pv2.settings -> 'cover' ->> 'fileId') = pg_catalog.lower(f.id::text)
                    OR pg_catalog.lower(pv2.settings -> 'linkCard' ->> 'thumbFileId') = pg_catalog.lower(f.id::text)
                  )
              )
            )
          )
      ) INTO v_media_ok;
      IF NOT v_media_ok THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MEDIA_NOT_FOUND', 'httpStatus', 404, 'message', 'Media file not found or archived');
      END IF;
    END LOOP;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('ludy_social.review_check:' || v_ak.org_id::text, 0)
  );

  -- Defense-in-depth re-check of every target channel, approval policy, and review checklist under lock.
  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_variants)
  LOOP
    v_conn_id := (v_item ->> 'connectionId')::uuid;
    v_provider := v_item ->> 'provider';
    IF v_ak.allowed_channel_set_ids IS NOT NULL AND NOT (v_conn_id = ANY (v_allowed_conns)) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'forbidden',
        'code', 'CHANNEL_NOT_ALLOWED',
        'message', 'API key is restricted to channels inside its allowed channel sets'
      );
    END IF;

    SELECT
      cc.provider,
      cc.status,
      COALESCE(cp.four_eyes, false) AS four_eyes,
      COALESCE(cp.client_approval, false) AS client_approval,
      COALESCE(cp.approvals_required, 1) AS approvals_required,
      EXISTS (
        SELECT 1
        FROM ludy_social.review_check rc
        WHERE rc.org_id = v_ak.org_id
          AND (rc.channel_connection_id IS NULL OR rc.channel_connection_id = cc.id)
      ) AS has_checklist
    INTO v_conn_row
    FROM ludy_kernel.channel_connection cc
    LEFT JOIN ludy_social.channel_policy cp
      ON cp.org_id = cc.org_id AND cp.channel_connection_id = cc.id
    WHERE cc.org_id = v_ak.org_id
      AND cc.id = v_conn_id
      AND cc.status <> 'revoked'
      AND cc.provider IN ('sandbox', 'facebook_page', 'instagram', 'zalo_oa', 'tiktok', 'youtube', 'threads', 'linkedin', 'linkedin_page', 'x', 'bluesky', 'google_business', 'telegram', 'mastodon', 'pinterest', 'discord', 'wordpress')
    FOR SHARE OF cc;

    IF NOT FOUND OR v_conn_row.provider IS DISTINCT FROM v_provider THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CHANNEL_NOT_FOUND', 'httpStatus', 404, 'message', 'Target channel not found or disconnected');
    END IF;

    IF p_publish_mode IN ('schedule', 'immediate')
       AND (v_conn_row.four_eyes OR v_conn_row.client_approval OR v_conn_row.approvals_required > 1 OR v_conn_row.has_checklist) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'forbidden',
        'code', 'SOCIAL_APPROVAL_POLICY_BLOCKED',
        'message', 'Direct API publishing is refused for channels requiring human approval'
      );
    END IF;
  END LOOP;

  IF p_publish_mode = 'draft' THEN
    v_post_status := 'draft';
    v_post_scheduled_at := p_scheduled_at;
    v_variant_status := 'draft';
    v_variant_scheduled_at := NULL;
  ELSIF p_publish_mode = 'schedule' THEN
    v_post_status := 'scheduled';
    v_post_scheduled_at := p_scheduled_at;
    v_variant_status := 'scheduled';
    v_variant_scheduled_at := p_scheduled_at;
  ELSE
    v_post_status := 'scheduled';
    v_post_scheduled_at := v_now;
    v_variant_status := 'scheduled';
    v_variant_scheduled_at := v_now;
  END IF;

  INSERT INTO ludy_social.post (
    org_id,
    id,
    body,
    title,
    link_url,
    origin,
    actor_origin,
    tainted,
    author_user_id,
    time_zone,
    scheduled_at,
    revision,
    status,
    created_at,
    updated_at
  )
  VALUES (
    v_ak.org_id,
    v_post_id,
    COALESCE(p_body, ''),
    p_title,
    p_link_url,
    'human',
    'api',
    false,
    v_ak.created_by,
    v_tz,
    v_post_scheduled_at,
    1,
    v_post_status,
    v_now,
    v_now
  );

  IF p_media IS NOT NULL AND pg_catalog.jsonb_typeof(p_media) = 'array' THEN
    v_pos := 0;
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_media)
    LOOP
      v_pos := v_pos + 1;
      INSERT INTO ludy_social.post_media (org_id, post_id, file_id, position, alt_text, thumb_file_id)
      VALUES (
        v_ak.org_id,
        v_post_id,
        (v_item ->> 'fileId')::uuid,
        v_pos,
        NULLIF(v_item ->> 'altText', ''),
        NULL
      );
    END LOOP;
  END IF;

  v_pos := 0;
  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_variants)
  LOOP
    v_variant_id := ludy_kernel.uuid_v7();
    v_conn_id := (v_item ->> 'connectionId')::uuid;
    v_provider := v_item ->> 'provider';

    INSERT INTO ludy_social.post_variant (
      org_id,
      id,
      post_id,
      channel_connection_id,
      provider,
      position,
      body,
      title,
      link_url,
      content_frozen,
      settings,
      revision,
      content_hash,
      status,
      scheduled_at,
      attempt,
      created_at,
      updated_at
    )
    VALUES (
      v_ak.org_id,
      v_variant_id,
      v_post_id,
      v_conn_id,
      v_provider,
      v_pos,
      NULL,
      v_item ->> 'title',
      NULL,
      false,
      COALESCE(v_item -> 'settings', '{}'::jsonb),
      1,
      v_item ->> 'contentHash',
      v_variant_status,
      v_variant_scheduled_at,
      1,
      v_now,
      v_now
    );

    IF p_publish_mode IN ('schedule', 'immediate') THEN
      INSERT INTO ludy_social.post_approval (
        org_id,
        post_id,
        variant_id,
        revision,
        content_hash,
        decision,
        comment,
        decided_by,
        actor_origin,
        snapshot,
        created_at,
        checklist
      )
      VALUES (
        v_ak.org_id,
        v_post_id,
        v_variant_id,
        1,
        v_item ->> 'contentHash',
        'approved',
        'Approved via scoped Social API key (' || v_ak.key_prefix || ')',
        COALESCE(v_ak.created_by, v_ak.key_id),
        'api',
        COALESCE(v_item -> 'snapshot', '{}'::jsonb),
        v_now,
        NULL
      );
    END IF;

    v_created_variants := v_created_variants || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'variantId', v_variant_id,
        'connectionId', v_conn_id,
        'provider', v_provider,
        'status', v_variant_status
      )
    );
    v_pos := v_pos + 1;
  END LOOP;

  v_response := pg_catalog.jsonb_build_object(
    'postId', v_post_id,
    'status', v_post_status,
    'variants', v_created_variants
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
    'social.api_v1.post.create',
    p_request_sha256,
    v_response,
    v_now
  );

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
    v_ak.org_id,
    'system',
    NULL,
    CASE WHEN p_publish_mode = 'draft' THEN 'social.api_v1.post.draft' ELSE 'social.api_v1.post.publish' END,
    ludy_kernel.uuid_v7(),
    'ok',
    'social.post',
    v_post_id,
    p_request_sha256,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'publishMode', p_publish_mode,
      'variantCount', pg_catalog.jsonb_array_length(v_created_variants)
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'replayed', false,
    'response', v_response
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_post_create(text, text, text, text, text, text, text, text, timestamptz, jsonb, jsonb, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_post_create(text, text, text, text, text, text, text, text, timestamptz, jsonb, jsonb, uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_social.api_key_post_get(
  p_key_sha256 text,
  p_post_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_allowed_conns uuid[];
  v_post record;
  v_variants jsonb;
  v_variant_count integer := 0;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.scopes,
    ak.allowed_channel_set_ids,
    ak.last_used_at,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'social') AS app_on
  INTO v_ak
  FROM ludy_social.api_key ak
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

  IF NOT ('social:read' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_social.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  IF p_post_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'post_not_found');
  END IF;

  SELECT
    p.id,
    p.status,
    p.body,
    p.title,
    p.link_url,
    p.time_zone,
    p.scheduled_at,
    p.created_at,
    p.updated_at
  INTO v_post
  FROM ludy_social.post p
  WHERE p.org_id = v_ak.org_id
    AND p.id = p_post_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'post_not_found');
  END IF;

  IF v_ak.allowed_channel_set_ids IS NOT NULL THEN
    SELECT COALESCE(ARRAY(
      SELECT DISTINCT cid
      FROM ludy_social.channel_set cs
      CROSS JOIN LATERAL pg_catalog.unnest(cs.connection_ids) AS u(cid)
      WHERE cs.org_id = v_ak.org_id
        AND cs.id = ANY (v_ak.allowed_channel_set_ids)
    ), ARRAY[]::uuid[])
    INTO v_allowed_conns;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'variantId', v.id,
          'connectionId', v.channel_connection_id,
          'provider', v.provider,
          'status', v.status,
          'scheduledAt', CASE WHEN v.scheduled_at IS NOT NULL THEN pg_catalog.to_char(v.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
          'externalPostId', v.external_post_id,
          'externalUrl', v.external_url,
          'publishedAt', CASE WHEN v.published_at IS NOT NULL THEN pg_catalog.to_char(v.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
          'errorCode', v.error_code,
          'errorMessage', v.error_message
        )
        ORDER BY v.position ASC, v.id ASC
      ),
      '[]'::jsonb
    )
  INTO v_variant_count, v_variants
  FROM ludy_social.post_variant v
  WHERE v.org_id = v_ak.org_id
    AND v.post_id = v_post.id
    AND (v_ak.allowed_channel_set_ids IS NULL OR v.channel_connection_id = ANY (v_allowed_conns));

  IF v_ak.allowed_channel_set_ids IS NOT NULL AND v_variant_count = 0 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'post_not_found');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'post', pg_catalog.jsonb_build_object(
      'postId', v_post.id,
      'status', v_post.status,
      'body', v_post.body,
      'title', v_post.title,
      'linkUrl', v_post.link_url,
      'timeZone', v_post.time_zone,
      'scheduledAt', CASE WHEN v_post.scheduled_at IS NOT NULL THEN pg_catalog.to_char(v_post.scheduled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
      'createdAt', pg_catalog.to_char(v_post.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'updatedAt', pg_catalog.to_char(v_post.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'variants', v_variants
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_social.api_key_post_get(text, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_social.api_key_post_get(text, uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Restate ludy_kernel.org_purge(integer) adding ludy_social.api_key
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #13453 org_purge restates the full cross-module table list from 20270612000000_ludy_mail_core.sql verbatim, adding ludy_social.api_key to v_social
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
    'ludy_kernel.member_coworker_attachment', 'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.member_nav_prefs', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.expense_categorization_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_mailbox_proposal', 'ludy_crm.rep_mailbox_message', 'ludy_crm.rep_mailbox_credential', 'ludy_crm.rep_mailbox_connection', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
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

-- migration-lint: cross-module #13453 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13453 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13453 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13453 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
