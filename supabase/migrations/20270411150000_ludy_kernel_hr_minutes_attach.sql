-- SPDX-License-Identifier: AGPL-3.0-only
-- ADR-0063 (#5914, Slice B): per-org switch for attaching published interview or 1:1 meeting minutes
-- to an HR candidate or employee record. Strictly off by default; guarded so only an owner or admin
-- of the org in its own user context (or staff) may change it, and Slice C commands additionally gate
-- enablement behind HR_MINUTES_APPROVED_NOTICE_VERSIONS (owner decision O1).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.tenant
  ADD COLUMN IF NOT EXISTS hr_minutes_attach boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION ludy_kernel.tenant_hr_minutes_attach_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT NEW.hr_minutes_attach THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.hr_minutes_attach IS NOT DISTINCT FROM OLD.hr_minutes_attach THEN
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
    RAISE EXCEPTION 'HR_MINUTES_ATTACH_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only kernel.org.set_hr_minutes_attach, run by an owner or admin of the org in its own context, changes hr_minutes_attach';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.tenant_hr_minutes_attach_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS tenant_hr_minutes_attach_guard ON ludy_kernel.tenant;
CREATE TRIGGER tenant_hr_minutes_attach_guard
  BEFORE INSERT OR UPDATE OF hr_minutes_attach ON ludy_kernel.tenant
  FOR EACH ROW EXECUTE FUNCTION ludy_kernel.tenant_hr_minutes_attach_guard();
ALTER TABLE ludy_kernel.tenant ENABLE ALWAYS TRIGGER tenant_hr_minutes_attach_guard;
