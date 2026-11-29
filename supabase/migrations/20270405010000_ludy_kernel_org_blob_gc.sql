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
    AND p.key IS NOT NULL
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

-- Resumable storage GC cursor for prefixes with large permanent live sets (such as org/), preventing starvation
-- past maxPages * pageSize (#5009). Global machinery table without org_id: RLS on, no policies, all role grants revoked.
CREATE TABLE IF NOT EXISTS ludy_kernel.storage_gc_cursor (
  prefix text PRIMARY KEY CHECK (prefix IN ('org/')),
  after_key text CHECK (
    after_key IS NULL OR (
      after_key LIKE 'org/%'
      AND pg_catalog.char_length(after_key) <= 200
      AND after_key !~ E'[\\x00-\\x1f\\x7f]'
    )
  ),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
ALTER TABLE ludy_kernel.storage_gc_cursor ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE ludy_kernel.storage_gc_cursor FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE ludy_kernel.storage_gc_cursor FROM %I', v_role);
  END LOOP;
END
$$;
SELECT ludy_kernel.agent_write_guard_install('ludy_kernel.storage_gc_cursor');

CREATE OR REPLACE FUNCTION ludy_kernel.storage_gc_cursor_get(p_prefix text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_after text;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'RETENTION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_prefix IS DISTINCT FROM 'org/' THEN
    RAISE EXCEPTION 'INVALID_CURSOR_PREFIX' USING ERRCODE = '22023';
  END IF;
  SELECT c.after_key INTO v_after
  FROM ludy_kernel.storage_gc_cursor c
  WHERE c.prefix = p_prefix;
  RETURN v_after;
END $$;

CREATE OR REPLACE FUNCTION ludy_kernel.storage_gc_cursor_set(p_prefix text, p_after_key text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'RETENTION_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_prefix IS DISTINCT FROM 'org/' THEN
    RAISE EXCEPTION 'INVALID_CURSOR_PREFIX' USING ERRCODE = '22023';
  END IF;
  IF p_after_key IS NOT NULL AND (
    p_after_key NOT LIKE 'org/%'
    OR pg_catalog.char_length(p_after_key) > 200
    OR p_after_key ~ E'[\\x00-\\x1f\\x7f]'
  ) THEN
    RAISE EXCEPTION 'INVALID_CURSOR_KEY' USING ERRCODE = '22023';
  END IF;
  INSERT INTO ludy_kernel.storage_gc_cursor (prefix, after_key, updated_at)
  VALUES (p_prefix, p_after_key, pg_catalog.now())
  ON CONFLICT (prefix) DO UPDATE
    SET after_key = EXCLUDED.after_key,
        updated_at = EXCLUDED.updated_at;
END $$;

REVOKE ALL ON FUNCTION ludy_kernel.storage_gc_cursor_get(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_kernel.storage_gc_cursor_set(text, text) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.storage_gc_cursor_get(text) FROM %I', v_role);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.storage_gc_cursor_set(text, text) FROM %I', v_role);
  END LOOP;
END
$$;
GRANT EXECUTE ON FUNCTION ludy_kernel.storage_gc_cursor_get(text) TO ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_kernel.storage_gc_cursor_set(text, text) TO ludy_worker;
