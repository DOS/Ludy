-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave J1: Outbound Ad Conversions API Feedback Loop for Meta CAPI, Google Offline, and TikTok Events (#13108):
--   1. ludy_ads.conversion_destination: org-scoped destination definitions (Meta CAPI, Google Offline, TikTok Events)
--      with pixel/dataset ID, optional Google conversion action ID, milestone triggers, test-event mode, and health counters.
--      No raw tokens stored here; only has_secret + masked_token_suffix.
--   2. ludy_ads.conversion_destination_secret: definer-only MACHINERY table storing CredentialBroker AES-GCM sealed
--      API access tokens; RLS enabled, zero login/tenant grants, narrow SECURITY DEFINER helpers for ludy_app (_put/_drop)
--      and ludy_worker (_worker_get, _reseal_due, _key_counts, _reseal).
--   3. ludy_ads.conversion_event_log: idempotent per-(org, destination, source_type, source_id) delivery ledger with
--      deterministic SHA-256 event_id dedupe key, SQL NUMERIC(20,4) value_amount, SHA-256 hashed normalized email/phone,
--      optional click ID (fbclid/gclid/ttclid), VN PDPL consent status ('skipped_no_consent'), sanitized summary, and backoff.
--   4. ludy_ads.party_conversion_consent: explicit per-party VN PDPL marketing/analytics ad-conversion consent state.
--   5. ludy_crm.attribution_touch: add optional click_id and click_id_kind ('fbclid', 'gclid', 'ttclid') columns for EMQ.
--   6. pg-boss queues: ads-conversion-enqueue (standard), ads-conversion-deliver (stately), ads-conversion-sweep (standard).
--   7. Byte-for-byte ludy_kernel.org_purge carry-forward adding the 4 new ludy_ads.* tables.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. ludy_ads.conversion_destination (org-scoped outbound CAPI destinations)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.conversion_destination (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  ad_account_id uuid NULL,
  platform text NOT NULL CONSTRAINT conversion_destination_platform_chk CHECK (platform IN ('meta_capi', 'google_offline', 'tiktok_events')),
  label text NOT NULL CONSTRAINT conversion_destination_label_chk CHECK (pg_catalog.char_length(pg_catalog.btrim(label)) BETWEEN 1 AND 80),
  pixel_or_dataset_id text NOT NULL CONSTRAINT conversion_destination_pixel_chk CHECK (pixel_or_dataset_id ~ '^[A-Za-z0-9_.-]{1,128}$'),
  conversion_action_id text NULL CONSTRAINT conversion_destination_action_chk CHECK (conversion_action_id IS NULL OR conversion_action_id ~ '^[A-Za-z0-9_.:/-]{1,128}$'),
  test_mode boolean NOT NULL DEFAULT true,
  test_event_code text NULL CONSTRAINT conversion_destination_test_code_chk CHECK (test_event_code IS NULL OR test_event_code ~ '^[A-Za-z0-9_.-]{1,64}$'),
  enabled boolean NOT NULL DEFAULT false,
  trigger_sales_order_paid boolean NOT NULL DEFAULT true,
  trigger_deal_won boolean NOT NULL DEFAULT true,
  trigger_booking_scheduled boolean NOT NULL DEFAULT false,
  has_secret boolean NOT NULL DEFAULT false,
  masked_token_suffix text NULL CONSTRAINT conversion_destination_masked_suffix_chk CHECK (masked_token_suffix IS NULL OR pg_catalog.char_length(masked_token_suffix) BETWEEN 1 AND 12),
  consecutive_failures integer NOT NULL DEFAULT 0 CONSTRAINT conversion_destination_failures_chk CHECK (consecutive_failures >= 0),
  last_sent_at timestamptz NULL,
  last_error_code text NULL CONSTRAINT conversion_destination_last_error_chk CHECK (last_error_code IS NULL OR pg_catalog.char_length(last_error_code) BETWEEN 1 AND 64),
  created_by uuid NULL,
  updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT conversion_destination_platform_pixel_uq UNIQUE (org_id, platform, pixel_or_dataset_id),
  CONSTRAINT conversion_destination_ad_account_fk FOREIGN KEY (org_id, ad_account_id)
    REFERENCES ludy_ads.ad_account (org_id, id) ON DELETE SET NULL (ad_account_id)
);

CREATE INDEX IF NOT EXISTS conversion_destination_org_created_idx
  ON ludy_ads.conversion_destination (org_id, created_at, id);

CREATE INDEX IF NOT EXISTS conversion_destination_org_ad_account_idx
  ON ludy_ads.conversion_destination (org_id, ad_account_id)
  WHERE ad_account_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS conversion_destination_org_enabled_idx
  ON ludy_ads.conversion_destination (org_id, enabled)
  WHERE enabled;

SELECT ludy_kernel.apply_tenant_rls('ludy_ads.conversion_destination');
REVOKE ALL ON TABLE ludy_ads.conversion_destination FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.conversion_destination FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.conversion_destination FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_ads.conversion_destination TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_immutable_guard() RETURNS trigger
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
    RAISE EXCEPTION 'CONVERSION_DESTINATION_IMMUTABLE_COLUMNS' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_ads.conversion_destination_immutable_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS b_conversion_destination_immutable_guard ON ludy_ads.conversion_destination;
CREATE TRIGGER b_conversion_destination_immutable_guard
  BEFORE UPDATE ON ludy_ads.conversion_destination
  FOR EACH ROW EXECUTE FUNCTION ludy_ads.conversion_destination_immutable_guard();

DROP POLICY IF EXISTS conversion_destination_select ON ludy_ads.conversion_destination;
CREATE POLICY conversion_destination_select ON ludy_ads.conversion_destination
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system')
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'agent'
      AND (SELECT ludy_kernel.ctx_verified() ->> 'kind') = 'mcp_company'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    )
  );

DROP POLICY IF EXISTS conversion_destination_insert ON ludy_ads.conversion_destination;
CREATE POLICY conversion_destination_insert ON ludy_ads.conversion_destination
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (
        conversion_destination.created_by IS NULL
        OR conversion_destination.created_by = (SELECT ludy_kernel.ctx_user_id())
      )
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = conversion_destination.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS conversion_destination_update ON ludy_ads.conversion_destination;
CREATE POLICY conversion_destination_update ON ludy_ads.conversion_destination
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = conversion_destination.org_id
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
        WHERE m.org_id = conversion_destination.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS conversion_destination_delete ON ludy_ads.conversion_destination;
CREATE POLICY conversion_destination_delete ON ludy_ads.conversion_destination
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = conversion_destination.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

-- ============================================================================
-- 2. ludy_ads.conversion_destination_secret (definer-only sealed credentials)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.conversion_destination_secret (
  org_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  destination_id uuid NOT NULL,
  key_id text NOT NULL CONSTRAINT conversion_destination_secret_key_chk CHECK (key_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  envelope bytea NOT NULL CONSTRAINT conversion_destination_secret_env_chk CHECK (pg_catalog.octet_length(envelope) BETWEEN 1 AND 8192),
  sealed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT conversion_destination_secret_dest_uq UNIQUE (org_id, destination_id),
  CONSTRAINT conversion_destination_secret_dest_fk FOREIGN KEY (org_id, destination_id)
    REFERENCES ludy_ads.conversion_destination (org_id, id) ON DELETE CASCADE
);

ALTER TABLE ludy_ads.conversion_destination_secret ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_ads.conversion_destination_secret FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_ads.conversion_destination_secret FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_ads.conversion_destination_secret');

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_put(
  p_destination_id uuid,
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
  v_agent uuid := ludy_kernel.ctx_agent_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_agent IS NOT NULL OR NOT EXISTS (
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
  IF p_destination_id IS NULL OR p_key_id IS NULL OR p_key_id !~ '^[A-Za-z0-9_.-]{1,64}$'
     OR p_envelope IS NULL OR pg_catalog.octet_length(p_envelope) < 1 OR pg_catalog.octet_length(p_envelope) > 8192 THEN
    RAISE EXCEPTION 'INVALID_SECRET_ENVELOPE' USING ERRCODE = '22023';
  END IF;
  PERFORM 1
  FROM ludy_ads.conversion_destination d
  WHERE d.org_id = v_org AND d.id = p_destination_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONVERSION_DESTINATION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO ludy_ads.conversion_destination_secret (org_id, destination_id, key_id, envelope)
  VALUES (v_org, p_destination_id, p_key_id, p_envelope)
  ON CONFLICT ON CONSTRAINT conversion_destination_secret_dest_uq DO UPDATE
    SET key_id = EXCLUDED.key_id,
        envelope = EXCLUDED.envelope,
        sealed_at = pg_catalog.now();
END $$;

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_drop(
  p_destination_id uuid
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
  v_agent uuid := ludy_kernel.ctx_agent_id();
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor IS DISTINCT FROM 'user' OR v_agent IS NOT NULL OR NOT EXISTS (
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
  DELETE FROM ludy_ads.conversion_destination_secret s
  WHERE s.org_id = v_org AND s.destination_id = p_destination_id;
END $$;

REVOKE ALL ON FUNCTION
  ludy_ads.conversion_destination_secret_put(uuid, text, bytea),
  ludy_ads.conversion_destination_secret_drop(uuid)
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
      'ludy_ads.conversion_destination_secret_put(uuid, text, bytea), '
      'ludy_ads.conversion_destination_secret_drop(uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_ads.conversion_destination_secret_put(uuid, text, bytea),
  ludy_ads.conversion_destination_secret_drop(uuid)
TO ludy_app;

-- Worker-only credential-open and credential-reseal helpers (#776, #13108).
-- Never granted to ludy_app or tenant roles; callable solely by ludy_worker.
CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_worker_get(
  p_org uuid,
  p_destination_id uuid
)
RETURNS TABLE (destination_id uuid, key_id text, envelope bytea)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_CONVERSION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT s.destination_id, s.key_id, s.envelope
  FROM ludy_ads.conversion_destination_secret s
  JOIN ludy_ads.conversion_destination d
    ON d.org_id = s.org_id AND d.id = s.destination_id AND d.has_secret IS TRUE
  JOIN ludy_kernel.tenant t
    ON t.org_id = s.org_id AND t.status IN ('active', 'offboarding')
  WHERE s.org_id = p_org
    AND s.destination_id = p_destination_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_reseal_due(
  p_key_id text,
  p_limit integer,
  p_after_sealed timestamptz,
  p_after_id uuid
)
RETURNS TABLE (org_id uuid, destination_id uuid, key_id text, sealed_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_CONVERSION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.org_id, k.destination_id, k.key_id, k.sealed_at
  FROM ludy_ads.conversion_destination_secret k
  JOIN ludy_ads.conversion_destination d
    ON d.org_id = k.org_id AND d.id = k.destination_id AND d.has_secret IS TRUE
  JOIN ludy_kernel.tenant t
    ON t.org_id = k.org_id AND t.status IN ('active', 'offboarding')
  WHERE k.key_id <> p_key_id
    AND (p_after_sealed IS NULL OR (k.sealed_at, k.destination_id) > (p_after_sealed, p_after_id))
  ORDER BY k.sealed_at, k.destination_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END $$;

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_key_counts()
RETURNS TABLE (key_id text, active bigint, inactive bigint)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_CONVERSION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT k.key_id,
    pg_catalog.count(*) FILTER (WHERE d.has_secret IS TRUE AND t.status IN ('active', 'offboarding')),
    pg_catalog.count(*) FILTER (WHERE d.has_secret IS NOT TRUE OR t.status IS NULL OR t.status NOT IN ('active', 'offboarding'))
  FROM ludy_ads.conversion_destination_secret k
  LEFT JOIN ludy_ads.conversion_destination d ON d.org_id = k.org_id AND d.id = k.destination_id
  LEFT JOIN ludy_kernel.tenant t ON t.org_id = k.org_id
  GROUP BY k.key_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_ads.conversion_destination_secret_reseal(
  p_org uuid,
  p_destination_id uuid,
  p_from_key_id text,
  p_from_sha256 text,
  p_to_key_id text,
  p_to_envelope bytea
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_updated integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_CONVERSION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_to_key_id IS NULL OR p_to_key_id !~ '^[A-Za-z0-9_.-]{1,64}$'
     OR p_to_envelope IS NULL OR pg_catalog.octet_length(p_to_envelope) < 1 OR pg_catalog.octet_length(p_to_envelope) > 8192 THEN
    RAISE EXCEPTION 'INVALID_SECRET_ENVELOPE' USING ERRCODE = '22023';
  END IF;
  UPDATE ludy_ads.conversion_destination_secret s
  SET key_id = p_to_key_id,
      envelope = p_to_envelope,
      sealed_at = pg_catalog.now()
  WHERE s.org_id = p_org
    AND s.destination_id = p_destination_id
    AND s.key_id = p_from_key_id
    AND pg_catalog.encode(pg_catalog.sha256(s.envelope), 'hex') = p_from_sha256;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated = 1;
END $$;

REVOKE ALL ON FUNCTION
  ludy_ads.conversion_destination_secret_worker_get(uuid, uuid),
  ludy_ads.conversion_destination_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_ads.conversion_destination_secret_key_counts(),
  ludy_ads.conversion_destination_secret_reseal(uuid, uuid, text, text, text, bytea)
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
      'ludy_ads.conversion_destination_secret_worker_get(uuid, uuid), '
      'ludy_ads.conversion_destination_secret_reseal_due(text, integer, timestamptz, uuid), '
      'ludy_ads.conversion_destination_secret_key_counts(), '
      'ludy_ads.conversion_destination_secret_reseal(uuid, uuid, text, text, text, bytea) FROM %I',
      v_role
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_ads.conversion_destination_secret_worker_get(uuid, uuid),
  ludy_ads.conversion_destination_secret_reseal_due(text, integer, timestamptz, uuid),
  ludy_ads.conversion_destination_secret_key_counts(),
  ludy_ads.conversion_destination_secret_reseal(uuid, uuid, text, text, text, bytea)
TO ludy_worker;

-- ============================================================================
-- 3. ludy_ads.conversion_event_log (hashed idempotent delivery ledger)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.conversion_event_log (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  destination_id uuid NOT NULL,
  source_type text NOT NULL CONSTRAINT conversion_event_log_source_type_chk CHECK (source_type IN ('sales_order', 'deal', 'booking', 'test_event')),
  source_id uuid NOT NULL,
  party_id uuid NULL,
  event_id text NOT NULL CONSTRAINT conversion_event_log_event_id_chk CHECK (event_id ~ '^[0-9a-f]{64}$'),
  event_name text NOT NULL CONSTRAINT conversion_event_log_event_name_chk CHECK (event_name IN ('Purchase', 'Lead', 'Schedule', 'CompleteRegistration')),
  event_time timestamptz NOT NULL,
  value_amount numeric(20, 4) NOT NULL DEFAULT 0 CONSTRAINT conversion_event_log_value_chk CHECK (value_amount >= 0),
  currency text NOT NULL DEFAULT 'VND' CONSTRAINT conversion_event_log_currency_chk CHECK (currency ~ '^[A-Z]{3}$'),
  email_sha256 text NULL CONSTRAINT conversion_event_log_email_sha256_chk CHECK (email_sha256 IS NULL OR email_sha256 ~ '^[0-9a-f]{64}$'),
  phone_sha256 text NULL CONSTRAINT conversion_event_log_phone_sha256_chk CHECK (phone_sha256 IS NULL OR phone_sha256 ~ '^[0-9a-f]{64}$'),
  click_id text NULL CONSTRAINT conversion_event_log_click_id_chk CHECK (click_id IS NULL OR pg_catalog.char_length(click_id) BETWEEN 1 AND 256),
  click_id_kind text NULL CONSTRAINT conversion_event_log_click_id_kind_chk CHECK (click_id_kind IS NULL OR click_id_kind IN ('fbclid', 'gclid', 'ttclid')),
  has_email_hash boolean NOT NULL DEFAULT false,
  has_phone_hash boolean NOT NULL DEFAULT false,
  has_click_id boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'queued' CONSTRAINT conversion_event_log_status_chk CHECK (status IN ('queued', 'sent', 'skipped_no_consent', 'failed')),
  transport_mode text NOT NULL DEFAULT 'stub' CONSTRAINT conversion_event_log_transport_chk CHECK (transport_mode IN ('stub', 'test_event', 'live')),
  attempt_count integer NOT NULL DEFAULT 0 CONSTRAINT conversion_event_log_attempt_chk CHECK (attempt_count >= 0),
  next_attempt_at timestamptz NULL,
  sent_at timestamptz NULL,
  response_status integer NULL CONSTRAINT conversion_event_log_resp_status_chk CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599),
  response_summary text NULL CONSTRAINT conversion_event_log_resp_summary_chk CHECK (response_summary IS NULL OR pg_catalog.char_length(response_summary) <= 240),
  last_error_code text NULL CONSTRAINT conversion_event_log_last_error_chk CHECK (last_error_code IS NULL OR pg_catalog.char_length(last_error_code) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT conversion_event_log_dedupe_uq UNIQUE (org_id, destination_id, source_type, source_id),
  CONSTRAINT conversion_event_log_dest_fk FOREIGN KEY (org_id, destination_id)
    REFERENCES ludy_ads.conversion_destination (org_id, id) ON DELETE CASCADE,
  CONSTRAINT conversion_event_log_click_pair_ck CHECK (
    (click_id IS NULL AND click_id_kind IS NULL)
    OR (click_id IS NOT NULL AND click_id_kind IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS conversion_event_log_org_dest_created_idx
  ON ludy_ads.conversion_event_log (org_id, destination_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS conversion_event_log_org_queued_due_idx
  ON ludy_ads.conversion_event_log (org_id, next_attempt_at ASC, id ASC)
  WHERE status = 'queued';

CREATE INDEX IF NOT EXISTS conversion_event_log_org_party_idx
  ON ludy_ads.conversion_event_log (org_id, party_id)
  WHERE party_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_ads.conversion_event_log');
REVOKE ALL ON TABLE ludy_ads.conversion_event_log FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.conversion_event_log FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.conversion_event_log FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_ads.conversion_event_log TO ludy_tenant;

DROP POLICY IF EXISTS conversion_event_log_select ON ludy_ads.conversion_event_log;
CREATE POLICY conversion_event_log_select ON ludy_ads.conversion_event_log
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system')
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'agent'
      AND (SELECT ludy_kernel.ctx_verified() ->> 'kind') = 'mcp_company'
      AND '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
    )
  );

DROP POLICY IF EXISTS conversion_event_log_insert ON ludy_ads.conversion_event_log;
CREATE POLICY conversion_event_log_insert ON ludy_ads.conversion_event_log
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = conversion_event_log.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

DROP POLICY IF EXISTS conversion_event_log_update ON ludy_ads.conversion_event_log;
CREATE POLICY conversion_event_log_update ON ludy_ads.conversion_event_log
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member m
          WHERE m.org_id = conversion_event_log.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin')
        )
        OR (
          conversion_event_log.status IN ('queued', 'failed')
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            WHERE m.org_id = conversion_event_log.org_id
              AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
              AND m.role = 'member'
          )
        )
      )
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_kernel.tenant_member m
          WHERE m.org_id = conversion_event_log.org_id
            AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
            AND m.role IN ('owner', 'admin')
        )
        OR (
          conversion_event_log.status = 'skipped_no_consent'
          AND conversion_event_log.email_sha256 IS NULL
          AND conversion_event_log.phone_sha256 IS NULL
          AND conversion_event_log.click_id IS NULL
          AND conversion_event_log.click_id_kind IS NULL
          AND conversion_event_log.has_email_hash = false
          AND conversion_event_log.has_phone_hash = false
          AND conversion_event_log.has_click_id = false
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            WHERE m.org_id = conversion_event_log.org_id
              AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
              AND m.role = 'member'
          )
        )
      )
    )
  );

DROP POLICY IF EXISTS conversion_event_log_delete ON ludy_ads.conversion_event_log;
CREATE POLICY conversion_event_log_delete ON ludy_ads.conversion_event_log
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      (SELECT ludy_kernel.ctx_actor_type()) = 'user'
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = conversion_event_log.org_id
          AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
          AND m.role IN ('owner', 'admin')
      )
    )
  );

-- Worker-only sweep helper returning due queued conversion events across active orgs with Ads enabled.
CREATE OR REPLACE FUNCTION ludy_ads.conversion_event_sweep_due(p_limit integer)
RETURNS TABLE (org_id uuid, event_log_id uuid, destination_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_CONVERSION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT e.org_id, e.id, e.destination_id
  FROM ludy_ads.conversion_event_log e
  JOIN ludy_ads.conversion_destination d
    ON d.org_id = e.org_id
   AND d.id = e.destination_id
   AND (d.enabled IS TRUE OR e.source_type = 'test_event')
  JOIN ludy_kernel.tenant t
    ON t.org_id = e.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'ads')
  WHERE e.status = 'queued'
    AND (e.next_attempt_at IS NULL OR e.next_attempt_at <= pg_catalog.now())
  ORDER BY COALESCE(e.next_attempt_at, e.created_at) ASC, e.id ASC
  LIMIT LEAST(GREATEST(p_limit, 1), 500);
END $$;

REVOKE ALL ON FUNCTION ludy_ads.conversion_event_sweep_due(integer)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_ads.conversion_event_sweep_due(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_ads.conversion_event_sweep_due(integer) TO ludy_worker;

-- ============================================================================
-- 4. ludy_ads.party_conversion_consent (VN PDPL marketing/analytics consent)
-- ============================================================================
CREATE TABLE IF NOT EXISTS ludy_ads.party_conversion_consent (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  party_id uuid NOT NULL,
  consent_status text NOT NULL CONSTRAINT party_conversion_consent_status_chk CHECK (consent_status IN ('granted', 'revoked')),
  consent_source text NOT NULL CONSTRAINT party_conversion_consent_source_chk CHECK (consent_source IN ('crm_manual', 'landing_form', 'checkout', 'booking_form', 'pdpl_erasure')),
  recorded_by uuid NULL,
  granted_at timestamptz NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT party_conversion_consent_party_uq UNIQUE (org_id, party_id),
  CONSTRAINT party_conversion_consent_party_fk FOREIGN KEY (org_id, party_id)
    REFERENCES ludy_kernel.party (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS party_conversion_consent_org_status_idx
  ON ludy_ads.party_conversion_consent (org_id, consent_status, updated_at DESC, id DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_ads.party_conversion_consent');
REVOKE ALL ON TABLE ludy_ads.party_conversion_consent FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.party_conversion_consent FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE ludy_ads.party_conversion_consent FROM authenticated';
  END IF;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ludy_ads.party_conversion_consent TO ludy_tenant;

-- ============================================================================
-- 5. Extend ludy_crm.attribution_touch with optional click_id / click_id_kind / click_touched_at
-- ============================================================================
-- migration-lint: cross-module #13108 capture fbclid/gclid/ttclid click IDs and click timestamp on attribution_touch for outbound Conversions API Event Match Quality
ALTER TABLE ludy_crm.attribution_touch
  ADD COLUMN IF NOT EXISTS click_id text NULL CONSTRAINT attribution_touch_click_id_chk CHECK (click_id IS NULL OR pg_catalog.char_length(click_id) BETWEEN 1 AND 256),
  ADD COLUMN IF NOT EXISTS click_id_kind text NULL CONSTRAINT attribution_touch_click_id_kind_chk CHECK (click_id_kind IS NULL OR click_id_kind IN ('fbclid', 'gclid', 'ttclid')),
  ADD COLUMN IF NOT EXISTS click_touched_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'attribution_touch_click_pair_ck'
      AND conrelid = 'ludy_crm.attribution_touch'::regclass
  ) THEN
    -- migration-lint: cross-module #13108 enforce paired click_id and click_id_kind on ludy_crm.attribution_touch
    ALTER TABLE ludy_crm.attribution_touch
      ADD CONSTRAINT attribution_touch_click_pair_ck CHECK (
        (click_id IS NULL AND click_id_kind IS NULL)
        OR (click_id IS NOT NULL AND click_id_kind IS NOT NULL)
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conname = 'attribution_touch_click_touched_at_ck'
      AND conrelid = 'ludy_crm.attribution_touch'::regclass
  ) THEN
    -- migration-lint: cross-module #13108 enforce click_touched_at is NULL whenever click_id is NULL
    ALTER TABLE ludy_crm.attribution_touch
      ADD CONSTRAINT attribution_touch_click_touched_at_ck CHECK (
        click_touched_at IS NULL OR click_id IS NOT NULL
      );
  END IF;
END $$;

-- Restate attribution_touch_immutable_guard so click_id and click_id_kind cannot be mutated
-- on immutable first-touch or deal-snapshot rows and must be NULL during PDPL erasure scrubbing.
-- migration-lint: cross-module #13108 include click_id and click_id_kind in ludy_crm.attribution_touch_immutable_guard()
CREATE OR REPLACE FUNCTION ludy_crm.attribution_touch_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_pdpl_org text := nullif(pg_catalog.current_setting('ludy.pdpl_erase', true), '');
  v_purge_org text := nullif(pg_catalog.current_setting('ludy.org_purge', true), '');
  v_purge_owner name;
  v_is_pdpl_scrub boolean := false;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.touch_role = 'first' OR OLD.deal_id IS NOT NULL THEN
      IF v_purge_org = OLD.org_id::text THEN
        SELECT r.rolname
          INTO v_purge_owner
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
         WHERE n.nspname = 'ludy_kernel'
           AND p.proname = 'org_purge'
         LIMIT 1;
        IF current_user = v_purge_owner THEN
          RETURN OLD;
        END IF;
      END IF;
      IF OLD.deal_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM ludy_crm.deal d WHERE d.org_id = OLD.org_id AND d.id = OLD.deal_id
      ) THEN
        RETURN OLD;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_kernel.party p WHERE p.org_id = OLD.org_id AND p.id = OLD.party_id
      ) THEN
        RETURN OLD;
      END IF;
      RAISE EXCEPTION 'ATTRIBUTION_TOUCH_DELETE_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     AND ludy_kernel.ctx_org_id() IS NOT NULL
     AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF OLD.touch_role = 'first' OR OLD.deal_id IS NOT NULL THEN
    IF NEW.org_id IS NOT DISTINCT FROM OLD.org_id
       AND NEW.id IS NOT DISTINCT FROM OLD.id
       AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
       AND NEW.deal_id IS NOT DISTINCT FROM OLD.deal_id
       AND NEW.touch_role IS NOT DISTINCT FROM OLD.touch_role
       AND NEW.source_kind IS NOT DISTINCT FROM OLD.source_kind
       AND NEW.source_ref_id IS NOT DISTINCT FROM OLD.source_ref_id
       AND NEW.utm_source IS NOT DISTINCT FROM OLD.utm_source
       AND NEW.utm_medium IS NOT DISTINCT FROM OLD.utm_medium
       AND NEW.utm_campaign IS NOT DISTINCT FROM OLD.utm_campaign
       AND NEW.utm_content IS NOT DISTINCT FROM OLD.utm_content
       AND NEW.referrer_host IS NOT DISTINCT FROM OLD.referrer_host
       AND NEW.click_id IS NOT DISTINCT FROM OLD.click_id
       AND NEW.click_id_kind IS NOT DISTINCT FROM OLD.click_id_kind
       AND NEW.click_touched_at IS NOT DISTINCT FROM OLD.click_touched_at
       AND NEW.touched_at IS NOT DISTINCT FROM OLD.touched_at THEN
      RETURN NEW;
    END IF;

    v_is_pdpl_scrub :=
      v_pdpl_org = OLD.org_id::text
      AND ludy_kernel.ctx_actor_type() = 'user'
      AND ludy_kernel.ctx_agent_id() IS NULL
      AND ludy_kernel.ctx_org_id() = OLD.org_id
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id
           AND m.user_id = ludy_kernel.ctx_user_id()
           AND m.role = 'owner'
      )
      AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id
      AND NEW.id IS NOT DISTINCT FROM OLD.id
      AND NEW.party_id IS NOT DISTINCT FROM OLD.party_id
      AND NEW.deal_id IS NOT DISTINCT FROM OLD.deal_id
      AND NEW.touch_role IS NOT DISTINCT FROM OLD.touch_role
      AND NEW.source_kind IS NOT DISTINCT FROM OLD.source_kind
      AND NEW.touched_at IS NOT DISTINCT FROM OLD.touched_at
      AND NEW.source_ref_id IS NULL
      AND NEW.utm_source IS NULL
      AND NEW.utm_medium IS NULL
      AND NEW.utm_campaign IS NULL
      AND NEW.utm_content IS NULL
      AND NEW.referrer_host IS NULL
      AND NEW.click_id IS NULL
      AND NEW.click_id_kind IS NULL
      AND NEW.click_touched_at IS NULL;

    IF v_is_pdpl_scrub THEN
      RETURN NEW;
    END IF;

    IF OLD.deal_id IS NOT NULL THEN
      RAISE EXCEPTION 'ATTRIBUTION_DEAL_SNAPSHOT_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RAISE EXCEPTION 'ATTRIBUTION_FIRST_TOUCH_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.party_id IS DISTINCT FROM OLD.party_id
     OR NEW.deal_id IS DISTINCT FROM OLD.deal_id
     OR NEW.touch_role IS DISTINCT FROM OLD.touch_role THEN
    RAISE EXCEPTION 'ATTRIBUTION_TOUCH_IDENTITY_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

-- migration-lint: cross-module #13108 restated attribution_touch_immutable_guard EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_crm.attribution_touch_immutable_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated attribution_touch_immutable_guard EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.attribution_touch_immutable_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ============================================================================
-- 5b. Forward sanitized ad click IDs (fbclid, gclid, ttclid) across public
--     intake definers (booking_request, bio_page_inquiry_submit,
--     web_chat_message_enqueue, landing_page_submit, landing_page_checkout).
--     Each function is restated verbatim from its latest migration with
--     identical signature, security properties, and EXECUTE grant matrix.
-- ============================================================================

-- 5b.1. Restate ludy_crm.booking_request from 20270607090000_ludy_crm_attribution.sql
-- migration-lint: cross-module #13108 restate ludy_crm.booking_request to carry optional click_id and click_id_kind from ludy.public_utm into ludy_crm.booking.attribution
CREATE OR REPLACE FUNCTION ludy_crm.booking_request(
  p_org text,
  p_type text,
  p_starts_at timestamptz,
  p_name text,
  p_email text,
  p_phone text,
  p_note text,
  p_time_zone text,
  p_token_sha256 bytea
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_email text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, '')));
  v_phone text := nullif(pg_catalog.btrim(coalesce(p_phone, '')), '');
  v_note text := nullif(pg_catalog.btrim(coalesce(p_note, '')), '');
  v_type_id uuid;
  v_type ludy_crm.event_type;
  v_id uuid;
  v_event uuid;
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_click_id text := NULL;
  v_click_id_kind text := NULL;
  v_attribution jsonb := NULL;
BEGIN
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR pg_catalog.length(v_email) > 254
     OR (v_phone IS NOT NULL AND pg_catalog.length(v_phone) NOT BETWEEN 3 AND 30) OR (v_note IS NOT NULL AND pg_catalog.length(v_note) > 1000)
     OR p_time_zone IS NULL OR pg_catalog.length(p_time_zone) NOT BETWEEN 1 AND 64 OR p_starts_at IS NULL
     OR p_token_sha256 IS NULL OR pg_catalog.length(p_token_sha256) <> 32 THEN
    RAISE EXCEPTION 'invalid booking request' USING ERRCODE = '22023';
  END IF;
  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_type_id;
  IF p_starts_at < pg_catalog.now() + pg_catalog.make_interval(mins => v_type.min_notice_min)
     OR p_starts_at > pg_catalog.now() + pg_catalog.make_interval(days => v_type.horizon_days) THEN
    RAISE EXCEPTION 'this time is no longer offered' USING ERRCODE = '55000';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_crm.booking_request:' OPERATOR(pg_catalog.||) v_type.id::text, 0));
  IF (SELECT pg_catalog.count(*) FROM ludy_crm.booking bk WHERE bk.org_id = v_org AND bk.event_type_id = v_type.id AND bk.created_at > pg_catalog.now() - interval '1 hour') >= 30 THEN
    RAISE EXCEPTION 'booking request limit reached' USING ERRCODE = '54000';
  END IF;

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
        v_click_id := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id', '')), '');
        v_click_id_kind := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id_kind', '')), '');
        IF v_click_id IS NULL OR v_click_id_kind IS NULL
           OR pg_catalog.char_length(v_click_id) > 256
           OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
           OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
          v_click_id := NULL;
          v_click_id_kind := NULL;
        END IF;
        IF v_utm_source IS NOT NULL OR v_utm_medium IS NOT NULL OR v_utm_campaign IS NOT NULL
           OR v_utm_content IS NOT NULL OR v_referrer_host IS NOT NULL OR v_click_id IS NOT NULL THEN
          v_attribution := pg_catalog.jsonb_build_object(
            'utmSource', v_utm_source,
            'utmMedium', v_utm_medium,
            'utmCampaign', v_utm_campaign,
            'utmContent', v_utm_content,
            'referrerHost', v_referrer_host
          ) || CASE
            WHEN v_click_id IS NOT NULL AND v_click_id_kind IS NOT NULL THEN
              pg_catalog.jsonb_build_object('clickId', v_click_id, 'clickIdKind', v_click_id_kind)
            ELSE '{}'::jsonb
          END;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_attribution := NULL;
    END;
  END IF;

  INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, visitor_name, email, phone, note, time_zone, request_token_sha256, attribution)
  VALUES (v_org, v_type.id, p_starts_at, p_starts_at + pg_catalog.make_interval(mins => v_type.duration_min), v_name, v_email, v_phone, v_note, p_time_zone, p_token_sha256, v_attribution)
  RETURNING id INTO v_id;
  -- migration-lint: cross-module #13108 booking_request emits outbox event for booking confirmation worker
  INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
  VALUES (v_org, 'crm.booking.requested', pg_catalog.jsonb_build_object('booking_id', v_id), 'system')
  RETURNING id INTO v_event;
  -- migration-lint: cross-module #13108 booking_request enqueues outbox_pending notification
  INSERT INTO ludy_kernel.outbox_pending (org_id, event_id) VALUES (v_org, v_event);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  RETURN v_id;
END $$;

-- migration-lint: cross-module #13108 restated ludy_crm.booking_request EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated ludy_crm.booking_request EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated ludy_crm.booking_request EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.booking_request(text, text, timestamptz, text, text, text, text, text, bytea) TO ludy_app;

-- 5b.2. Restate ludy_social.bio_page_inquiry_submit from 20270608020000_ludy_crm_referral_rewards.sql
-- migration-lint: cross-module #13108 restate ludy_social.bio_page_inquiry_submit to forward optional click_id and click_id_kind from ludy.public_utm
CREATE OR REPLACE FUNCTION ludy_social.bio_page_inquiry_submit(
  p_slug text,
  p_name text,
  p_phone text,
  p_message text,
  p_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.bio_page;
  v_name text := pg_catalog.btrim(coalesce(p_name, ''));
  v_phone text := pg_catalog.btrim(coalesce(p_phone, ''));
  v_message text := pg_catalog.btrim(coalesce(p_message, ''));
  v_consent text := pg_catalog.btrim(coalesce(p_consent_version, ''));
  v_bucket text;
  v_id uuid;
  v_consented_at timestamptz;
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_referral_code text := NULL;
  v_click_id text := NULL;
  v_click_id_kind text := NULL;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.length(v_name) NOT BETWEEN 1 AND 100
     OR pg_catalog.length(v_phone) NOT BETWEEN 6 AND 30
     OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6
     OR pg_catalog.length(v_message) NOT BETWEEN 1 AND 2000
     OR pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'invalid bio inquiry' USING ERRCODE = '22023';
  END IF;

  SELECT b.* INTO v_page
  FROM ludy_social.bio_page b
  JOIN ludy_kernel.tenant t
    ON t.org_id = b.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE b.slug = p_slug AND b.published AND b.inquiry_enabled;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.bio_inquiry:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.bio_inquiry i
    WHERE i.org_id = v_page.org_id
      AND i.page_id = v_page.id
      AND i.created_at > pg_catalog.now() - interval '1 hour'
  ) >= 30 THEN
    RAISE EXCEPTION 'bio inquiry limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'bio_inquiry' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'bio_inquiry' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'bio inquiry backlog full' USING ERRCODE = '54000';
  END IF;

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
        v_referral_code := nullif(pg_catalog.upper(pg_catalog.btrim(coalesce(v_utm_json ->> 'referral_code', ''))), '');
        IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
          v_referral_code := NULL;
        END IF;
        v_click_id := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id', '')), '');
        v_click_id_kind := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id_kind', '')), '');
        IF v_click_id IS NULL OR v_click_id_kind IS NULL
           OR pg_catalog.char_length(v_click_id) > 256
           OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
           OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
          v_click_id := NULL;
          v_click_id_kind := NULL;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_utm_source := NULL;
      v_utm_medium := NULL;
      v_utm_campaign := NULL;
      v_utm_content := NULL;
      v_referrer_host := NULL;
      v_referral_code := NULL;
      v_click_id := NULL;
      v_click_id_kind := NULL;
    END;
  END IF;

  INSERT INTO ludy_social.bio_inquiry (org_id, page_id, consent_version)
  VALUES (v_page.org_id, v_page.id, v_consent)
  RETURNING id, consented_at INTO v_id, v_consented_at;

  v_body := pg_catalog.convert_to(
    (
      pg_catalog.jsonb_build_object(
        'inquiryId', v_id,
        'orgId', v_page.org_id,
        'pageId', v_page.id,
        'slug', v_page.slug,
        'name', v_name,
        'phone', v_phone,
        'message', v_message,
        'consentVersion', v_consent,
        'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) || pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'utmSource', v_utm_source,
          'utmMedium', v_utm_medium,
          'utmCampaign', v_utm_campaign,
          'utmContent', v_utm_content,
          'referrerHost', v_referrer_host,
          'referralCode', v_referral_code,
          'clickId', v_click_id,
          'clickIdKind', v_click_id_kind
        )
      )
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('bio_inquiry', v_bucket, v_body);

  RETURN v_id;
END $$;

-- migration-lint: cross-module #13108 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated ludy_social.bio_page_inquiry_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.bio_page_inquiry_submit(text, text, text, text, text) TO ludy_app;

-- 5b.3. Restate ludy_kernel.web_chat_message_enqueue from 20270607090000_ludy_crm_attribution.sql
-- migration-lint: cross-module #13108 restate ludy_kernel.web_chat_message_enqueue to forward optional click_id and click_id_kind from ludy.public_utm
CREATE OR REPLACE FUNCTION ludy_kernel.web_chat_message_enqueue(
  p_widget_key text,
  p_token_sha256 text,
  p_message_text text,
  p_visitor_name text,
  p_visitor_email text,
  p_visitor_phone text,
  p_consent_version text
)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_widget ludy_kernel.web_chat_widget;
  v_session ludy_kernel.web_chat_session;
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_message text := pg_catalog.btrim(coalesce(p_message_text, ''));
  v_name text := nullif(pg_catalog.btrim(coalesce(p_visitor_name, '')), '');
  v_email text := nullif(pg_catalog.lower(pg_catalog.btrim(coalesce(p_visitor_email, ''))), '');
  v_phone text := nullif(pg_catalog.btrim(coalesce(p_visitor_phone, '')), '');
  v_consent text := nullif(pg_catalog.btrim(coalesce(p_consent_version, '')), '');
  v_bucket text;
  v_client_msg_id uuid := ludy_kernel.uuid_v7();
  v_utm_raw text := nullif(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_click_id text := NULL;
  v_click_id_kind text := NULL;
  v_body bytea;
BEGIN
  IF p_widget_key IS NULL OR p_widget_key !~ '^wc_[a-f0-9]{32}$'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[a-f0-9]{64}$' THEN
    RETURN NULL;
  END IF;
  IF pg_catalog.char_length(v_message) NOT BETWEEN 1 AND 2000
     OR (v_name IS NOT NULL AND pg_catalog.char_length(v_name) > 100)
     OR (v_email IS NOT NULL AND pg_catalog.char_length(v_email) > 254)
     OR (v_phone IS NOT NULL AND (pg_catalog.char_length(v_phone) NOT BETWEEN 6 AND 30 OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_consent IS NOT NULL AND pg_catalog.char_length(v_consent) > 64) THEN
    RAISE EXCEPTION 'invalid web chat message' USING ERRCODE = '22023';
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
    AND s.expires_at > v_now
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF (v_name IS NOT NULL OR v_email IS NOT NULL OR v_phone IS NOT NULL) AND v_consent IS NULL THEN
    RAISE EXCEPTION 'web chat contact consent required' USING ERRCODE = '22023';
  END IF;

  IF v_widget.require_contact_info AND v_session.message_count = 0 THEN
    IF v_name IS NULL OR (v_email IS NULL AND v_phone IS NULL) OR v_consent IS NULL THEN
      RAISE EXCEPTION 'web chat contact info required' USING ERRCODE = '22023';
    END IF;
  END IF;

  IF v_session.message_count >= 200 THEN
    RAISE EXCEPTION 'web chat session limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_widget.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'web_chat' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'web_chat' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'web chat backlog full' USING ERRCODE = '54000';
  END IF;

  IF v_utm_raw IS NOT NULL THEN
    BEGIN
      v_utm_json := v_utm_raw::jsonb;
      IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
        v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
        v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
        IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
          v_referrer_host := NULL;
        END IF;
        v_click_id := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id', '')), '');
        v_click_id_kind := nullif(pg_catalog.btrim(coalesce(v_utm_json ->> 'click_id_kind', '')), '');
        IF v_click_id IS NULL OR v_click_id_kind IS NULL
           OR pg_catalog.char_length(v_click_id) > 256
           OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
           OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
          v_click_id := NULL;
          v_click_id_kind := NULL;
        END IF;
      END IF;
    EXCEPTION WHEN others THEN
      v_utm_source := NULL;
      v_utm_medium := NULL;
      v_utm_campaign := NULL;
      v_utm_content := NULL;
      v_referrer_host := NULL;
      v_click_id := NULL;
      v_click_id_kind := NULL;
    END;
  END IF;

  UPDATE ludy_kernel.web_chat_session
  SET message_count = message_count + 1,
      consent_version = COALESCE(consent_version, v_consent),
      consented_at = COALESCE(consented_at, CASE WHEN v_consent IS NOT NULL THEN v_now ELSE NULL END),
      last_seen_at = v_now,
      updated_at = v_now,
      expires_at = GREATEST(expires_at, v_now + interval '7 days')
  WHERE org_id = v_session.org_id
    AND id = v_session.id;

  v_body := pg_catalog.convert_to(
    (
      pg_catalog.jsonb_build_object(
        'orgId', v_widget.org_id,
        'widgetId', v_widget.id,
        'sessionId', v_session.id,
        'clientMessageId', v_client_msg_id,
        'sourceKind', v_session.source_kind,
        'sourceSlug', v_session.source_slug,
        'originHost', v_session.origin_host,
        'message', v_message,
        'visitorName', v_name,
        'visitorEmail', v_email,
        'visitorPhone', v_phone,
        'consentVersion', v_consent,
        'sentAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) || pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'utmSource', v_utm_source,
          'utmMedium', v_utm_medium,
          'utmCampaign', v_utm_campaign,
          'utmContent', v_utm_content,
          'referrerHost', v_referrer_host,
          'clickId', v_click_id,
          'clickIdKind', v_click_id_kind
        )
      )
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('web_chat', v_bucket, v_body);

  RETURN v_client_msg_id;
END $$;

-- migration-lint: cross-module #13108 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated ludy_kernel.web_chat_message_enqueue EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_kernel.web_chat_message_enqueue(text, text, text, text, text, text, text) TO ludy_app;

-- 5b.4. Restate ludy_social.landing_page_submit from 20270608160000_ludy_social_landing_page_version_required.sql
-- migration-lint: cross-module #13108 restate ludy_social.landing_page_submit to forward optional clickId and clickIdKind into the landing_page inbound notice
CREATE OR REPLACE FUNCTION ludy_social.landing_page_submit(p_slug text, p_payload jsonb)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_name text;
  v_email text;
  v_phone text;
  v_company text;
  v_note text;
  v_consent text;
  v_email_consent boolean;
  v_email_consent_text text;
  v_email_consent_version text;
  v_stored_consent_version text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_referral_code text;
  v_click_id text;
  v_click_id_kind text;
  v_promo_code text;
  v_promo_code_id uuid := NULL;
  v_bucket text;
  v_id uuid;
  v_consented_at timestamptz;
  v_body bytea;
  v_req_name boolean;
  v_req_email boolean;
  v_req_phone boolean;
  v_req_company boolean;
  v_req_note boolean;
  v_at_pos int;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE p.slug = p_slug
    AND p.status = 'published';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_page_id := pg_catalog.btrim(coalesce(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(coalesce(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at = '' OR NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
     <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;

  v_name := pg_catalog.btrim(coalesce(p_payload ->> 'name', ''));
  v_email := pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(coalesce(p_payload ->> 'phone', ''));
  v_company := pg_catalog.btrim(coalesce(p_payload ->> 'company', ''));
  v_note := pg_catalog.btrim(coalesce(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(coalesce(p_payload ->> 'consentVersion', ''));
  v_email_consent := (pg_catalog.lower(coalesce(p_payload ->> 'emailMarketingConsent', '')) = 'true')
    AND v_page.email_sequence_id IS NOT NULL
    AND ludy_kernel.org_app_on(v_page.org_id, 'email')
    AND v_email <> '';
  v_utm_source := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'referrerHost', ''))), '');
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(coalesce(p_payload ->> 'referralCode', ''))), '');
  v_click_id := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'clickId', '')), '');
  v_click_id_kind := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'clickIdKind', '')), '');

  IF v_utm_source IS NOT NULL AND (pg_catalog.length(v_utm_source) > 80 OR v_utm_source !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_source ~ '[0-9]{7,}') THEN
    v_utm_source := NULL;
  END IF;
  IF v_utm_medium IS NOT NULL AND (pg_catalog.length(v_utm_medium) > 80 OR v_utm_medium !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_medium ~ '[0-9]{7,}') THEN
    v_utm_medium := NULL;
  END IF;
  IF v_utm_campaign IS NOT NULL AND (pg_catalog.length(v_utm_campaign) > 80 OR v_utm_campaign !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_campaign ~ '[0-9]{7,}') THEN
    v_utm_campaign := NULL;
  END IF;
  IF v_utm_content IS NOT NULL AND (pg_catalog.length(v_utm_content) > 80 OR v_utm_content !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_content ~ '[0-9]{7,}') THEN
    v_utm_content := NULL;
  END IF;
  IF v_utm_term IS NOT NULL AND (pg_catalog.length(v_utm_term) > 80 OR v_utm_term !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_term ~ '[0-9]{7,}') THEN
    v_utm_term := NULL;
  END IF;
  IF v_referrer_host IS NOT NULL AND (pg_catalog.length(v_referrer_host) > 253 OR v_referrer_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$') THEN
    v_referrer_host := NULL;
  END IF;
  IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
    v_referral_code := NULL;
  END IF;
  IF v_click_id IS NULL OR v_click_id_kind IS NULL
     OR pg_catalog.char_length(v_click_id) > 256
     OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
     OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
    v_click_id := NULL;
    v_click_id_kind := NULL;
  END IF;

  v_req_name := coalesce(v_page.form_fields ->> 'name', 'required') = 'required';
  v_req_email := coalesce(v_page.form_fields ->> 'email', 'optional') = 'required';
  v_req_phone := coalesce(v_page.form_fields ->> 'phone', 'required') = 'required';
  v_req_company := coalesce(v_page.form_fields ->> 'company', 'hidden') = 'required';
  v_req_note := coalesce(v_page.form_fields ->> 'note', 'optional') = 'required';
  v_at_pos := pg_catalog.strpos(v_email, '@');

  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_name) > 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_company) > 160
     OR pg_catalog.length(v_note) > 2000
     OR (v_req_name AND v_name = '')
     OR (v_req_email AND v_email = '')
     OR (v_req_phone AND v_phone = '')
     OR (v_req_company AND v_company = '')
     OR (v_req_note AND v_note = '')
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;

  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(coalesce(p_payload ->> 'promoCode', ''))), '');
    IF v_promo_code IS NOT NULL THEN
      IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' OR NOT ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
      SELECT pc.id INTO v_promo_code_id
      FROM ludy_crm.promo_code pc
      WHERE pc.org_id = v_page.org_id
        AND pc.code = v_promo_code
        AND pc.status = 'active'
        AND pc.restricted_party_id IS NULL
        AND (pc.starts_at IS NULL OR pc.starts_at <= pg_catalog.now())
        AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
        AND (
          pc.max_total_uses IS NULL
          OR (
            pc.redemption_count - (
              SELECT pg_catalog.count(*)::int
              FROM ludy_crm.promo_redemption pr
              JOIN ludy_crm.quote q
                ON q.org_id = pr.org_id AND q.id = pr.quote_id
              WHERE pr.org_id = pc.org_id
                AND pr.promo_code_id = pc.id
                AND pr.target_kind = 'quote'
                AND pr.status = 'applied'
                AND q.status = 'sent'
                AND q.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            )
          ) < pc.max_total_uses
        )
      LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > pg_catalog.now() - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  v_email_consent_text := COALESCE(
    NULLIF(pg_catalog.btrim(v_page.email_consent_label), ''),
    'Tôi đồng ý nhận email tin tức và ưu đãi tiếp theo (có thể hủy đăng ký bất kỳ lúc nào).'
  );
  IF v_email_consent THEN
    v_email_consent_version := 'lp-email-v1:' OPERATOR(pg_catalog.||) pg_catalog.substr(
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_email_consent_text, 'UTF8')), 'hex'),
      1,
      16
    );
    v_stored_consent_version := pg_catalog.left(v_consent OPERATOR(pg_catalog.||) '|' OPERATOR(pg_catalog.||) v_email_consent_version, 64);
  ELSE
    v_email_consent_version := NULL;
    v_stored_consent_version := v_consent;
  END IF;

  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, email_sequence_id, promo_code_id, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, CASE WHEN v_email_consent THEN v_page.email_sequence_id ELSE NULL END, v_promo_code_id, 'queued', v_stored_consent_version, v_email_consent,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id, consented_at INTO v_id, v_consented_at;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'submissionId', v_id,
      'orgId', v_page.org_id,
      'pageId', v_page.id,
      'slug', v_page.slug,
      'pageTitle', v_page.title,
      'pipelineId', v_page.pipeline_id,
      'stageId', v_page.stage_id,
      'sourceTag', v_page.source_tag,
      'emailSequenceId', v_page.email_sequence_id,
      'promoCodeId', v_promo_code_id,
      'promoCode', v_promo_code,
      'referralCode', v_referral_code,
      'name', NULLIF(v_name, ''),
      'email', NULLIF(v_email, ''),
      'phone', NULLIF(v_phone, ''),
      'company', NULLIF(v_company, ''),
      'note', NULLIF(v_note, ''),
      'consentVersion', v_stored_consent_version,
      'emailConsentTextVersion', v_email_consent_version,
      'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'emailMarketingConsent', v_email_consent,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host,
      'clickId', v_click_id,
      'clickIdKind', v_click_id_kind
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page', v_bucket, v_body);

  RETURN v_id;
END $$;

-- migration-lint: cross-module #13108 restated ludy_social.landing_page_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_submit(text, jsonb) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated ludy_social.landing_page_submit EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_submit(text, jsonb) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated ludy_social.landing_page_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_submit(text, jsonb) TO ludy_app;

-- 5b.5. Restate ludy_social.landing_page_checkout from 20270610030000_ludy_social_flash_sales_restock_waitlist.sql
-- migration-lint: cross-module #13108 restate ludy_social.landing_page_checkout carrying forward 20270610030000 verbatim and forwarding optional clickId and clickIdKind into the landing_page_checkout inbound notice
CREATE OR REPLACE FUNCTION ludy_social.landing_page_checkout(p_slug text, p_payload jsonb, p_token_sha256 text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_buyer_name text;
  v_email text;
  v_phone text;
  v_phone_k text;
  v_shipping_address text;
  v_note text;
  v_consent text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_referral_code text;
  v_affiliate_code text;
  v_click_id text;
  v_click_id_kind text;
  v_affiliate_partner_id uuid := NULL;
  v_affiliate_code_applied text := NULL;
  v_at_pos integer;
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_effective_price numeric(20, 4);
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_resolved_lines jsonb := '[]'::jsonb;
  v_line_no smallint := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_promo_code_id uuid := NULL;
  v_promo_code_applied text := NULL;
  v_promo_discount numeric(20, 4) := 0;
  v_expired_quote_holds integer := 0;
  v_party_uses integer := 0;
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_id uuid := NULL;
  v_gc_code_applied text := NULL;
  v_gc_applied numeric(20, 4) := 0;
  v_gc_new_balance numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
  v_bucket text;
  v_entity_id uuid;
  v_party_id uuid;
  v_party_ids uuid[];
  v_order_id uuid := ludy_kernel.uuid_v7();
  v_alloc record;
  v_year text;
  v_order_number text;
  v_payment_code text := NULL;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_seed bytea;
  v_cand text;
  v_attempt integer;
  v_i integer;
  v_submission_id uuid;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_page_id := pg_catalog.btrim(COALESCE(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(COALESCE(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at <> '' THEN
    IF NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
      RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
       <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
      RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  v_buyer_name := pg_catalog.btrim(COALESCE(p_payload ->> 'buyerName', COALESCE(p_payload ->> 'name', '')));
  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(COALESCE(p_payload ->> 'phone', ''));
  v_shipping_address := pg_catalog.btrim(COALESCE(p_payload ->> 'shippingAddress', ''));
  v_note := pg_catalog.btrim(COALESCE(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(COALESCE(p_payload ->> 'consentVersion', ''));
  v_utm_source := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'referrerHost', ''))), '');
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'referralCode', ''))), '');
  v_affiliate_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'affiliateCode', COALESCE(p_payload ->> 'ctv', '')))), '');
  v_click_id := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'clickId', '')), '');
  v_click_id_kind := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'clickIdKind', '')), '');

  IF v_utm_source IS NOT NULL AND (pg_catalog.length(v_utm_source) > 80 OR v_utm_source !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_source ~ '[0-9]{7,}') THEN
    v_utm_source := NULL;
  END IF;
  IF v_utm_medium IS NOT NULL AND (pg_catalog.length(v_utm_medium) > 80 OR v_utm_medium !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_medium ~ '[0-9]{7,}') THEN
    v_utm_medium := NULL;
  END IF;
  IF v_utm_campaign IS NOT NULL AND (pg_catalog.length(v_utm_campaign) > 80 OR v_utm_campaign !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_campaign ~ '[0-9]{7,}') THEN
    v_utm_campaign := NULL;
  END IF;
  IF v_utm_content IS NOT NULL AND (pg_catalog.length(v_utm_content) > 80 OR v_utm_content !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_content ~ '[0-9]{7,}') THEN
    v_utm_content := NULL;
  END IF;
  IF v_utm_term IS NOT NULL AND (pg_catalog.length(v_utm_term) > 80 OR v_utm_term !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_term ~ '[0-9]{7,}') THEN
    v_utm_term := NULL;
  END IF;
  IF v_referrer_host IS NOT NULL AND (pg_catalog.length(v_referrer_host) > 253 OR v_referrer_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$') THEN
    v_referrer_host := NULL;
  END IF;
  IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
    v_referral_code := NULL;
  END IF;
  IF v_affiliate_code IS NOT NULL AND v_affiliate_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    v_affiliate_code := NULL;
  END IF;
  IF v_click_id IS NULL OR v_click_id_kind IS NULL
     OR pg_catalog.char_length(v_click_id) > 256
     OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
     OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
    v_click_id := NULL;
    v_click_id_kind := NULL;
  END IF;

  v_at_pos := pg_catalog.strpos(v_email, '@');
  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_buyer_name) NOT BETWEEN 1 AND 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_shipping_address) > 400
     OR pg_catalog.length(v_note) > 500
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);
  END LOOP;

  PERFORM 1
  FROM ludy_social.landing_page_catalog_item ci
  WHERE ci.org_id = v_page.org_id
    AND ci.page_id = v_page.id
    AND ci.id = ANY(v_seen_ids)
  ORDER BY ci.id ASC
  FOR UPDATE;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    v_item_id := pg_catalog.lower(pg_catalog.btrim(v_item ->> 'itemId'))::uuid;
    v_qty := pg_catalog.btrim(v_item ->> 'quantity')::integer;

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;

    IF v_cat.out_of_stock OR (v_cat.quantity_cap IS NOT NULL AND v_cat.quantity_sold + v_qty > v_cat.quantity_cap) THEN
      RAISE EXCEPTION 'catalog_item_out_of_stock' USING ERRCODE = 'P0004';
    END IF;

    UPDATE ludy_social.landing_page_catalog_item
    SET quantity_sold = quantity_sold + v_qty,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_cat.id;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_effective_price := CASE
      WHEN v_cat.flash_price_amount IS NOT NULL AND v_now >= v_cat.flash_starts_at AND v_now <= v_cat.flash_ends_at
        THEN v_cat.flash_price_amount
      ELSE v_cat.unit_price
    END;

    IF NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'expectedUnitPrice', '')), '') IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(pg_catalog.btrim(v_item ->> 'expectedUnitPrice'), 'numeric') THEN
        RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
      END IF;
      IF pg_catalog.btrim(v_item ->> 'expectedUnitPrice')::numeric <> v_effective_price THEN
        RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_effective_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
    v_line_no := v_line_no + 1;
    v_resolved_lines := v_resolved_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineNo', v_line_no,
        'description', v_cat.display_title,
        'unit', v_cat.unit,
        'quantity', v_qty,
        'unitPrice', v_effective_price,
        'vatRate', v_cat.vat_rate,
        'amount', v_line_amount,
        'vatAmount', v_line_vat,
        'stockItemId', CASE WHEN v_cat.source_kind = 'stock_item' THEN v_cat.source_id ELSE NULL END,
        'catalogItemId', v_cat.id
      )
    );
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > v_now - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  SELECT le.id INTO v_entity_id
  FROM ludy_kernel.legal_entity le
  WHERE le.org_id = v_page.org_id
  ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
  LIMIT 1;
  IF v_entity_id IS NULL THEN
    RAISE EXCEPTION 'ORG_DEFAULT_ENTITY_MISSING' USING ERRCODE = '55000';
  END IF;

  v_party_id := NULL;
  IF v_phone <> '' THEN
    v_phone_k := ludy_kernel.phone_key(v_phone);
    IF v_phone_k IS NOT NULL THEN
      SELECT canonical.id INTO v_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party canonical
        ON canonical.org_id = p.org_id
       AND canonical.id = COALESCE(p.duplicate_of, p.id)
      WHERE p.org_id = v_page.org_id
        AND p.phone IS NOT NULL
        AND ludy_kernel.phone_key(p.phone) = v_phone_k
        AND p.erased_at IS NULL
        AND canonical.erased_at IS NULL
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1;
    END IF;
  END IF;
  IF v_party_id IS NULL AND v_email <> '' THEN
    SELECT canonical.id INTO v_party_id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party canonical
      ON canonical.org_id = p.org_id
     AND canonical.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = v_page.org_id
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
      AND p.erased_at IS NULL
      AND canonical.erased_at IS NULL
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  IF v_party_id IS NULL THEN
    INSERT INTO ludy_kernel.party (
      org_id, kind, name, phone, phone_trust, email, email_trust, address, source_trust, actor_origin, tainted
    )
    VALUES (
      v_page.org_id,
      'person',
      v_buyer_name,
      NULLIF(v_phone, ''),
      CASE WHEN v_phone <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_email, ''),
      CASE WHEN v_email <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_shipping_address, ''),
      'external',
      'ui',
      true
    )
    RETURNING id INTO v_party_id;
  END IF;

  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
    FOR UPDATE;
    IF NOT FOUND
       OR v_promo.status <> 'active'
       OR v_promo.restricted_party_id IS NOT NULL
       OR (v_promo.starts_at IS NOT NULL AND v_promo.starts_at > v_now)
       OR (v_promo.expires_at IS NOT NULL AND v_promo.expires_at <= v_now)
       OR (v_promo.currency IS NOT NULL AND v_promo.currency <> v_currency)
       OR (v_promo.min_order_amount IS NOT NULL AND v_subtotal < v_promo.min_order_amount) THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < v_today;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.max_uses_per_party IS NOT NULL THEN
      SELECT COALESCE(pg_catalog.array_agg(p.id), ARRAY[v_party_id]::uuid[]) INTO v_party_ids
      FROM ludy_kernel.party p
      WHERE p.org_id = v_page.org_id
        AND (p.id = v_party_id OR p.duplicate_of = v_party_id);
      SELECT pg_catalog.count(*)::int INTO v_party_uses
      FROM ludy_crm.promo_redemption pr
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.party_id = ANY(v_party_ids)
        AND pr.status = 'applied'
        AND NOT (pr.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < v_today);
      IF v_party_uses >= v_promo.max_uses_per_party THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    v_promo_code_id := v_promo.id;
    v_promo_code_applied := v_promo.code;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > v_now)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_new_balance := v_gc.balance_amount - v_gc_applied;
    v_gc_id := v_gc.id;
    v_gc_code_applied := v_gc.code_norm;
    v_amount_due := v_total - v_gc_applied;

    UPDATE ludy_crm.gift_card
    SET balance_amount = v_gc_new_balance,
        status = CASE WHEN v_gc_new_balance = 0 THEN 'depleted' ELSE 'active' END,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_gc.id;
  ELSE
    v_amount_due := v_total;
  END IF;

  SELECT a.period_key, a.number INTO v_alloc
  FROM ludy_kernel.number_allocate(v_page.org_id, v_entity_id, 'crm.sales_order', v_today, 'crm.sales_order', v_order_id) a;
  v_year := CASE WHEN v_alloc.period_key ~ '^[0-9]{4}' THEN pg_catalog.substr(v_alloc.period_key, 1, 4) ELSE pg_catalog.to_char(v_today, 'YYYY') END;
  v_order_number := 'DH-' OPERATOR(pg_catalog.||) v_year OPERATOR(pg_catalog.||) '-' OPERATOR(pg_catalog.||)
    CASE
      WHEN pg_catalog.length(v_alloc.number::text) >= 4 THEN v_alloc.number::text
      ELSE pg_catalog.lpad(v_alloc.number::text, 4, '0')
    END;

  IF v_currency = 'VND' THEN
    FOR v_attempt IN 1..8 LOOP
      v_seed := pg_catalog.sha256(
        pg_catalog.convert_to(v_order_id::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) v_attempt::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) pg_catalog.gen_random_uuid()::text, 'UTF8')
      );
      v_cand := 'LDYDH';
      FOR v_i IN 0..7 LOOP
        v_cand := v_cand OPERATOR(pg_catalog.||) pg_catalog.substr(v_alphabet, (pg_catalog.get_byte(v_seed, v_i) % 32) + 1, 1);
      END LOOP;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order o
        WHERE o.org_id = v_page.org_id AND o.payment_code = v_cand
      ) THEN
        v_payment_code := v_cand;
        EXIT;
      END IF;
    END LOOP;
    IF v_payment_code IS NULL THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_CODE_EXHAUSTED' USING ERRCODE = '53000';
    END IF;
  END IF;

  IF v_affiliate_code IS NOT NULL THEN
    SELECT ap.id, ap.code_norm
    INTO v_affiliate_partner_id, v_affiliate_code_applied
    FROM ludy_crm.affiliate_partner ap
    JOIN ludy_kernel.party ap_p0
      ON ap_p0.org_id = ap.org_id AND ap_p0.id = ap.party_id
    JOIN ludy_kernel.party ap_p
      ON ap_p.org_id = ap_p0.org_id AND ap_p.id = COALESCE(ap_p0.duplicate_of, ap_p0.id)
    WHERE ap.org_id = v_page.org_id
      AND ap.code_norm = v_affiliate_code
      AND ap.status = 'active'
      AND ap.erased_at IS NULL
      AND ap_p.erased_at IS NULL
      AND ap_p.id <> v_party_id
      AND ap_p0.id <> v_party_id
      AND NOT (
        v_email <> ''
        AND (
          (ap_p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p.email)) = v_email)
          OR (ap_p0.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p0.email)) = v_email)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm = v_email
          )
        )
      )
      AND NOT (
        v_phone_k IS NOT NULL
        AND (
          (ap_p.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p.phone) = v_phone_k)
          OR (ap_p0.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p0.phone) = v_phone_k)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'phone'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND ludy_kernel.phone_key(cp.value_norm) = v_phone_k
          )
        )
      )
    LIMIT 1;
  END IF;

  INSERT INTO ludy_crm.sales_order (
    org_id, id, quote_id, deal_id, party_id, issuer_entity_id,
    number, order_date, status, currency,
    buyer_name, buyer_tax_code, buyer_address, buyer_email,
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, gift_card_id, gift_card_code, gift_card_applied_amount, total,
    affiliate_partner_id, affiliate_code,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_gc_id, v_gc_code_applied, v_gc_applied, v_total,
    v_affiliate_partner_id, v_affiliate_code_applied,
    v_payment_code, 'unpaid',
    NULL, NULL, 'landing_page', v_page.id,
    v_page.created_by
  );

  INSERT INTO ludy_crm.sales_order_line (
    org_id, order_id, line_no, kind, description, unit,
    quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
  )
  SELECT
    v_page.org_id,
    v_order_id,
    (l ->> 'lineNo')::smallint,
    'item',
    l ->> 'description',
    NULLIF(l ->> 'unit', ''),
    (l ->> 'quantity')::numeric(20, 6),
    (l ->> 'unitPrice')::numeric(24, 8),
    0,
    CASE WHEN (l ->> 'vatRate') = 'exempt' THEN 'KCT' ELSE (l ->> 'vatRate') END,
    (l ->> 'amount')::numeric(20, 4),
    (l ->> 'vatAmount')::numeric(20, 4),
    CASE WHEN NULLIF(l ->> 'stockItemId', '') IS NOT NULL THEN (l ->> 'stockItemId')::uuid ELSE NULL END,
    CASE WHEN NULLIF(l ->> 'catalogItemId', '') IS NOT NULL THEN (l ->> 'catalogItemId')::uuid ELSE NULL END
  FROM pg_catalog.jsonb_array_elements(v_resolved_lines) AS l;

  IF v_note <> '' THEN
    INSERT INTO ludy_crm.sales_order_line (
      org_id, order_id, line_no, kind, description, unit,
      quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
    )
    VALUES (
      v_page.org_id,
      v_order_id,
      (v_line_no + 1)::smallint,
      'text',
      pg_catalog.left(v_note, 500),
      NULL,
      NULL,
      NULL,
      0,
      NULL,
      0,
      0,
      NULL,
      NULL
    );
  END IF;

  IF v_promo_code_id IS NOT NULL THEN
    UPDATE ludy_crm.promo_code
    SET redemption_count = redemption_count + 1,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_promo_code_id;

    INSERT INTO ludy_crm.promo_redemption (
      org_id, promo_code_id, target_kind, quote_id, sales_order_id, party_id,
      currency, order_subtotal, discount_amount, status, applied_by
    )
    VALUES (
      v_page.org_id, v_promo_code_id, 'sales_order', NULL, v_order_id, v_party_id,
      v_currency, v_subtotal, v_promo_discount, 'applied', v_page.created_by
    );
  END IF;

  IF v_gc_id IS NOT NULL AND v_gc_applied > 0 THEN
    INSERT INTO ludy_crm.gift_card_ledger (
      org_id, gift_card_id, entry_kind, delta_amount, balance_after, currency,
      quote_id, sales_order_id, party_id, note, actor_user_id, occurred_at
    )
    VALUES (
      v_page.org_id, v_gc_id, 'redeem', -v_gc_applied, v_gc_new_balance, v_currency,
      NULL, v_order_id, v_party_id, 'landing_page_checkout', NULL, v_now
    );
  END IF;

  INSERT INTO ludy_crm.sales_order_link (
    org_id, order_id, token_sha256, expires_at, created_by
  )
  VALUES (
    v_page.org_id, v_order_id, p_token_sha256, v_now + interval '30 days', v_page.created_by
  );

  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, party_id, sales_order_id, promo_code_id,
    submission_kind, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, v_party_id, v_order_id, v_promo_code_id,
    'order', 'queued', v_consent, false,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id INTO v_submission_id;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'orgId', v_page.org_id,
      'submissionId', v_submission_id,
      'pageId', v_page.id,
      'pageSlug', v_page.slug,
      'orderId', v_order_id,
      'partyId', v_party_id,
      'placedOn', v_today::text,
      'amount', pg_catalog.trim_scale(v_total)::text,
      'currency', v_currency,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host,
      'referralCode', v_referral_code,
      'clickId', v_click_id,
      'clickIdKind', v_click_id_kind
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page_checkout', v_bucket, v_body);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orderId', v_order_id,
    'orderNumber', v_order_number,
    'submissionId', v_submission_id,
    'status', 'pending_confirmation',
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'promoCode', v_promo_code_applied,
    'promoDiscountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'giftCardCode', v_gc_code_applied,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text,
    'paymentCode', v_payment_code
  );
END $$;

-- migration-lint: cross-module #13108 restated ludy_social.landing_page_checkout EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated ludy_social.landing_page_checkout EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated ludy_social.landing_page_checkout EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;

-- ============================================================================
-- 6. pg-boss queues for outbound Ad Conversions API pipeline
-- ============================================================================
SELECT ludy_jobs.create_queue('ads-conversion-enqueue', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('ads-conversion-deliver', '{"policy":"stately","deadLetter":"kernel-job.dlq"}'::jsonb);
SELECT ludy_jobs.create_queue('ads-conversion-sweep', '{"policy":"standard","deadLetter":"kernel-job.dlq"}'::jsonb);

-- ============================================================================
-- 7. Restate ludy_kernel.org_purge(integer) verbatim adding the 4 ludy_ads CAPI tables
-- ============================================================================
-- migration-lint: cross-module #13108 org_purge restates the full cross-module table list from 20270610130000_ludy_projects_rfi_submittals.sql verbatim, adding ludy_ads.conversion_destination_secret, conversion_event_log, conversion_destination, and party_conversion_consent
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
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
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
    'ludy_finance.ad_invoice_posting', 'ludy_ads.conversion_destination_secret', 'ludy_ads.conversion_event_log', 'ludy_ads.conversion_destination', 'ludy_ads.party_conversion_consent', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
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
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_notice', 'ludy_finance.payment_collection_hook', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.lead_score_snapshot', 'ludy_crm.lead_score_rule', 'ludy_crm.restock_waitlist', 'ludy_crm.party_loyalty', 'ludy_crm.loyalty_tier', 'ludy_crm.lifecycle_reminder', 'ludy_crm.party_profile', 'ludy_crm.price_list_item', 'ludy_crm.price_list', 'ludy_crm.item_bundle_line', 'ludy_crm.item_bundle', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.group_session_registration', 'ludy_crm.group_session', 'ludy_crm.session_credit_ledger', 'ludy_crm.customer_service_pack', 'ludy_crm.service_pack_template', 'ludy_crm.customer_feedback', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.retainer_cycle', 'ludy_crm.retainer', 'ludy_crm.referral_conversion', 'ludy_crm.customer_referral_code', 'ludy_crm.referral_program', 'ludy_crm.promo_redemption', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.affiliate_commission_ledger', 'ludy_crm.order_return_claim', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.gift_card_ledger', 'ludy_crm.sales_order_payment_milestone', 'ludy_crm.customer_portal_link', 'ludy_crm.sales_order_link', 'ludy_crm.sales_order', 'ludy_crm.affiliate_partner', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote_payment_milestone', 'ludy_crm.quote', 'ludy_crm.gift_card', 'ludy_crm.promo_code', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.custom_field_value', 'ludy_crm.custom_field_definition', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.pipeline', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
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
  DELETE FROM ludy_hr.employee_lifecycle_change elc WHERE elc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_lifecycle_change', v_n);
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
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys || v_coworker_attachment_keys;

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

-- migration-lint: cross-module #13108 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #13108 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #13108 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #13108 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
