-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 7c-4 (#6023): Full-text Contract Vault per-page PDF/DOCX indexing,
-- functional metadata GIN indexes, and sealed-context search_vault_page_ids definer.
-- Idempotent; ludy_kernel.org_purge restatement lives in companion migration 20270411100100.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.envelope_page_text table, constraints, indexes, and RLS
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.envelope_page_text (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  envelope_id uuid NOT NULL,
  document_id uuid,
  doc_index smallint NOT NULL DEFAULT 1 CHECK (doc_index BETWEEN 1 AND 5),
  page_number integer NOT NULL CHECK (page_number >= 1 AND page_number <= 200),
  global_page_number integer NOT NULL DEFAULT 1 CHECK (global_page_number >= 1 AND global_page_number <= 200),
  source_sha256 text CHECK (source_sha256 IS NULL OR source_sha256 ~ '^[0-9a-f]{64}$'),
  page_text text NOT NULL DEFAULT '' CHECK (pg_catalog.length(page_text) <= 250000),
  search tsvector GENERATED ALWAYS AS (ludy_kernel.search_vector(page_text)) STORED,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT envelope_page_text_envelope_doc_page_uq UNIQUE (org_id, envelope_id, doc_index, page_number) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT envelope_page_text_envelope_fk FOREIGN KEY (org_id, envelope_id) REFERENCES ludy_sign.envelope (org_id, id) ON DELETE CASCADE,
  CONSTRAINT envelope_page_text_document_fk FOREIGN KEY (org_id, envelope_id, document_id) REFERENCES ludy_sign.envelope_document (org_id, envelope_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS envelope_page_text_org_env_idx
  ON ludy_sign.envelope_page_text (org_id, envelope_id, doc_index, page_number);

CREATE INDEX IF NOT EXISTS envelope_page_text_doc_idx
  ON ludy_sign.envelope_page_text (org_id, envelope_id, document_id)
  WHERE document_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS envelope_page_text_search_gin_idx
  ON ludy_sign.envelope_page_text USING gin (search);

CREATE INDEX IF NOT EXISTS envelope_title_subject_search_gin_idx
  ON ludy_sign.envelope USING gin (ludy_kernel.search_vector(title || ' ' || COALESCE(subject, '')));

CREATE INDEX IF NOT EXISTS envelope_obligation_counterparty_search_gin_idx
  ON ludy_sign.envelope_obligation USING gin (ludy_kernel.search_vector(COALESCE(counterparty_name, '')));

SELECT ludy_kernel.apply_tenant_rls('ludy_sign.envelope_page_text');

DROP POLICY IF EXISTS envelope_page_text_select ON ludy_sign.envelope_page_text;
CREATE POLICY envelope_page_text_select ON ludy_sign.envelope_page_text
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_page_text.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member', 'viewer')
    )
  );

DROP POLICY IF EXISTS writer_insert ON ludy_sign.envelope_page_text;
CREATE POLICY writer_insert ON ludy_sign.envelope_page_text
  AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_page_text.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS writer_update ON ludy_sign.envelope_page_text;
CREATE POLICY writer_update ON ludy_sign.envelope_page_text
  AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_page_text.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_page_text.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS writer_delete ON ludy_sign.envelope_page_text;
CREATE POLICY writer_delete ON ludy_sign.envelope_page_text
  AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      WHERE m.org_id = envelope_page_text.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS hr_contract_envelope_access ON ludy_sign.envelope_page_text;
CREATE POLICY hr_contract_envelope_access ON ludy_sign.envelope_page_text
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_page_text.org_id
        AND e.id = envelope_page_text.envelope_id
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM ludy_sign.envelope e
      WHERE e.org_id = envelope_page_text.org_id
        AND e.id = envelope_page_text.envelope_id
    )
  );

-- ---------------------------------------------------------------------------
-- 2. Sealed-context Contract Vault FTS page search definer
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.search_vault_page_ids(
  p_query text,
  p_status text DEFAULT NULL,
  p_limit integer DEFAULT 80
)
RETURNS TABLE (page_id uuid, envelope_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_role text;
  v_q tsquery;
  v_limit integer;
BEGIN
  IF v_org IS NULL OR v_user IS NULL OR v_actor IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org
    AND m.user_id = v_user
    AND m.role IN ('owner', 'admin', 'member', 'viewer');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501';
  END IF;

  IF p_status IS NOT NULL AND p_status NOT IN ('draft', 'sent', 'in_progress', 'completed', 'declined', 'voided', 'expired') THEN
    RAISE EXCEPTION 'SIGN_INVALID_STATUS' USING ERRCODE = '22023';
  END IF;

  v_limit := LEAST(GREATEST(COALESCE(p_limit, 80), 1), 200);

  IF p_query IS NULL THEN
    RETURN;
  END IF;

  v_q := ludy_kernel.search_query(pg_catalog.left(p_query, 200));
  IF v_q IS NULL OR NOT EXISTS (
    SELECT 1
    FROM pg_catalog.unnest(pg_catalog.string_to_array(ludy_kernel.search_fold(pg_catalog.left(p_query, 200)), ' ')) AS w
    WHERE pg_catalog.char_length(w) >= 2
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH page_hits AS MATERIALIZED (
    SELECT pt.id AS page_id, pt.envelope_id, pt.doc_index, pt.page_number
    FROM ludy_sign.envelope_page_text pt
    WHERE pt.org_id = v_org
      AND pt.search @@ v_q
  ),
  accessible_envelopes AS MATERIALIZED (
    SELECT
      e.id AS envelope_id,
      e.completed_at,
      e.updated_at
    FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.id IN (SELECT DISTINCT h.envelope_id FROM page_hits h)
      AND (
        (p_status IS NOT NULL AND e.status = p_status)
        OR (p_status IS NULL AND e.status <> 'voided')
      )
      AND (
        e.source_kind <> 'hr_contract'
        OR v_role IN ('owner', 'admin')
        OR e.created_by = v_user
      )
      AND (
        e.source_kind <> 'meeting_minutes'
        OR (
          (e.source_id IS NOT NULL OR (e.status = 'completed' AND e.created_by = v_user))
          AND ludy_sign.can_access_meeting_minutes_envelope_row(
            e.org_id,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  )
  SELECT h.page_id, h.envelope_id
  FROM page_hits h
  JOIN accessible_envelopes a ON a.envelope_id = h.envelope_id
  ORDER BY a.completed_at DESC NULLS LAST, a.updated_at DESC, a.envelope_id ASC, h.doc_index ASC, h.page_number ASC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.search_vault_page_ids(text, text, integer) FROM PUBLIC;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.search_vault_page_ids(text, text, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_sign.search_vault_page_ids(text, text, integer) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Worker-only backfill discovery helper (ludy_worker only)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.vault_page_text_backfill_due(
  p_limit integer DEFAULT 25,
  p_after_org uuid DEFAULT NULL,
  p_after_envelope uuid DEFAULT NULL,
  p_after_doc_index integer DEFAULT NULL
)
RETURNS TABLE (
  org_id uuid,
  envelope_id uuid,
  document_id uuid,
  doc_index smallint,
  storage_key text,
  generation text,
  source_sha256 text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
  v_pid integer := pg_catalog.pg_backend_pid();
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  -- Worker backfill runs outside any org/user/agent context; refuse any sealed context or legacy GUC (#6023).
  IF ludy_kernel.ctx_verified() IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.ctx', true), '') IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.org_id', true), '') IS NOT NULL
     OR nullif(pg_catalog.current_setting('ludy.user_id', true), '') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_locks l
       WHERE l.locktype = 'advisory'
         AND l.classid = 1280656473::oid
         AND l.objid = v_pid::oid
         AND l.objsubid = 2
         AND l.pid = v_pid
         AND l.granted
     ) THEN
    RAISE EXCEPTION 'NOT_ORGLESS' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    cand.org_id,
    cand.envelope_id,
    cand.document_id,
    cand.doc_index,
    cand.storage_key,
    cand.generation,
    cand.source_sha256
  FROM (
    SELECT
      ed.org_id,
      ed.envelope_id,
      ed.id AS document_id,
      ed.doc_index,
      ed.storage_key,
      ed.generation,
      ed.source_sha256
    FROM ludy_sign.envelope_document ed
    JOIN ludy_sign.envelope e
      ON e.org_id = ed.org_id
     AND e.id = ed.envelope_id
    WHERE e.status <> 'voided'
      AND ed.inspect_status = 'passed'
      AND ed.page_count IS NOT NULL
      AND ludy_kernel.org_app_on(e.org_id, 'sign')
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_page_text pt
        WHERE pt.org_id = ed.org_id
          AND pt.envelope_id = ed.envelope_id
          AND pt.doc_index = ed.doc_index
          AND pt.source_sha256 = ed.source_sha256
      )
    UNION ALL
    SELECT
      e.org_id,
      e.id AS envelope_id,
      NULL::uuid AS document_id,
      1::smallint AS doc_index,
      e.source_storage_key AS storage_key,
      e.source_generation AS generation,
      e.source_sha256
    FROM ludy_sign.envelope e
    WHERE e.status <> 'voided'
      AND e.inspect_status = 'passed'
      AND e.page_count IS NOT NULL
      AND ludy_kernel.org_app_on(e.org_id, 'sign')
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_document ed
        WHERE ed.org_id = e.org_id
          AND ed.envelope_id = e.id
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.envelope_page_text pt
        WHERE pt.org_id = e.org_id
          AND pt.envelope_id = e.id
          AND pt.doc_index = 1
          AND pt.source_sha256 = e.source_sha256
      )
  ) cand
  WHERE (
    p_after_org IS NULL
    OR p_after_envelope IS NULL
    OR (cand.org_id, cand.envelope_id, cand.doc_index::integer) > (p_after_org, p_after_envelope, COALESCE(p_after_doc_index, 0))
  )
  ORDER BY cand.org_id ASC, cand.envelope_id ASC, cand.doc_index ASC
  LIMIT v_limit;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.vault_page_text_backfill_due(integer, uuid, uuid, integer) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_sign.vault_page_text_backfill_due(integer, uuid, uuid, integer) FROM %I', v_role);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_sign.vault_page_text_backfill_due(integer, uuid, uuid, integer) TO ludy_worker;
