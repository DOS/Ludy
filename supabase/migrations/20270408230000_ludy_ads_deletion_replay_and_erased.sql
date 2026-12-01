-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, Ads side hardening (#5508, review follow-up of #5496):
--   1. Joined request replay refusal: ludy_ads.deletion_request_hash records every signed_request hash that opened or joined
--      a deletion request (bounded per request), so replaying a joined request after completion is also refused within its
--      24 h 5 min window. Existing request_hash values on ludy_ads.deletion_request are backfilled idempotently.
--   2. Two-worker durability and idempotent counting: ludy_ads.deletion_request_erased records each (code, account_hash)
--      erased via ludy_ads.deletion_request_mark_erased() right after each account is erased, incrementing accounts at most
--      once per distinct account so a worker crash mid-pass never loses progress and two concurrent workers never double-count.
--   3. Old overloads ludy_ads.deletion_request_enqueue(text, text) and ludy_ads.deletion_request_defer(text) remain intact
--      for rolling-deploy safety and base-branch invariant tests (apps/kernel/test/invariant/ads-token-seal.db.test.ts).
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE TABLE IF NOT EXISTS ludy_ads.deletion_request_hash (
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  user_hash text NOT NULL CHECK (user_hash ~ '^[0-9a-f]{64}$'),
  code text NOT NULL REFERENCES ludy_ads.deletion_request (code) ON DELETE CASCADE,
  seen_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (request_hash, user_hash)
);
CREATE INDEX IF NOT EXISTS deletion_request_hash_code_idx ON ludy_ads.deletion_request_hash (code);
CREATE INDEX IF NOT EXISTS deletion_request_hash_seen_at_idx ON ludy_ads.deletion_request_hash (seen_at);

ALTER TABLE ludy_ads.deletion_request_hash ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_ads.deletion_request_hash FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_ads.deletion_request_hash FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_ads.deletion_request_hash');

INSERT INTO ludy_ads.deletion_request_hash (request_hash, user_hash, code, seen_at)
SELECT r.request_hash, r.user_hash, r.code, r.requested_at
FROM ludy_ads.deletion_request r
WHERE r.request_hash IS NOT NULL
ORDER BY r.requested_at DESC, r.code DESC
ON CONFLICT (request_hash, user_hash) DO NOTHING;

-- Per-request deduplicated erased-account markers (salted SHA-256 of code:org_id:ad_account_id; no org_id or tenant ids kept).
CREATE TABLE IF NOT EXISTS ludy_ads.deletion_request_erased (
  code text NOT NULL REFERENCES ludy_ads.deletion_request (code) ON DELETE CASCADE,
  account_hash text NOT NULL CHECK (account_hash ~ '^[0-9a-f]{64}$'),
  erased_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (code, account_hash)
);
CREATE INDEX IF NOT EXISTS deletion_request_erased_erased_at_idx ON ludy_ads.deletion_request_erased (erased_at);

ALTER TABLE ludy_ads.deletion_request_erased ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_ads.deletion_request_erased FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname LIKE 'ludy\_%' ESCAPE '\' AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_ads.deletion_request_erased FROM %I', v_role);
  END LOOP;
END $$;
SELECT ludy_kernel.agent_write_guard_install('ludy_ads.deletion_request_erased');

-- Records a verified request and answers its confirmation code (API login only). Refuses replays of any signed_request
-- that opened or joined a request for the same person within 24 h 5 min by answering that request's code.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_enqueue(p_code text, p_user_hash text, p_request_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count integer;
  v_code text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$' OR p_user_hash IS NULL OR p_user_hash !~ '^[0-9a-f]{64}$' OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ADS_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  -- Serialize concurrent enqueues for the same person so joining requests and replays record hashes without racing.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_ads.deletion_request:' || p_user_hash, 0));
  -- A replay inside the signed request's own window (24 h from Meta's stamp, plus 5 min clock skew): open or completed.
  SELECT h.code INTO v_code
  FROM ludy_ads.deletion_request_hash h
  WHERE h.request_hash = p_request_hash
    AND h.user_hash = p_user_hash
    AND h.seen_at > pg_catalog.now() - interval '24 hours 5 minutes'
  LIMIT 1;
  IF FOUND THEN
    RETURN v_code;
  END IF;
  SELECT r.code INTO v_code
  FROM ludy_ads.deletion_request r
  WHERE r.user_hash = p_user_hash AND r.completed_at IS NULL;
  IF FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_ads.deletion_request_hash h WHERE h.code = v_code LIMIT 100) s) >= 100 THEN
      RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
    END IF;
    -- Record the joined signed request's hash too, so its replay after this request completes is also refused.
    INSERT INTO ludy_ads.deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, v_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_ads.deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
    UPDATE ludy_ads.deletion_request r SET request_hash = p_request_hash WHERE r.code = v_code AND r.request_hash IS NULL;
    RETURN v_code;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_ads.deletion_request LIMIT 100001) s) > 100000 THEN
    RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  INSERT INTO ludy_ads.deletion_request (code, user_hash, request_hash) VALUES (p_code, p_user_hash, p_request_hash) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    INSERT INTO ludy_ads.deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, p_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_ads.deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
    RETURN p_code;
  END IF;
  -- Another call (e.g. legacy 2-arg enqueue) opened one for this person at the same moment, or the code was already recorded.
  SELECT r.code INTO v_code
  FROM ludy_ads.deletion_request r
  WHERE (r.code = p_code AND r.user_hash = p_user_hash) OR (r.user_hash = p_user_hash AND r.completed_at IS NULL)
  ORDER BY (r.code = p_code) DESC
  LIMIT 1;
  IF FOUND THEN
    IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_ads.deletion_request_hash h WHERE h.code = v_code LIMIT 100) s) >= 100 THEN
      RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
    END IF;
    INSERT INTO ludy_ads.deletion_request_hash (request_hash, user_hash, code, seen_at)
    VALUES (p_request_hash, p_user_hash, v_code, pg_catalog.now())
    ON CONFLICT (request_hash, user_hash) DO UPDATE
      SET code = EXCLUDED.code, seen_at = pg_catalog.now()
      WHERE ludy_ads.deletion_request_hash.seen_at <= pg_catalog.now() - interval '24 hours 5 minutes';
    UPDATE ludy_ads.deletion_request r SET request_hash = p_request_hash WHERE r.code = v_code AND r.request_hash IS NULL;
  END IF;
  RETURN v_code;
END $$;

-- Records one erased ad account durably against an open deletion request (worker login only). Idempotent per
-- (code, org_id, ad_account_id): a retry or concurrent second worker never double-counts the same account, and a
-- worker process crash mid-pass never loses the accounts already erased.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_mark_erased(p_code text, p_org_id uuid, p_ad_account_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_hash text;
  v_inserted integer;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$' OR p_org_id IS NULL OR p_ad_account_id IS NULL THEN
    RAISE EXCEPTION 'ADS_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  -- Allow recording an account erased right before a racing second worker completed the request (within the 7-day
  -- marker retention window); ON CONFLICT deduplicates any duplicate late call while older rows are refused.
  PERFORM 1 FROM ludy_ads.deletion_request r
  WHERE r.code = p_code AND (r.completed_at IS NULL OR r.completed_at > pg_catalog.now() - interval '7 days')
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  v_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_code || ':' || p_org_id::text || ':' || p_ad_account_id::text, 'UTF8')),
    'hex'
  );
  INSERT INTO ludy_ads.deletion_request_erased (code, account_hash)
  VALUES (p_code, v_hash)
  ON CONFLICT (code, account_hash) DO NOTHING;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;
  IF v_inserted > 0 THEN
    UPDATE ludy_ads.deletion_request r
    SET accounts = COALESCE(r.accounts, 0) + 1
    WHERE r.code = p_code AND (r.completed_at IS NULL OR r.completed_at > pg_catalog.now() - interval '7 days');
  END IF;
END $$;

-- Marks a request completed (worker login only), and prunes expired dedup markers, expired replay hashes, and
-- completed requests older than 90 days.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_complete(p_code text, p_accounts integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  UPDATE ludy_ads.deletion_request r
  SET completed_at = pg_catalog.now(),
      accounts = COALESCE(r.accounts, 0) + GREATEST(p_accounts, 0)
  WHERE r.code = p_code AND r.completed_at IS NULL;
  DELETE FROM ludy_ads.deletion_request_erased e WHERE e.erased_at < pg_catalog.now() - interval '7 days';
  DELETE FROM ludy_ads.deletion_request_hash h WHERE h.seen_at < pg_catalog.now() - interval '7 days';
  DELETE FROM ludy_ads.deletion_request r WHERE r.completed_at < pg_catalog.now() - interval '90 days';
END $$;

REVOKE ALL ON FUNCTION
  ludy_ads.deletion_request_enqueue(text, text, text),
  ludy_ads.deletion_request_mark_erased(text, uuid, uuid),
  ludy_ads.deletion_request_complete(text, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.deletion_request_enqueue(text, text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION
  ludy_ads.deletion_request_mark_erased(text, uuid, uuid),
  ludy_ads.deletion_request_complete(text, integer)
  TO ludy_worker;
