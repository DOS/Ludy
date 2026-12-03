-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #2802, follow-up of #2519): per-connection opt-in for auto-confirming polled marketplace order reports. Idempotent; applied files stay untouched.
--
-- Off by default (`false`). Only owners and admins of the org in a user context (or staff) may enable or change `auto_confirm`, enforced by RLS, le_scope,
-- the `marketplace_connection_auto_confirm_guard` trigger, and the runtime command (`finance.marketplace_connection.set_auto_confirm`).
-- Even when `true`, a system-actor confirm is refused unless the file is `marketplace_orders` linked to an active connection with `auto_confirm = true`
-- and the org already has at least one prior human-confirmed `marketplace_orders` import for that platform.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.marketplace_connection
  ADD COLUMN IF NOT EXISTS auto_confirm boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN ludy_finance.marketplace_connection.auto_confirm IS
  'When true, polled marketplace order reports linked to this active connection may auto-confirm after the org has at least one prior human-confirmed import for this platform (#2802).';

GRANT UPDATE (auto_confirm)
  ON ludy_finance.marketplace_connection TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_connection_auto_confirm_guard()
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
    IF NOT NEW.auto_confirm THEN
      RETURN NEW;
    END IF;
  ELSIF NEW.auto_confirm IS NOT DISTINCT FROM OLD.auto_confirm THEN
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
    RAISE EXCEPTION 'MARKETPLACE_AUTO_CONFIRM_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only an owner or admin of the org in a user context may change marketplace_connection.auto_confirm';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.marketplace_connection_auto_confirm_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS marketplace_connection_auto_confirm_guard ON ludy_finance.marketplace_connection;
CREATE TRIGGER marketplace_connection_auto_confirm_guard
  BEFORE INSERT OR UPDATE OF auto_confirm ON ludy_finance.marketplace_connection
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.marketplace_connection_auto_confirm_guard();
ALTER TABLE ludy_finance.marketplace_connection ENABLE ALWAYS TRIGGER marketplace_connection_auto_confirm_guard;

-- Provenance bit on marketplace_connection_file (#2802): only the worker's system context (or staff) may mark a link as
-- ingested_by_system = true; plain user inserts default to false (preserving RLS matrix compatibility while blocking forged provenance).
ALTER TABLE ludy_finance.marketplace_connection_file
  ADD COLUMN IF NOT EXISTS ingested_by_system boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_connection_file_insert_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
BEGIN
  IF NEW.marketplace_connection_id IS NULL OR NEW.disconnected_at IS NOT NULL THEN
    RAISE EXCEPTION 'MARKETPLACE_LINK_NEEDS_CONNECTION' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.ingested_by_system IS DISTINCT FROM OLD.ingested_by_system THEN
    RAISE EXCEPTION 'MARKETPLACE_LINK_SYSTEM_ONLY' USING ERRCODE = '42501',
      DETAIL = 'marketplace_connection_file.ingested_by_system is immutable after insert';
  END IF;
  IF NOT NEW.ingested_by_system THEN
    RETURN NEW;
  END IF;
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'MARKETPLACE_LINK_SYSTEM_ONLY' USING ERRCODE = '42501',
      DETAIL = 'only the poll system context may mark marketplace_connection_file.ingested_by_system';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.marketplace_connection_file_insert_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS marketplace_connection_file_insert_guard ON ludy_finance.marketplace_connection_file;
CREATE TRIGGER marketplace_connection_file_insert_guard
  BEFORE INSERT OR UPDATE OF ingested_by_system ON ludy_finance.marketplace_connection_file
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.marketplace_connection_file_insert_guard();
ALTER TABLE ludy_finance.marketplace_connection_file ENABLE ALWAYS TRIGGER marketplace_connection_file_insert_guard;
