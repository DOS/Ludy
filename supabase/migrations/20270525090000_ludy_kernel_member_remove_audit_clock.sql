-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy kernel (#8686, follow-up of #7317 / #8626): stamp successful kernel.member.remove audit rows with
-- the live database clock after the membership transition has serialized with concurrent member_vy run starts.
-- Idempotent; applied files stay untouched.
--   audit_event_stamp  restated from 20261106230000_crove_kernel_audit_worker_instance.sql (in ludy_kernel).
--                      For command = 'kernel.member.remove' and outcome = 'ok', occurred_at is stamped with
--                      GREATEST(pg_catalog.now(), pg_catalog.clock_timestamp()) so a removal transaction that
--                      waited on the org chart lock while a scheduled brief acquired tenant_member FOR SHARE
--                      and started a member_vy run records an exit timestamp at or after that pre-removal run.
--                      Both member_vy_former_members_due and member_vy_member_data_purge compare against this
--                      same durable removal marker while keeping refusal when no latest exit is recorded.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.audit_event_stamp()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_staff boolean;
  v_ctx jsonb;
  v_instance text;
BEGIN
  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;
  v_ctx := ludy_kernel.ctx_verified();
  -- No context, or another org's: the tenant policy refuses the row (it applies to every role but staff), with its
  -- own error.
  IF v_ctx IS NULL OR (v_ctx ->> 'org')::uuid IS DISTINCT FROM NEW.org_id THEN
    RETURN NEW;
  END IF;
  -- Only a system row names a worker, and only the stamp writes the name.
  IF NEW.detail IS NOT NULL AND pg_catalog.jsonb_typeof(NEW.detail) = 'object' THEN
    NEW.detail := NEW.detail - 'workerInstance';
  END IF;
  IF v_ctx ->> 'actor' = 'user' THEN
    NEW.actor_type := 'user';
    NEW.actor_id := (v_ctx ->> 'user')::uuid;
  ELSIF v_ctx ->> 'actor' = 'system' THEN
    NEW.actor_type := 'system';
    NEW.actor_id := NULL;
    v_instance := NULLIF(pg_catalog.current_setting('application_name', true), '');
    IF v_instance IS NOT NULL AND (NEW.detail IS NULL OR pg_catalog.jsonb_typeof(NEW.detail) = 'object') THEN
      NEW.detail := COALESCE(NEW.detail, '{}'::jsonb) || pg_catalog.jsonb_build_object('workerInstance', v_instance);
    END IF;
  ELSIF v_ctx ->> 'actor' IS DISTINCT FROM 'agent' THEN
    RAISE EXCEPTION 'AUDIT_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF NEW.command = 'kernel.member.remove' AND NEW.outcome = 'ok' THEN
    NEW.occurred_at := GREATEST(pg_catalog.now(), pg_catalog.clock_timestamp());
  ELSE
    NEW.occurred_at := pg_catalog.now();
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.audit_event_stamp() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.audit_event_stamp() FROM %I', v_role);
  END LOOP;
END $$;
