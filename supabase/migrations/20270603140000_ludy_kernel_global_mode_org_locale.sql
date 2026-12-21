-- SPDX-License-Identifier: AGPL-3.0-only
-- Global Mode v1 Slice 1 (#11155): add country_code and localization_pack to ludy_kernel.tenant,
-- extend ludy_kernel.currency with AUD and CAD, and guard locale/currency/created_at updates on tenant
-- under owner/admin RBAC, active-org status, post-creation base_currency immutability, and audit enforcement.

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
-- 3. Guard tenant locale, base_currency, and created_at updates under owner/admin RBAC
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
     AND NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.apps_off IS NOT DISTINCT FROM OLD.apps_off THEN
    RETURN NEW;
  END IF;

  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'TENANT_CREATED_AT_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'tenant.created_at cannot be modified by runtime roles';
  END IF;

  IF OLD.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ORG_CLOSED' USING ERRCODE = '42501',
      DETAIL = 'cannot change locale or base_currency on a non-active organization';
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

  IF NEW.localization_pack = 'vn' AND NEW.base_currency IS DISTINCT FROM 'VND' THEN
    RAISE EXCEPTION 'VN_PACK_REQUIRES_VND' USING ERRCODE = '22023',
      DETAIL = 'Vietnam localization pack requires base_currency to be VND';
  END IF;

  IF 'finance' = ANY (OLD.apps_off)
     AND NOT ('finance' = ANY (NEW.apps_off))
     AND NEW.base_currency IS DISTINCT FROM 'VND' THEN
    RAISE EXCEPTION 'FINANCE_REQUIRES_VND' USING ERRCODE = '22023',
      DETAIL = 'Vietnam Finance cannot be enabled on an organization whose base_currency is not VND';
  END IF;

  IF NEW.base_currency IS DISTINCT FROM OLD.base_currency THEN
    -- Base currency is immutable after the org-creation transaction commits, preventing any race with
    -- concurrent ledger posting or silent re-denomination of drafts, vouchers, and journal balances.
    IF OLD.created_at IS DISTINCT FROM pg_catalog.now() THEN
      RAISE EXCEPTION 'BASE_CURRENCY_IMMUTABLE' USING ERRCODE = '22023',
        DETAIL = 'base_currency can only be set when the organization is created';
    END IF;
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
  BEFORE UPDATE OF country_code, localization_pack, base_currency, created_at, apps_off ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_locale_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_locale_guard;

-- ---------------------------------------------------------------------------
-- 4. Require an audited kernel.org.create or kernel.org.set_locale row matching NEW in the same tx
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_locale_requires_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  IF NEW.country_code IS NOT DISTINCT FROM OLD.country_code
     AND NEW.localization_pack IS NOT DISTINCT FROM OLD.localization_pack
     AND NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency THEN
    RETURN NULL;
  END IF;

  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM ludy_kernel.audit_event a
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = a.org_id AND m.user_id = a.actor_id AND m.role IN ('owner', 'admin')
     WHERE a.org_id = NEW.org_id
       AND a.outcome = 'ok'
       AND a.actor_type = 'user'
       AND a.occurred_at = pg_catalog.now()
       AND (
         (
           a.command = 'kernel.org.create'
           AND a.detail ->> 'countryCode' IS NOT DISTINCT FROM NEW.country_code
           AND a.detail ->> 'localizationPack' IS NOT DISTINCT FROM NEW.localization_pack
           AND a.detail ->> 'baseCurrency' IS NOT DISTINCT FROM NEW.base_currency
         )
         OR (
           a.command = 'kernel.org.set_locale'
           AND NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency
           AND a.detail -> 'current' ->> 'countryCode' IS NOT DISTINCT FROM NEW.country_code
           AND a.detail -> 'current' ->> 'localizationPack' IS NOT DISTINCT FROM NEW.localization_pack
         )
       )
  ) THEN
    RAISE EXCEPTION 'ORG_LOCALE_AUDIT_REQUIRED' USING ERRCODE = '42501',
      DETAIL = 'tenant locale changes must run through kernel.org.create or kernel.org.set_locale with matching audited values';
  END IF;

  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_locale_requires_audit()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_locale_requires_audit ON ludy_kernel.tenant;
CREATE CONSTRAINT TRIGGER tenant_locale_requires_audit
  AFTER UPDATE OF country_code, localization_pack, base_currency ON ludy_kernel.tenant
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_locale_requires_audit();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_locale_requires_audit;
