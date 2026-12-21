-- SPDX-License-Identifier: AGPL-3.0-only
-- Email V1 completion (#9082, D-2 opt-in open tracking, D-3 configurable monthly send quota):
-- 1. Adds idempotent open_tracking_enabled (default false) and monthly_send_cap (nullable positive int)
--    to ludy_email.marketing_setting, with manager-only UPDATE privileges and guard hardening.
-- 2. Adds idempotent open_count (default 0, definer/system-only) to ludy_email.campaign and extends
--    pause_reason CHECK constraint with 'monthly_cap'.
-- 3. Updates ludy_email.campaign_guard() and ludy_email.campaigns_due_claim(integer) while preserving
--    all prior guards (#6335, #8769, #8770, #8945).
-- 4. Adds 'campaign_open' branch to ludy_email.public_page_org(text, text) and adds the
--    ludy_email.campaign_open_record(uuid, uuid, integer) SECURITY DEFINER counter for ludy_app.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.marketing_setting columns, constraints, and column grants
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.marketing_setting
  ADD COLUMN IF NOT EXISTS open_tracking_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS monthly_send_cap integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.marketing_setting'::pg_catalog.regclass
       AND conname = 'marketing_setting_monthly_send_cap_ck'
  ) THEN
    ALTER TABLE ludy_email.marketing_setting
      ADD CONSTRAINT marketing_setting_monthly_send_cap_ck
      CHECK (monthly_send_cap IS NULL OR (monthly_send_cap >= 1 AND monthly_send_cap <= 10000000));
  END IF;
END $$;

GRANT UPDATE (open_tracking_enabled, monthly_send_cap)
  ON TABLE ludy_email.marketing_setting TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.campaign open_count and monthly_cap pause_reason
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.campaign
  ADD COLUMN IF NOT EXISTS open_count integer NOT NULL DEFAULT 0;

REVOKE UPDATE (open_count) ON TABLE ludy_email.campaign FROM ludy_tenant;

DO $$
DECLARE
  v_old_ck name;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass
       AND conname = 'campaign_open_count_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_open_count_ck
      CHECK (open_count >= 0);
  END IF;

  FOR v_old_ck IN
    SELECT c.conname
      FROM pg_catalog.pg_constraint c
     WHERE c.conrelid = 'ludy_email.campaign'::pg_catalog.regclass
       AND c.contype = 'c'
       AND c.conname <> 'campaign_pause_reason_ck'
       AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%pause_reason%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_email.campaign DROP CONSTRAINT IF EXISTS %I', v_old_ck);
  END LOOP;

  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.campaign'::pg_catalog.regclass
       AND conname = 'campaign_pause_reason_ck'
  ) THEN
    ALTER TABLE ludy_email.campaign
      ADD CONSTRAINT campaign_pause_reason_ck
      CHECK (pause_reason IS NULL OR pause_reason IN ('manual', 'guard', 'domain_failing', 'daily_cap', 'monthly_cap'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Updated ludy_email.marketing_setting_guard()
-- ---------------------------------------------------------------------------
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
    IF (NEW.click_tracking_enabled OR NEW.open_tracking_enabled OR NEW.monthly_send_cap IS NOT NULL)
       AND NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.guard_paused_at IS NOT NULL OR NEW.guard_pause_reason IS NOT NULL
       OR NEW.guard_complaint_rate IS NOT NULL OR NEW.guard_bounce_rate IS NOT NULL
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

  IF (NEW.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS DISTINCT FROM OLD.guard_paused_at)
     OR NEW.guard_complaint_rate IS DISTINCT FROM OLD.guard_complaint_rate
     OR NEW.guard_bounce_rate IS DISTINCT FROM OLD.guard_bounce_rate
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
    NEW.monthly_send_cap
  ) IS DISTINCT FROM ROW(
    OLD.qc_label_enabled,
    OLD.four_eyes_above,
    OLD.four_eyes_enabled,
    OLD.click_tracking_enabled,
    OLD.open_tracking_enabled,
    OLD.monthly_send_cap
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
-- 4. Updated ludy_email.campaign_guard() protecting open_count
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaign_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_content_changed boolean;
  v_winner_changed boolean;
  v_approved boolean;
  v_is_manager boolean := false;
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

  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft'
       OR NEW.revision <> 1
       OR NEW.scheduled_at IS NOT NULL
       OR NEW.started_at IS NOT NULL
       OR NEW.sent_at IS NOT NULL
       OR NEW.paused_at IS NOT NULL
       OR NEW.pause_reason IS NOT NULL
       OR NEW.cancelled_at IS NOT NULL
       OR NEW.recipient_snapshot_done
       OR NEW.total_recipients <> 0
       OR NEW.queued_count <> 0
       OR NEW.skipped_count <> 0
       OR NEW.open_count <> 0
       OR NEW.ab_test_started_at IS NOT NULL
       OR NEW.ab_winner IS NOT NULL
       OR NEW.ab_winner_decided_at IS NOT NULL
       OR NEW.ab_winner_reason IS NOT NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_DRAFT_ONLY' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.org_id IS DISTINCT FROM OLD.org_id
     OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'CAMPAIGN_IMMUTABLE' USING ERRCODE = '42501';
  END IF;

  -- Allow no-op timestamp touches (updated_at = updated_at).
  IF (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at', 'updated_by'])
     IS NOT DISTINCT FROM
     (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at', 'updated_by']) THEN
    RETURN NEW;
  END IF;

  -- open_count may only increment by +1 via ludy_email.campaign_open_record (orgless ludy_app) or 'system'.
  IF NEW.open_count IS DISTINCT FROM OLD.open_count THEN
    IF v_actor IS DISTINCT FROM 'system' THEN
      IF v_actor IS NOT NULL
         OR ludy_kernel.ctx_org_id() IS NOT NULL
         OR NULLIF(pg_catalog.current_setting('ludy_email.recording_open', true), '') IS DISTINCT FROM '1'
         OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_app', 'MEMBER')
         OR OLD.status NOT IN ('sending', 'paused', 'sent')
         OR NEW.open_count <> OLD.open_count + 1
         OR (pg_catalog.to_jsonb(NEW) - ARRAY['open_count', 'updated_at'])
            IS DISTINCT FROM
            (pg_catalog.to_jsonb(OLD) - ARRAY['open_count', 'updated_at']) THEN
        RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  v_content_changed := ROW(
    NEW.name, NEW.topic_id, NEW.audience_id, NEW.locale, NEW.from_local_part,
    NEW.reply_to, NEW.subject, NEW.preheader, NEW.blocks, NEW.content_hash, NEW.ai_drafted,
    NEW.ab_enabled, NEW.ab_subject_b, NEW.ab_preheader_b, NEW.ab_split_percent,
    NEW.ab_wait_hours, NEW.ab_winner_metric,
    NEW.utm_enabled, NEW.utm_source, NEW.utm_medium, NEW.utm_campaign, NEW.utm_content
  ) IS DISTINCT FROM ROW(
    OLD.name, OLD.topic_id, OLD.audience_id, OLD.locale, OLD.from_local_part,
    OLD.reply_to, OLD.subject, OLD.preheader, OLD.blocks, OLD.content_hash, OLD.ai_drafted,
    OLD.ab_enabled, OLD.ab_subject_b, OLD.ab_preheader_b, OLD.ab_split_percent,
    OLD.ab_wait_hours, OLD.ab_winner_metric,
    OLD.utm_enabled, OLD.utm_source, OLD.utm_medium, OLD.utm_campaign, OLD.utm_content
  );

  IF v_content_changed OR NEW.revision IS DISTINCT FROM OLD.revision THEN
    IF NEW.status <> 'draft' OR OLD.status IN ('sending', 'sent', 'paused', 'cancelled') THEN
      RAISE EXCEPTION 'CAMPAIGN_CONTENT_FROZEN' USING ERRCODE = '42501';
    END IF;
    IF NEW.revision < OLD.revision THEN
      RAISE EXCEPTION 'CAMPAIGN_REVISION_REGRESSION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NEW.ab_test_started_at IS DISTINCT FROM OLD.ab_test_started_at THEN
    IF v_actor IS DISTINCT FROM 'system' OR NOT OLD.ab_enabled THEN
      RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_winner_changed := ROW(NEW.ab_winner, NEW.ab_winner_decided_at, NEW.ab_winner_reason)
    IS DISTINCT FROM ROW(OLD.ab_winner, OLD.ab_winner_decided_at, OLD.ab_winner_reason);

  IF v_winner_changed THEN
    IF OLD.ab_winner IS NOT NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NOT OLD.ab_enabled
       OR NOT OLD.recipient_snapshot_done
       OR OLD.status NOT IN ('sending', 'paused')
       OR NEW.ab_winner IS NULL THEN
      RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_INVALID' USING ERRCODE = '42501';
    END IF;
    IF v_actor IS DISTINCT FROM 'system' THEN
      IF v_actor = 'user' AND ludy_kernel.ctx_agent_id() IS NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_kernel.tenant_member m
          WHERE m.org_id = OLD.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
        ) INTO v_is_manager;
      END IF;
      IF NOT v_is_manager THEN
        RAISE EXCEPTION 'CAMPAIGN_AB_WINNER_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    v_approved := EXISTS (
      SELECT 1
        FROM ludy_email.campaign_approval ca
       WHERE ca.org_id = OLD.org_id
         AND ca.campaign_id = OLD.id
         AND ca.revision = OLD.revision
         AND ca.content_hash = OLD.content_hash
         AND ca.decision = 'approved'
    );

    IF OLD.status = 'draft' AND NEW.status IN ('in_review', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'in_review' AND NEW.status = 'approved' THEN
      IF NOT v_approved THEN
        RAISE EXCEPTION 'CAMPAIGN_APPROVAL_REQUIRED' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status IN ('draft', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'approved' AND NEW.status = 'scheduled' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL THEN
        RAISE EXCEPTION 'CAMPAIGN_SCHEDULE_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status IN ('draft', 'paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'scheduled' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SEND_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status IN ('paused', 'cancelled') THEN
      RETURN NEW;
    ELSIF OLD.status = 'sending' AND NEW.status = 'sent' THEN
      IF v_actor IS DISTINCT FROM 'system' THEN
        RAISE EXCEPTION 'CAMPAIGN_SENT_SYSTEM_ONLY' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'cancelled' THEN
      RETURN NEW;
    ELSIF OLD.status = 'paused' AND NEW.status = 'sending' THEN
      IF NOT v_approved OR (v_actor IS DISTINCT FROM 'system' AND (v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL)) THEN
        RAISE EXCEPTION 'CAMPAIGN_RESUME_FORBIDDEN' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    ELSE
      RAISE EXCEPTION 'CAMPAIGN_INVALID_TRANSITION' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF (ROW(
        NEW.scheduled_at, NEW.started_at, NEW.sent_at, NEW.recipient_snapshot_done,
        NEW.total_recipients, NEW.queued_count, NEW.skipped_count, NEW.ab_test_started_at
      )
      IS DISTINCT FROM
      ROW(
        OLD.scheduled_at, OLD.started_at, OLD.sent_at, OLD.recipient_snapshot_done,
        OLD.total_recipients, OLD.queued_count, OLD.skipped_count, OLD.ab_test_started_at
      ))
     AND v_actor IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'CAMPAIGN_PROGRESS_SYSTEM_ONLY' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.campaign_guard() FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaign_guard() FROM %I', v_role);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 5. Updated ludy_email.campaigns_due_claim(integer) (+ monthly_cap rollover)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaigns_due_claim(p_limit integer DEFAULT 20)
RETURNS TABLE (org_id uuid, campaign_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT c.org_id, c.id
    FROM ludy_email.campaign c
    JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
   WHERE ludy_kernel.org_app_on(c.org_id, 'email')
     AND (
       (c.status = 'scheduled' AND c.scheduled_at <= pg_catalog.now())
       OR (
         c.status = 'sending'
         AND NOT (
           c.ab_enabled
           AND c.recipient_snapshot_done
           AND c.ab_winner IS NULL
           AND c.ab_test_started_at IS NOT NULL
           AND c.ab_test_started_at + pg_catalog.make_interval(hours => c.ab_wait_hours) > pg_catalog.now()
           AND NOT EXISTS (
             SELECT 1 FROM ludy_email.campaign_recipient r
              WHERE r.org_id = c.org_id
                AND r.campaign_id = c.id
                AND r.ab_phase = 'test'
                AND r.status IN ('pending', 'queued')
           )
         )
       )
       OR (
         c.status = 'paused'
         AND (
           (
             c.pause_reason = 'daily_cap'
             AND c.paused_at IS NOT NULL
             AND (c.paused_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
           )
           OR (
             c.pause_reason = 'monthly_cap'
             AND c.paused_at IS NOT NULL
             AND pg_catalog.to_char((c.paused_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM')
                 < pg_catalog.to_char((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM')
           )
         )
       )
     )
   ORDER BY
     CASE
       WHEN c.status = 'scheduled'
            OR c.status = 'paused'
            OR NOT c.recipient_snapshot_done
            OR EXISTS (
              SELECT 1 FROM ludy_email.campaign_recipient r
               WHERE r.org_id = c.org_id
                 AND r.campaign_id = c.id
                 AND r.status = 'pending'
                 AND (NOT c.ab_enabled OR c.ab_winner IS NOT NULL OR r.ab_phase = 'test')
            ) THEN 0
       ELSE 1
     END ASC,
     COALESCE(c.scheduled_at, c.started_at, c.created_at) ASC,
     c.id ASC
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100)
$$;

REVOKE ALL ON FUNCTION ludy_email.campaigns_due_claim(integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaigns_due_claim(integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.campaigns_due_claim(integer) TO ludy_worker;

-- ---------------------------------------------------------------------------
-- 6. Public page org gate (+ 'campaign_open' branch, ADR-0053)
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
  ELSIF p_kind = 'campaign_open' THEN
    IF p_key !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN NULL;
    END IF;
    SELECT c.org_id INTO v_org
      FROM ludy_email.campaign c
      JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
     WHERE c.org_id = pg_catalog.split_part(p_key, ':', 1)::uuid
       AND c.id = pg_catalog.split_part(p_key, ':', 2)::uuid
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_email.public_page_org(text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.public_page_org(text, text) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.public_page_org(text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. Opt-in aggregate campaign open counter (ludy_app)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.campaign_open_record(
  p_org_id uuid,
  p_campaign_id uuid,
  p_revision integer
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tracking_enabled boolean := false;
  v_updated boolean := false;
BEGIN
  IF p_org_id IS NULL
     OR p_campaign_id IS NULL
     OR p_revision IS NULL
     OR p_revision < 1 THEN
    RETURN false;
  END IF;

  SELECT ms.open_tracking_enabled
    INTO v_tracking_enabled
    FROM ludy_email.marketing_setting ms
    JOIN ludy_kernel.tenant t
      ON t.org_id = ms.org_id
     AND t.status = 'active'
   WHERE ms.org_id = p_org_id
     AND ludy_kernel.org_app_on(t.org_id, 'email');

  IF NOT COALESCE(v_tracking_enabled, false) THEN
    RETURN false;
  END IF;

  PERFORM pg_catalog.set_config('ludy_email.recording_open', '1', true);
  BEGIN
    UPDATE ludy_email.campaign c
       SET open_count = c.open_count + 1,
           updated_at = pg_catalog.now()
      FROM ludy_kernel.tenant t,
           ludy_email.marketing_setting ms
     WHERE c.org_id = p_org_id
       AND c.id = p_campaign_id
       AND c.revision = p_revision
       AND c.status IN ('sending', 'paused', 'sent')
       AND t.org_id = c.org_id
       AND t.status = 'active'
       AND ms.org_id = c.org_id
       AND ms.open_tracking_enabled = true
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    v_updated := FOUND;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy_email.recording_open', '0', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy_email.recording_open', '0', true);
  RETURN v_updated;
END $$;

REVOKE ALL ON FUNCTION ludy_email.campaign_open_record(uuid, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.campaign_open_record(uuid, uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.campaign_open_record(uuid, uuid, integer) TO ludy_app;
