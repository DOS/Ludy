-- SPDX-License-Identifier: AGPL-3.0-only
-- Meta data deletion callback, conversations side sibling_codes lookup index (#5905):
--   1. Adds a partial GIN index on ludy_kernel.conversation_deletion_request (sibling_codes) for rows with at least one sibling.
--   2. Rewrites ludy_kernel.conversation_deletion_family to query r.sibling_codes @> ARRAY[p_code] with the index predicate
--      so PostgreSQL can use the partial GIN index instead of scanning the table per BFS hop.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

CREATE INDEX IF NOT EXISTS conversation_deletion_sibling_codes_gin_idx
  ON ludy_kernel.conversation_deletion_request USING gin (sibling_codes)
  WHERE pg_catalog.cardinality(sibling_codes) > 0;

-- Status family lookup for a confirmation code on the conversations side (API login only).
CREATE OR REPLACE FUNCTION ludy_kernel.conversation_deletion_family(p_code text)
RETURNS TABLE (code text, requested_at timestamptz, completed_at timestamptz, connections integer, sibling_codes text[])
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT r.code, r.requested_at, r.completed_at, r.connections, r.sibling_codes
  FROM ludy_kernel.conversation_deletion_request r
  WHERE (
    r.code = p_code
    OR (pg_catalog.cardinality(r.sibling_codes) > 0 AND r.sibling_codes @> ARRAY[p_code])
  )
    AND p_code ~ '^[0-9a-f]{32}$';
$$;

REVOKE ALL ON FUNCTION ludy_kernel.conversation_deletion_family(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_kernel.conversation_deletion_family(text)
  TO ludy_app;
