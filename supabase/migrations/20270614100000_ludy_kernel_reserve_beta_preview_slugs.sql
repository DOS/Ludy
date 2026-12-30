-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13954 (follow-up to #13922): reserve beta-api, beta-app, and preview in
-- ludy_kernel.is_reserved_org_slug so live beta/preview hostnames can never be claimed as customer org slugs.
-- Existing tenants are untouched (tenant_slug_guard only fires on INSERT or UPDATE OF slug).
--
-- Pre-deploy read-only collision check:
--   SELECT org_id, slug, status
--   FROM ludy_kernel.tenant
--   WHERE pg_catalog.lower(pg_catalog.btrim(slug)) IN ('beta-api', 'beta-app', 'preview');

SET LOCAL lock_timeout = '2s';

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
    'system',
    -- Unified public org subdomain reservations (#13922, #13954).
    'beta',
    'beta-api',
    'beta-app',
    'billing',
    'cdn',
    'cloud',
    'dev',
    'mail',
    'preview',
    'staging',
    'test',
    'ws'
  ]::text[]);
$$;

REVOKE ALL ON FUNCTION ludy_kernel.is_reserved_org_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.is_reserved_org_slug(text) TO ludy_tenant, ludy_app, ludy_worker;
