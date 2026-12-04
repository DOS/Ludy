-- SPDX-License-Identifier: AGPL-3.0-only
-- Record latest unsubscribe_all timestamp per (org_id, to_hash, scope='marketing') even when another
-- suppression reason (e.g. manual) already holds the live row (#6327).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.mail_suppression
  ADD COLUMN IF NOT EXISTS last_unsubscribed_at timestamptz;

CREATE OR REPLACE FUNCTION ludy_kernel.mail_suppression_guard()
RETURNS trigger
LANGUAGE plpgsql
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
  IF OLD.lifted_at IS NOT NULL AND (NEW.lifted_at IS DISTINCT FROM OLD.lifted_at OR NEW.lifted_by IS DISTINCT FROM OLD.lifted_by
       OR NEW.lift_reason IS DISTINCT FROM OLD.lift_reason) THEN
    RAISE EXCEPTION 'MAIL_SUPPRESSION_LIFTED' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.mail_suppression_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
