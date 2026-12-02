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

REVOKE ALL ON FUNCTION
  ludy_kernel.conversation_deletion_link_if_open(text, text),
  ludy_kernel.conversation_deletion_link_pair(text, text),
  ludy_kernel.conversation_deletion_family(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION
  ludy_kernel.conversation_deletion_link_if_open(text, text),
  ludy_kernel.conversation_deletion_link_pair(text, text),
  ludy_kernel.conversation_deletion_family(text)
  TO ludy_app;
