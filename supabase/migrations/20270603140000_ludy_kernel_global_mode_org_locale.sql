-- SPDX-License-Identifier: AGPL-3.0-only
-- Global Mode v1 Slice 1 (#11155): add country_code and localization_pack to ludy_kernel.tenant,
-- extend ludy_kernel.currency with AUD and CAD, guard locale/currency updates on tenant under
-- owner/admin RBAC, and expose country_code, localization_pack, and base_currency from my_orgs.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Extend global currency reference table with AUD and CAD (matching CURRENCY_MINOR_UNITS)
-- ---------------------------------------------------------------------------
INSERT INTO ludy_kernel.currency (code, minor_units) VALUES
  ('AUD', 2),
  ('CAD', 2)
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Add country_code and localization_pack columns to ludy_kernel.tenant
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS country_code text NOT NULL DEFAULT 'VN',
  ADD COLUMN IF NOT EXISTS localization_pack text NOT NULL DEFAULT 'vn';

ALTER TABLE ludy_kernel.tenant DROP CONSTRAINT IF EXISTS tenant_country_code_check;
ALTER TABLE ludy_kernel.tenant
  ADD CONSTRAINT tenant_country_code_check CHECK (country_code ~ '^[A-Z]{2}$') NOT VALID;
ALTER TABLE ludy_kernel.tenant VALIDATE CONSTRAINT tenant_country_code_check;

ALTER TABLE ludy_kernel.tenant DROP CONSTRAINT IF EXISTS tenant_localization_pack_check;
ALTER TABLE ludy_kernel.tenant
  ADD CONSTRAINT tenant_localization_pack_check CHECK (localization_pack IN ('vn', 'global')) NOT VALID;
ALTER TABLE ludy_kernel.tenant VALIDATE CONSTRAINT tenant_localization_pack_check;

-- ---------------------------------------------------------------------------
-- 3. Guard tenant locale and base_currency updates under owner/admin RBAC
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_locale_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF NEW.country_code IS NOT DISTINCT FROM OLD.country_code
     AND NEW.localization_pack IS NOT DISTINCT FROM OLD.localization_pack
     AND NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency THEN
    RETURN NEW;
  END IF;

  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  v_user := ludy_kernel.ctx_user_id();
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT DISTINCT FROM 'member_briefing'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
     ) THEN
    RAISE EXCEPTION 'ORG_LOCALE_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only an owner or admin of the org in its own user context can change country_code, localization_pack, or base_currency';
  END IF;

  IF NEW.base_currency IS DISTINCT FROM OLD.base_currency THEN
    IF NOT EXISTS (SELECT 1 FROM ludy_kernel.currency c WHERE c.code = NEW.base_currency) THEN
      RAISE EXCEPTION 'UNKNOWN_CURRENCY' USING ERRCODE = '22023',
        DETAIL = 'base_currency must exist in ludy_kernel.currency';
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_locale_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_locale_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_locale_guard
  BEFORE UPDATE OF country_code, localization_pack, base_currency ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_locale_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_locale_guard;

-- ---------------------------------------------------------------------------
-- 4. Expose country_code, localization_pack, and base_currency from my_orgs
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS ludy_kernel.my_orgs(uuid);
CREATE FUNCTION ludy_kernel.my_orgs(p_user_id uuid)
RETURNS TABLE (
  org_id uuid,
  slug text,
  name text,
  role text,
  country_code text,
  localization_pack text,
  base_currency text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.org_id, t.slug, t.name, m.role, t.country_code, t.localization_pack, t.base_currency
  FROM ludy_kernel.tenant_member m
  JOIN ludy_kernel.tenant t ON t.org_id = m.org_id
  WHERE m.user_id = p_user_id
    AND (t.status = 'active' OR (t.status = 'offboarding' AND m.role = 'owner'))
  ORDER BY t.created_at
$$;

REVOKE ALL ON FUNCTION ludy_kernel.my_orgs(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ludy_kernel.my_orgs(uuid) TO ludy_tenant;
