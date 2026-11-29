-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, Ads side (#2312, review of #2299; Refs #5493):
--   1. A verified signed_request that Meta (or anyone holding a copy) sends again within its 24 h window after its request
--      completed no longer opens a new request and erases again: the request keeps a SHA-256 of the signed_request text
--      (request_hash: an HMAC keyed with the app secret, never the Meta user id or the body) and a repeat of the same person's request within 24 h 5 min answers the first request's code.
--   2. A request that spans several orgs and fails half way keeps the accounts it already erased: deletion_request_defer takes
--      the count of accounts erased by the failed pass, and deletion_request_complete adds to the stored count instead of
--      overwriting it, so a retry pass that sees only the remaining account no longer understates the total.
-- The two-argument enqueue and the one-argument defer stay as they are (a rolling deploy's older API and worker still call them).
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.deletion_request ADD COLUMN IF NOT EXISTS request_hash text CHECK (request_hash IS NULL OR request_hash ~ '^[0-9a-f]{64}$');
CREATE INDEX IF NOT EXISTS deletion_request_request_hash_idx ON ludy_ads.deletion_request (request_hash) WHERE request_hash IS NOT NULL;

-- Records a verified request and answers its confirmation code (API login only), like the two-argument form, and refuses a repeat of
-- the same signed_request of the same person (p_request_hash: keyed HMAC of its payload) within 24 h 5 min of the first by answering the first one's code.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_enqueue(p_code text, p_user_hash text, p_request_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count integer;
  v_code text;
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$' OR p_user_hash IS NULL OR p_user_hash !~ '^[0-9a-f]{64}$' OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'ADS_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  -- A replay inside the signed request's own window (24 h from Meta's stamp, so at most 24 h from the first time it was seen): the
  -- request it opened, open or completed, and nothing new.
  SELECT r.code INTO v_code FROM ludy_ads.deletion_request r
  WHERE r.request_hash = p_request_hash AND r.user_hash = p_user_hash AND r.requested_at > pg_catalog.now() - interval '24 hours 5 minutes'
  ORDER BY r.requested_at DESC LIMIT 1;
  IF FOUND THEN
    RETURN v_code;
  END IF;
  SELECT r.code INTO v_code FROM ludy_ads.deletion_request r WHERE r.user_hash = p_user_hash AND r.completed_at IS NULL;
  IF FOUND THEN
    -- This signed request joins the open one: remember it too, so its replay after that one completes is refused (a row holds one hash, the first kept).
    UPDATE ludy_ads.deletion_request r SET request_hash = p_request_hash WHERE r.code = v_code AND r.request_hash IS NULL;
    RETURN v_code;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_ads.deletion_request LIMIT 100001) s) > 100000 THEN
    RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  INSERT INTO ludy_ads.deletion_request (code, user_hash, request_hash) VALUES (p_code, p_user_hash, p_request_hash) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count > 0 THEN
    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
    RETURN p_code;
  END IF;
  -- Another call opened one for this person at the same moment, or the code was already recorded.
  SELECT r.code INTO v_code FROM ludy_ads.deletion_request r WHERE r.code = p_code OR (r.user_hash = p_user_hash AND r.completed_at IS NULL) ORDER BY (r.code = p_code) DESC LIMIT 1;
  RETURN v_code;
END $$;

-- Marks a request completed (worker login only). The accounts of this pass are added to those a failed earlier pass already counted.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_complete(p_code text, p_accounts integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  UPDATE ludy_ads.deletion_request r SET completed_at = pg_catalog.now(), accounts = COALESCE(r.accounts, 0) + GREATEST(p_accounts, 0) WHERE r.code = p_code AND r.completed_at IS NULL;
  DELETE FROM ludy_ads.deletion_request r WHERE r.completed_at < pg_catalog.now() - interval '90 days';
END $$;

-- A request whose pass failed after it erased p_erased accounts waits five minutes and keeps that count (worker login only).
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_defer(p_code text, p_erased integer)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ADS_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  UPDATE ludy_ads.deletion_request r
  SET next_attempt_at = pg_catalog.now() + interval '5 minutes', accounts = CASE WHEN GREATEST(p_erased, 0) > 0 THEN COALESCE(r.accounts, 0) + p_erased ELSE r.accounts END
  WHERE r.code = p_code AND r.completed_at IS NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_ads.deletion_request_enqueue(text, text, text), ludy_ads.deletion_request_complete(text, integer), ludy_ads.deletion_request_defer(text, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_ads.deletion_request_enqueue(text, text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_ads.deletion_request_complete(text, integer), ludy_ads.deletion_request_defer(text, integer) TO ludy_worker;
