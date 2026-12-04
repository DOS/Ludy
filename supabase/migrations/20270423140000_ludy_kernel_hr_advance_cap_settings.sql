-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 10B (#6406, S10-2): Org-level agreed salary advance policy columns and update guard on ludy_kernel.tenant.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS hr_advance_cap_percent numeric(5, 2) NOT NULL DEFAULT 50.00
    CHECK (hr_advance_cap_percent > 0 AND hr_advance_cap_percent <= 100),
  ADD COLUMN IF NOT EXISTS hr_advance_cap_mode text NOT NULL DEFAULT 'reject'
    CHECK (hr_advance_cap_mode IN ('reject', 'warn'));

CREATE OR REPLACE FUNCTION ludy_kernel.tenant_hr_advance_settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF NEW.hr_advance_cap_percent IS NOT DISTINCT FROM OLD.hr_advance_cap_percent
     AND NEW.hr_advance_cap_mode IS NOT DISTINCT FROM OLD.hr_advance_cap_mode THEN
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
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
     ) THEN
    RAISE EXCEPTION 'HR_ADVANCE_SETTINGS_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only hr.salary_advance.settings.set, run by an owner or admin of the org in its own context, changes hr_advance_cap_*';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_hr_advance_settings_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_hr_advance_settings_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_hr_advance_settings_guard
  BEFORE UPDATE OF hr_advance_cap_percent, hr_advance_cap_mode ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_hr_advance_settings_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_hr_advance_settings_guard;
