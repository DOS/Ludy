-- SPDX-License-Identifier: AGPL-3.0-only
-- Email E3 review follow-ups (issue #5511, refs #540):
-- 1. Track continuous DNS unavailability (unavailable_since) on ludy_email.sender_domain so a verified domain
--    moves to failing after a bounded outage window, and release domain holds when an org switches Email off
--    or stops being active (trigger on ludy_kernel.tenant + active/on-app checks in domain_held_elsewhere).
-- 2. Improve sweep scaling with an ordering index matching (next_check_at, org_id, id) and a worker-only
--    deferral helper (domain_checks_defer_off) so due rows of off-app or inactive orgs are pushed ahead
--    instead of being rescanned every minute.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_email.sender_domain
  ADD COLUMN IF NOT EXISTS unavailable_since timestamptz;

GRANT UPDATE (unavailable_since) ON ludy_email.sender_domain TO ludy_tenant;

CREATE INDEX IF NOT EXISTS sender_domain_due_order_idx
  ON ludy_email.sender_domain (next_check_at, org_id, id);

-- Updated guard: enforces unavailable_since starts NULL and is system-written only, while permitting the
-- tenant trigger (pg_trigger_depth() > 1) to release held domains to pending when Email is switched off
-- or the tenant leaves active status.
CREATE OR REPLACE FUNCTION ludy_email.sender_domain_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_system boolean := ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system';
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
  IF NOT v_system AND NOT v_tenant_release AND (NEW.status IS DISTINCT FROM OLD.status OR NEW.txt_ok IS DISTINCT FROM OLD.txt_ok OR NEW.spf_ok IS DISTINCT FROM OLD.spf_ok
     OR NEW.dkim_ok IS DISTINCT FROM OLD.dkim_ok OR NEW.dmarc_present IS DISTINCT FROM OLD.dmarc_present OR NEW.check_error IS DISTINCT FROM OLD.check_error
     OR NEW.held_elsewhere IS DISTINCT FROM OLD.held_elsewhere OR NEW.verified_at IS DISTINCT FROM OLD.verified_at
     OR NEW.failing_since IS DISTINCT FROM OLD.failing_since OR NEW.unavailable_since IS DISTINCT FROM OLD.unavailable_since
     OR NEW.checked_at IS DISTINCT FROM OLD.checked_at) THEN
    RAISE EXCEPTION 'SENDER_DOMAIN_CHECK_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'only the domain check records what it found';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.sender_domain_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Releases held domains (verified or failing -> pending) when an org switches Email off or stops being
-- active, and brings next_check_at to now() when Email is turned back on so the sweep re-verifies them.
CREATE OR REPLACE FUNCTION ludy_email.tenant_email_apps_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT ludy_kernel.org_app_on(NEW.org_id, 'email') OR NEW.status <> 'active' THEN
    UPDATE ludy_email.sender_domain
       SET status = 'pending',
           verified_at = NULL,
           failing_since = NULL,
           unavailable_since = NULL,
           held_elsewhere = false,
           next_check_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND status IN ('verified', 'failing');
  ELSIF OLD.status = 'active' AND NEW.status = 'active'
    AND ('email' = ANY (COALESCE(OLD.apps_off, '{}'::text[])))
    AND NOT ('email' = ANY (COALESCE(NEW.apps_off, '{}'::text[]))) THEN
    UPDATE ludy_email.sender_domain
       SET next_check_at = pg_catalog.now(),
           updated_at = pg_catalog.now()
     WHERE org_id = NEW.org_id
       AND next_check_at > pg_catalog.now();
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_email.tenant_email_apps_changed() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module releases ludy_email sender domain holds on kernel tenant app/status updates (precedent: crove_meetings morning_notice cleanup trigger)
DROP TRIGGER IF EXISTS tenant_email_apps_changed ON ludy_kernel.tenant;
-- migration-lint: cross-module releases ludy_email sender domain holds on kernel tenant app/status updates (precedent: crove_meetings morning_notice cleanup trigger)
CREATE TRIGGER tenant_email_apps_changed
  AFTER UPDATE OF apps_off, status ON ludy_kernel.tenant
  FOR EACH ROW
  EXECUTE FUNCTION ludy_email.tenant_email_apps_changed();

-- Only active orgs that keep Email on count as holding a domain.
CREATE OR REPLACE FUNCTION ludy_email.domain_held_elsewhere(p_domain text)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  RETURN EXISTS (
    SELECT 1
    FROM ludy_email.sender_domain d
    JOIN ludy_kernel.tenant t ON t.org_id = d.org_id AND t.status = 'active'
    WHERE d.domain = p_domain
      AND d.org_id <> v_org
      AND d.status IN ('verified', 'failing')
      AND ludy_kernel.org_app_on(d.org_id, 'email')
  );
END $$;
REVOKE ALL ON FUNCTION ludy_email.domain_held_elsewhere(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.domain_held_elsewhere(text) TO ludy_tenant;

-- Pushes due rows of off-app or inactive orgs ahead by one day so domain_checks_claim does not repeatedly scan them.
CREATE OR REPLACE FUNCTION ludy_email.domain_checks_defer_off(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'EMAIL_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  WITH off_due AS (
    SELECT d.org_id, d.id
    FROM ludy_email.sender_domain d
    JOIN ludy_kernel.tenant t ON t.org_id = d.org_id
    WHERE d.next_check_at <= pg_catalog.now()
      AND (t.status <> 'active' OR NOT ludy_kernel.org_app_on(d.org_id, 'email'))
    ORDER BY d.next_check_at, d.org_id, d.id
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
    FOR UPDATE OF d SKIP LOCKED
  ),
  updated AS (
    UPDATE ludy_email.sender_domain s
       SET next_check_at = pg_catalog.now() + interval '1 day',
           updated_at = pg_catalog.now()
      FROM off_due
     WHERE s.org_id = off_due.org_id AND s.id = off_due.id
    RETURNING 1
  )
  SELECT pg_catalog.count(*)::integer INTO v_count FROM updated;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION ludy_email.domain_checks_defer_off(integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.domain_checks_defer_off(integer) TO ludy_worker;
