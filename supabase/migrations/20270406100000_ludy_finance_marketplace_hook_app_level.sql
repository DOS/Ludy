-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy's own marketplace partner app, slice 4 (#5491, design approved by the Accounting PO on the issue; parents #2523, #2524): the app-level push. A platform app registers ONE callback address, so a push for
-- Ludy's own app cannot carry the per-connection hook key of the key route. The API verifies the push's signature itself with the DEPLOYMENT's app secret (not a tenant credential) BEFORE any database work, reads the
-- seller the verified body names, and calls marketplace_app_push_put below, which stores the raw push for every active partner connection of that seller through the SAME notice table and relay as a key hook.
--
-- 1. marketplace_hook.kind: 'key' (the hook of one connection's address, as before) or 'app' (the hook of a partner connection, made here on its first push). An app hook has NO key to steal: key_sha256 is
--    NULL exactly for it (a CHECK pins both directions), so no key lookup can ever match it and marketplace_hook_put_notice (which needs the key's hash) can never store into it.
-- 2. marketplace_hook_reject becomes a no-op for an app hook: the edge already verified the push, so a refusal there is never a stranger's doing and an app hook is never stopped by counting.
-- 3. marketplace_app_push_put (definer, the API login only): finds the active connections of the adapter whose seller_ref is the push's seller and whose public app key is the DEPLOYMENT's (so an own-app connection
--    of the same seller is never reached), in an active org with Finance on, ensures their app hook (a stopped one is skipped), and does for each exactly what marketplace_hook_put_notice does: the ten-minute
--    retention delete, the dedupe, the 20-per-hook and 10,000 backlog caps under the same advisory lock, the raw push (and, for Shopee, the address it arrived at) in marketplace_hook_notice, last_seen_at, and an
--    EMPTY pg_notify. It answers how many connections the push was stored for. The raw body stays in the notice row and nowhere else (never job data, outbox, audit, error or log), as for a key hook.
-- 4. An index for the seller lookup (not a hot table).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. The hook's kind
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.marketplace_hook
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'key';
ALTER TABLE ludy_finance.marketplace_hook ALTER COLUMN key_sha256 DROP NOT NULL;
ALTER TABLE ludy_finance.marketplace_hook
  DROP CONSTRAINT IF EXISTS marketplace_hook_kind_check,
  ADD CONSTRAINT marketplace_hook_kind_check CHECK (kind IN ('key', 'app'));
-- A key hook has its key's hash; an app hook has none: nothing else is allowed.
ALTER TABLE ludy_finance.marketplace_hook
  DROP CONSTRAINT IF EXISTS marketplace_hook_kind_key_check,
  ADD CONSTRAINT marketplace_hook_kind_key_check CHECK ((kind = 'key') = (key_sha256 IS NOT NULL));

-- ---------------------------------------------------------------------------
-- 2. A refusal is never counted on an app hook
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.marketplace_hook_reject(p_hook uuid, p_generation integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_stopped boolean;
BEGIN
  IF p_hook IS NULL OR p_generation IS NULL OR p_generation < 1 THEN
    RETURN false;
  END IF;
  UPDATE ludy_finance.marketplace_hook h SET
    rejected_count = CASE
      WHEN h.rejected_window_start IS NULL OR h.rejected_window_start < v_now - interval '1 hour' THEN 1
      ELSE h.rejected_count + 1
    END,
    rejected_window_start = CASE
      WHEN h.rejected_window_start IS NULL OR h.rejected_window_start < v_now - interval '1 hour' THEN v_now
      ELSE h.rejected_window_start
    END,
    stopped_at = CASE
      WHEN h.stopped_at IS NOT NULL THEN h.stopped_at
      WHEN (CASE WHEN h.rejected_window_start IS NULL OR h.rejected_window_start < v_now - interval '1 hour' THEN 1 ELSE h.rejected_count + 1 END) >= 10 THEN v_now
    END
  -- Only a key hook counts refusals: an app hook's pushes were verified by the API with the deployment's secret before they were stored.
  WHERE COALESCE(h.reject_token, h.id) = p_hook AND h.generation = p_generation AND h.kind = 'key'
  RETURNING h.stopped_at IS NOT NULL INTO v_stopped;
  RETURN COALESCE(v_stopped, false);
END $$;

-- ---------------------------------------------------------------------------
-- 3. The app-level put
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS marketplace_connection_seller_idx
  ON ludy_finance.marketplace_connection (provider, seller_ref) WHERE seller_ref IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_app_push_put(
  p_adapter text, p_public_id text, p_seller_ref text, p_dedupe_key text, p_authorization text, p_body bytea, p_request_url text)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
#variable_conflict use_column
DECLARE
  r record;
  v_hook uuid;
  v_stopped timestamptz;
  v_kind text;
  v_rows integer;
  v_stored integer := 0;
BEGIN
  IF p_adapter IS NULL OR p_adapter NOT IN ('lazada', 'shopee', 'tiktok_shop')
     OR p_public_id IS NULL OR p_public_id !~ '^[!-~]{1,100}$'
     OR p_seller_ref IS NULL OR p_seller_ref !~ '^[A-Za-z0-9_-]{1,64}$'
     OR p_dedupe_key IS NULL OR p_dedupe_key !~ '^[0-9a-f]{64}$'
     OR p_authorization IS NULL OR pg_catalog.char_length(p_authorization) NOT BETWEEN 1 AND 256
     OR p_body IS NULL OR pg_catalog.octet_length(p_body) NOT BETWEEN 1 AND 16384
     OR (p_request_url IS NOT NULL AND (p_adapter <> 'shopee' OR pg_catalog.char_length(p_request_url) NOT BETWEEN 1 AND 400)) THEN
    RAISE EXCEPTION 'MARKETPLACE_HOOK_INVALID' USING ERRCODE = '22P02';
  END IF;
  -- The machine's cap counts and inserts under one transaction lock (the same lock as marketplace_hook_put_notice), so two puts cannot both pass the count.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crove_finance.marketplace_hook_notice.capacity', 0));
  FOR r IN
    SELECT m.org_id, m.id AS connection_id
    FROM ludy_finance.marketplace_connection m
    JOIN ludy_kernel.channel_connection c ON c.org_id = m.org_id AND c.id = m.channel_connection_id AND c.status = 'active'
    JOIN ludy_kernel.tenant t ON t.org_id = m.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE m.provider = 'marketplace_' || p_adapter AND m.seller_ref = p_seller_ref AND m.app_key = p_public_id
    ORDER BY m.org_id, m.id
  LOOP
    -- The connection's hook: made here the first time (an app hook, no key), left alone when it is a key hook (an own-app connection never gets an app hook) or stopped.
    INSERT INTO ludy_finance.marketplace_hook (org_id, marketplace_connection_id, kind)
    VALUES (r.org_id, r.connection_id, 'app')
    ON CONFLICT ON CONSTRAINT marketplace_hook_connection_uq DO NOTHING;
    SELECT h.id, h.stopped_at, h.kind INTO v_hook, v_stopped, v_kind
    FROM ludy_finance.marketplace_hook h
    WHERE h.org_id = r.org_id AND h.marketplace_connection_id = r.connection_id
    FOR UPDATE OF h;
    IF v_hook IS NULL OR v_kind IS DISTINCT FROM 'app' OR v_stopped IS NOT NULL THEN
      CONTINUE;
    END IF;
    DELETE FROM ludy_finance.marketplace_hook_notice n WHERE n.org_id = r.org_id AND n.hook_id = v_hook AND n.received_at < pg_catalog.clock_timestamp() - interval '10 minutes';
    IF EXISTS (SELECT 1 FROM ludy_finance.marketplace_hook_notice n WHERE n.org_id = r.org_id AND n.hook_id = v_hook AND n.dedupe_key = p_dedupe_key) THEN
      CONTINUE;
    END IF;
    IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.marketplace_hook_notice n WHERE n.org_id = r.org_id AND n.hook_id = v_hook LIMIT 20) s) >= 20
       OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_finance.marketplace_hook_notice LIMIT 10000) s) >= 10000 THEN
      CONTINUE;
    END IF;
    INSERT INTO ludy_finance.marketplace_hook_notice (org_id, hook_id, dedupe_key, authorization_header, body, request_url)
    VALUES (r.org_id, v_hook, p_dedupe_key, p_authorization, p_body, p_request_url)
    ON CONFLICT ON CONSTRAINT marketplace_hook_notice_dedupe_uq DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      UPDATE ludy_finance.marketplace_hook h SET last_seen_at = pg_catalog.clock_timestamp() WHERE h.org_id = r.org_id AND h.id = v_hook;
      v_stored := v_stored + 1;
    END IF;
  END LOOP;
  IF v_stored > 0 THEN
    PERFORM pg_catalog.pg_notify('crove_outbox', '');
  END IF;
  RETURN v_stored;
END $$;

-- ---------------------------------------------------------------------------
-- Who may call what: the API login only (the route's put). Every login role loses the functions first.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_finance.marketplace_app_push_put(text, text, text, text, text, bytea, text),
  ludy_finance.marketplace_hook_reject(uuid, integer)
FROM PUBLIC;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_finance.marketplace_app_push_put(text, text, text, text, text, bytea, text), ludy_finance.marketplace_hook_reject(uuid, integer) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_app_push_put(text, text, text, text, text, bytea, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_hook_reject(uuid, integer) TO ludy_worker;
