-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfill last_unsubscribed_at and last_blocked_at on mail_suppression from pre-upgrade
-- unsubscribe:all consent_events and complaint/bounce_hard mail_events in a standalone transaction (#6327).
SET LOCAL lock_timeout = '2s';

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
     AND NOT (OLD.last_unsubscribed_at IS NULL AND NEW.last_unsubscribed_at IS NOT NULL AND NEW.scope = 'marketing' AND NEW.last_unsubscribed_at >= OLD.created_at)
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

REVOKE ALL ON FUNCTION ludy_kernel.mail_suppression_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- Restore pre-upgrade unsubscribe:all timestamps (including when manual suppression blocked insert via ON CONFLICT DO NOTHING).
UPDATE ludy_kernel.mail_suppression ms
   SET last_unsubscribed_at = GREATEST(
     ms.last_unsubscribed_at,
     CASE WHEN ms.reason = 'unsubscribe_all' THEN ms.created_at ELSE NULL END,
     ev.max_unsub_at
   )
  FROM (
    SELECT ms2.org_id,
           ms2.id,
           pg_catalog.max(ce.created_at) AS max_unsub_at
      FROM ludy_kernel.mail_suppression ms2
      LEFT JOIN (
        SELECT ce0.org_id,
               ce0.created_at,
               COALESCE(
                 mm.to_hash,
                 CASE WHEN cp.value_norm IS NOT NULL THEN ludy_kernel.mail_address_hash(cp.value_norm) END
               ) AS to_hash
          FROM ludy_email.consent_event ce0
          LEFT JOIN ludy_kernel.mail_message mm
            ON mm.org_id = ce0.org_id
           AND (ce0.evidence->>'mailId') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
           AND mm.id = (ce0.evidence->>'mailId')::uuid
          LEFT JOIN ludy_kernel.contact_point cp
            ON cp.org_id = ce0.org_id
           AND cp.id = ce0.contact_point_id
         WHERE ce0.source = 'unsubscribe:all'
      ) AS ce
        ON ce.org_id = ms2.org_id
       AND ce.to_hash = ms2.to_hash
       AND ce.created_at >= ms2.created_at
       AND (ms2.lifted_at IS NULL OR ce.created_at <= ms2.lifted_at)
     WHERE ms2.scope = 'marketing'
     GROUP BY ms2.org_id, ms2.id
  ) AS ev
 WHERE ms.org_id = ev.org_id
   AND ms.id = ev.id
   AND ms.scope = 'marketing'
   AND GREATEST(
     ms.last_unsubscribed_at,
     CASE WHEN ms.reason = 'unsubscribe_all' THEN ms.created_at ELSE NULL END,
     ev.max_unsub_at
   ) IS NOT NULL
   AND (
     ms.last_unsubscribed_at IS NULL
     OR GREATEST(
       ms.last_unsubscribed_at,
       CASE WHEN ms.reason = 'unsubscribe_all' THEN ms.created_at ELSE NULL END,
       ev.max_unsub_at
     ) > ms.last_unsubscribed_at
   );

-- Restore pre-upgrade complaint / bounce_hard event timestamps without ever moving last_blocked_at backwards.
UPDATE ludy_kernel.mail_suppression ms
   SET last_blocked_at = GREATEST(
     ms.last_blocked_at,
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
     ms.last_blocked_at,
     CASE WHEN ms.reason IN ('complaint', 'hard_bounce') THEN ms.created_at ELSE NULL END,
     ev.max_event_at
   ) IS NOT NULL
   AND (
     ms.last_blocked_at IS NULL
     OR GREATEST(
       ms.last_blocked_at,
       CASE WHEN ms.reason IN ('complaint', 'hard_bounce') THEN ms.created_at ELSE NULL END,
       ev.max_event_at
     ) > ms.last_blocked_at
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
