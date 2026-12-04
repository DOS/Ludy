-- SPDX-License-Identifier: AGPL-3.0-only
-- Stamp mail_event.created_at with clock_timestamp() so events recorded after waiting on
-- mail_suppression advisory locks reflect post-lock commit time rather than transaction start (#6327).
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.mail_event_before_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.org_id = ludy_kernel.ctx_org_id() AND ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'mail events are written only by the worker that receives them' USING ERRCODE = '42501';
  END IF;
  NEW.created_at := pg_catalog.clock_timestamp();
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mail_event_before_insert()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
