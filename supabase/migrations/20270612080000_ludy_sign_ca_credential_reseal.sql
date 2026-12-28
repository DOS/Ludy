-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only credential-reseal helpers for eSign CA connections (#12565):
--   - ludy_sign.ca_connection        (AAD: sign_ca:<provider>, externalAccountId: id)
--   - ludy_sign.member_ca_connection (AAD: sign_member_ca:<provider>, externalAccountId: id)
--
-- Both tables are definer-only machinery tables with zero direct grants to runtime roles and store
-- base64-encoded CredentialBroker envelopes in secret_envelope (text). These worker-only definers let
-- apps/kernel/src/credential-reseal.ts rotate envelopes across active and offboarding orgs (and
-- report waiting counts when the sign module is off) without needing a user actor or overwriting
-- last_test_state / last_tested_at.
--
-- Applied migrations stay untouched; no org_purge restatement and no ludy_kernel object changes.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Org CA connections: ludy_sign.ca_connection
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #12565 ca_connection_reseal_due reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.ca_connection_reseal_due(
  p_key_id text,
  p_openable text[],
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, connection_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  IF p_key_id IS NULL OR pg_catalog.length(p_key_id) = 0 THEN
    RAISE EXCEPTION 'CA_RESEAL_INVALID_KEY' USING ERRCODE = '22023';
  END IF;
  IF (p_after_sealed IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'CA_RESEAL_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id AS connection_id, c.key_id, c.updated_at AS sealed_at
  FROM ludy_sign.ca_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
    AND c.key_id <> p_key_id
    AND (p_openable IS NULL OR c.key_id = ANY(p_openable))
    AND (
      c.created_by IS NULL
      OR EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = c.org_id
          AND m.user_id = c.created_by
          AND m.role IN ('owner', 'admin')
          AND u.disabled_at IS NULL
      )
    )
    AND (p_after_sealed IS NULL OR (c.updated_at, c.id) > (p_after_sealed, p_after_id))
  ORDER BY c.updated_at, c.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
END $$;

-- migration-lint: cross-module #12565 ca_connection_key_counts reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.ca_connection_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.key_id,
    pg_catalog.count(*) FILTER (
      WHERE t.status IN ('active', 'offboarding')
        AND (
          c.created_by IS NULL
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.user_account u ON u.id = m.user_id
            WHERE m.org_id = c.org_id
              AND m.user_id = c.created_by
              AND m.role IN ('owner', 'admin')
              AND u.disabled_at IS NULL
          )
        )
    ),
    pg_catalog.count(*) FILTER (
      WHERE t.status IS NULL
        OR t.status NOT IN ('active', 'offboarding')
        OR (
          c.created_by IS NOT NULL
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.user_account u ON u.id = m.user_id
            WHERE m.org_id = c.org_id
              AND m.user_id = c.created_by
              AND m.role IN ('owner', 'admin')
              AND u.disabled_at IS NULL
          )
        )
    )
  FROM ludy_sign.ca_connection c
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = c.org_id
  WHERE c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
  GROUP BY c.key_id;
END $$;

-- migration-lint: cross-module #12565 ca_connection_reseal_get reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.ca_connection_reseal_get(
  p_org uuid,
  p_connection_id uuid
)
RETURNS TABLE (connection_id uuid, provider text, key_id text, secret_envelope text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.id AS connection_id, c.provider, c.key_id, c.secret_envelope
  FROM ludy_sign.ca_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE c.org_id = p_org
    AND c.id = p_connection_id
    AND c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
    AND (
      c.created_by IS NULL
      OR EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        JOIN ludy_kernel.user_account u ON u.id = m.user_id
        WHERE m.org_id = c.org_id
          AND m.user_id = c.created_by
          AND m.role IN ('owner', 'admin')
          AND u.disabled_at IS NULL
      )
    );
END $$;

-- migration-lint: cross-module #12565 ca_connection_reseal checks ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.ca_connection_reseal(
  p_org uuid,
  p_connection_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_secret_envelope text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_provider text;
  v_conn ludy_sign.ca_connection%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  IF p_org IS NULL
     OR p_connection_id IS NULL
     OR p_from_key_id IS NULL
     OR p_from_sha256 IS NULL
     OR p_key_id IS NULL
     OR p_secret_envelope IS NULL
     OR p_from_key_id = p_key_id
     OR p_key_id = 'disabled'
     OR p_secret_envelope = 'disabled'
     OR pg_catalog.length(p_key_id) NOT BETWEEN 1 AND 128
     OR pg_catalog.length(p_secret_envelope) NOT BETWEEN 1 AND 16384 THEN
    RETURN false;
  END IF;

  -- Acquire the same advisory lock order as ca_connection_upsert / ca_connection_update_session_cas.
  SELECT c.provider INTO v_provider
  FROM ludy_sign.ca_connection c
  WHERE c.org_id = p_org AND c.id = p_connection_id;
  IF NOT FOUND OR v_provider = 'sandbox' THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sign.ca_connection:' || p_org::text || ':' || v_provider, 0)
  );

  SELECT * INTO v_conn
  FROM ludy_sign.ca_connection c
  WHERE c.org_id = p_org AND c.id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_conn.provider = 'sandbox'
     OR v_conn.status <> 'active'
     OR v_conn.key_id = 'disabled'
     OR v_conn.secret_envelope = 'disabled'
     OR v_conn.key_id IS DISTINCT FROM p_from_key_id
     OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_conn.secret_envelope, 'UTF8')), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant t
       WHERE t.org_id = p_org
         AND t.status IN ('active', 'offboarding')
     )
     OR (
       v_conn.created_by IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = p_org
           AND m.user_id = v_conn.created_by
           AND m.role IN ('owner', 'admin')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN false;
  END IF;

  UPDATE ludy_sign.ca_connection c
  SET key_id = p_key_id,
      secret_envelope = p_secret_envelope,
      updated_at = pg_catalog.now()
  WHERE c.org_id = p_org
    AND c.id = p_connection_id
    AND c.status = 'active'
    AND c.key_id = p_from_key_id
    AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(c.secret_envelope, 'UTF8')), 'hex') = p_from_sha256;

  RETURN FOUND;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Personal member CA connections: ludy_sign.member_ca_connection
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #12565 member_ca_connection_reseal_due reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match member_ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.member_ca_connection_reseal_due(
  p_key_id text,
  p_openable text[],
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, connection_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  IF p_key_id IS NULL OR pg_catalog.length(p_key_id) = 0 THEN
    RAISE EXCEPTION 'CA_RESEAL_INVALID_KEY' USING ERRCODE = '22023';
  END IF;
  IF (p_after_sealed IS NULL) <> (p_after_id IS NULL) THEN
    RAISE EXCEPTION 'CA_RESEAL_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT c.org_id, c.id AS connection_id, c.key_id, c.updated_at AS sealed_at
  FROM ludy_sign.member_ca_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
    AND c.key_id <> p_key_id
    AND (p_openable IS NULL OR c.key_id = ANY(p_openable))
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = c.org_id
        AND m.user_id = c.owner_user_id
        AND m.role IN ('owner', 'admin', 'member')
        AND u.disabled_at IS NULL
    )
    AND (p_after_sealed IS NULL OR (c.updated_at, c.id) > (p_after_sealed, p_after_id))
  ORDER BY c.updated_at, c.id
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 200), 1), 1000);
END $$;

-- migration-lint: cross-module #12565 member_ca_connection_key_counts reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match member_ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.member_ca_connection_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.key_id,
    pg_catalog.count(*) FILTER (
      WHERE t.status IN ('active', 'offboarding')
        AND EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = c.org_id
            AND m.user_id = c.owner_user_id
            AND m.role IN ('owner', 'admin', 'member')
            AND u.disabled_at IS NULL
        )
    ),
    pg_catalog.count(*) FILTER (
      WHERE t.status IS NULL
        OR t.status NOT IN ('active', 'offboarding')
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member m
          JOIN ludy_kernel.user_account u ON u.id = m.user_id
          WHERE m.org_id = c.org_id
            AND m.user_id = c.owner_user_id
            AND m.role IN ('owner', 'admin', 'member')
            AND u.disabled_at IS NULL
        )
    )
  FROM ludy_sign.member_ca_connection c
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = c.org_id
  WHERE c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
  GROUP BY c.key_id;
END $$;

-- migration-lint: cross-module #12565 member_ca_connection_reseal_get reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match member_ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.member_ca_connection_reseal_get(
  p_org uuid,
  p_connection_id uuid
)
RETURNS TABLE (connection_id uuid, provider text, key_id text, secret_envelope text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT c.id AS connection_id, c.provider, c.key_id, c.secret_envelope
  FROM ludy_sign.member_ca_connection c
  JOIN ludy_kernel.tenant t
    ON t.org_id = c.org_id
   AND t.status IN ('active', 'offboarding')
  WHERE c.org_id = p_org
    AND c.id = p_connection_id
    AND c.provider <> 'sandbox'
    AND c.status = 'active'
    AND c.key_id <> 'disabled'
    AND c.secret_envelope <> 'disabled'
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u ON u.id = m.user_id
      WHERE m.org_id = c.org_id
        AND m.user_id = c.owner_user_id
        AND m.role IN ('owner', 'admin', 'member')
        AND u.disabled_at IS NULL
    );
END $$;

-- migration-lint: cross-module #12565 member_ca_connection_reseal checks ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to match member_ca_connection_secret_get eligibility
CREATE OR REPLACE FUNCTION ludy_sign.member_ca_connection_reseal(
  p_org uuid,
  p_connection_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_key_id text,
  p_secret_envelope text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_owner_user_id uuid;
  v_provider text;
  v_conn ludy_sign.member_ca_connection%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CA_SECRET_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_org_id() IS NOT NULL
     OR ludy_kernel.ctx_actor_type() IS NOT NULL
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'CA_RESEAL_NO_CONTEXT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  IF p_org IS NULL
     OR p_connection_id IS NULL
     OR p_from_key_id IS NULL
     OR p_from_sha256 IS NULL
     OR p_key_id IS NULL
     OR p_secret_envelope IS NULL
     OR p_from_key_id = p_key_id
     OR p_key_id = 'disabled'
     OR p_secret_envelope = 'disabled'
     OR pg_catalog.length(p_key_id) NOT BETWEEN 1 AND 128
     OR pg_catalog.length(p_secret_envelope) NOT BETWEEN 1 AND 16384 THEN
    RETURN false;
  END IF;

  -- Acquire the same advisory lock order as member_ca_connection_upsert / member_ca_connection_update_session_cas.
  SELECT c.owner_user_id, c.provider INTO v_owner_user_id, v_provider
  FROM ludy_sign.member_ca_connection c
  WHERE c.org_id = p_org AND c.id = p_connection_id;
  IF NOT FOUND OR v_provider = 'sandbox' THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sign.member_ca_connection:' || p_org::text || ':' || v_owner_user_id::text || ':' || v_provider, 0)
  );

  SELECT * INTO v_conn
  FROM ludy_sign.member_ca_connection c
  WHERE c.org_id = p_org AND c.id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_conn.provider = 'sandbox'
     OR v_conn.status <> 'active'
     OR v_conn.key_id = 'disabled'
     OR v_conn.secret_envelope = 'disabled'
     OR v_conn.key_id IS DISTINCT FROM p_from_key_id
     OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_conn.secret_envelope, 'UTF8')), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant t
       WHERE t.org_id = p_org
         AND t.status IN ('active', 'offboarding')
     )
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member m
       JOIN ludy_kernel.user_account u ON u.id = m.user_id
       WHERE m.org_id = p_org
         AND m.user_id = v_conn.owner_user_id
         AND m.role IN ('owner', 'admin', 'member')
         AND u.disabled_at IS NULL
     ) THEN
    RETURN false;
  END IF;

  UPDATE ludy_sign.member_ca_connection c
  SET key_id = p_key_id,
      secret_envelope = p_secret_envelope,
      updated_at = pg_catalog.now()
  WHERE c.org_id = p_org
    AND c.id = p_connection_id
    AND c.status = 'active'
    AND c.key_id = p_from_key_id
    AND pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(c.secret_envelope, 'UTF8')), 'hex') = p_from_sha256;

  RETURN FOUND;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Strict worker-only EXECUTE grants (zero access for PUBLIC, ludy_app, tenant roles)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.ca_connection_reseal_due(text, text[], integer, timestamptz, uuid),
  ludy_sign.ca_connection_key_counts(),
  ludy_sign.ca_connection_reseal_get(uuid, uuid),
  ludy_sign.ca_connection_reseal(uuid, uuid, text, text, text, text),
  ludy_sign.member_ca_connection_reseal_due(text, text[], integer, timestamptz, uuid),
  ludy_sign.member_ca_connection_key_counts(),
  ludy_sign.member_ca_connection_reseal_get(uuid, uuid),
  ludy_sign.member_ca_connection_reseal(uuid, uuid, text, text, text, text)
FROM PUBLIC;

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
      'ludy_sign.ca_connection_reseal_due(text, text[], integer, timestamptz, uuid), '
      'ludy_sign.ca_connection_key_counts(), '
      'ludy_sign.ca_connection_reseal_get(uuid, uuid), '
      'ludy_sign.ca_connection_reseal(uuid, uuid, text, text, text, text), '
      'ludy_sign.member_ca_connection_reseal_due(text, text[], integer, timestamptz, uuid), '
      'ludy_sign.member_ca_connection_key_counts(), '
      'ludy_sign.member_ca_connection_reseal_get(uuid, uuid), '
      'ludy_sign.member_ca_connection_reseal(uuid, uuid, text, text, text, text) '
      'FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.ca_connection_reseal_due(text, text[], integer, timestamptz, uuid),
  ludy_sign.ca_connection_key_counts(),
  ludy_sign.ca_connection_reseal_get(uuid, uuid),
  ludy_sign.ca_connection_reseal(uuid, uuid, text, text, text, text),
  ludy_sign.member_ca_connection_reseal_due(text, text[], integer, timestamptz, uuid),
  ludy_sign.member_ca_connection_key_counts(),
  ludy_sign.member_ca_connection_reseal_get(uuid, uuid),
  ludy_sign.member_ca_connection_reseal(uuid, uuid, text, text, text, text)
TO ludy_worker;
