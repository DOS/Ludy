-- SPDX-License-Identifier: AGPL-3.0-only
-- Retention sweep for ludy_kernel.org_usage sliding-window metrics (#7274 N5).
-- Idempotent; applied files stay untouched.
--
-- Non-ai_cost rows (upload_bytes, inbound_emails, attachment_bytes, extraction_pages, conversation_emails) only feed
-- 24-hour sliding-window abuse limits. Purging them after 7 days bounds table growth and keeps the 24-hour window scan
-- fast while leaving a week of operational debugging visibility. ai_cost rows power the monthly AI budget meter and cost
-- history (#2382), so retention_purge never deletes metric = 'ai_cost'.
SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS org_usage_window_retention_idx
  ON ludy_kernel.org_usage (created_at)
  WHERE metric <> 'ai_cost';

CREATE OR REPLACE FUNCTION ludy_kernel.retention_purge(p_batch int DEFAULT 10000)
RETURNS TABLE (store text, deleted int, more boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_batch int := LEAST(GREATEST(COALESCE(p_batch, 10000), 1), 10000);
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'RETENTION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;

  store := 'kernel.idempotency_key';
  DELETE FROM ludy_kernel.idempotency_key k
  WHERE (k.org_id, k.actor_key, k.key) IN (
    SELECT e.org_id, e.actor_key, e.key FROM ludy_kernel.idempotency_key e
    WHERE e.created_at < v_now - interval '7 days'
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (SELECT 1 FROM ludy_kernel.idempotency_key e WHERE e.created_at < v_now - interval '7 days');
  RETURN NEXT;

  store := 'kernel.inbound_drop';
  DELETE FROM ludy_kernel.inbound_drop d
  WHERE (d.org_id, d.address_id) IN (
    SELECT e.org_id, e.address_id FROM ludy_kernel.inbound_drop e
    WHERE e.last_dropped_at < v_now - interval '30 days'
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (SELECT 1 FROM ludy_kernel.inbound_drop e WHERE e.last_dropped_at < v_now - interval '30 days');
  RETURN NEXT;

  store := 'kernel.member_invite';
  DELETE FROM ludy_kernel.member_invite i
  WHERE (i.org_id, i.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.member_invite e
    WHERE COALESCE(e.accepted_at, e.revoked_at, e.expires_at) < v_now - interval '90 days'
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.member_invite e WHERE COALESCE(e.accepted_at, e.revoked_at, e.expires_at) < v_now - interval '90 days'
  );
  RETURN NEXT;

  store := 'kernel.file_upload';
  DELETE FROM ludy_kernel.file_upload u
  WHERE (u.org_id, u.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.file_upload e
    WHERE e.created_at < v_now - interval '7 days'
      AND (e.used_at IS NOT NULL OR e.expires_at < v_now)
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.file_upload e
    WHERE e.created_at < v_now - interval '7 days' AND (e.used_at IS NOT NULL OR e.expires_at < v_now)
  );
  RETURN NEXT;

  store := 'kernel.tax_lookup_cache';
  DELETE FROM ludy_kernel.tax_lookup_cache c
  WHERE (c.org_id, c.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.tax_lookup_cache e
    WHERE e.expires_at < v_now
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.tax_lookup_cache e
    WHERE e.expires_at < v_now
  );
  RETURN NEXT;

  store := 'kernel.org_usage';
  DELETE FROM ludy_kernel.org_usage u
  WHERE (u.org_id, u.id) IN (
    SELECT e.org_id, e.id FROM ludy_kernel.org_usage e
    WHERE e.metric <> 'ai_cost'
      AND e.created_at < v_now - interval '7 days'
    LIMIT v_batch FOR UPDATE SKIP LOCKED
  );
  GET DIAGNOSTICS deleted = ROW_COUNT;
  more := EXISTS (
    SELECT 1 FROM ludy_kernel.org_usage e
    WHERE e.metric <> 'ai_cost'
      AND e.created_at < v_now - interval '7 days'
  );
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.retention_purge(int) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.retention_purge(int) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_kernel.retention_purge(int) TO ludy_worker;
