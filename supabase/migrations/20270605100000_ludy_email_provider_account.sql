-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave C5b (#11940): Per-org opt-in BYO email provider accounts (Resend, Amazon SES, Postmark)
-- via CredentialBroker-sealed credentials, org-bound signed delivery webhook queue,
-- worker credential-reseal helpers, and ludy_kernel.org_purge restatement.
-- Orgs default to platform-managed MailProvider (zero setup required); BYO is strictly opt-in.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 0. ludy_email.marketing_setting: member-readable BYO webhook complaints flag
-- ============================================================================
ALTER TABLE ludy_email.marketing_setting
  ADD COLUMN IF NOT EXISTS byo_complaints_supported boolean;

GRANT UPDATE (byo_complaints_supported)
  ON TABLE ludy_email.marketing_setting TO ludy_tenant;

-- ============================================================================
-- 1. ludy_email.provider_account (org-scoped non-secret BYO ESP configuration)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_email.provider_account (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  provider text NOT NULL CHECK (provider IN ('resend', 'ses', 'postmark')),
  is_active boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'auth_error')),
  webhook_key text NOT NULL CHECK (webhook_key ~ '^[a-f0-9]{32}$'),
  webhook_configured boolean NOT NULL DEFAULT false,
  masked_key_hint text NOT NULL CHECK (pg_catalog.char_length(pg_catalog.btrim(masked_key_hint)) BETWEEN 1 AND 32),
  credential_generation integer NOT NULL DEFAULT 1 CHECK (credential_generation >= 1),
  ses_region text NULL CHECK (
    ses_region IS NULL
    OR ses_region IN (
      'us-east-1',
      'us-east-2',
      'us-west-1',
      'us-west-2',
      'ap-southeast-1',
      'ap-southeast-2',
      'ap-northeast-1',
      'ap-northeast-2',
      'ap-south-1',
      'eu-west-1',
      'eu-west-2',
      'eu-west-3',
      'eu-central-1',
      'eu-north-1',
      'ca-central-1',
      'sa-east-1'
    )
  ),
  ses_configuration_set text NULL CHECK (
    ses_configuration_set IS NULL
    OR ses_configuration_set ~ '^[A-Za-z0-9_-]{1,64}$'
  ),
  ses_sns_topic_arn text NULL CHECK (
    ses_sns_topic_arn IS NULL
    OR ses_sns_topic_arn ~ '^arn:aws[a-z-]*:sns:[a-z0-9-]+:[0-9]{12}:[^[:space:]:]+$'
  ),
  postmark_message_stream text NULL CHECK (
    postmark_message_stream IS NULL
    OR postmark_message_stream ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
  ),
  postmark_broadcast_stream text NULL CHECK (
    postmark_broadcast_stream IS NULL
    OR postmark_broadcast_stream ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
  ),
  postmark_webhook_secret_header text NULL CHECK (
    postmark_webhook_secret_header IS NULL
    OR postmark_webhook_secret_header ~ '^[a-z0-9][a-z0-9-]{0,63}$'
  ),
  last_health_check_at timestamptz NULL,
  last_health_check_status text NOT NULL DEFAULT 'untested' CHECK (
    last_health_check_status IN ('untested', 'ok', 'auth_error', 'error')
  ),
  last_error_code text NULL CHECK (
    last_error_code IS NULL
    OR pg_catalog.char_length(pg_catalog.btrim(last_error_code)) BETWEEN 1 AND 64
  ),
  last_error_at timestamptz NULL,
  created_by uuid NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT provider_account_webhook_key_uq UNIQUE (webhook_key),
  CONSTRAINT provider_account_ses_fields_ck CHECK (
    (provider = 'ses' AND ses_region IS NOT NULL)
    OR (provider <> 'ses' AND ses_region IS NULL AND ses_configuration_set IS NULL AND ses_sns_topic_arn IS NULL)
  ),
  CONSTRAINT provider_account_postmark_fields_ck CHECK (
    provider = 'postmark'
    OR (postmark_message_stream IS NULL AND postmark_broadcast_stream IS NULL AND postmark_webhook_secret_header IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS provider_account_active_org_uq
  ON ludy_email.provider_account (org_id)
  WHERE is_active;

CREATE INDEX IF NOT EXISTS provider_account_org_updated_idx
  ON ludy_email.provider_account (org_id, updated_at DESC, id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.provider_account');
SELECT ludy_kernel.agent_write_guard_install('ludy_email.provider_account');

REVOKE ALL ON TABLE ludy_email.provider_account FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_email.provider_account FROM %I', v_role);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_email.provider_account TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Defer cross-org org_id moves to RLS WITH CHECK (rls-matrix.db.test.ts asserts RLS_DENIED),
  -- while unconditionally enforcing id, created_at, and created_by immutability.
  IF (
       NOT (ludy_kernel.ctx_org_id() IS NOT NULL AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id())
       AND NEW.org_id IS DISTINCT FROM OLD.org_id
     )
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (NEW.created_by IS DISTINCT FROM OLD.created_by AND NEW.created_by IS NOT NULL) THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_ACCOUNT_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.provider_account_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_provider_account_immutable_guard ON ludy_email.provider_account;
CREATE TRIGGER b_provider_account_immutable_guard
  BEFORE UPDATE ON ludy_email.provider_account
  FOR EACH ROW EXECUTE FUNCTION ludy_email.provider_account_immutable_guard();

DROP POLICY IF EXISTS mcp_sealed_closed ON ludy_email.provider_account;
CREATE POLICY mcp_sealed_closed ON ludy_email.provider_account
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_')
  WITH CHECK (pg_catalog.left(((SELECT ludy_kernel.ctx_verified()) ->> 'kind'), 4) IS DISTINCT FROM 'mcp_');

DROP POLICY IF EXISTS member_vy_sealed_closed ON ludy_email.provider_account;
CREATE POLICY member_vy_sealed_closed ON ludy_email.provider_account
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_vy');

DROP POLICY IF EXISTS provider_account_select ON ludy_email.provider_account;
CREATE POLICY provider_account_select ON ludy_email.provider_account
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = provider_account.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS provider_account_insert ON ludy_email.provider_account;
CREATE POLICY provider_account_insert ON ludy_email.provider_account
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND (
        provider_account.created_by IS NULL
        OR provider_account.created_by = (SELECT ludy_kernel.ctx_user_id())
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = provider_account.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  );

DROP POLICY IF EXISTS provider_account_update ON ludy_email.provider_account;
CREATE POLICY provider_account_update ON ludy_email.provider_account
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = provider_account.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = provider_account.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  );

DROP POLICY IF EXISTS provider_account_delete ON ludy_email.provider_account;
CREATE POLICY provider_account_delete ON ludy_email.provider_account
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (SELECT ludy_kernel.ctx_agent_id()) IS NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = provider_account.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role = 'owner'
      )
    )
  );

-- ============================================================================
-- 2. ludy_email.provider_account_secret (MACHINERY: definer-only sealed secrets)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_email.provider_account_secret (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  provider_account_id uuid NOT NULL,
  purpose text NOT NULL DEFAULT 'outbound' CHECK (purpose IN ('outbound', 'webhook')),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 16384),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT provider_account_secret_account_purpose_uq UNIQUE (org_id, provider_account_id, purpose),
  CONSTRAINT provider_account_secret_account_fk FOREIGN KEY (org_id, provider_account_id)
    REFERENCES ludy_email.provider_account (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_email.provider_account_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_email.provider_account_secret FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_email.provider_account_secret FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_email.provider_account_secret');

-- ============================================================================
-- 3. ludy_email.provider_event_pending (MACHINERY: org-bound webhook queue)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_email.provider_event_pending (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  provider text NOT NULL CHECK (provider IN ('resend', 'ses', 'postmark')),
  provider_event_id text NOT NULL CHECK (pg_catalog.char_length(provider_event_id) BETWEEN 1 AND 255),
  provider_message_id text NOT NULL CHECK (pg_catalog.char_length(provider_message_id) BETWEEN 1 AND 255),
  kind text NOT NULL CHECK (kind IN ('delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint')),
  occurred_at timestamptz NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (
    pg_catalog.jsonb_typeof(detail) = 'object'
    AND pg_catalog.octet_length(detail::text) <= 4096
  ),
  received_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT provider_event_pending_dedupe_uq UNIQUE (org_id, provider, provider_event_id)
);

CREATE INDEX IF NOT EXISTS provider_event_pending_seq_idx
  ON ludy_email.provider_event_pending (seq);

ALTER TABLE ludy_email.provider_event_pending ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_email.provider_event_pending FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_email.provider_event_pending FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_email.provider_event_pending');

-- ============================================================================
-- 4. Sealed-context owner-only secret definers (ludy_app)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_put(
  p_account_id uuid,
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
  v_kind text := coalesce(ludy_kernel.ctx_verified() ->> 'kind', '');
  v_purpose text := 'outbound';
  v_key_id text := p_key_id;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR pg_catalog.left(v_kind, 4) = 'mcp_'
     OR v_kind = 'member_vy'
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.user_id = v_user
       JOIN ludy_kernel.user_account u ON u.id = m.user_id
       WHERE t.org_id = v_org
         AND t.status = 'active'
         AND m.role = 'owner'
         AND u.disabled_at IS NULL
     ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  PERFORM 1
  FROM ludy_email.provider_account a
  WHERE a.org_id = v_org AND a.id = p_account_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_ACCOUNT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF p_key_id = 'webhook:clear' THEN
    DELETE FROM ludy_email.provider_account_secret s
    WHERE s.org_id = v_org
      AND s.provider_account_id = p_account_id
      AND s.purpose = 'webhook';
    RETURN;
  END IF;
  IF p_key_id IS NULL THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_SECRET_INVALID' USING ERRCODE = '22023';
  END IF;
  IF p_key_id LIKE 'webhook:%' THEN
    v_purpose := 'webhook';
    v_key_id := pg_catalog.substr(p_key_id, 9);
  ELSIF p_key_id LIKE 'outbound:%' THEN
    v_purpose := 'outbound';
    v_key_id := pg_catalog.substr(p_key_id, 10);
  END IF;
  IF v_key_id !~ '^[A-Za-z0-9_.-]{1,64}$'
     OR p_envelope IS NULL
     OR pg_catalog.octet_length(p_envelope) NOT BETWEEN 1 AND 16384 THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_SECRET_INVALID' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ludy_email.provider_account_secret (org_id, provider_account_id, purpose, key_id, envelope)
  VALUES (v_org, p_account_id, v_purpose, v_key_id, p_envelope)
  ON CONFLICT ON CONSTRAINT provider_account_secret_account_purpose_uq DO UPDATE
    SET key_id = EXCLUDED.key_id,
        envelope = EXCLUDED.envelope,
        sealed_at = pg_catalog.now();
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_get(
  p_account_id uuid
)
RETURNS TABLE (purpose text, key_id text, envelope bytea)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_kind text := coalesce(ludy_kernel.ctx_verified() ->> 'kind', '');
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR pg_catalog.left(v_kind, 4) = 'mcp_'
     OR v_kind = 'member_vy'
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.user_id = v_user
       JOIN ludy_kernel.user_account u ON u.id = m.user_id
       WHERE t.org_id = v_org
         AND t.status = 'active'
         AND m.role = 'owner'
         AND u.disabled_at IS NULL
     ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.purpose, s.key_id, s.envelope
  FROM ludy_email.provider_account_secret s
  JOIN ludy_email.provider_account a ON a.org_id = s.org_id AND a.id = s.provider_account_id
  WHERE s.org_id = v_org
    AND s.provider_account_id = p_account_id
  ORDER BY s.purpose;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_drop(
  p_account_id uuid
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
  v_kind text := coalesce(ludy_kernel.ctx_verified() ->> 'kind', '');
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR pg_catalog.left(v_kind, 4) = 'mcp_'
     OR v_kind = 'member_vy'
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant t
       JOIN ludy_kernel.tenant_member m ON m.org_id = t.org_id AND m.user_id = v_user
       JOIN ludy_kernel.user_account u ON u.id = m.user_id
       WHERE t.org_id = v_org
         AND t.status = 'active'
         AND m.role = 'owner'
         AND u.disabled_at IS NULL
     ) THEN
    RAISE EXCEPTION 'CREDENTIAL_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  DELETE FROM ludy_email.provider_account_secret s
  WHERE s.org_id = v_org AND s.provider_account_id = p_account_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_email.provider_account_secret_put(uuid, text, bytea),
  ludy_email.provider_account_secret_get(uuid),
  ludy_email.provider_account_secret_drop(uuid)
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
      'ludy_email.provider_account_secret_put(uuid, text, bytea), '
      'ludy_email.provider_account_secret_get(uuid), '
      'ludy_email.provider_account_secret_drop(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_email.provider_account_secret_put(uuid, text, bytea),
  ludy_email.provider_account_secret_get(uuid),
  ludy_email.provider_account_secret_drop(uuid)
TO ludy_app;

-- ============================================================================
-- 5. Orgless signed webhook lookup and org-bound event enqueue definers (ludy_app)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_email.provider_account_webhook_lookup(
  p_provider text,
  p_webhook_key text
)
RETURNS TABLE (
  org_id uuid,
  account_id uuid,
  provider text,
  ses_region text,
  ses_sns_topic_arn text,
  postmark_webhook_secret_header text,
  key_id text,
  envelope bytea
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_provider NOT IN ('resend', 'ses', 'postmark')
     OR p_webhook_key IS NULL
     OR p_webhook_key !~ '^[a-f0-9]{32}$' THEN
    RETURN;
  END IF;
  -- Strictly joins purpose = 'webhook' so outbound provider API keys never leave the database on public webhook paths.
  -- Amazon SES uses SNS X.509 signature + topic ARN verification and needs no shared secret envelope (key_id/envelope NULL).
  RETURN QUERY
  SELECT
    a.org_id,
    a.id AS account_id,
    a.provider,
    a.ses_region,
    a.ses_sns_topic_arn,
    a.postmark_webhook_secret_header,
    s.key_id,
    s.envelope
  FROM ludy_email.provider_account a
  JOIN ludy_kernel.tenant t
    ON t.org_id = a.org_id AND t.status = 'active'
  LEFT JOIN ludy_email.provider_account_secret s
    ON s.org_id = a.org_id
   AND s.provider_account_id = a.id
   AND s.purpose = 'webhook'
  WHERE a.provider = p_provider
    AND a.webhook_key = p_webhook_key
    AND a.is_active IS TRUE
    AND a.webhook_configured IS TRUE
    AND (a.provider = 'ses' OR s.envelope IS NOT NULL)
    AND ludy_kernel.org_app_on(a.org_id, 'email')
  LIMIT 1;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_event_enqueue(
  p_org uuid,
  p_provider text,
  p_events jsonb
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_total bigint;
  v_org_total bigint;
  v_inserted integer := 0;
BEGIN
  IF p_org IS NULL
     OR p_provider NOT IN ('resend', 'ses', 'postmark')
     OR p_events IS NULL
     OR pg_catalog.jsonb_typeof(p_events) <> 'array' THEN
    RAISE EXCEPTION 'PROVIDER_EVENT_INVALID' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_events) > 100 THEN
    RAISE EXCEPTION 'PROVIDER_EVENT_BATCH_LIMIT' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.jsonb_array_length(p_events) = 0 THEN
    RETURN 0;
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM ludy_email.provider_account a
    JOIN ludy_kernel.tenant t ON t.org_id = a.org_id AND t.status = 'active'
    WHERE a.org_id = p_org
      AND a.provider = p_provider
      AND a.is_active IS TRUE
      AND a.webhook_configured IS TRUE
      AND ludy_kernel.org_app_on(a.org_id, 'email')
  ) THEN
    RETURN 0;
  END IF;

  -- Enforce per-org backlog cap first, and reserve a 200-event floor per org under the raised global cap
  -- so noisy tenants with full backlogs cannot block healthy tenants' bounce/complaint webhooks.
  SELECT pg_catalog.count(*) INTO v_org_total
  FROM ludy_email.provider_event_pending p
  WHERE p.org_id = p_org;
  IF v_org_total >= 2000 THEN
    RAISE EXCEPTION 'PROVIDER_EVENT_ORG_BACKLOG_FULL' USING ERRCODE = '53000';
  END IF;
  SELECT pg_catalog.count(*) INTO v_total FROM ludy_email.provider_event_pending;
  IF v_total >= 100000 AND v_org_total >= 200 THEN
    RAISE EXCEPTION 'PROVIDER_EVENT_BACKLOG_FULL' USING ERRCODE = '53000';
  END IF;

  INSERT INTO ludy_email.provider_event_pending (
    org_id,
    provider,
    provider_event_id,
    provider_message_id,
    kind,
    occurred_at,
    detail
  )
  SELECT
    p_org,
    p_provider,
    e.provider_event_id,
    e.provider_message_id,
    e.kind,
    e.occurred_at,
    coalesce(e.detail, '{}'::jsonb)
  FROM (
    SELECT
      item ->> 'providerEventId' AS provider_event_id,
      item ->> 'providerMessageId' AS provider_message_id,
      item ->> 'kind' AS kind,
      (item ->> 'occurredAt')::timestamptz AS occurred_at,
      CASE
        WHEN pg_catalog.jsonb_typeof(item -> 'detail') = 'object' THEN item -> 'detail'
        ELSE '{}'::jsonb
      END AS detail
    FROM pg_catalog.jsonb_array_elements(p_events) AS item
  ) e
  WHERE e.provider_event_id IS NOT NULL
    AND pg_catalog.char_length(e.provider_event_id) BETWEEN 1 AND 255
    AND e.provider_message_id IS NOT NULL
    AND pg_catalog.char_length(e.provider_message_id) BETWEEN 1 AND 255
    AND e.kind IN ('delivered', 'deferred', 'bounce_hard', 'bounce_soft', 'complaint')
    AND e.occurred_at IS NOT NULL
    AND pg_catalog.octet_length(e.detail::text) <= 4096
  ON CONFLICT ON CONSTRAINT provider_event_pending_dedupe_uq DO NOTHING;

  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  END IF;
  RETURN v_inserted;
END $$;

REVOKE ALL ON FUNCTION
  ludy_email.provider_account_webhook_lookup(text, text),
  ludy_email.provider_event_enqueue(uuid, text, jsonb)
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
      'ludy_email.provider_account_webhook_lookup(text, text), '
      'ludy_email.provider_event_enqueue(uuid, text, jsonb) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_email.provider_account_webhook_lookup(text, text),
  ludy_email.provider_event_enqueue(uuid, text, jsonb)
TO ludy_app;

-- ============================================================================
-- 6. Worker-only dispatch, webhook claim, and credential-reseal definers (ludy_worker)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_email.provider_account_worker_for_mail(
  p_org uuid,
  p_message_id uuid
)
RETURNS TABLE (
  account_id uuid,
  provider text,
  status text,
  ses_region text,
  ses_configuration_set text,
  ses_sns_topic_arn text,
  postmark_message_stream text,
  postmark_broadcast_stream text,
  key_id text,
  envelope bytea,
  credential_generation integer,
  account_updated_at timestamptz,
  default_sender_domain text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  -- Strictly scope BYO dispatch to Email-app templates (email.*) so auth/OTP/signing/HR/private-member
  -- mail stays on Ludy's trusted platform mailer and never leaks to a tenant's third-party ESP dashboard.
  RETURN QUERY
  SELECT
    a.id AS account_id,
    a.provider,
    a.status,
    a.ses_region,
    a.ses_configuration_set,
    a.ses_sns_topic_arn,
    a.postmark_message_stream,
    a.postmark_broadcast_stream,
    s.key_id,
    s.envelope,
    a.credential_generation,
    a.updated_at AS account_updated_at,
    (
      SELECT sd.domain
      FROM ludy_email.sender_domain sd
      WHERE sd.org_id = a.org_id AND sd.status = 'verified'
      ORDER BY sd.is_default DESC, sd.verified_at DESC NULLS LAST, sd.created_at, sd.domain
      LIMIT 1
    ) AS default_sender_domain
  FROM ludy_kernel.mail_message m
  JOIN ludy_email.provider_account a
    ON a.org_id = m.org_id AND a.is_active IS TRUE
  JOIN ludy_kernel.tenant t
    ON t.org_id = a.org_id AND t.status = 'active'
  LEFT JOIN ludy_email.provider_account_secret s
    ON s.org_id = a.org_id
   AND s.provider_account_id = a.id
   AND s.purpose = 'outbound'
  WHERE m.org_id = p_org
    AND m.id = p_message_id
    AND m.template_key LIKE 'email.%'
    AND ludy_kernel.org_app_on(a.org_id, 'email')
  LIMIT 1;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_event_claim(
  p_limit integer DEFAULT 100
)
RETURNS TABLE (
  org_id uuid,
  seq bigint,
  provider text,
  provider_event_id text,
  provider_message_id text,
  kind text,
  occurred_at timestamptz,
  detail jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH picked AS (
    SELECT p.org_id, p.id
    FROM ludy_email.provider_event_pending p
    ORDER BY p.seq
    LIMIT LEAST(GREATEST(coalesce(p_limit, 100), 1), 200)
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM ludy_email.provider_event_pending p
  USING picked
  WHERE p.org_id = picked.org_id AND p.id = picked.id
  RETURNING
    p.org_id,
    p.seq,
    p.provider,
    p.provider_event_id,
    p.provider_message_id,
    p.kind,
    p.occurred_at,
    p.detail;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (
  org_id uuid,
  secret_id uuid,
  provider_account_id uuid,
  provider text,
  purpose text,
  key_id text,
  sealed_at timestamptz
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.org_id, k.id AS secret_id, k.provider_account_id, a.provider, k.purpose, k.key_id, k.sealed_at
  FROM ludy_email.provider_account_secret k
  JOIN ludy_email.provider_account a
    ON a.org_id = k.org_id AND a.id = k.provider_account_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT
    k.key_id,
    pg_catalog.count(*) FILTER (WHERE a.id IS NOT NULL AND t.status IN ('active', 'offboarding')),
    pg_catalog.count(*) FILTER (WHERE a.id IS NULL OR t.status IS NULL OR t.status NOT IN ('active', 'offboarding'))
  FROM ludy_email.provider_account_secret k
  LEFT JOIN ludy_email.provider_account a ON a.org_id = k.org_id AND a.id = k.provider_account_id
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_reseal_get(
  p_org uuid,
  p_secret_id uuid
)
RETURNS TABLE (
  secret_id uuid,
  provider_account_id uuid,
  provider text,
  purpose text,
  key_id text,
  envelope bytea
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.id AS secret_id, k.provider_account_id, a.provider, k.purpose, k.key_id, k.envelope
  FROM ludy_email.provider_account_secret k
  JOIN ludy_email.provider_account a
    ON a.org_id = k.org_id AND a.id = k.provider_account_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.org_id = p_org AND k.id = p_secret_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.provider_account_secret_reseal(
  p_org uuid,
  p_secret_id uuid,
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
  v_secret ludy_email.provider_account_secret%ROWTYPE;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_PROVIDER_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_secret
  FROM ludy_email.provider_account_secret k
  WHERE k.org_id = p_org AND k.id = p_secret_id
  FOR UPDATE;
  IF NOT FOUND
     OR v_secret.key_id IS DISTINCT FROM p_from_key_id
     OR p_from_key_id = p_key_id
     OR pg_catalog.encode(pg_catalog.sha256(v_secret.envelope), 'hex') IS DISTINCT FROM p_from_sha256
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_email.provider_account a
       JOIN ludy_kernel.tenant t ON t.org_id = a.org_id
       WHERE a.org_id = p_org
         AND a.id = v_secret.provider_account_id
         AND t.status IN ('active', 'offboarding')
     ) THEN
    RETURN false;
  END IF;
  UPDATE ludy_email.provider_account_secret k
  SET key_id = p_key_id,
      envelope = p_envelope,
      sealed_at = pg_catalog.now()
  WHERE k.org_id = p_org AND k.id = p_secret_id;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION
  ludy_email.provider_account_worker_for_mail(uuid, uuid),
  ludy_email.provider_event_claim(integer),
  ludy_email.provider_account_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_email.provider_account_secret_key_counts(),
  ludy_email.provider_account_secret_reseal_get(uuid, uuid),
  ludy_email.provider_account_secret_reseal(uuid, uuid, text, text, text, bytea)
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
      'ludy_email.provider_account_worker_for_mail(uuid, uuid), '
      'ludy_email.provider_event_claim(integer), '
      'ludy_email.provider_account_secret_reseal_due(text, integer, timestamptz, uuid), '
      'ludy_email.provider_account_secret_key_counts(), '
      'ludy_email.provider_account_secret_reseal_get(uuid, uuid), '
      'ludy_email.provider_account_secret_reseal(uuid, uuid, text, text, text, bytea) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_email.provider_account_worker_for_mail(uuid, uuid),
  ludy_email.provider_event_claim(integer),
  ludy_email.provider_account_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_email.provider_account_secret_key_counts(),
  ludy_email.provider_account_secret_reseal_get(uuid, uuid),
  ludy_email.provider_account_secret_reseal(uuid, uuid, text, text, text, bytea)
TO ludy_worker;

-- ============================================================================
-- 6b. Restate ludy_kernel.mail_queued_due() for per-row ambiguous retry safety,
--     same-account pinning, and BYO auth_error pause on email.* mail (#11940)
-- ============================================================================
-- migration-lint: cross-module #11940 update ludy_kernel.mail_queued_due for per-row retry_safety, account-pinned ambiguous retries, and BYO auth_error/broker pause on email.* rows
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
      AND (
        m.template_key NOT LIKE 'email.%'
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_email.provider_account pa
          WHERE pa.org_id = m.org_id
            AND pa.is_active IS TRUE
            AND (
              pa.status = 'auth_error'
              OR pg_catalog.current_setting('ludy.byo_broker_ready', true) = 'false'
              OR NOT EXISTS (
                SELECT 1
                FROM ludy_email.sender_domain sd
                WHERE sd.org_id = pa.org_id
                  AND sd.status = 'verified'
              )
              OR (
                NULLIF(pg_catalog.current_setting('ludy.byo_openable_keys', true), '') IS NOT NULL
                AND EXISTS (
                  SELECT 1
                  FROM ludy_email.provider_account_secret s
                  WHERE s.org_id = pa.org_id
                    AND s.provider_account_id = pa.id
                    AND s.purpose = 'outbound'
                    AND NOT EXISTS (
                      SELECT 1
                      FROM pg_catalog.jsonb_array_elements_text(
                        pg_catalog.current_setting('ludy.byo_openable_keys', true)::jsonb
                      ) AS k(key_id)
                      WHERE k.key_id = s.key_id
                    )
                )
              )
            )
            AND ludy_kernel.org_app_on(m.org_id, 'email')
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
    JOIN ludy_kernel.external_call e
      ON e.org_id = m.org_id
     AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text
    LEFT JOIN ludy_kernel.external_call e1
      ON e1.org_id = m.org_id
     AND e1.key = 'mail:' || m.id::text || ':1'
    LEFT JOIN ludy_email.provider_account pa
      ON pa.org_id = m.org_id
     AND pa.is_active IS TRUE
     AND m.template_key LIKE 'email.%'
     AND ludy_kernel.org_app_on(m.org_id, 'email')
    WHERE m.status = 'ambiguous'
      AND m.stream <> 'marketing'
      AND m.attempts < 3
      AND m.updated_at < pg_catalog.now() - interval '5 minutes'
      AND e.retry_safety IN ('idempotent', 'safe')
      AND (
        (
          pa.id IS NOT NULL
          AND COALESCE(pg_catalog.current_setting('ludy.byo_broker_ready', true), 'true') <> 'false'
          AND EXISTS (
            SELECT 1
            FROM ludy_email.sender_domain sd
            WHERE sd.org_id = pa.org_id
              AND sd.status = 'verified'
          )
          AND (
            NULLIF(pg_catalog.current_setting('ludy.byo_openable_keys', true), '') IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM ludy_email.provider_account_secret s
              WHERE s.org_id = pa.org_id
                AND s.provider_account_id = pa.id
                AND s.purpose = 'outbound'
                AND NOT EXISTS (
                  SELECT 1
                  FROM pg_catalog.jsonb_array_elements_text(
                    pg_catalog.current_setting('ludy.byo_openable_keys', true)::jsonb
                  ) AS k(key_id)
                  WHERE k.key_id = s.key_id
                )
            )
          )
          AND pa.status = 'active'
          AND pa.provider = 'resend'
          AND e.target = 'resend'
          AND COALESCE(e1.started_at, e.started_at) > pg_catalog.now() - interval '24 hours'
          AND e.request_hash = (
            'sha256:' || pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  'mail-account:resend:' || pa.id::text || ':' || pa.credential_generation::text,
                  'UTF8'
                )
              ),
              'hex'
            )
          )
        )
        OR (
          pa.id IS NULL
          AND COALESCE(p_retry_ambiguous, false)
          AND (
            e.request_hash IS NULL
            OR e.request_hash = (
              'sha256:' || pg_catalog.encode(
                pg_catalog.sha256(pg_catalog.convert_to('mail-account:' || e.target || ':platform', 'UTF8')),
                'hex'
              )
            )
          )
        )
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
  ) d
  JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
  ORDER BY (d.state = 'queued' AND d.stream = 'marketing'), d.due_at
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$$;

-- migration-lint: cross-module #11940 restated mail_queued_due EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM PUBLIC;
-- migration-lint: cross-module #11940 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #11940 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11940 restated mail_queued_due EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) TO ludy_worker;

-- ============================================================================
-- 7. Restate ludy_kernel.org_purge(integer) to wipe all 3 BYO email tables
-- ============================================================================
-- migration-lint: cross-module #11940 org_purge restates the full cross-module table list from 20270605070000_ludy_sign_envelope_change_request.sql to delete ludy_email.provider_event_pending, ludy_email.provider_account_secret, and ludy_email.provider_account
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
    'ludy_email.provider_event_pending', 'ludy_email.provider_account_secret', 'ludy_email.provider_account',
    'ludy_email.webhook_delivery', 'ludy_email.webhook_endpoint',
    'ludy_email.api_daily_usage',
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.outgoing_webhook_delivery', 'ludy_messenger.outgoing_webhook', 'ludy_messenger.incoming_webhook', 'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_kernel.api_key',
    'ludy_kernel.external_mcp_action_proposal', 'ludy_kernel.external_mcp_tool', 'ludy_kernel.external_mcp_server_secret', 'ludy_kernel.external_mcp_server',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.messaging_delivery', 'ludy_sign.messaging_settings', 'ludy_sign.org_seal_config', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_catalog_source', 'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_change_request',
    'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer_page_view', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.notebook_share_otp', 'ludy_notes.notebook_share_link', 'ludy_notes.sop_onboarding_assignment', 'ludy_notes.sop_onboarding_pack_item', 'ludy_notes.sop_onboarding_pack', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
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
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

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

-- migration-lint: cross-module #11940 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #11940 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #11940 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #11940 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
