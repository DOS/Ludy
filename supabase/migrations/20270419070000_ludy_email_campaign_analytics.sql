-- SPDX-License-Identifier: AGPL-3.0-only
-- Email E8 (issue #545, plan docs/plan/email.md section 3.8 & 4, ADR-0034, ADR-0053):
-- 1. ludy_email.campaign_link: per-campaign revision outbound link registry and click counts (zero PII).
-- 2. ludy_email.marketing_setting.click_tracking_enabled: opt-in click tracking (default false per PDPL).
-- 3. ludy_email.public_page_org('campaign_click', ...) and ludy_email.campaign_click_resolve(uuid, uuid, uuid, text).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.campaign_link (zero PII, system-inserted, definer-incremented)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.campaign_link (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  campaign_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision >= 1),
  url_sha256 text NOT NULL CHECK (url_sha256 ~ '^[0-9a-f]{64}$'),
  target_url text NOT NULL CHECK (pg_catalog.length(target_url) BETWEEN 1 AND 2048 AND target_url ~* '^https?://'),
  click_count integer NOT NULL DEFAULT 0 CHECK (click_count >= 0),
  last_clicked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT campaign_link_uq UNIQUE (org_id, campaign_id, revision, url_sha256),
  CONSTRAINT campaign_link_campaign_fk FOREIGN KEY (org_id, campaign_id)
    REFERENCES ludy_email.campaign (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS campaign_link_campaign_idx
  ON ludy_email.campaign_link (org_id, campaign_id, revision, click_count DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.campaign_link');
REVOKE UPDATE, DELETE ON ludy_email.campaign_link FROM ludy_tenant;

DROP POLICY IF EXISTS campaign_link_system_insert ON ludy_email.campaign_link;
CREATE POLICY campaign_link_system_insert ON ludy_email.campaign_link
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK ((SELECT ludy_kernel.ctx_actor_type()) = 'system');

CREATE OR REPLACE FUNCTION ludy_email.campaign_link_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_campaign_status text;
  v_approved boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_LINK_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  IF NEW.click_count <> 0 OR NEW.last_clicked_at IS NOT NULL THEN
    RAISE EXCEPTION 'CAMPAIGN_LINK_INITIAL_CLICKS' USING ERRCODE = '42501';
  END IF;

  IF NEW.url_sha256 IS DISTINCT FROM pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(NEW.target_url, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'CAMPAIGN_LINK_HASH_MISMATCH' USING ERRCODE = '42501';
  END IF;

  SELECT c.status
    INTO v_campaign_status
    FROM ludy_email.campaign c
   WHERE c.org_id = NEW.org_id AND c.id = NEW.campaign_id;

  v_approved := EXISTS (
    SELECT 1
      FROM ludy_email.campaign_approval ca
     WHERE ca.org_id = NEW.org_id
       AND ca.campaign_id = NEW.campaign_id
       AND ca.revision = NEW.revision
       AND ca.decision = 'approved'
  );

  IF v_campaign_status IS NULL
     OR v_campaign_status NOT IN ('approved', 'scheduled', 'sending', 'paused', 'sent')
     OR NOT v_approved THEN
    RAISE EXCEPTION 'CAMPAIGN_LINK_NOT_APPROVED' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_link_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_campaign_link_guard ON ludy_email.campaign_link;
CREATE TRIGGER b_campaign_link_guard BEFORE INSERT ON ludy_email.campaign_link
  FOR EACH ROW EXECUTE FUNCTION ludy_email.campaign_link_guard();
ALTER TABLE ludy_email.campaign_link ENABLE ALWAYS TRIGGER b_campaign_link_guard;

-- ---------------------------------------------------------------------------
-- 2. Opt-in click tracking on ludy_email.marketing_setting (default false)
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.marketing_setting
  ADD COLUMN IF NOT EXISTS click_tracking_enabled boolean NOT NULL DEFAULT false;

GRANT UPDATE (click_tracking_enabled) ON ludy_email.marketing_setting TO ludy_tenant;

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
    IF NEW.click_tracking_enabled AND NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.guard_paused_at IS NOT NULL OR NEW.guard_pause_reason IS NOT NULL
       OR NEW.guard_resumed_at IS NOT NULL OR NEW.guard_resumed_by IS NOT NULL
       OR NEW.guard_resume_reason IS NOT NULL THEN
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
    IF NOT v_is_owner OR NEW.guard_resumed_by IS DISTINCT FROM v_user
       OR NEW.guard_resumed_at IS NULL OR NEW.guard_resume_reason IS NULL THEN
      RAISE EXCEPTION 'MARKETING_GUARD_RESUME_OWNER_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (NEW.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS DISTINCT FROM OLD.guard_paused_at)
     OR NEW.warmup_daily_cap IS DISTINCT FROM OLD.warmup_daily_cap
     OR NEW.warmup_last_scaled_on IS DISTINCT FROM OLD.warmup_last_scaled_on THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      RAISE EXCEPTION 'MARKETING_SETTING_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF ROW(NEW.qc_label_enabled, NEW.four_eyes_above, NEW.four_eyes_enabled, NEW.click_tracking_enabled)
     IS DISTINCT FROM
     ROW(OLD.qc_label_enabled, OLD.four_eyes_above, OLD.four_eyes_enabled, OLD.click_tracking_enabled) THEN
    IF NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.marketing_setting_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 3. Public page org gate (+ 'campaign_click' branch, ADR-0053)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_key IS NULL OR pg_catalog.length(p_key) > 128 THEN
    RETURN NULL;
  END IF;
  IF p_kind = 'signup_form' THEN
    IF p_key !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
      RETURN NULL;
    END IF;
    SELECT f.org_id INTO v_org
      FROM ludy_email.signup_form f
      JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
     WHERE f.slug = p_key
       AND f.enabled
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'signup_confirm' THEN
    IF p_key !~ '^[0-9a-f]{64}$' THEN
      RETURN NULL;
    END IF;
    SELECT ot.org_id INTO v_org
      FROM ludy_email.opt_in_token ot
      JOIN ludy_kernel.contact_point cp ON cp.org_id = ot.org_id AND cp.id = ot.contact_point_id AND cp.erased_at IS NULL
      JOIN ludy_email.topic tp ON tp.org_id = ot.org_id AND tp.id = ot.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = ot.org_id AND t.status = 'active'
     WHERE ot.token_sha256 = p_key
       AND ot.consumed_at IS NULL
       AND ot.expires_at > pg_catalog.now()
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'unsubscribe' THEN
    IF p_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN NULL;
    END IF;
    SELECT m.org_id INTO v_org
      FROM ludy_kernel.mail_message m
      JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active'
     WHERE m.org_id = pg_catalog.split_part(p_key, ':', 1)::uuid
       AND m.id = pg_catalog.split_part(p_key, ':', 2)::uuid
       AND m.stream = 'marketing'
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'campaign_click' THEN
    IF p_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN NULL;
    END IF;
    SELECT cl.org_id INTO v_org
      FROM ludy_email.campaign_link cl
      JOIN ludy_kernel.tenant t ON t.org_id = cl.org_id AND t.status = 'active'
     WHERE cl.org_id = pg_catalog.split_part(p_key, ':', 1)::uuid
       AND cl.id = pg_catalog.split_part(p_key, ':', 2)::uuid
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_email.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Safe campaign click resolver & conditional click counter (ludy_app)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaign_click_resolve(
  p_org_id uuid,
  p_campaign_id uuid,
  p_link_id uuid,
  p_url_hash text
)
RETURNS TABLE (target_url text, revision integer)
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_target_url text;
  v_revision integer;
  v_tracking_enabled boolean := false;
BEGIN
  IF p_org_id IS NULL
     OR p_campaign_id IS NULL
     OR p_link_id IS NULL
     OR p_url_hash IS NULL
     OR p_url_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT cl.target_url, cl.revision
    INTO v_target_url, v_revision
    FROM ludy_email.campaign_link cl
    JOIN ludy_kernel.tenant t
      ON t.org_id = cl.org_id
     AND t.status = 'active'
    JOIN ludy_email.campaign c
      ON c.org_id = cl.org_id
     AND c.id = cl.campaign_id
   WHERE cl.org_id = p_org_id
     AND cl.campaign_id = p_campaign_id
     AND cl.id = p_link_id
     AND cl.url_sha256 = p_url_hash
     AND cl.target_url ~* '^https?://'
     AND ludy_kernel.org_app_on(t.org_id, 'email');

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT COALESCE(ms.click_tracking_enabled, false)
    INTO v_tracking_enabled
    FROM ludy_email.marketing_setting ms
   WHERE ms.org_id = p_org_id;

  IF COALESCE(v_tracking_enabled, false) THEN
    UPDATE ludy_email.campaign_link cl
       SET click_count = cl.click_count + 1,
           last_clicked_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE cl.org_id = p_org_id
       AND cl.id = p_link_id;
  END IF;

  target_url := v_target_url;
  revision := v_revision;
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION ludy_email.campaign_click_resolve(uuid, uuid, uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.campaign_click_resolve(uuid, uuid, uuid, text) TO ludy_app;
