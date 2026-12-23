-- SPDX-License-Identifier: AGPL-3.0-only
-- Email BYO SPF sync (#12104):
-- 1. Track which effective SPF include a sender_domain DNS check evaluated (spf_checked_include)
--    and guard it as system-only inside ludy_email.sender_domain_guard().
-- 2. Mirror the active BYO email provider onto ludy_email.marketing_setting (byo_provider),
--    guarded as owner/system-only inside ludy_email.marketing_setting_guard() and backfilled
--    from active ludy_email.provider_account rows, so member-level callers such as
--    email.sender.from evaluate the org's effective SPF include without hitting provider_account RLS.
-- 3. Include spfCheckedInclude and byoProvider in ludy_email.api_v1_domains_list(text) so
--    External Email API v1 /domains evaluates marketingReady with the org's effective SPF include.
-- 4. Update ludy_email.domain_checks_claim(integer) to reclaim settled rows whose spf_checked_include
--    mismatches the org's active BYO include (handles rolling-deploy old-worker checks) or changed global
--    MAIL_SPF_INCLUDE (via statement-local GUC ludy.global_spf_include).
-- 5. Restate ludy_kernel.mail_queued_due(int, int, boolean) to exclude SPF-recheck-pending email.%
--    marketing rows before LIMIT so one org's pending window never starves other tenants' marketing mail.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.sender_domain: spf_checked_include + updated sender_domain_guard
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.sender_domain
  ADD COLUMN IF NOT EXISTS spf_checked_include text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.sender_domain'::pg_catalog.regclass
       AND conname = 'sender_domain_spf_checked_include_ck'
  ) THEN
    ALTER TABLE ludy_email.sender_domain
      ADD CONSTRAINT sender_domain_spf_checked_include_ck
      CHECK (spf_checked_include IS NULL OR pg_catalog.char_length(spf_checked_include) <= 253);
  END IF;
END $$;

GRANT UPDATE (spf_checked_include) ON TABLE ludy_email.sender_domain TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.sender_domain_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system';
  v_is_manager boolean := false;
  v_tenant_release boolean := pg_catalog.pg_trigger_depth() > 1
    AND NEW.status = 'pending'
    AND NEW.verified_at IS NULL
    AND NEW.failing_since IS NULL
    AND NEW.unavailable_since IS NULL
    AND NEW.held_elsewhere = false
    AND NEW.txt_ok IS NOT DISTINCT FROM OLD.txt_ok
    AND NEW.spf_ok IS NOT DISTINCT FROM OLD.spf_ok
    AND NEW.spf_checked_include IS NOT DISTINCT FROM OLD.spf_checked_include
    AND NEW.dkim_ok IS NOT DISTINCT FROM OLD.dkim_ok
    AND NEW.dmarc_present IS NOT DISTINCT FROM OLD.dmarc_present
    AND NEW.dmarc_policy IS NOT DISTINCT FROM OLD.dmarc_policy
    AND NEW.check_error IS NOT DISTINCT FROM OLD.check_error
    AND NEW.checked_at IS NOT DISTINCT FROM OLD.checked_at
    AND (
      NOT ludy_kernel.org_app_on(NEW.org_id, 'email')
      OR EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = NEW.org_id AND t.status <> 'active')
    );
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.verified_at IS NOT NULL OR NEW.failing_since IS NOT NULL OR NEW.unavailable_since IS NOT NULL
       OR NEW.checked_at IS NOT NULL OR NEW.check_requested_at IS NOT NULL
       OR NEW.txt_ok IS NOT NULL OR NEW.spf_ok IS NOT NULL OR NEW.spf_checked_include IS NOT NULL
       OR NEW.dkim_ok IS NOT NULL OR NEW.dmarc_present IS NOT NULL
       OR NEW.dmarc_policy IS NOT NULL OR NEW.is_default
       OR NEW.check_error IS NOT NULL OR NEW.held_elsewhere THEN
      RAISE EXCEPTION 'SENDER_DOMAIN_STATE' USING ERRCODE = '42501', DETAIL = 'a sender domain starts pending and unchecked';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.domain IS DISTINCT FROM OLD.domain
     OR NEW.verify_token IS DISTINCT FROM OLD.verify_token OR NEW.dkim_selector IS DISTINCT FROM OLD.dkim_selector
     OR NEW.dkim_public_key IS DISTINCT FROM OLD.dkim_public_key OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF (v_system OR v_tenant_release) AND NEW.status <> 'verified' THEN
    NEW.is_default := false;
  END IF;

  IF NOT v_system AND NOT v_tenant_release AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.txt_ok IS DISTINCT FROM OLD.txt_ok OR NEW.spf_ok IS DISTINCT FROM OLD.spf_ok
     OR NEW.spf_checked_include IS DISTINCT FROM OLD.spf_checked_include
     OR NEW.dkim_ok IS DISTINCT FROM OLD.dkim_ok OR NEW.dmarc_present IS DISTINCT FROM OLD.dmarc_present OR NEW.dmarc_policy IS DISTINCT FROM OLD.dmarc_policy
     OR NEW.check_error IS DISTINCT FROM OLD.check_error OR NEW.held_elsewhere IS DISTINCT FROM OLD.held_elsewhere
     OR NEW.verified_at IS DISTINCT FROM OLD.verified_at OR NEW.failing_since IS DISTINCT FROM OLD.failing_since
     OR NEW.unavailable_since IS DISTINCT FROM OLD.unavailable_since OR NEW.checked_at IS DISTINCT FROM OLD.checked_at) THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_CHECK_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'only the domain check records what it found';
  END IF;

  IF NOT v_system AND NOT v_tenant_release AND NEW.is_default IS DISTINCT FROM OLD.is_default THEN
    IF ludy_kernel.ctx_actor_type() = 'user' AND ludy_kernel.ctx_agent_id() IS NULL THEN
      SELECT EXISTS (
        SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id
          AND m.user_id = ludy_kernel.ctx_user_id()
          AND m.role IN ('owner', 'admin')
      ) INTO v_is_manager;
    END IF;
    IF NOT v_is_manager THEN
      RAISE EXCEPTION 'SENDER_DOMAIN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only an organization owner or admin can change the default sender domain';
    END IF;
    IF NEW.is_default AND NEW.status <> 'verified' THEN
      RAISE EXCEPTION 'SENDER_DOMAIN_NOT_VERIFIED' USING ERRCODE = '42501', DETAIL = 'only a verified sender domain can be set as default';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.sender_domain_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.sender_domain_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.marketing_setting: member-readable byo_provider mirror + guard + backfill
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.marketing_setting
  ADD COLUMN IF NOT EXISTS byo_provider text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.marketing_setting'::pg_catalog.regclass
       AND conname = 'marketing_setting_byo_provider_ck'
  ) THEN
    ALTER TABLE ludy_email.marketing_setting
      ADD CONSTRAINT marketing_setting_byo_provider_ck
      CHECK (byo_provider IS NULL OR byo_provider ~ '^(resend|ses|postmark)$');
  END IF;
END $$;

GRANT UPDATE (byo_provider) ON TABLE ludy_email.marketing_setting TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.marketing_setting_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_manager boolean := false;
  v_is_owner boolean := false;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
    ),
    EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role = 'owner'
    )
    INTO v_is_manager, v_is_owner;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF v_actor IS DISTINCT FROM 'system' AND NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF (NEW.click_tracking_enabled OR NEW.open_tracking_enabled OR NEW.monthly_send_cap IS NOT NULL OR NEW.api_daily_send_cap <> 1000)
       AND NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.byo_provider IS NOT NULL AND NOT v_is_owner AND v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.guard_paused_at IS NOT NULL OR NEW.guard_pause_reason IS NOT NULL
       OR NEW.guard_complaint_rate IS NOT NULL OR NEW.guard_bounce_rate IS NOT NULL
       OR NEW.guard_resumed_at IS NOT NULL OR NEW.guard_resumed_by IS NOT NULL
       OR NEW.guard_resume_reason IS NOT NULL
       OR NEW.api_guard_paused_at IS NOT NULL OR NEW.api_guard_pause_reason IS NOT NULL
       OR NEW.api_guard_resumed_at IS NOT NULL OR NEW.api_guard_complaint_rate IS NOT NULL
       OR NEW.api_guard_bounce_rate IS NOT NULL THEN
      RAISE EXCEPTION 'MARKETING_SETTING_GUARD_STATE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.max_daily_cap IS DISTINCT FROM OLD.max_daily_cap
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'MARKETING_SETTING_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  IF (pg_catalog.to_jsonb(NEW) - 'updated_at') IS NOT DISTINCT FROM (pg_catalog.to_jsonb(OLD) - 'updated_at') THEN
    RETURN NEW;
  END IF;

  IF OLD.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS NULL THEN
    IF NOT v_is_owner
       OR NEW.guard_resumed_by IS DISTINCT FROM v_user
       OR NEW.guard_resumed_at IS NULL
       OR NEW.guard_resume_reason IS NULL
       OR NEW.guard_pause_reason IS NOT NULL THEN
      RAISE EXCEPTION 'MARKETING_GUARD_RESUME_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF ROW(NEW.guard_resumed_at, NEW.guard_resumed_by, NEW.guard_resume_reason)
       IS DISTINCT FROM
       ROW(OLD.guard_resumed_at, OLD.guard_resumed_by, OLD.guard_resume_reason) THEN
      RAISE EXCEPTION 'MARKETING_GUARD_RESUME_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.guard_pause_reason IS DISTINCT FROM OLD.guard_pause_reason
       AND v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF OLD.api_guard_paused_at IS NOT NULL AND NEW.api_guard_paused_at IS NULL THEN
    IF NOT v_is_manager
       OR NEW.api_guard_resumed_at IS NULL
       OR NEW.api_guard_pause_reason IS NOT NULL THEN
      RAISE EXCEPTION 'API_GUARD_RESUME_MANAGER_ONLY' USING ERRCODE = '42501';
    END IF;
  ELSE
    IF NEW.api_guard_resumed_at IS DISTINCT FROM OLD.api_guard_resumed_at THEN
      RAISE EXCEPTION 'API_GUARD_RESUME_MANAGER_ONLY' USING ERRCODE = '42501';
    END IF;
    IF NEW.api_guard_pause_reason IS DISTINCT FROM OLD.api_guard_pause_reason
       AND v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (NEW.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS DISTINCT FROM OLD.guard_paused_at)
     OR NEW.guard_complaint_rate IS DISTINCT FROM OLD.guard_complaint_rate
     OR NEW.guard_bounce_rate IS DISTINCT FROM OLD.guard_bounce_rate
     OR (NEW.api_guard_paused_at IS NOT NULL AND NEW.api_guard_paused_at IS DISTINCT FROM OLD.api_guard_paused_at)
     OR NEW.api_guard_complaint_rate IS DISTINCT FROM OLD.api_guard_complaint_rate
     OR NEW.api_guard_bounce_rate IS DISTINCT FROM OLD.api_guard_bounce_rate
     OR NEW.warmup_daily_cap IS DISTINCT FROM OLD.warmup_daily_cap
     OR NEW.warmup_last_scaled_on IS DISTINCT FROM OLD.warmup_last_scaled_on THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.byo_provider IS DISTINCT FROM OLD.byo_provider THEN
    IF NOT v_is_owner AND v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF ROW(
    NEW.qc_label_enabled,
    NEW.four_eyes_above,
    NEW.four_eyes_enabled,
    NEW.click_tracking_enabled,
    NEW.open_tracking_enabled,
    NEW.monthly_send_cap,
    NEW.api_daily_send_cap
  ) IS DISTINCT FROM ROW(
    OLD.qc_label_enabled,
    OLD.four_eyes_above,
    OLD.four_eyes_enabled,
    OLD.click_tracking_enabled,
    OLD.open_tracking_enabled,
    OLD.monthly_send_cap,
    OLD.api_daily_send_cap
  ) THEN
    IF NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.marketing_setting_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.marketing_setting_guard() FROM %I', v_role);
  END LOOP;
END $$;

INSERT INTO ludy_email.marketing_setting (org_id, byo_provider, byo_complaints_supported)
SELECT pa.org_id, pa.provider, pa.webhook_configured
  FROM ludy_email.provider_account pa
 WHERE pa.is_active = true
ON CONFLICT (org_id) DO UPDATE
  SET byo_provider = EXCLUDED.byo_provider,
      updated_at = pg_catalog.now()
WHERE ludy_email.marketing_setting.byo_provider IS DISTINCT FROM EXCLUDED.byo_provider;

-- Schedule immediate DNS re-checks for existing active BYO orgs whose sender_domain rows do not yet
-- record spf_checked_include, so SPF-only domains re-verify within ~1 minute instead of waiting up to 24h.
UPDATE ludy_email.sender_domain sd
   SET next_check_at = pg_catalog.now(),
       updated_at = pg_catalog.now()
  FROM ludy_email.provider_account pa
 WHERE pa.org_id = sd.org_id
   AND pa.is_active = true
   AND sd.spf_checked_include IS NULL
   AND sd.next_check_at > pg_catalog.now();

-- Keep marketing_setting.byo_provider atomically synced with ludy_email.provider_account even across
-- rolling deploys or rollbacks. Uses SECURITY INVOKER so tenant RLS and marketing_setting_guard apply;
-- on DELETE/deactivation uses pure UPDATE (never INSERT) so org_purge never recreates a purged row.
CREATE OR REPLACE FUNCTION ludy_email.provider_account_sync_byo_provider() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.org_id ELSE NEW.org_id END;
  v_provider text := NULL;
  v_webhook_configured boolean := false;
BEGIN
  SELECT pa.provider, pa.webhook_configured
    INTO v_provider, v_webhook_configured
    FROM ludy_email.provider_account pa
   WHERE pa.org_id = v_org_id
     AND pa.is_active = true
   LIMIT 1;

  IF v_provider IS NOT NULL THEN
    INSERT INTO ludy_email.marketing_setting (org_id, byo_provider, byo_complaints_supported)
    VALUES (v_org_id, v_provider, COALESCE(v_webhook_configured, false))
    ON CONFLICT (org_id) DO UPDATE
      SET byo_provider = EXCLUDED.byo_provider,
          updated_at = pg_catalog.now()
    WHERE ludy_email.marketing_setting.byo_provider IS DISTINCT FROM EXCLUDED.byo_provider;
  ELSE
    UPDATE ludy_email.marketing_setting
       SET byo_provider = NULL,
           updated_at = pg_catalog.now()
     WHERE org_id = v_org_id
       AND byo_provider IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_email.provider_account_sync_byo_provider() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.provider_account_sync_byo_provider() FROM %I', v_role);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS z_provider_account_sync_byo_provider ON ludy_email.provider_account;
CREATE TRIGGER z_provider_account_sync_byo_provider
  AFTER INSERT OR DELETE OR UPDATE OF provider, is_active
  ON ludy_email.provider_account
  FOR EACH ROW
  EXECUTE FUNCTION ludy_email.provider_account_sync_byo_provider();

-- ---------------------------------------------------------------------------
-- 3. Updated ludy_email.api_v1_domains_list(text): returns spfCheckedInclude
--    per domain and active byoProvider for per-org SPF readiness evaluation.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_domains_list(
  p_key_sha256 text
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
  v_default_id uuid;
  v_verified_count integer := 0;
  v_byo_provider text := NULL;
  v_domains jsonb := '[]'::jsonb;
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

  SELECT pa.provider
  INTO v_byo_provider
  FROM ludy_email.provider_account pa
  WHERE pa.org_id = v_ak.org_id
    AND pa.is_active = true
  LIMIT 1;

  SELECT sd.id
  INTO v_default_id
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id
    AND sd.status = 'verified'
  ORDER BY sd.is_default DESC, sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
  LIMIT 1;

  SELECT count(*) FILTER (WHERE sd.status = 'verified')::integer
  INTO v_verified_count
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', sd.id,
        'domain', sd.domain,
        'status', sd.status,
        'isDefault', (v_default_id IS NOT NULL AND sd.id = v_default_id),
        'dkimSelector', sd.dkim_selector,
        'spfOk', sd.spf_ok,
        'spfCheckedInclude', sd.spf_checked_include,
        'dkimOk', sd.dkim_ok,
        'dmarcPresent', sd.dmarc_present,
        'dmarcPolicy', sd.dmarc_policy,
        'verifiedAt', CASE WHEN sd.verified_at IS NOT NULL
          THEN pg_catalog.to_char(sd.verified_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'checkedAt', CASE WHEN sd.checked_at IS NOT NULL
          THEN pg_catalog.to_char(sd.checked_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END
      )
      ORDER BY
        (v_default_id IS NOT NULL AND sd.id = v_default_id) DESC,
        (sd.status = 'verified') DESC,
        sd.verified_at DESC NULLS LAST,
        sd.created_at ASC,
        sd.domain ASC
    ),
    '[]'::jsonb
  )
  INTO v_domains
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'domains', v_domains,
    'verifiedCount', v_verified_count,
    'byoProvider', v_byo_provider
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_domains_list(text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_domains_list(text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_domains_list(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Updated ludy_email.domain_checks_claim(integer): reclaim settled rows whose
--    spf_checked_include mismatches active BYO provider or changed MAIL_SPF_INCLUDE.
--    Rows currently leased (next_check_at <= now() + 15m) or in dns_unavailable backoff
--    (check_error IS NOT NULL) are never double-claimed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.domain_checks_claim(p_limit integer)
RETURNS TABLE (org_id uuid, id uuid, domain text, verify_token text, dkim_selector text, dkim_public_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH due AS (
    SELECT d.org_id, d.id
    FROM ludy_email.sender_domain d
    JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
    WHERE ludy_kernel.org_app_on(d.org_id, 'email')
      AND (
        d.next_check_at <= pg_catalog.now()
        OR (
          d.checked_at IS NOT NULL
          AND d.check_error IS NULL
          AND d.next_check_at > pg_catalog.now() + interval '15 minutes'
          AND (
            EXISTS (
              SELECT 1
              FROM ludy_email.provider_account pa
              WHERE pa.org_id = d.org_id
                AND pa.is_active IS TRUE
                AND pg_catalog.lower(d.spf_checked_include) IS DISTINCT FROM (
                  CASE pa.provider
                    WHEN 'ses' THEN 'amazonses.com'
                    WHEN 'postmark' THEN 'spf.mtasv.net'
                    ELSE ''
                  END
                )
            )
            OR (
              pg_catalog.current_setting('ludy.global_spf_include', true) IS NOT NULL
              AND d.spf_checked_include IS NOT NULL
              AND pg_catalog.lower(d.spf_checked_include) IS DISTINCT FROM pg_catalog.lower(pg_catalog.current_setting('ludy.global_spf_include', true))
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_email.provider_account pa
                WHERE pa.org_id = d.org_id
                  AND pa.is_active IS TRUE
              )
            )
          )
        )
      )
    ORDER BY d.next_check_at, d.org_id, d.id
    LIMIT LEAST(GREATEST(p_limit, 1), 100)
    FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE ludy_email.sender_domain s SET next_check_at = pg_catalog.now() + interval '15 minutes'
  FROM due WHERE s.org_id = due.org_id AND s.id = due.id
  RETURNING s.org_id, s.id, s.domain, s.verify_token, s.dkim_selector, s.dkim_public_key;
END $$;

REVOKE ALL ON FUNCTION ludy_email.domain_checks_claim(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.domain_checks_claim(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.domain_checks_claim(integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 5. Restate ludy_kernel.mail_queued_due(int, int, boolean): preserve every
--    existing predicate from 20270605130000_ludy_email_provider_account.sql (#11940)
--    and exclude SPF-recheck-pending email.% marketing rows before LIMIT so one
--    org's pending window cannot starve other tenants' marketing sweeps (#12104).
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12104 restate ludy_kernel.mail_queued_due from 20270605130000_ludy_email_provider_account.sql to exclude SPF-recheck-pending email.% marketing rows before LIMIT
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
      AND (
        m.stream <> 'marketing'
        OR m.template_key NOT LIKE 'email.%'
        OR NOT ludy_kernel.org_app_on(m.org_id, 'email')
        OR NOT EXISTS (
          SELECT 1
          FROM (
            SELECT
              (pa.id IS NOT NULL) AS has_byo,
              CASE
                WHEN pa.id IS NOT NULL THEN
                  CASE pa.provider
                    WHEN 'ses' THEN 'amazonses.com'
                    WHEN 'postmark' THEN 'spf.mtasv.net'
                    ELSE ''
                  END
                ELSE pg_catalog.lower(COALESCE(pg_catalog.current_setting('ludy.global_spf_include', true), ''))
              END AS eff_inc
            FROM (SELECT 1) AS _one
            LEFT JOIN ludy_email.provider_account pa
              ON pa.org_id = m.org_id
             AND pa.is_active IS TRUE
          ) AS eff
          WHERE eff.eff_inc <> ''
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_email.sender_domain sd_ok
              WHERE sd_ok.org_id = m.org_id
                AND sd_ok.status = 'verified'
                AND sd_ok.dmarc_present IS TRUE
                AND (
                  sd_ok.dkim_ok IS TRUE
                  OR (
                    sd_ok.checked_at IS NOT NULL
                    AND sd_ok.spf_ok IS TRUE
                    AND (
                      CASE
                        WHEN sd_ok.spf_checked_include IS NOT NULL
                          THEN pg_catalog.lower(sd_ok.spf_checked_include) = eff.eff_inc
                        ELSE NOT eff.has_byo
                      END
                    )
                  )
                )
            )
            AND EXISTS (
              SELECT 1
              FROM ludy_email.sender_domain sd_p
              WHERE sd_p.org_id = m.org_id
                AND sd_p.status = 'verified'
                AND sd_p.dmarc_present IS TRUE
                AND sd_p.checked_at IS NOT NULL
                AND sd_p.spf_ok IS TRUE
                AND (
                  CASE
                    WHEN sd_p.spf_checked_include IS NOT NULL
                      THEN pg_catalog.lower(sd_p.spf_checked_include) IS DISTINCT FROM eff.eff_inc
                    ELSE eff.has_byo
                  END
                )
            )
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
      AND (
        (
          pa.id IS NOT NULL
          AND e.retry_safety IN ('idempotent', 'safe')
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

-- migration-lint: cross-module #12104 restated mail_queued_due EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM PUBLIC;
-- migration-lint: cross-module #12104 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('anon', 'authenticated', 'supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module #12104 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12104 restated mail_queued_due EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) TO ludy_worker;
