-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy finance (issue #4312, follow-up to #4284): keep files referenced by ludy_finance.einvoice_draft (signed_file_id, pdf_file_id) and any ON DELETE SET NULL foreign key out of the
-- marketplace purge, so deleting a disconnected poll file row never silently nulls an e-invoice draft's file reference.
-- Preserves all SECURITY DEFINER, SET search_path = pg_catalog, pg_temp, ludy_worker / system-context guards, and exact role grants.
-- Note: ludy_finance.marketplace_purge_mark_original_deleted is intentionally unchanged; if an einvoice_draft acquires a reference between key (object delete) and apply, the object
-- is already gone from storage and marking original_deleted_at ensures readers return FILE_ORIGINAL_DELETED cleanly while preserving the einvoice_draft reference.
SET LOCAL lock_timeout = '2s';

-- 1. Candidates: exclude files referenced by ludy_finance.einvoice_draft (signed_file_id or pdf_file_id) alongside purchase_document, held_until, non-marketplace reads, and imported reports.
CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_candidates(p_org_id uuid, p_file_id uuid, p_days integer, p_expired_days integer)
RETURNS TABLE (org_id uuid, file_id uuid, storage_key text, marketplace_connection_id uuid, started_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT l.org_id,
         l.file_id,
         f.storage_key,
         l.marketplace_connection_id,
         COALESCE(l.disconnected_at, CASE WHEN ch.status = 'revoked' THEN ch.updated_at END, ch.updated_at)
  FROM ludy_finance.marketplace_connection_file l
  JOIN ludy_kernel.file f ON f.org_id = l.org_id AND f.id = l.file_id
  LEFT JOIN ludy_finance.marketplace_connection c ON c.org_id = l.org_id AND c.id = l.marketplace_connection_id
  LEFT JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
  WHERE (p_org_id IS NULL OR l.org_id = p_org_id)
    AND (p_file_id IS NULL OR l.file_id = p_file_id)
    AND (l.marketplace_connection_id IS NULL OR ch.status IN ('revoked', 'expired'))
    AND (
      l.disconnected_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days)
      OR (ch.status = 'revoked' AND ch.updated_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days))
      OR (ch.status = 'expired' AND ch.updated_at < pg_catalog.now() - pg_catalog.make_interval(days => p_days + p_expired_days))
    )
    AND f.held_until IS NULL
    AND f.source = 'upload' AND f.content_type = 'text/csv'
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.purchase_document pd WHERE pd.org_id = f.org_id AND pd.source_file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.einvoice_draft ed WHERE ed.org_id = f.org_id AND ed.signed_file_id = f.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.einvoice_draft ed WHERE ed.org_id = f.org_id AND ed.pdf_file_id = f.id)
    -- Only marketplace reads (or none yet, or a read that did not finish): a file with any other finished read is not a poll's report.
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.extraction x
      WHERE x.org_id = f.org_id AND x.file_id = f.id
        AND x.status = 'done'
        AND NOT (x.method = 'unsupported' AND COALESCE(x.result ->> 'kind', '') IN ('marketplace_orders', 'marketplace_income'))
    )
    -- Booked: ANY version of the file is a marketplace read a member imported (not only the newest: a later version never un-books it).
    AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.extraction x
      WHERE x.org_id = f.org_id AND x.file_id = f.id
        AND x.method = 'unsupported' AND x.status = 'done'
        AND (x.result ->> 'kind') IN ('marketplace_orders', 'marketplace_income')
        AND (x.result -> 'summary' ->> 'state') = 'imported'
    );
$$;
REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_candidates(uuid, uuid, integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- 2. Reference check: widen catalog check from ('a', 'r') to ('a', 'r', 'n') so ON DELETE SET NULL foreign keys (e.g. einvoice_draft) also protect the file from purge deletion.
CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_referenced(p_org_id uuid, p_file_id uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  r record;
  v_found boolean;
BEGIN
  FOR r IN
    -- The columns are paired through confkey: the referencing column that points at the file's org_id and the one that points at its id, whatever order the constraint lists them in.
    SELECT c.conrelid::pg_catalog.regclass::text AS rel, oa.attname::text AS org_col, fa.attname::text AS file_col
    FROM pg_catalog.pg_constraint c
    CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(c.conkey), pg_catalog.unnest(c.confkey)) AS o(ckey, fkey)
    CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(c.conkey), pg_catalog.unnest(c.confkey)) AS f(ckey, fkey)
    JOIN pg_catalog.pg_attribute po ON po.attrelid = c.confrelid AND po.attnum = o.fkey AND po.attname = 'org_id'
    JOIN pg_catalog.pg_attribute pf ON pf.attrelid = c.confrelid AND pf.attnum = f.fkey AND pf.attname = 'id'
    JOIN pg_catalog.pg_attribute oa ON oa.attrelid = c.conrelid AND oa.attnum = o.ckey
    JOIN pg_catalog.pg_attribute fa ON fa.attrelid = c.conrelid AND fa.attnum = f.ckey
    WHERE c.contype = 'f' AND c.confrelid = 'ludy_kernel.file'::pg_catalog.regclass
      AND c.confdeltype IN ('a', 'r', 'n') AND pg_catalog.array_length(c.conkey, 1) = 2
  LOOP
    EXECUTE pg_catalog.format('SELECT EXISTS (SELECT 1 FROM %s t WHERE t.%I = $1 AND t.%I = $2)', r.rel, r.org_col, r.file_col) INTO v_found USING p_org_id, p_file_id;
    IF v_found THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;
REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_referenced(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- 3. Restate due, key, and apply cleanly under ludy_* schemas and roles, preserving exact guards and grants.
CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_due(p_days integer, p_expired_days integer, p_limit integer)
RETURNS TABLE (org_id uuid, file_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')) OR ludy_kernel.ctx_actor_type() IS NOT NULL THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days < 7 OR p_days > 14 OR p_expired_days IS NULL OR p_expired_days < 30 OR p_expired_days > 90 THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_DAYS' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT s.org_id, s.file_id
  FROM ludy_finance.marketplace_purge_candidates(NULL, NULL, p_days, p_expired_days) s
  JOIN ludy_kernel.tenant t ON t.org_id = s.org_id AND t.status IN ('active', 'offboarding')
  ORDER BY s.started_at, s.file_id
  LIMIT LEAST(GREATEST(p_limit, 1), 1000);
END;
$$;
REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_due(integer, integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_purge_due(integer, integer, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_key(p_org_id uuid, p_file_id uuid, p_days integer, p_expired_days integer)
RETURNS TABLE (storage_key text, shared boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days < 7 OR p_days > 14 OR p_expired_days IS NULL OR p_expired_days < 30 OR p_expired_days > 90 THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_DAYS' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  SELECT s.storage_key,
         EXISTS (SELECT 1 FROM ludy_kernel.file o WHERE o.storage_key = s.storage_key AND (o.org_id, o.id) <> (s.org_id, s.file_id))
  FROM ludy_finance.marketplace_purge_candidates(p_org_id, p_file_id, p_days, p_expired_days) s
  WHERE NOT ludy_finance.marketplace_purge_referenced(s.org_id, s.file_id);
END;
$$;
REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_key(uuid, uuid, integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_purge_key(uuid, uuid, integer, integer) TO ludy_worker;

CREATE OR REPLACE FUNCTION ludy_finance.marketplace_purge_apply(p_org_id uuid, p_file_id uuid, p_days integer, p_expired_days integer)
RETURNS TABLE (applied boolean, versions integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_connection uuid;
  v_versions integer;
BEGIN
  IF (NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER'))
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org_id THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF p_days IS NULL OR p_days < 7 OR p_days > 14 OR p_expired_days IS NULL OR p_expired_days < 30 OR p_expired_days > 90 THEN
    RAISE EXCEPTION 'MARKETPLACE_PURGE_DAYS' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM ludy_kernel.file f WHERE f.org_id = p_org_id AND f.id = p_file_id FOR UPDATE OF f;
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0;
    RETURN;
  END IF;
  SELECT s.marketplace_connection_id INTO v_connection
  FROM ludy_finance.marketplace_purge_candidates(p_org_id, p_file_id, p_days, p_expired_days) s
  WHERE NOT ludy_finance.marketplace_purge_referenced(s.org_id, s.file_id);
  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 0;
    RETURN;
  END IF;
  -- The connection is still there (expired or revoked and not removed): the pages the cursor already passed are gone, so it reads again from the start of the platform's window.
  IF v_connection IS NOT NULL THEN
    UPDATE ludy_finance.marketplace_connection c SET poll_cursor = NULL WHERE c.org_id = p_org_id AND c.id = v_connection;
  END IF;
  SELECT pg_catalog.count(*)::integer INTO v_versions FROM ludy_kernel.extraction x WHERE x.org_id = p_org_id AND x.file_id = p_file_id;
  -- The extraction versions, the link and any column check go with the row (their foreign keys cascade).
  DELETE FROM ludy_kernel.file f WHERE f.org_id = p_org_id AND f.id = p_file_id;
  RETURN QUERY SELECT true, v_versions;
END;
$$;
REVOKE ALL ON FUNCTION ludy_finance.marketplace_purge_apply(uuid, uuid, integer, integer) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.marketplace_purge_apply(uuid, uuid, integer, integer) TO ludy_worker;
