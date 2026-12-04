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

-- Sync repeat complaint / bounce_hard event timestamps onto any live mail_suppression row so
-- consent recency checks never need to read mail_message under conversation-reply RLS (#6327).
CREATE OR REPLACE FUNCTION ludy_kernel.mail_event_sync_suppression()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_to_hash text;
BEGIN
  IF NEW.kind NOT IN ('complaint', 'bounce_hard') THEN
    RETURN NEW;
  END IF;
  SELECT mm.to_hash INTO v_to_hash
    FROM ludy_kernel.mail_message mm
   WHERE mm.org_id = NEW.org_id
     AND mm.id = NEW.message_id;
  IF v_to_hash IS NULL THEN
    RETURN NEW;
  END IF;
  UPDATE ludy_kernel.mail_suppression ms
     SET last_blocked_at = GREATEST(COALESCE(ms.last_blocked_at, ms.created_at), NEW.created_at)
   WHERE ms.org_id = NEW.org_id
     AND ms.to_hash = v_to_hash
     AND ms.lifted_at IS NULL
     AND ms.scope = CASE WHEN NEW.kind = 'complaint' THEN 'marketing' ELSE 'all' END;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mail_event_sync_suppression()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS mail_event_sync_suppression ON ludy_kernel.mail_event;
CREATE TRIGGER mail_event_sync_suppression
  AFTER INSERT ON ludy_kernel.mail_event
  FOR EACH ROW
  WHEN (NEW.kind IN ('complaint', 'bounce_hard'))
  EXECUTE FUNCTION ludy_kernel.mail_event_sync_suppression();
