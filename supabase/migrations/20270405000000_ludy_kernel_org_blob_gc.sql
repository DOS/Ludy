-- SPDX-License-Identifier: AGPL-3.0-only
-- Worker-only reference lookup for content-addressed org/<org_id>/<sha256> orphan GC (#5009).
--
-- Returns the subset of candidate org/ storage keys that still have an active row in ludy_kernel.file
-- (or do not match the canonical org/<uuid>/<sha256> key shape, failing closed). Uses the existing
-- UNIQUE (org_id, sha256) index on ludy_kernel.file so nightly sweep pages incur no table scan.
--
-- Worker only: EXECUTE for ludy_worker alone, plus a SESSION_USER membership check matching
-- ludy_kernel.inbound_pending_blobs so no API or tenant role can probe object existence.
SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_kernel.org_referenced_blobs(p_keys text[])
RETURNS SETOF text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'RETENTION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_keys IS NULL THEN
    RETURN;
  END IF;
  IF pg_catalog.cardinality(p_keys) > 10000 THEN
    RAISE EXCEPTION 'TOO_MANY_BLOB_KEYS' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH parsed AS (
    SELECT k.key,
           pg_catalog.regexp_match(
             k.key,
             '^org/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/([0-9a-f]{64})$'
           ) AS m
    FROM pg_catalog.unnest(p_keys) AS k(key)
  ),
  candidates AS (
    SELECT p.key,
           p.m[1]::uuid AS org_id,
           p.m[2] AS sha256
    FROM parsed p
    WHERE p.m IS NOT NULL
  )
  SELECT DISTINCT p.key
  FROM parsed p
  WHERE p.m IS NULL
  UNION
  SELECT DISTINCT c.key
  FROM candidates c
  WHERE EXISTS (
    SELECT 1
    FROM ludy_kernel.file f
    WHERE f.org_id = c.org_id
      AND f.sha256 = c.sha256
  );
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.org_referenced_blobs(text[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_referenced_blobs(text[]) FROM %I', v_role);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION ludy_kernel.org_referenced_blobs(text[]) TO ludy_worker;
