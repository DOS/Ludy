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

-- Backfill last_blocked_at on both live and pre-upgrade lifted suppression rows from historical
-- complaint/bounce_hard mail_event rows (temporarily allowing NULL -> non-NULL last_blocked_at on lifted rows).
CREATE OR REPLACE FUNCTION ludy_kernel.mail_suppression_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.lifted_at IS NOT NULL THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.last_unsubscribed_at IS NOT NULL AND (NEW.scope IS DISTINCT FROM 'marketing' OR NEW.reason IS DISTINCT FROM 'unsubscribe_all') THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.last_blocked_at IS NOT NULL AND NEW.reason NOT IN ('complaint', 'hard_bounce') THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.reason IN ('complaint', 'hard_bounce') THEN
      NEW.last_blocked_at := GREATEST(COALESCE(NEW.last_blocked_at, NEW.created_at, pg_catalog.now()), COALESCE(NEW.created_at, pg_catalog.now()));
    END IF;
    IF NEW.reason = 'hard_bounce' THEN
      UPDATE ludy_kernel.mail_suppression ms
         SET last_blocked_at = GREATEST(COALESCE(ms.last_blocked_at, ms.created_at), NEW.last_blocked_at)
       WHERE ms.org_id = NEW.org_id
         AND ms.to_hash = NEW.to_hash
         AND ms.scope = NEW.scope
         AND ms.lifted_at IS NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.to_hash IS DISTINCT FROM OLD.to_hash
     OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.source_message_id IS DISTINCT FROM OLD.source_message_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_unsubscribed_at IS DISTINCT FROM OLD.last_unsubscribed_at
     AND (
       OLD.lifted_at IS NOT NULL
       OR NEW.lifted_at IS NOT NULL
       OR NEW.scope IS DISTINCT FROM 'marketing'
       OR NEW.last_unsubscribed_at IS NULL
       OR NEW.last_unsubscribed_at < COALESCE(OLD.last_unsubscribed_at, OLD.created_at)
     ) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_blocked_at IS DISTINCT FROM OLD.last_blocked_at
     AND NOT (OLD.last_blocked_at IS NULL AND NEW.last_blocked_at IS NOT NULL AND NEW.last_blocked_at >= OLD.created_at)
     AND (
       OLD.lifted_at IS NOT NULL
       OR NEW.lifted_at IS NOT NULL
       OR NEW.last_blocked_at IS NULL
       OR NEW.last_blocked_at < COALESCE(OLD.last_blocked_at, OLD.created_at)
     ) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.lifted_at IS NOT NULL AND (NEW.lifted_at IS DISTINCT FROM OLD.lifted_at OR NEW.lifted_by IS DISTINCT FROM OLD.lifted_by
       OR NEW.lift_reason IS DISTINCT FROM OLD.lift_reason) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_LIFTED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

UPDATE ludy_kernel.mail_suppression ms
   SET last_blocked_at = GREATEST(
     CASE WHEN ms.reason IN ('complaint', 'hard_bounce') THEN ms.created_at ELSE NULL END,
     ev.max_event_at
   )
  FROM (
    SELECT ms2.org_id,
           ms2.id,
           pg_catalog.max(me.created_at) AS max_event_at
      FROM ludy_kernel.mail_suppression ms2
      LEFT JOIN ludy_kernel.mail_message mm
        ON mm.org_id = ms2.org_id
       AND mm.to_hash = ms2.to_hash
      LEFT JOIN ludy_kernel.mail_event me
        ON me.org_id = mm.org_id
       AND me.message_id = mm.id
       AND me.kind = CASE WHEN ms2.scope = 'marketing' THEN 'complaint' ELSE 'bounce_hard' END
       AND me.created_at >= ms2.created_at
       AND (ms2.lifted_at IS NULL OR me.created_at <= ms2.lifted_at)
     GROUP BY ms2.org_id, ms2.id
  ) AS ev
 WHERE ms.org_id = ev.org_id
   AND ms.id = ev.id
   AND GREATEST(
     CASE WHEN ms.reason IN ('complaint', 'hard_bounce') THEN ms.created_at ELSE NULL END,
     ev.max_event_at
   ) IS NOT NULL
   AND ms.last_blocked_at IS DISTINCT FROM GREATEST(
     CASE WHEN ms.reason IN ('complaint', 'hard_bounce') THEN ms.created_at ELSE NULL END,
     ev.max_event_at
   );

CREATE OR REPLACE FUNCTION ludy_kernel.mail_suppression_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.lifted_at IS NOT NULL THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.last_unsubscribed_at IS NOT NULL AND (NEW.scope IS DISTINCT FROM 'marketing' OR NEW.reason IS DISTINCT FROM 'unsubscribe_all') THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.last_blocked_at IS NOT NULL AND NEW.reason NOT IN ('complaint', 'hard_bounce') THEN
      RAISE EXCEPTION 'MAIL_SUPPRESSION_INSERT' USING ERRCODE = '23514';
    END IF;
    IF NEW.reason IN ('complaint', 'hard_bounce') THEN
      NEW.last_blocked_at := GREATEST(COALESCE(NEW.last_blocked_at, NEW.created_at, pg_catalog.now()), COALESCE(NEW.created_at, pg_catalog.now()));
    END IF;
    IF NEW.reason = 'hard_bounce' THEN
      UPDATE ludy_kernel.mail_suppression ms
         SET last_blocked_at = GREATEST(COALESCE(ms.last_blocked_at, ms.created_at), NEW.last_blocked_at)
       WHERE ms.org_id = NEW.org_id
         AND ms.to_hash = NEW.to_hash
         AND ms.scope = NEW.scope
         AND ms.lifted_at IS NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.id IS DISTINCT FROM OLD.id OR NEW.to_hash IS DISTINCT FROM OLD.to_hash
     OR NEW.scope IS DISTINCT FROM OLD.scope OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.source_message_id IS DISTINCT FROM OLD.source_message_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_unsubscribed_at IS DISTINCT FROM OLD.last_unsubscribed_at
     AND (
       OLD.lifted_at IS NOT NULL
       OR NEW.lifted_at IS NOT NULL
       OR NEW.scope IS DISTINCT FROM 'marketing'
       OR NEW.last_unsubscribed_at IS NULL
       OR NEW.last_unsubscribed_at < COALESCE(OLD.last_unsubscribed_at, OLD.created_at)
     ) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF NEW.last_blocked_at IS DISTINCT FROM OLD.last_blocked_at
     AND (
       OLD.lifted_at IS NOT NULL
       OR NEW.lifted_at IS NOT NULL
       OR NEW.last_blocked_at IS NULL
       OR NEW.last_blocked_at < COALESCE(OLD.last_blocked_at, OLD.created_at)
     ) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_IMMUTABLE' USING ERRCODE = '23514';
  END IF;
  IF OLD.lifted_at IS NOT NULL AND (NEW.lifted_at IS DISTINCT FROM OLD.lifted_at OR NEW.lifted_by IS DISTINCT FROM OLD.lifted_by
       OR NEW.lift_reason IS DISTINCT FROM OLD.lift_reason) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_LIFTED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mail_suppression_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
