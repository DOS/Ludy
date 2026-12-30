-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13922 (docs/plan/public-org-subdomain.md): reserve the 9 missing system subdomain labels
-- (beta, billing, cdn, cloud, dev, mail, staging, test, ws) in ludy_kernel.is_reserved_org_slug.
-- Existing tenants are untouched (tenant_slug_guard only fires on INSERT or UPDATE OF slug).
--
-- Pre-deploy read-only collision check:
--   SELECT org_id, slug, status
--   FROM ludy_kernel.tenant
--   WHERE pg_catalog.lower(pg_catalog.btrim(slug)) IN (
--     'beta', 'billing', 'cdn', 'cloud', 'dev', 'mail', 'staging', 'test', 'ws'
--   );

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
    -- Unified public org subdomain reservations (#13922).
    'beta',
    'billing',
    'cdn',
    'cloud',
    'dev',
    'mail',
    'staging',
    'test',
    'ws'
  ]::text[]);
$$;

REVOKE ALL ON FUNCTION ludy_kernel.is_reserved_org_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.is_reserved_org_slug(text) TO ludy_tenant, ludy_app, ludy_worker;

-- Ensure external org provisioning maps reserved slugs (including the 9 new subdomain labels above)
-- to a valid internal tenant.slug (matching packages/kernel/src/identity.ts slugify '-org' suffix)
-- while preserving org_external_link.external_slug verbatim so JIT sync / me.get never fails.
CREATE OR REPLACE FUNCTION ludy_kernel.external_org_provision_or_link(
  p_user_id uuid,
  p_issuer text,
  p_external_org_id text,
  p_name text,
  p_slug text,
  p_role text
)
RETURNS TABLE (
  org_id uuid,
  created boolean,
  membership_created boolean,
  tenant_slug text,
  effective_role text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_issuer text := pg_catalog.btrim(COALESCE(p_issuer, ''));
  v_ext_id text := pg_catalog.btrim(COALESCE(p_external_org_id, ''));
  v_name text := pg_catalog.btrim(COALESCE(p_name, ''));
  v_base_slug text := pg_catalog.btrim(COALESCE(p_slug, ''));
  v_role text;
  v_org uuid;
  v_slug text;
  v_link_status text;
  v_tenant_status text;
  v_hash text;
  v_created boolean := false;
  v_membership_created boolean := false;
  v_existing_role text;
  v_attempt integer;
BEGIN
  IF pg_catalog.length(v_issuer) < 1 OR pg_catalog.length(v_issuer) > 512 THEN
    RAISE EXCEPTION 'EXTERNAL_ORG_ISSUER_INVALID' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_ext_id) < 1 OR pg_catalog.length(v_ext_id) > 128 THEN
    RAISE EXCEPTION 'EXTERNAL_ORG_ID_INVALID' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
    RAISE EXCEPTION 'EXTERNAL_ORG_NAME_INVALID' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_base_slug) < 1 OR pg_catalog.length(v_base_slug) > 128 THEN
    RAISE EXCEPTION 'EXTERNAL_ORG_SLUG_INVALID' USING ERRCODE = '22023';
  END IF;

  -- Fail-closed base role mapping: unknown roles always map to least privilege ('viewer').
  v_role := CASE p_role
    WHEN 'owner' THEN 'owner'
    WHEN 'admin' THEN 'admin'
    WHEN 'member' THEN 'member'
    ELSE 'viewer'
  END;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('kernel.org.sync_external:' || v_issuer || '|' || v_ext_id, 0)
  );

  SELECT l.org_id, t.slug, l.status, t.status
    INTO v_org, v_slug, v_link_status, v_tenant_status
  FROM ludy_kernel.org_external_link l
  JOIN ludy_kernel.tenant t ON t.org_id = l.org_id
  WHERE l.external_issuer = v_issuer
    AND l.external_org_id = v_ext_id
  LIMIT 1;

  IF v_org IS NULL THEN
    IF p_user_id IS NULL THEN
      RAISE EXCEPTION 'EXTERNAL_ORG_USER_REQUIRED' USING ERRCODE = '22023';
    END IF;

    v_hash := pg_catalog.left(
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_issuer || '|' || v_ext_id, 'UTF8')), 'hex'),
      8
    );

    -- Respect ludy_kernel.tenant.slug CHECK (3..48 chars, [a-z0-9] at both ends) and reserved slugs.
    v_slug := pg_catalog.btrim(pg_catalog.left(v_base_slug, 48), '-');
    IF pg_catalog.length(v_slug) < 3 THEN
      v_slug := 'org-' || v_hash;
    ELSIF ludy_kernel.is_reserved_org_slug(v_slug) THEN
      v_slug := pg_catalog.btrim(pg_catalog.left(v_slug, 44), '-') || '-org';
      IF pg_catalog.length(v_slug) < 3 OR ludy_kernel.is_reserved_org_slug(v_slug) THEN
        v_slug := 'org-' || v_hash;
      END IF;
    END IF;

    INSERT INTO ludy_kernel.tenant (slug, name, created_by)
    VALUES (v_slug, v_name, p_user_id)
    ON CONFLICT (slug) DO NOTHING
    RETURNING ludy_kernel.tenant.org_id INTO v_org;

    IF v_org IS NULL THEN
      v_slug := pg_catalog.btrim(pg_catalog.left(v_base_slug, 39), '-');
      v_slug := CASE WHEN pg_catalog.length(v_slug) >= 1 THEN v_slug || '-' || v_hash ELSE 'org-' || v_hash END;
      INSERT INTO ludy_kernel.tenant (slug, name, created_by)
      VALUES (v_slug, v_name, p_user_id)
      ON CONFLICT (slug) DO NOTHING
      RETURNING ludy_kernel.tenant.org_id INTO v_org;

      IF v_org IS NULL THEN
        FOR v_attempt IN 2..9 LOOP
          v_slug := pg_catalog.btrim(pg_catalog.left(v_base_slug, 36), '-');
          v_slug := CASE WHEN pg_catalog.length(v_slug) >= 1 THEN v_slug || '-' || v_hash || '-' || v_attempt::text ELSE 'org-' || v_hash || '-' || v_attempt::text END;
          INSERT INTO ludy_kernel.tenant (slug, name, created_by)
          VALUES (v_slug, v_name, p_user_id)
          ON CONFLICT (slug) DO NOTHING
          RETURNING ludy_kernel.tenant.org_id INTO v_org;
          EXIT WHEN v_org IS NOT NULL;
        END LOOP;
      END IF;
    END IF;

    IF v_org IS NULL THEN
      RAISE EXCEPTION 'ORG_SLUG_TAKEN' USING ERRCODE = '23505';
    END IF;

    INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
    VALUES (v_org, p_user_id, v_role);

    INSERT INTO ludy_kernel.legal_entity (org_id, name, is_default, created_by)
    VALUES (v_org, v_name, true, p_user_id);

    INSERT INTO ludy_kernel.org_external_link (org_id, external_issuer, external_org_id, external_slug, status, last_synced_at)
    VALUES (v_org, v_issuer, v_ext_id, v_base_slug, 'active', pg_catalog.now());

    v_created := true;
    v_membership_created := true;
    v_existing_role := v_role;
  ELSE
    -- Fail closed: never re-grant membership on a suspended link or non-active tenant (prevents stale JWT reactivation).
    IF p_user_id IS NOT NULL AND v_link_status = 'active' AND v_tenant_status = 'active' THEN
      INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
      VALUES (v_org, p_user_id, v_role)
      ON CONFLICT ON CONSTRAINT tenant_member_pkey DO NOTHING
      RETURNING role INTO v_existing_role;

      IF FOUND THEN
        v_membership_created := true;
      ELSE
        SELECT m.role INTO v_existing_role
        FROM ludy_kernel.tenant_member m
        WHERE m.org_id = v_org AND m.user_id = p_user_id;
      END IF;
    END IF;
  END IF;

  org_id := v_org;
  created := v_created;
  membership_created := v_membership_created;
  tenant_slug := v_slug;
  effective_role := COALESCE(v_existing_role, v_role);
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.external_org_provision_or_link(uuid, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.external_org_provision_or_link(uuid, text, text, text, text, text) TO ludy_app;
