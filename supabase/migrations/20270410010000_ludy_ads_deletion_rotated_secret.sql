-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, Ads side rotated secret support (#2776):
--   1. Adds sibling_codes to ludy_ads.deletion_request so multiple per-secret requests (primary + *_PREVIOUS, plus
--      any conversations-side sibling) share one status family without changing deletion_request_claim.
--   2. Adds ludy_ads.deletion_request_link, deletion_request_link_pair, and deletion_request_family for atomic
--      enqueue-time linking and status aggregation.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_ads.deletion_request
  ADD COLUMN IF NOT EXISTS sibling_codes text[] NOT NULL DEFAULT '{}'
  CHECK (pg_catalog.cardinality(sibling_codes) <= 20);

-- Links a sibling confirmation code onto an open Ads deletion request (API login only).
-- True when linked (or already linked); false when closed or at the 20-sibling cap.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_link(p_code text, p_sibling_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE ludy_ads.deletion_request r
  SET sibling_codes = pg_catalog.array_append(r.sibling_codes, p_sibling_code)
  WHERE r.code = p_code
    AND r.completed_at IS NULL
    AND p_code ~ '^[0-9a-f]{32}$'
    AND p_sibling_code ~ '^[0-9a-f]{32}$'
    AND p_sibling_code <> p_code
    AND NOT (p_sibling_code = ANY (r.sibling_codes))
    AND pg_catalog.cardinality(r.sibling_codes) < 20;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  IF v_n > 0 THEN
    RETURN true;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM ludy_ads.deletion_request r
    WHERE r.code = p_code AND p_sibling_code = ANY (r.sibling_codes)
  );
END $$;

-- Links two deletion codes on the Ads side onto whichever open request can hold the link (API login only).
-- Raises 53400 if an open request fails to link because its 20-sibling cap is full.
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_link_pair(p_a text, p_b text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF p_a IS NULL OR p_a !~ '^[0-9a-f]{32}$' OR p_b IS NULL OR p_b !~ '^[0-9a-f]{32}$' THEN
    RAISE EXCEPTION 'ADS_DELETION_INVALID' USING ERRCODE = '22P02';
  END IF;
  IF p_a = p_b THEN
    RETURN true;
  END IF;
  IF ludy_ads.deletion_request_link(p_a, p_b) THEN
    RETURN true;
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_ads.deletion_request r WHERE r.code = p_a AND r.completed_at IS NULL) THEN
    RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  IF ludy_ads.deletion_request_link(p_b, p_a) THEN
    RETURN true;
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_ads.deletion_request r WHERE r.code = p_b AND r.completed_at IS NULL) THEN
    RAISE EXCEPTION 'ADS_DELETION_BACKLOG' USING ERRCODE = '53400';
  END IF;
  RETURN true;
END $$;

-- Status family lookup for a confirmation code on the Ads side (API login only).
CREATE OR REPLACE FUNCTION ludy_ads.deletion_request_family(p_code text)
RETURNS TABLE (code text, requested_at timestamptz, completed_at timestamptz, accounts integer, sibling_codes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.code, r.requested_at, r.completed_at, r.accounts, r.sibling_codes
  FROM ludy_ads.deletion_request r
  WHERE (r.code = p_code OR p_code = ANY (r.sibling_codes)) AND p_code ~ '^[0-9a-f]{32}$';
$$;

REVOKE ALL ON FUNCTION
  ludy_ads.deletion_request_link(text, text),
  ludy_ads.deletion_request_link_pair(text, text),
  ludy_ads.deletion_request_family(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION
  ludy_ads.deletion_request_link(text, text),
  ludy_ads.deletion_request_link_pair(text, text),
  ludy_ads.deletion_request_family(text)
  TO ludy_app;
