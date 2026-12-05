-- SPDX-License-Identifier: AGPL-3.0-only
-- HR Stage 11A (#6513, S11-1): Org-level annual overtime cap setting (200h standard / 300h special-sector opt-in,
-- Vietnam Labor Code 2019 Art. 107) and update guard on ludy_kernel.tenant.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS hr_overtime_annual_cap_hours integer NOT NULL DEFAULT 200
    CHECK (hr_overtime_annual_cap_hours = 200 OR hr_overtime_annual_cap_hours = 300);

CREATE OR REPLACE FUNCTION ludy_kernel.tenant_hr_overtime_cap_settings_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF NEW.hr_overtime_annual_cap_hours IS NOT DISTINCT FROM OLD.hr_overtime_annual_cap_hours THEN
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
    RAISE EXCEPTION 'HR_OVERTIME_CAP_SETTINGS_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only hr.overtime.settings.set, run by an owner or admin of the org in its own context, changes hr_overtime_annual_cap_hours';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_hr_overtime_cap_settings_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_hr_overtime_cap_settings_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_hr_overtime_cap_settings_guard
  BEFORE UPDATE OF hr_overtime_annual_cap_hours ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_hr_overtime_cap_settings_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_hr_overtime_cap_settings_guard;
