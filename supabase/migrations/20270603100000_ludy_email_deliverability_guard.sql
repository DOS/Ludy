-- SPDX-License-Identifier: AGPL-3.0-only
-- Email Huong 2 Slice 2 (#10875):
-- 1. Default sender domain (is_default + partial unique index per org) and parsed DMARC policy (dmarc_policy)
--    on ludy_email.sender_domain, with sender_domain_guard() enforcing manager-only default selection on
--    verified domains and clearing is_default when a domain leaves verified status.
-- 2. External Email API 7-day bounce/complaint circuit breaker columns on ludy_email.marketing_setting
--    (zero ludy_tenant UPDATE grants, guarded by marketing_setting_guard(), mutated only via
--    ludy_email.api_guard_pause for ludy_worker and ludy_email.api_guard_resume for ludy_app).
-- 3. Multi-domain fromDomain selection in ludy_email.api_v1_resolve_send_context(text, text, uuid, text)
--    (plus default-first ordering in 3-arg api_v1_resolve_send_context and api_v1_domains_list), and
--    API health guard refusal (api_sending_paused_health_guard) in ludy_email.api_v1_send.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.sender_domain: is_default + dmarc_policy + guard
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.sender_domain
  ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS dmarc_policy text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.sender_domain'::pg_catalog.regclass
       AND conname = 'sender_domain_dmarc_policy_ck'
  ) THEN
    ALTER TABLE ludy_email.sender_domain
      ADD CONSTRAINT sender_domain_dmarc_policy_ck
      CHECK (dmarc_policy IS NULL OR dmarc_policy IN ('none', 'quarantine', 'reject'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.sender_domain'::pg_catalog.regclass
       AND conname = 'sender_domain_default_verified_ck'
  ) THEN
    ALTER TABLE ludy_email.sender_domain
      ADD CONSTRAINT sender_domain_default_verified_ck
      CHECK (NOT is_default OR status = 'verified');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS sender_domain_org_default_uidx
  ON ludy_email.sender_domain (org_id)
  WHERE is_default;

GRANT UPDATE (is_default, dmarc_policy) ON ludy_email.sender_domain TO ludy_tenant;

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
       OR NEW.txt_ok IS NOT NULL OR NEW.spf_ok IS NOT NULL OR NEW.dkim_ok IS NOT NULL OR NEW.dmarc_present IS NOT NULL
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
-- 2. ludy_email.marketing_setting: External API 7-day health guard columns
--    Zero UPDATE privilege for ludy_tenant; mutated only via api_guard_pause
--    (ludy_worker) and api_guard_resume (ludy_app).
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.marketing_setting
  ADD COLUMN IF NOT EXISTS api_guard_paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS api_guard_pause_reason text,
  ADD COLUMN IF NOT EXISTS api_guard_resumed_at timestamptz,
  ADD COLUMN IF NOT EXISTS api_guard_complaint_rate numeric(6, 5),
  ADD COLUMN IF NOT EXISTS api_guard_bounce_rate numeric(6, 5);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.marketing_setting'::pg_catalog.regclass
       AND conname = 'marketing_setting_api_guard_pause_reason_ck'
  ) THEN
    ALTER TABLE ludy_email.marketing_setting
      ADD CONSTRAINT marketing_setting_api_guard_pause_reason_ck
      CHECK (api_guard_pause_reason IS NULL OR api_guard_pause_reason IN ('complaint_rate', 'hard_bounce_rate', 'both'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.marketing_setting'::pg_catalog.regclass
       AND conname = 'marketing_setting_api_guard_rates_ck'
  ) THEN
    ALTER TABLE ludy_email.marketing_setting
      ADD CONSTRAINT marketing_setting_api_guard_rates_ck
      CHECK (
        (api_guard_complaint_rate IS NULL OR (api_guard_complaint_rate >= 0 AND api_guard_complaint_rate <= 1))
        AND (api_guard_bounce_rate IS NULL OR (api_guard_bounce_rate >= 0 AND api_guard_bounce_rate <= 1))
      );
  END IF;
END $$;

REVOKE UPDATE (
  api_guard_paused_at,
  api_guard_pause_reason,
  api_guard_resumed_at,
  api_guard_complaint_rate,
  api_guard_bounce_rate
) ON TABLE ludy_email.marketing_setting FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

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

-- ---------------------------------------------------------------------------
-- 3. Worker-only definer: ludy_email.api_guard_pause
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_guard_pause(
  p_paused_at timestamptz,
  p_pause_reason text,
  p_complaint_rate numeric,
  p_bounce_rate numeric
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ts timestamptz := COALESCE(p_paused_at, pg_catalog.now());
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'system' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF p_pause_reason IS NULL OR p_pause_reason NOT IN ('complaint_rate', 'hard_bounce_rate', 'both')
     OR p_complaint_rate IS NULL OR p_bounce_rate IS NULL
     OR p_complaint_rate < 0 OR p_complaint_rate > 1
     OR p_bounce_rate < 0 OR p_bounce_rate > 1 THEN
    RAISE EXCEPTION 'MARKETING_SETTING_GUARD_STATE' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_email.marketing_setting (org_id)
  VALUES (v_org)
  ON CONFLICT (org_id) DO NOTHING;

  UPDATE ludy_email.marketing_setting
     SET api_guard_paused_at = v_ts,
         api_guard_pause_reason = p_pause_reason,
         api_guard_complaint_rate = p_complaint_rate,
         api_guard_bounce_rate = p_bounce_rate,
         updated_at = v_ts
   WHERE org_id = v_org
     AND api_guard_paused_at IS NULL;

  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_guard_pause(timestamptz, text, numeric, numeric) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_guard_pause(timestamptz, text, numeric, numeric) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_guard_pause(timestamptz, text, numeric, numeric) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 4. App-only human-manager definer: ludy_email.api_guard_resume
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_guard_resume(
  p_resumed_at timestamptz
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_ts timestamptz := COALESCE(p_resumed_at, pg_catalog.now());
BEGIN
  IF v_org IS NULL
     OR v_user IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
    RAISE EXCEPTION 'API_GUARD_RESUME_MANAGER_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NOT ludy_kernel.org_app_on(v_org, 'email') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org
      AND m.user_id = v_user
      AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'API_GUARD_RESUME_MANAGER_ONLY' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_email.marketing_setting
     SET api_guard_paused_at = NULL,
         api_guard_pause_reason = NULL,
         api_guard_resumed_at = v_ts,
         updated_at = v_ts
   WHERE org_id = v_org
     AND api_guard_paused_at IS NOT NULL;

  RETURN FOUND;
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_guard_resume(timestamptz) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_guard_resume(timestamptz) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_guard_resume(timestamptz) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. Updated 3-arg & new 4-arg ludy_email.api_v1_resolve_send_context
--    (No DEFAULT on 4th arg to avoid PostgreSQL overload ambiguity.)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_resolve_send_context(
  p_key_sha256 text,
  p_template_slug text,
  p_template_id uuid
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
  v_domain record;
  v_daily_cap integer := 1000;
  v_tpl record;
  v_ver record;
  v_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_template_slug, ''))), '');
  v_domain_json jsonb := NULL;
  v_template_json jsonb := NULL;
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

  SELECT sd.id, sd.domain, sd.dkim_selector
  INTO v_domain
  FROM ludy_email.sender_domain sd
  WHERE sd.org_id = v_ak.org_id
    AND sd.status = 'verified'
  ORDER BY sd.is_default DESC, sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
  LIMIT 1;

  IF FOUND THEN
    v_domain_json := pg_catalog.jsonb_build_object(
      'id', v_domain.id,
      'domain', v_domain.domain,
      'dkimSelector', v_domain.dkim_selector
    );
  END IF;

  SELECT COALESCE(ms.api_daily_send_cap, 1000)
  INTO v_daily_cap
  FROM ludy_email.marketing_setting ms
  WHERE ms.org_id = v_ak.org_id;
  v_daily_cap := COALESCE(v_daily_cap, 1000);

  IF v_slug IS NOT NULL OR p_template_id IS NOT NULL THEN
    IF p_template_id IS NOT NULL THEN
      SELECT tpl.*
      INTO v_tpl
      FROM ludy_email.template tpl
      WHERE tpl.org_id = v_ak.org_id
        AND tpl.id = p_template_id
        AND tpl.kind = 'transactional'
        AND tpl.api_slug IS NOT NULL
        AND tpl.archived_at IS NULL;
    ELSE
      SELECT tpl.*
      INTO v_tpl
      FROM ludy_email.template tpl
      WHERE tpl.org_id = v_ak.org_id
        AND tpl.api_slug = v_slug
        AND tpl.kind = 'transactional'
        AND tpl.archived_at IS NULL;
    END IF;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
    END IF;

    IF v_tpl.published_version IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_published');
    END IF;

    SELECT tv.*
    INTO v_ver
    FROM ludy_email.template_version tv
    WHERE tv.org_id = v_ak.org_id
      AND tv.template_id = v_tpl.id
      AND tv.version = v_tpl.published_version;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_published');
    END IF;

    v_template_json := pg_catalog.jsonb_build_object(
      'id', v_tpl.id,
      'apiSlug', v_tpl.api_slug,
      'slot', v_tpl.slot,
      'locale', v_tpl.locale,
      'version', v_ver.version,
      'subject', v_ver.subject,
      'preheader', v_ver.preheader,
      'blocks', v_ver.blocks
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_ak.org_id,
    'orgName', v_ak.org_name,
    'orgSlug', v_ak.org_slug,
    'keyId', v_ak.key_id,
    'apiDailySendCap', v_daily_cap,
    'senderDomain', v_domain_json,
    'template', v_template_json
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_email.api_v1_resolve_send_context(
  p_key_sha256 text,
  p_template_slug text,
  p_template_id uuid,
  p_from_domain text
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
  v_domain record;
  v_daily_cap integer := 1000;
  v_tpl record;
  v_ver record;
  v_slug text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_template_slug, ''))), '');
  v_requested_domain text := NULLIF(pg_catalog.rtrim(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_from_domain, ''))), '.'), '');
  v_domain_json jsonb := NULL;
  v_template_json jsonb := NULL;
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

  IF v_requested_domain IS NOT NULL THEN
    SELECT sd.id, sd.domain, sd.dkim_selector
    INTO v_domain
    FROM ludy_email.sender_domain sd
    WHERE sd.org_id = v_ak.org_id
      AND sd.domain = v_requested_domain
      AND sd.status = 'verified'
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'sender_domain_not_verified');
    END IF;

    v_domain_json := pg_catalog.jsonb_build_object(
      'id', v_domain.id,
      'domain', v_domain.domain,
      'dkimSelector', v_domain.dkim_selector
    );
  ELSE
    SELECT sd.id, sd.domain, sd.dkim_selector
    INTO v_domain
    FROM ludy_email.sender_domain sd
    WHERE sd.org_id = v_ak.org_id
      AND sd.status = 'verified'
    ORDER BY sd.is_default DESC, sd.verified_at DESC NULLS LAST, sd.created_at ASC, sd.domain ASC
    LIMIT 1;

    IF FOUND THEN
      v_domain_json := pg_catalog.jsonb_build_object(
        'id', v_domain.id,
        'domain', v_domain.domain,
        'dkimSelector', v_domain.dkim_selector
      );
    END IF;
  END IF;

  SELECT COALESCE(ms.api_daily_send_cap, 1000)
  INTO v_daily_cap
  FROM ludy_email.marketing_setting ms
  WHERE ms.org_id = v_ak.org_id;
  v_daily_cap := COALESCE(v_daily_cap, 1000);

  IF v_slug IS NOT NULL OR p_template_id IS NOT NULL THEN
    IF p_template_id IS NOT NULL THEN
      SELECT tpl.*
      INTO v_tpl
      FROM ludy_email.template tpl
      WHERE tpl.org_id = v_ak.org_id
        AND tpl.id = p_template_id
        AND tpl.kind = 'transactional'
        AND tpl.api_slug IS NOT NULL
        AND tpl.archived_at IS NULL;
    ELSE
      SELECT tpl.*
      INTO v_tpl
      FROM ludy_email.template tpl
      WHERE tpl.org_id = v_ak.org_id
        AND tpl.api_slug = v_slug
        AND tpl.kind = 'transactional'
        AND tpl.archived_at IS NULL;
    END IF;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
    END IF;

    IF v_tpl.published_version IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_published');
    END IF;

    SELECT tv.*
    INTO v_ver
    FROM ludy_email.template_version tv
    WHERE tv.org_id = v_ak.org_id
      AND tv.template_id = v_tpl.id
      AND tv.version = v_tpl.published_version;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'template_not_published');
    END IF;

    v_template_json := pg_catalog.jsonb_build_object(
      'id', v_tpl.id,
      'apiSlug', v_tpl.api_slug,
      'slot', v_tpl.slot,
      'locale', v_tpl.locale,
      'version', v_ver.version,
      'subject', v_ver.subject,
      'preheader', v_ver.preheader,
      'blocks', v_ver.blocks
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_ak.org_id,
    'orgName', v_ak.org_name,
    'orgSlug', v_ak.org_slug,
    'keyId', v_ak.key_id,
    'apiDailySendCap', v_daily_cap,
    'senderDomain', v_domain_json,
    'template', v_template_json
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_resolve_send_context(text, text, uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 6. Updated ludy_email.api_v1_domains_list: honors explicit is_default
--    with fallback to newest verified domain, plus dmarcPolicy.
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
    'verifiedCount', v_verified_count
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
-- 7. Updated ludy_email.api_v1_send: enforces External API health guard pause
--    (returns status = 'api_sending_paused_health_guard' before consuming cap)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_send(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_sha256 text,
  p_to_address text,
  p_subject text,
  p_message_id_domain text,
  p_payload jsonb,
  p_template_key text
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
  v_suppressed boolean := false;
  v_daily_cap integer := 1000;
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
    VALUES (v_ak.org_id, v_today, 0, v_now)
    ON CONFLICT (org_id, day) DO NOTHING;

    UPDATE ludy_email.api_daily_usage u
    SET sent_count = u.sent_count + 1,
        updated_at = v_now
    WHERE u.org_id = v_ak.org_id
      AND u.day = v_today
      AND u.sent_count < v_daily_cap
    RETURNING u.sent_count INTO v_sent_today;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'daily_cap_exceeded',
        'dailyCap', v_daily_cap
      );
    END IF;
  END IF;

  v_status := CASE WHEN v_suppressed THEN 'suppressed' ELSE 'queued' END;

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
      'suppressed', v_suppressed
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'messageId', v_msg_id,
    'status', v_status,
    'suppressed', v_suppressed,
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

REVOKE ALL ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_send(text, text, text, text, text, text, jsonb, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 9) Hold already-queued / ambiguous External API mail while api_guard_paused_at
--    is set (#10875). Stale in-flight sends still settle as ambiguous, and all
--    non-API mail (system, internal transactional, marketing) stays unaffected.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10875 restate ludy_kernel.mail_queued_due to hold email.api_v1 rows while ludy_email.marketing_setting.api_guard_paused_at IS NOT NULL
CREATE OR REPLACE FUNCTION ludy_kernel.mail_queued_due(p_limit int, p_stale_seconds int, p_retry_ambiguous boolean)
RETURNS TABLE (org_id uuid, message_id uuid, stream text, state text, attempts int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT d.org_id, d.id, d.stream, d.state, d.attempts FROM (
    SELECT m.org_id, m.id, m.stream, 'queued'::text AS state, m.attempts, m.created_at
    FROM ludy_kernel.mail_message m
    WHERE m.status = 'queued'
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
    SELECT m.org_id, m.id, m.stream, 'stale', m.attempts, m.created_at
    FROM ludy_kernel.mail_message m
    JOIN ludy_kernel.external_call e ON e.org_id = m.org_id AND e.key = 'mail:' || m.id::text || ':' || m.attempts::text
    WHERE m.status = 'sending' AND e.state = 'started'
      AND e.started_at < pg_catalog.now() - pg_catalog.make_interval(secs => GREATEST(COALESCE(p_stale_seconds, 600), 60))
    UNION ALL
    SELECT m.org_id, m.id, m.stream, 'ambiguous', m.attempts, m.created_at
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
  ORDER BY (d.state = 'queued' AND d.stream = 'marketing'), d.created_at
  LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 1000)
$$;

-- migration-lint: cross-module #10875 restated mail_queued_due EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM PUBLIC;
-- migration-lint: cross-module #10875 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10875 restated mail_queued_due EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10875 restated mail_queued_due EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.mail_queued_due(int, int, boolean) TO ludy_worker;
