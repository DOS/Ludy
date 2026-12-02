-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, conversations side replay refusal (#5508, review follow-up of #5496):
--   1. ludy_kernel.conversation_deletion_request_hash records every signed_request hash that opened or joined a
--      conversation deletion request (bounded per request), so replaying an initial or joined signed_request within
--      its 24 h 5 min window after completion answers the original code and never re-queues erasure of re-linked grants
--      (both on shared Meta apps serving Ads + conversations and on conversations-only apps).
--   2. The two-argument ludy_kernel.conversation_deletion_enqueue(text, text) stays intact for rolling deploys and
--      base-branch invariant tests (apps/kernel/test/invariant/engage-proposal-erase.db.test.ts).
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_kernel.conversation_deletion_request_hash (
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  user_hash text NOT NULL CHECK (user_hash ~ '^[0-9a-f]{64}$'),
  code text NOT NULL REFERENCES ludy_kernel.conversation_deletion_request (code) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (request_hash, user_hash)
);
CREATE INDEX IF NOT EXISTS conversation_deletion_request_hash_code_idx ON ludy_kernel.conversation_deletion_request_hash (code);
CREATE INDEX IF NOT EXISTS conversation_deletion_request_hash_seen_at_idx ON ludy_kernel.conversation_deletion_request_hash (seen_at);

ALTER TABLE ludy_kernel.conversation_deletion_request_hash ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_kernel.conversation_deletion_request_hash FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_kernel.conversation_deletion_request_hash FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_kernel.conversation_deletion_request_hash');

-- Records a verified request and answers its confirmation code (API login only), refusing replays of any signed_request
-- that opened or joined a conversation deletion request for the same person within 24 h 5 min.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_enqueue(p_code text, p_user_hash text, p_request_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count integer;
  v_code text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$' OR p_user_hash IS NULL OR p_user_hash !~ '^[0-9a-f]{64}$' OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_kernel.conversation_deletion_request:' || p_user_hash, 0));
  SELECT h.code INTO v_code
  FROM ludy_kernel.conversation_deletion_request_hash h
  WHERE h.request_hash = p_request_hash
    AND h.user_hash = p_user_hash
    AND h.seen_at > pg_catalog.now() - interval '24 hours 5 minutes'
  LIMIT 1;
  IF FOUND THEN
    RETURN v_code;
  END IF;
  SELECT r.code INTO v_code
  FROM ludy_kernel.conversation_deletion_request r
  WHERE r.user_hash = p_user_hash AND r.completed_at IS NULL;
  IF FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_deletion_request_hash h WHERE h.code = v_code LIMIT 100) s) >= 100 THEN
      RAISE EXCEPTION 'CONVERSATION_DELETION_BACKLOG' USING ERRCODE = '53400';
    END IF;
    INSERT INTO ludy_kernel.conversation_deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, v_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_kernel.conversation_deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
    RETURN v_code;
  END IF;
  -- Only open requests count: completed ones are dropped by conversation_deletion_complete after 90 days, and must not lock the callback.
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_deletion_request r WHERE r.completed_at IS NULL LIMIT 100001) s) > 100000 THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  INSERT INTO ludy_kernel.conversation_deletion_request (code, user_hash) VALUES (p_code, p_user_hash) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO ludy_kernel.conversation_deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, p_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_kernel.conversation_deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
    RETURN p_code;
  END IF;
  SELECT r.code INTO v_code
  FROM ludy_kernel.conversation_deletion_request r
  WHERE (r.code = p_code AND r.user_hash = p_user_hash) OR (r.user_hash = p_user_hash AND r.completed_at IS NULL)
  ORDER BY (r.code = p_code) DESC
  LIMIT 1;
  IF FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_deletion_request_hash h WHERE h.code = v_code LIMIT 100) s) >= 100 THEN
      RAISE EXCEPTION 'CONVERSATION_DELETION_BACKLOG' USING ERRCODE = '53400';
    END IF;
    INSERT INTO ludy_kernel.conversation_deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, v_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_kernel.conversation_deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
  END IF;
  RETURN v_code;
END $$;

-- Records a verified request and atomically links a differing Ads-side sibling code in the same statement (API login
-- only). When linking fails (the open request closed concurrently or already holds 20 siblings), raises 53400 so the
-- caller's statement rolls back both sides' replay-hash writes and notifications cleanly.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_enqueue(p_code text, p_user_hash text, p_request_hash text, p_sibling_code text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_code text;
BEGIN
  IF p_sibling_code IS NOT NULL AND p_sibling_code !~ '^[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  v_code := ludy_kernel.conversation_deletion_enqueue(p_code, p_user_hash, p_request_hash);
  IF p_sibling_code IS NOT NULL AND v_code IS NOT NULL AND p_sibling_code <> v_code THEN
    IF NOT ludy_kernel.conversation_deletion_link(v_code, p_sibling_code) THEN
      RAISE EXCEPTION 'CONVERSATION_DELETION_BACKLOG' USING ERRCODE = '53400';
    END IF;
  END IF;
  RETURN v_code;
END $$;

-- Marks a request completed (worker login only), and prunes expired replay hashes and completed requests older than 90 days.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_complete(p_code text, p_connections integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'CONVERSATION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  UPDATE ludy_kernel.conversation_deletion_request r SET completed_at = pg_catalog.now(), connections = GREATEST(p_connections, 0) WHERE r.code = p_code AND r.completed_at IS NULL;
  DELETE FROM ludy_kernel.conversation_deletion_request_hash h WHERE h.seen_at < pg_catalog.now() - interval '7 days';
  DELETE FROM ludy_kernel.conversation_deletion_request r WHERE r.completed_at < pg_catalog.now() - interval '90 days';
END $$;

REVOKE ALL ON FUNCTION
  ludy_kernel.conversation_deletion_enqueue(text, text, text),
  ludy_kernel.conversation_deletion_enqueue(text, text, text, text),
  ludy_kernel.conversation_deletion_complete(text, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION
  ludy_kernel.conversation_deletion_enqueue(text, text, text),
  ludy_kernel.conversation_deletion_enqueue(text, text, text, text)
  TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_deletion_complete(text, integer) TO ludy_worker;
