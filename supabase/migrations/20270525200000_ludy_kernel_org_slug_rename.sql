-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #8759 (owner decision 2026-12-14): authoritative reserved org-slug blocklist and atomic, audited owner slug
-- rename on ludy_kernel.tenant.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.tenant DROP CONSTRAINT IF EXISTS tenant_slug_check;
ALTER TABLE ludy_kernel.tenant
  ADD CONSTRAINT tenant_slug_check
  CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$' AND slug !~ '--') NOT VALID;
ALTER TABLE ludy_kernel.tenant VALIDATE CONSTRAINT tenant_slug_check;

-- Authoritative DB-layer mirror of RESERVED_ORG_SLUGS in packages/kernel-contract/src/org-slug.ts.
CREATE OR REPLACE FUNCTION ludy_kernel.is_reserved_org_slug(p_slug text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.lower(pg_catalog.btrim(p_slug)) = ANY (ARRAY[
    '-',
    'o',
    'api',
    'auth',
    'auth-templates',
    'oauth',
    'oauth-login',
    'connect',
    'login',
    'logout',
    'signup',
    'mfa',
    'reset-password',
    'onboarding',
    'clients',
    'careers',
    'channels',
    'calendar',
    'meetings',
    'marketplace',
    'mcp',
    'cal',
    'l',
    'b',
    's',
    'p',
    'assets',
    'healthz',
    'readyz',
    'version',
    'status',
    'favicon.svg',
    'manifest.webmanifest',
    'robots.txt',
    'sitemap.xml',
    '.well-known',
    'admin',
    'app',
    'org',
    'orgs',
    'settings',
    'overview',
    'inbox',
    'notifications',
    'home',
    'dashboard',
    'help',
    'support',
    'docs',
    'legal',
    'privacy',
    'terms',
    'public',
    'static',
    'www',
    'system'
  ]::text[]);
$$;

REVOKE ALL ON FUNCTION ludy_kernel.is_reserved_org_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.is_reserved_org_slug(text) TO ludy_tenant, ludy_app, ludy_worker;

-- Refuses reserved slugs on any insert or update, and restricts slug updates to an active owner of the org in its own
-- user context (never for externally synced orgs).
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_slug_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.slug IS NOT DISTINCT FROM OLD.slug THEN
    RETURN NEW;
  END IF;

  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.is_reserved_org_slug(NEW.slug) THEN
    RAISE EXCEPTION 'ORG_SLUG_RESERVED' USING ERRCODE = '22023';
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'ORG_SLUG_RENAME_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only kernel.org.rename_slug, run by an owner of the org in its own user context, changes slug';
  END IF;

  IF OLD.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ORG_CLOSED' USING ERRCODE = '42501';
  END IF;

  IF EXISTS (SELECT 1 FROM ludy_kernel.org_external_link l WHERE l.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'EXTERNAL_ORG_SLUG_LOCKED' USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS tenant_slug_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_slug_guard
  BEFORE INSERT OR UPDATE OF slug ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_slug_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_slug_guard;

-- Requires a matching kernel.org.rename_slug audit row in the same transaction for every non-staff slug rename.
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_slug_requires_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.audit_event a
    JOIN ludy_kernel.tenant_member m ON m.org_id = a.org_id AND m.user_id = a.actor_id AND m.role = 'owner'
    WHERE a.org_id = NEW.org_id
      AND a.command = 'kernel.org.rename_slug'
      AND a.outcome = 'ok'
      AND a.actor_type = 'user'
      AND a.occurred_at = pg_catalog.now()
      AND a.detail ->> 'oldSlug' IS NOT DISTINCT FROM OLD.slug
      AND a.detail ->> 'newSlug' IS NOT DISTINCT FROM NEW.slug
  ) THEN
    RAISE EXCEPTION 'ORG_SLUG_RENAME_UNAUDITED' USING ERRCODE = '42501';
  END IF;

  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS tenant_slug_requires_audit ON ludy_kernel.tenant;
CREATE CONSTRAINT TRIGGER tenant_slug_requires_audit
  AFTER UPDATE OF slug ON ludy_kernel.tenant
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.slug IS DISTINCT FROM NEW.slug)
  EXECUTE FUNCTION ludy_kernel.tenant_slug_requires_audit();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_slug_requires_audit;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_slug_guard(), ludy_kernel.tenant_slug_requires_audit()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
