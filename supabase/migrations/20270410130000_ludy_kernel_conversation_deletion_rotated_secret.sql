-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, conversations side rotated secret support (#2776):
--   1. Adds ludy_kernel.conversation_deletion_link_if_open and conversation_deletion_link_pair so rotated-secret
--      requests (primary + *_PREVIOUS) and cross-side links attach atomically without failing on already-completed
--      requests, while preserving 53400 when an open request reaches the 20-sibling cap.
--   2. Adds ludy_kernel.conversation_deletion_family so status lookups aggregate every linked conversations request.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- Attempts to link p_sibling_code onto p_code if p_code is open (API login only).
-- Raises 53400 if p_code is open and cannot accept the link (e.g. 20-sibling cap); returns false if p_code is closed.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_link_if_open(p_code text, p_sibling_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$' OR p_sibling_code IS NULL OR p_sibling_code !~ '^[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  IF p_code = p_sibling_code THEN
    RETURN true;
  END IF;
  IF ludy_kernel.conversation_deletion_link(p_code, p_sibling_code) THEN
    RETURN true;
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_kernel.conversation_deletion_request r WHERE r.code = p_code AND r.completed_at IS NULL) THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  RETURN false;
END $$;

-- Links two conversations deletion codes onto whichever open request can hold the link (API login only).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_link_pair(p_a text, p_b text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_a IS NULL OR p_a !~ '^[0-9a-f]{32}$' OR p_b IS NULL OR p_b !~ '^[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  IF p_a = p_b THEN
    RETURN true;
  END IF;
  IF ludy_kernel.conversation_deletion_link_if_open(p_a, p_b) THEN
    RETURN true;
  END IF;
  IF ludy_kernel.conversation_deletion_link_if_open(p_b, p_a) THEN
    RETURN true;
  END IF;
  RETURN true;
END $$;

-- Status family lookup for a confirmation code on the conversations side (API login only).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_family(p_code text)
RETURNS TABLE (code text, requested_at timestamptz, completed_at timestamptz, connections integer, sibling_codes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.code, r.requested_at, r.completed_at, r.connections, r.sibling_codes
  FROM ludy_kernel.conversation_deletion_request r
  WHERE (r.code = p_code OR p_code = ANY (r.sibling_codes)) AND p_code ~ '^[0-9a-f]{32}$';
$$;

-- Acquires the per-user-hash transaction advisory lock on the conversations side in deterministic order (API login only).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_lock(p_user_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_user_hash IS NULL OR p_user_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_kernel.conversation_deletion_request:' || p_user_hash, 0));
  RETURN true;
END $$;

-- Checks whether a verified signed_request hash already opened or joined a request for p_user_hash within 24 h 5 min (API login only).
-- Must remain VOLATILE so the SELECT takes a fresh post-advisory-lock READ COMMITTED snapshot inside the single-statement enqueue CTE.
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_replay(p_user_hash text, p_request_hash text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_code text;
BEGIN
  IF p_user_hash IS NULL OR p_user_hash !~ '^[0-9a-f]{64}$' OR p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'CONVERSATION_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  SELECT h.code INTO v_code
  FROM ludy_kernel.conversation_deletion_request_hash h
  WHERE h.request_hash = p_request_hash
    AND h.user_hash = p_user_hash
    AND h.seen_at > pg_catalog.now() - interval '24 hours 5 minutes'
  LIMIT 1;
  RETURN v_code;
END $$;

REVOKE ALL ON FUNCTION
  ludy_kernel.conversation_deletion_link_if_open(text, text),
  ludy_kernel.conversation_deletion_link_pair(text, text),
  ludy_kernel.conversation_deletion_family(text),
  ludy_kernel.conversation_deletion_lock(text),
  ludy_kernel.conversation_deletion_replay(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION
  ludy_kernel.conversation_deletion_link_if_open(text, text),
  ludy_kernel.conversation_deletion_link_pair(text, text),
  ludy_kernel.conversation_deletion_family(text),
  ludy_kernel.conversation_deletion_lock(text),
  ludy_kernel.conversation_deletion_replay(text, text)
  TO ludy_app;
