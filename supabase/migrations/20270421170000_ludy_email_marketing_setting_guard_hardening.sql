-- SPDX-License-Identifier: AGPL-3.0-only
-- Follow-up #6335 (refs #544, #6330):
-- 1. Revoke direct ludy_tenant UPDATE privilege on read-only guard rate columns
--    (guard_complaint_rate, guard_bounce_rate) and introduce a ludy_worker-only
--    SECURITY DEFINER helper (ludy_email.marketing_guard_pause) to record guard pauses.
-- 2. Tighten ludy_email.marketing_setting_guard() so guard_pause_reason,
--    guard_complaint_rate, and guard_bounce_rate cannot be modified outside 'system'
--    actor (while allowing guard_pause_reason to clear atomically to NULL when
--    OLD.guard_paused_at IS NOT NULL AND NEW.guard_paused_at IS NULL during owner
--    R2 resume), and disallow modifying guard_resumed_* outside owner R2 resume.
SET LOCAL lock_timeout = '2s';

REVOKE UPDATE (guard_complaint_rate, guard_bounce_rate)
  ON ludy_email.marketing_setting FROM ludy_tenant;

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

  IF ROW(NEW.qc_label_enabled, NEW.four_eyes_above, NEW.four_eyes_enabled, NEW.click_tracking_enabled)
     IS DISTINCT FROM
     ROW(OLD.qc_label_enabled, OLD.four_eyes_above, OLD.four_eyes_enabled, OLD.click_tracking_enabled) THEN
    IF NOT v_is_manager THEN
      RAISE EXCEPTION 'MARKETING_SETTING_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.marketing_setting_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_email.marketing_guard_pause(
  p_paused_at timestamptz,
  p_pause_reason text,
  p_complaint_rate numeric,
  p_bounce_rate numeric
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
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

  UPDATE ludy_email.marketing_setting
     SET guard_paused_at = COALESCE(p_paused_at, pg_catalog.now()),
         guard_pause_reason = p_pause_reason,
         guard_complaint_rate = p_complaint_rate,
         guard_bounce_rate = p_bounce_rate,
         updated_at = COALESCE(p_paused_at, pg_catalog.now())
   WHERE org_id = v_org
     AND guard_paused_at IS NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_email.marketing_guard_pause(timestamptz, text, numeric, numeric)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.marketing_guard_pause(timestamptz, text, numeric, numeric) TO ludy_worker;
