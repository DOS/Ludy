-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Slice 7a-2 (#5437): Multi-document template bundles (1-5 PDF or .docx files)
-- instantiating atomically into multi-document envelopes, with per-document template_field
-- doc_index targeting, single-doc direct-link/Public Hub enforcement, file read/export
-- authorization, and worker recovery for pending child template documents.
-- Idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_sign.template_document table, constraints, and indexes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS ludy_sign.template_document (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  template_id uuid NOT NULL,
  doc_index smallint NOT NULL CHECK (doc_index BETWEEN 1 AND 5),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 300),
  file_id uuid NOT NULL,
  storage_key text NOT NULL CHECK (pg_catalog.length(storage_key) BETWEEN 1 AND 512),
  generation text NOT NULL CHECK (pg_catalog.length(generation) BETWEEN 1 AND 1028),
  source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
  source_docx_file_id uuid,
  source_docx_storage_key text,
  source_docx_generation text,
  source_docx_sha256 text,
  merge_variables_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  inspect_status text NOT NULL DEFAULT 'pending' CHECK (inspect_status IN ('pending', 'passed', 'failed')),
  inspect_error text CHECK (inspect_error IS NULL OR pg_catalog.length(inspect_error) <= 500),
  page_count integer CHECK (page_count IS NULL OR (page_count >= 1 AND page_count <= 200)),
  page_dimensions_json jsonb,
  detected_tags_json jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT template_document_org_template_id_uq UNIQUE (org_id, template_id, id),
  CONSTRAINT template_document_template_index_uq UNIQUE (org_id, template_id, doc_index) DEFERRABLE INITIALLY IMMEDIATE,
  CONSTRAINT template_document_template_fk FOREIGN KEY (org_id, template_id) REFERENCES ludy_sign.template (org_id, id) ON DELETE CASCADE,
  CONSTRAINT template_document_file_fk FOREIGN KEY (org_id, file_id) REFERENCES ludy_kernel.file (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT template_document_source_docx_file_fk FOREIGN KEY (org_id, source_docx_file_id) REFERENCES ludy_kernel.file (org_id, id) ON DELETE RESTRICT,
  CONSTRAINT template_document_source_docx_sha256_check CHECK (source_docx_sha256 IS NULL OR source_docx_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT template_document_source_docx_tuple CHECK (
    (
      source_docx_file_id IS NULL
      AND source_docx_storage_key IS NULL
      AND source_docx_generation IS NULL
      AND source_docx_sha256 IS NULL
    )
    OR (
      source_docx_file_id IS NOT NULL
      AND source_docx_storage_key IS NOT NULL
      AND source_docx_generation IS NOT NULL
      AND source_docx_sha256 IS NOT NULL
    )
  ),
  CONSTRAINT template_document_merge_variables_json_check CHECK (
    pg_catalog.jsonb_typeof(merge_variables_json) = 'array'
    AND pg_catalog.jsonb_array_length(merge_variables_json) <= 40
  )
);

CREATE INDEX IF NOT EXISTS template_document_template_idx
  ON ludy_sign.template_document (org_id, template_id, doc_index, id);

CREATE INDEX IF NOT EXISTS template_document_file_idx
  ON ludy_sign.template_document (org_id, file_id);

CREATE INDEX IF NOT EXISTS template_document_source_docx_file_idx
  ON ludy_sign.template_document (org_id, source_docx_file_id)
  WHERE source_docx_file_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS template_document_inspect_pending_idx
  ON ludy_sign.template_document (org_id, updated_at, id)
  WHERE inspect_status = 'pending';

-- ---------------------------------------------------------------------------
-- 2. Backfill existing ludy_sign.template rows into doc_index = 1
-- ---------------------------------------------------------------------------

INSERT INTO ludy_sign.template_document (
  org_id,
  template_id,
  doc_index,
  title,
  file_id,
  storage_key,
  generation,
  source_sha256,
  source_docx_file_id,
  source_docx_storage_key,
  source_docx_generation,
  source_docx_sha256,
  merge_variables_json,
  inspect_status,
  inspect_error,
  page_count,
  page_dimensions_json,
  detected_tags_json,
  created_at,
  updated_at
)
SELECT
  t.org_id,
  t.id,
  1,
  t.title,
  t.source_file_id,
  t.source_storage_key,
  t.source_generation,
  t.source_sha256,
  t.source_docx_file_id,
  t.source_docx_storage_key,
  t.source_docx_generation,
  t.source_docx_sha256,
  t.merge_variables_json,
  t.inspect_status,
  t.inspect_error,
  t.page_count,
  t.page_dimensions_json,
  t.detected_tags_json,
  t.created_at,
  t.updated_at
FROM ludy_sign.template t
WHERE NOT EXISTS (
  SELECT 1
  FROM ludy_sign.template_document td
  WHERE td.org_id = t.org_id
    AND td.template_id = t.id
    AND td.doc_index = 1
);

-- ---------------------------------------------------------------------------
-- 3. Add doc_index to ludy_sign.template_field
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.template_field
  ADD COLUMN IF NOT EXISTS doc_index smallint NOT NULL DEFAULT 1;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'ludy_sign.template_field'::regclass
      AND conname = 'template_field_doc_index_check'
  ) THEN
    ALTER TABLE ludy_sign.template_field
      ADD CONSTRAINT template_field_doc_index_check CHECK (doc_index BETWEEN 1 AND 5);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS template_field_template_doc_idx
  ON ludy_sign.template_field (org_id, template_id, doc_index, page_number, id);

-- ---------------------------------------------------------------------------
-- 4. Confidentiality helpers updated for template_document
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.can_attach_confidential_source_file(
  p_org_id uuid,
  p_file_id uuid,
  p_source_kind text,
  p_source_id uuid,
  p_envelope_created_at timestamptz,
  p_allow_template boolean DEFAULT false
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_file_id IS NULL THEN
    RETURN false;
  END IF;
  IF p_source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.template t
    WHERE t.org_id = v_org AND t.source_file_id = p_file_id
  ) OR EXISTS (
    SELECT 1 FROM ludy_sign.template_document td
    WHERE td.org_id = v_org AND td.file_id = p_file_id
  ) THEN
    IF NOT COALESCE(p_allow_template, false) THEN
      RETURN false;
    END IF;
    RETURN p_envelope_created_at IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM ludy_sign.template t2
        WHERE t2.org_id = v_org
          AND t2.source_file_id = p_file_id
          AND t2.status <> 'archived'
          AND t2.created_at <= p_envelope_created_at
      )
      OR EXISTS (
        SELECT 1 FROM ludy_sign.template_document td2
        JOIN ludy_sign.template t2
          ON t2.org_id = td2.org_id
         AND t2.id = td2.template_id
        WHERE td2.org_id = v_org
          AND td2.file_id = p_file_id
          AND t2.status <> 'archived'
          AND t2.created_at <= p_envelope_created_at
      )
    );
  END IF;

  RETURN NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND (e.source_kind <> p_source_kind OR e.source_id IS DISTINCT FROM p_source_id)
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.can_attach_template_source(
  p_org_id uuid,
  p_template_id uuid,
  p_file_id uuid,
  p_storage_key text
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_file_id IS NULL OR p_storage_key IS NULL THEN
    RETURN false;
  END IF;

  RETURN NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND (
        (
          (e.source_file_id = p_file_id OR e.source_storage_key = p_storage_key)
          AND NOT EXISTS (
            SELECT 1 FROM ludy_sign.template t
            WHERE t.org_id = v_org
              AND t.id IS DISTINCT FROM p_template_id
              AND t.source_file_id = e.source_file_id
              AND t.source_storage_key = e.source_storage_key
              AND t.created_at <= e.created_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_sign.template_document td
            JOIN ludy_sign.template t
              ON t.org_id = td.org_id
             AND t.id = td.template_id
            WHERE td.org_id = v_org
              AND td.template_id IS DISTINCT FROM p_template_id
              AND td.file_id = e.source_file_id
              AND td.storage_key = e.source_storage_key
              AND t.created_at <= e.created_at
          )
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.file_id = p_file_id OR ed.storage_key = p_storage_key)
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template t
              WHERE t.org_id = v_org
                AND t.id IS DISTINCT FROM p_template_id
                AND t.source_file_id = ed.file_id
                AND t.source_storage_key = ed.storage_key
                AND t.created_at <= e.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template_document td
              JOIN ludy_sign.template t
                ON t.org_id = td.org_id
               AND t.id = td.template_id
              WHERE td.org_id = v_org
                AND td.template_id IS DISTINCT FROM p_template_id
                AND td.file_id = ed.file_id
                AND td.storage_key = ed.storage_key
                AND t.created_at <= e.created_at
            )
        )
      )
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.can_attach_envelope_document_file(
  p_org_id uuid,
  p_envelope_id uuid,
  p_file_id uuid,
  p_storage_key text
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_source_kind text;
  v_source_id uuid;
  v_source_file_id uuid;
  v_source_storage_key text;
  v_created_at timestamptz;
BEGIN
  IF v_org IS NULL
     OR p_org_id IS DISTINCT FROM v_org
     OR p_envelope_id IS NULL
     OR p_file_id IS NULL
     OR p_storage_key IS NULL THEN
    RETURN false;
  END IF;

  SELECT e.source_kind, e.source_id, e.source_file_id, e.source_storage_key, e.created_at
  INTO v_source_kind, v_source_id, v_source_file_id, v_source_storage_key, v_created_at
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = p_envelope_id;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_source_kind IN ('hr_contract', 'meeting_minutes') THEN
    IF p_file_id = v_source_file_id AND p_storage_key = v_source_storage_key THEN
      RETURN true;
    END IF;

    IF NOT ludy_sign.can_attach_confidential_source_file(
      v_org,
      p_file_id,
      v_source_kind,
      v_source_id,
      v_created_at,
      true
    ) THEN
      RETURN false;
    END IF;

    RETURN NOT EXISTS (
      SELECT 1 FROM ludy_sign.envelope e
      WHERE e.org_id = v_org
        AND e.source_kind IN ('hr_contract', 'meeting_minutes')
        AND (e.source_kind <> v_source_kind OR e.source_id IS DISTINCT FROM v_source_id)
        AND (
          (
            (e.source_file_id = p_file_id OR e.source_storage_key = p_storage_key)
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template t
              WHERE t.org_id = v_org
                AND t.status <> 'archived'
                AND t.source_file_id = e.source_file_id
                AND t.source_storage_key = e.source_storage_key
                AND t.created_at <= e.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template_document td
              JOIN ludy_sign.template t
                ON t.org_id = td.org_id
               AND t.id = td.template_id
              WHERE td.org_id = v_org
                AND t.status <> 'archived'
                AND td.file_id = e.source_file_id
                AND td.storage_key = e.source_storage_key
                AND t.created_at <= e.created_at
            )
          )
          OR EXISTS (
            SELECT 1 FROM ludy_sign.envelope_document ed
            WHERE ed.org_id = e.org_id
              AND ed.envelope_id = e.id
              AND (ed.file_id = p_file_id OR ed.storage_key = p_storage_key)
              AND NOT EXISTS (
                SELECT 1 FROM ludy_sign.template t
                WHERE t.org_id = v_org
                  AND t.status <> 'archived'
                  AND t.source_file_id = ed.file_id
                  AND t.source_storage_key = ed.storage_key
                  AND t.created_at <= e.created_at
              )
              AND NOT EXISTS (
                SELECT 1 FROM ludy_sign.template_document td
                JOIN ludy_sign.template t
                  ON t.org_id = td.org_id
                 AND t.id = td.template_id
                WHERE td.org_id = v_org
                  AND t.status <> 'archived'
                  AND td.file_id = ed.file_id
                  AND td.storage_key = ed.storage_key
                  AND t.created_at <= e.created_at
              )
          )
        )
    );
  END IF;

  RETURN NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND (
        (
          (e.source_file_id = p_file_id OR e.source_storage_key = p_storage_key)
          AND NOT EXISTS (
            SELECT 1 FROM ludy_sign.template t
            WHERE t.org_id = v_org
              AND t.status <> 'archived'
              AND t.source_file_id = e.source_file_id
              AND t.source_storage_key = e.source_storage_key
              AND t.created_at <= e.created_at
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_sign.template_document td
            JOIN ludy_sign.template t
              ON t.org_id = td.org_id
             AND t.id = td.template_id
            WHERE td.org_id = v_org
              AND t.status <> 'archived'
              AND td.file_id = e.source_file_id
              AND td.storage_key = e.source_storage_key
              AND t.created_at <= e.created_at
          )
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.file_id = p_file_id OR ed.storage_key = p_storage_key)
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template t
              WHERE t.org_id = v_org
                AND t.status <> 'archived'
                AND t.source_file_id = ed.file_id
                AND t.source_storage_key = ed.storage_key
                AND t.created_at <= e.created_at
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_sign.template_document td
              JOIN ludy_sign.template t
                ON t.org_id = td.org_id
               AND t.id = td.template_id
              WHERE td.org_id = v_org
                AND t.status <> 'archived'
                AND td.file_id = ed.file_id
                AND td.storage_key = ed.storage_key
                AND t.created_at <= e.created_at
            )
        )
      )
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. RLS and restrictive policies on ludy_sign.template_document
-- ---------------------------------------------------------------------------

SELECT ludy_kernel.apply_tenant_rls('ludy_sign.template_document');

DROP POLICY IF EXISTS writer_insert ON ludy_sign.template_document;
CREATE POLICY writer_insert ON ludy_sign.template_document AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = template_document.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS writer_update ON ludy_sign.template_document;
CREATE POLICY writer_update ON ludy_sign.template_document AS RESTRICTIVE FOR UPDATE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = template_document.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  )
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = template_document.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS writer_delete ON ludy_sign.template_document;
CREATE POLICY writer_delete ON ludy_sign.template_document AS RESTRICTIVE FOR DELETE TO ludy_tenant
  USING (
    (SELECT ludy_kernel.ctx_actor_type()) IN ('system', 'agent')
    OR EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = template_document.org_id
        AND m.user_id = (SELECT ludy_kernel.ctx_user_id())
        AND m.role IN ('owner', 'admin', 'member')
    )
  );

DROP POLICY IF EXISTS template_document_confidential_source_insert ON ludy_sign.template_document;
CREATE POLICY template_document_confidential_source_insert ON ludy_sign.template_document AS RESTRICTIVE FOR INSERT TO ludy_tenant
  WITH CHECK (
    (SELECT ludy_kernel.ctx_actor_type()) = 'system'
    OR (
      ludy_sign.can_attach_template_source(org_id, template_id, file_id, storage_key)
      AND (
        source_docx_file_id IS NULL
        OR ludy_sign.can_attach_template_source(org_id, template_id, source_docx_file_id, source_docx_storage_key)
      )
    )
  );

-- ---------------------------------------------------------------------------
-- 6. Sync, guard, and inspect-inheritance triggers/helpers
-- ---------------------------------------------------------------------------

-- Sync parent ludy_sign.template columns (doc_index = 1 source columns + bundle aggregates)
-- whenever ludy_sign.template_document rows change.
CREATE OR REPLACE FUNCTION ludy_sign.template_document_sync()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_tpl_id uuid := COALESCE(NEW.template_id, OLD.template_id);
  v_tpl_status text;
  v_doc_count integer := 0;
  v_doc1 record;
  v_failed_error text;
  v_has_pending boolean := false;
  v_has_unpaged boolean := false;
  v_sum_pages integer := 0;
  v_dims jsonb := '[]'::jsonb;
  v_union_merge_vars jsonb := '[]'::jsonb;
  v_next_status text;
  v_next_error text;
  v_next_pages integer;
  v_next_dims jsonb;
BEGIN
  IF v_org IS NULL OR v_tpl_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NULL;
  END IF;

  SELECT t.status
  INTO v_tpl_status
  FROM ludy_sign.template t
  WHERE t.org_id = v_org
    AND t.id = v_tpl_id
  FOR UPDATE;

  IF NOT FOUND OR v_tpl_status IS NOT DISTINCT FROM 'archived' THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org
    AND td.template_id = v_tpl_id;

  IF v_doc_count = 0 THEN
    RETURN NULL;
  END IF;

  SELECT
    td.file_id,
    td.storage_key,
    td.generation,
    td.source_sha256,
    td.source_docx_file_id,
    td.source_docx_storage_key,
    td.source_docx_generation,
    td.source_docx_sha256,
    td.detected_tags_json
  INTO v_doc1
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org
    AND td.template_id = v_tpl_id
  ORDER BY td.doc_index ASC, td.id ASC
  LIMIT 1;

  SELECT td.inspect_error
  INTO v_failed_error
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org
    AND td.template_id = v_tpl_id
    AND td.inspect_status = 'failed'
  ORDER BY td.doc_index ASC, td.id ASC
  LIMIT 1;

  SELECT
    EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org AND td.template_id = v_tpl_id AND td.inspect_status = 'pending'
    ),
    EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org AND td.template_id = v_tpl_id AND td.page_count IS NULL
    ),
    COALESCE((
      SELECT pg_catalog.sum(td.page_count)::integer
      FROM ludy_sign.template_document td
      WHERE td.org_id = v_org AND td.template_id = v_tpl_id
    ), 0)
  INTO v_has_pending, v_has_unpaged, v_sum_pages;

  SELECT COALESCE(
    (
      SELECT pg_catalog.jsonb_agg(dedup.var_key ORDER BY dedup.first_doc_idx ASC, dedup.first_ord ASC)
      FROM (
        SELECT
          elem #>> '{}' AS var_key,
          pg_catalog.min(td.doc_index) AS first_doc_idx,
          pg_catalog.min(ord) AS first_ord
        FROM ludy_sign.template_document td
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(td.merge_variables_json) WITH ORDINALITY AS t(elem, ord)
        WHERE td.org_id = v_org
          AND td.template_id = v_tpl_id
        GROUP BY elem #>> '{}'
      ) dedup
    ),
    '[]'::jsonb
  )
  INTO v_union_merge_vars;

  IF v_failed_error IS NOT NULL THEN
    v_next_status := 'failed';
    v_next_error := v_failed_error;
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF EXISTS (
    SELECT 1 FROM ludy_sign.template_document td
    WHERE td.org_id = v_org AND td.template_id = v_tpl_id AND td.inspect_status = 'failed'
  ) THEN
    v_next_status := 'failed';
    v_next_error := 'Tài liệu PDF không vượt qua kiểm tra';
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF v_has_pending OR v_has_unpaged THEN
    v_next_status := 'pending';
    v_next_error := NULL;
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSIF v_sum_pages < 1 OR v_sum_pages > 200 THEN
    v_next_status := 'failed';
    v_next_error := 'Tổng số trang của bộ tài liệu vượt quá giới hạn 200 trang';
    v_next_pages := NULL;
    v_next_dims := NULL;
  ELSE
    SELECT COALESCE(pg_catalog.jsonb_agg(elem ORDER BY td.doc_index ASC, ord ASC), '[]'::jsonb)
    INTO v_dims
    FROM ludy_sign.template_document td
    CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(COALESCE(td.page_dimensions_json, '[]'::jsonb)) WITH ORDINALITY AS t(elem, ord)
    WHERE td.org_id = v_org
      AND td.template_id = v_tpl_id;

    v_next_status := 'passed';
    v_next_error := NULL;
    v_next_pages := v_sum_pages;
    v_next_dims := v_dims;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_sync', v_tpl_id::text, true);
  BEGIN
    UPDATE ludy_sign.template t
    SET source_file_id = v_doc1.file_id,
        source_storage_key = v_doc1.storage_key,
        source_generation = v_doc1.generation,
        source_sha256 = v_doc1.source_sha256,
        source_docx_file_id = v_doc1.source_docx_file_id,
        source_docx_storage_key = v_doc1.source_docx_storage_key,
        source_docx_generation = v_doc1.source_docx_generation,
        source_docx_sha256 = v_doc1.source_docx_sha256,
        merge_variables_json = v_union_merge_vars,
        inspect_status = v_next_status,
        inspect_error = v_next_error,
        page_count = v_next_pages,
        page_dimensions_json = v_next_dims,
        detected_tags_json = v_doc1.detected_tags_json,
        updated_at = pg_catalog.now()
    WHERE t.org_id = v_org
      AND t.id = v_tpl_id
      AND t.status <> 'archived';
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_sync', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_sync', '', true);

  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.template_document_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_tpl_id uuid := COALESCE(OLD.template_id, NEW.template_id);
  v_tpl record;
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' AND NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
      NEW.updated_at := pg_catalog.now();
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  SELECT
    t.status,
    t.source_file_id,
    t.source_storage_key,
    t.source_generation,
    t.source_sha256,
    t.source_docx_file_id,
    t.source_docx_storage_key,
    t.source_docx_generation,
    t.source_docx_sha256,
    t.merge_variables_json,
    t.inspect_status,
    t.inspect_error,
    t.page_count,
    t.page_dimensions_json,
    t.detected_tags_json
  INTO v_tpl
  FROM ludy_sign.template t
  WHERE t.org_id = v_org
    AND t.id = v_tpl_id
  FOR UPDATE;

  IF NOT FOUND OR v_tpl.status NOT IN ('draft', 'active') THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'template documents cannot change on archived template';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.source_docx_file_id IS NOT NULL THEN
      IF NOT ludy_sign.can_attach_template_source(NEW.org_id, NEW.template_id, NEW.source_docx_file_id, NEW.source_docx_storage_key) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'confidential source files cannot be attached to templates';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = NEW.org_id
          AND f.id = NEW.source_docx_file_id
          AND f.source = 'sign_template_docx'
          AND f.storage_key = NEW.source_docx_storage_key
          AND f.generation IS NOT DISTINCT FROM NEW.source_docx_generation
          AND f.sha256 = NEW.source_docx_sha256
      ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'source docx must match an uploaded sign_template_docx file row';
      END IF;
    END IF;

    -- Doc 1 materialization matching parent template's immutable source columns (including rls-matrix fixture).
    IF (
      NEW.doc_index = 1
      AND NEW.file_id = v_tpl.source_file_id
      AND NEW.storage_key = v_tpl.source_storage_key
      AND NEW.generation = v_tpl.source_generation
      AND NEW.source_sha256 = v_tpl.source_sha256
      AND NEW.source_docx_file_id IS NOT DISTINCT FROM v_tpl.source_docx_file_id
      AND NEW.source_docx_storage_key IS NOT DISTINCT FROM v_tpl.source_docx_storage_key
      AND NEW.source_docx_generation IS NOT DISTINCT FROM v_tpl.source_docx_generation
      AND NEW.source_docx_sha256 IS NOT DISTINCT FROM v_tpl.source_docx_sha256
      AND (
        (
          NEW.inspect_status = 'pending'
          AND NEW.inspect_error IS NULL
          AND NEW.page_count IS NULL
          AND NEW.page_dimensions_json IS NULL
          AND NEW.detected_tags_json IS NULL
        )
        OR (
          NEW.inspect_status IS NOT DISTINCT FROM v_tpl.inspect_status
          AND NEW.inspect_error IS NOT DISTINCT FROM v_tpl.inspect_error
          AND NEW.page_count IS NOT DISTINCT FROM v_tpl.page_count
          AND NEW.page_dimensions_json IS NOT DISTINCT FROM v_tpl.page_dimensions_json
          AND NEW.detected_tags_json IS NOT DISTINCT FROM v_tpl.detected_tags_json
        )
      )
    ) THEN
      RETURN NEW;
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.file f
      WHERE f.org_id = NEW.org_id
        AND f.id = NEW.file_id
        AND f.source = 'sign_document'
        AND f.content_type = 'application/pdf'
        AND f.storage_key = NEW.storage_key
        AND f.generation IS NOT DISTINCT FROM NEW.generation
        AND f.sha256 = NEW.source_sha256
    ) THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'template document must match an uploaded PDF sign_document file row';
    END IF;

    IF NEW.inspect_status = 'failed' OR NEW.inspect_error IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template document inspection errors are system-managed';
    END IF;

    IF NEW.inspect_status = 'passed'
       OR NEW.page_count IS NOT NULL
       OR NEW.page_dimensions_json IS NOT NULL
       OR NEW.detected_tags_json IS NOT NULL THEN
      IF NEW.inspect_status <> 'passed'
         OR NEW.page_count IS NULL
         OR NOT (
           EXISTS (
             SELECT 1 FROM ludy_sign.envelope e
             WHERE e.org_id = NEW.org_id
               AND e.inspect_status = 'passed'
               AND e.page_count IS NOT NULL
               AND e.page_count IS NOT DISTINCT FROM NEW.page_count
               AND e.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND e.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND e.source_file_id = NEW.file_id
               AND e.source_storage_key = NEW.storage_key
               AND e.source_generation = NEW.generation
               AND e.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_document ed
             WHERE ed.org_id = NEW.org_id
               AND ed.inspect_status = 'passed'
               AND ed.page_count IS NOT NULL
               AND ed.page_count IS NOT DISTINCT FROM NEW.page_count
               AND ed.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND ed.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND ed.file_id = NEW.file_id
               AND ed.storage_key = NEW.storage_key
               AND ed.generation = NEW.generation
               AND ed.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.template t2
             WHERE t2.org_id = NEW.org_id
               AND t2.inspect_status = 'passed'
               AND t2.page_count IS NOT NULL
               AND t2.page_count IS NOT DISTINCT FROM NEW.page_count
               AND t2.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND t2.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND t2.source_file_id = NEW.file_id
               AND t2.source_storage_key = NEW.storage_key
               AND t2.source_generation = NEW.generation
               AND t2.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.template_document td2
             WHERE td2.org_id = NEW.org_id
               AND td2.inspect_status = 'passed'
               AND td2.page_count IS NOT NULL
               AND td2.page_count IS NOT DISTINCT FROM NEW.page_count
               AND td2.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND td2.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND td2.file_id = NEW.file_id
               AND td2.storage_key = NEW.storage_key
               AND td2.generation = NEW.generation
               AND td2.source_sha256 = NEW.source_sha256
           )
         ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template document inspection metadata must match an inspected same-org source document';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.template_id, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.template_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'template document identity columns are immutable';
  END IF;

  IF (NEW.file_id, NEW.storage_key, NEW.generation, NEW.source_sha256,
      NEW.source_docx_file_id, NEW.source_docx_storage_key, NEW.source_docx_generation, NEW.source_docx_sha256,
      NEW.merge_variables_json)
     IS DISTINCT FROM (OLD.file_id, OLD.storage_key, OLD.generation, OLD.source_sha256,
      OLD.source_docx_file_id, OLD.source_docx_storage_key, OLD.source_docx_generation, OLD.source_docx_sha256,
      OLD.merge_variables_json) THEN
    IF OLD.doc_index <> 1 OR NEW.doc_index <> 1 THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'template document source file columns are immutable';
    END IF;
    IF NEW.inspect_status = 'failed' OR NEW.inspect_error IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template document inspection errors are system-managed';
    END IF;
    IF (NEW.source_docx_file_id, NEW.source_docx_storage_key, NEW.source_docx_generation, NEW.source_docx_sha256)
       IS DISTINCT FROM (OLD.source_docx_file_id, OLD.source_docx_storage_key, OLD.source_docx_generation, OLD.source_docx_sha256)
       AND NEW.source_docx_file_id IS NOT NULL THEN
      IF NOT ludy_sign.can_attach_template_source(NEW.org_id, NEW.template_id, NEW.source_docx_file_id, NEW.source_docx_storage_key) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'confidential source files cannot be attached to templates';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = NEW.org_id
          AND f.id = NEW.source_docx_file_id
          AND f.source = 'sign_template_docx'
          AND f.storage_key = NEW.source_docx_storage_key
          AND f.generation IS NOT DISTINCT FROM NEW.source_docx_generation
          AND f.sha256 = NEW.source_docx_sha256
      ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'source docx must match an uploaded sign_template_docx file row';
      END IF;
    END IF;
    IF (NEW.file_id, NEW.storage_key, NEW.generation, NEW.source_sha256)
       IS DISTINCT FROM (OLD.file_id, OLD.storage_key, OLD.generation, OLD.source_sha256) THEN
      IF NOT ludy_sign.can_attach_template_source(NEW.org_id, NEW.template_id, NEW.file_id, NEW.storage_key) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'confidential source files cannot be attached to templates';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = NEW.org_id
          AND f.id = NEW.file_id
          AND f.source = 'sign_document'
          AND f.content_type = 'application/pdf'
          AND f.storage_key = NEW.storage_key
          AND f.generation IS NOT DISTINCT FROM NEW.generation
          AND f.sha256 = NEW.source_sha256
      ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'template document must match an uploaded PDF sign_document file row';
      END IF;
    END IF;
    IF (NEW.file_id, NEW.storage_key, NEW.generation, NEW.source_sha256)
       IS DISTINCT FROM (OLD.file_id, OLD.storage_key, OLD.generation, OLD.source_sha256)
       OR (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json)
          IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json) THEN
      IF NOT (
        (NEW.inspect_status = 'pending' AND NEW.inspect_error IS NULL AND NEW.page_count IS NULL AND NEW.page_dimensions_json IS NULL AND NEW.detected_tags_json IS NULL)
        OR (
          NEW.inspect_status = 'passed'
          AND NEW.page_count IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM ludy_sign.envelope e
              WHERE e.org_id = NEW.org_id
                AND e.inspect_status = 'passed'
                AND e.page_count IS NOT NULL
                AND e.page_count IS NOT DISTINCT FROM NEW.page_count
                AND e.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
                AND e.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
                AND e.source_file_id = NEW.file_id
                AND e.source_storage_key = NEW.storage_key
                AND e.source_generation = NEW.generation
                AND e.source_sha256 = NEW.source_sha256
            )
            OR EXISTS (
              SELECT 1 FROM ludy_sign.envelope_document ed
              WHERE ed.org_id = NEW.org_id
                AND ed.inspect_status = 'passed'
                AND ed.page_count IS NOT NULL
                AND ed.page_count IS NOT DISTINCT FROM NEW.page_count
                AND ed.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
                AND ed.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
                AND ed.file_id = NEW.file_id
                AND ed.storage_key = NEW.storage_key
                AND ed.generation = NEW.generation
                AND ed.source_sha256 = NEW.source_sha256
            )
            OR EXISTS (
              SELECT 1 FROM ludy_sign.template t2
              WHERE t2.org_id = NEW.org_id
                AND t2.inspect_status = 'passed'
                AND t2.page_count IS NOT NULL
                AND t2.page_count IS NOT DISTINCT FROM NEW.page_count
                AND t2.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
                AND t2.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
                AND t2.source_file_id = NEW.file_id
                AND t2.source_storage_key = NEW.storage_key
                AND t2.source_generation = NEW.generation
                AND t2.source_sha256 = NEW.source_sha256
            )
            OR EXISTS (
              SELECT 1 FROM ludy_sign.template_document td2
              WHERE td2.org_id = NEW.org_id
                AND td2.inspect_status = 'passed'
                AND td2.page_count IS NOT NULL
                AND td2.page_count IS NOT DISTINCT FROM NEW.page_count
                AND td2.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
                AND td2.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
                AND td2.file_id = NEW.file_id
                AND td2.storage_key = NEW.storage_key
                AND td2.generation = NEW.generation
                AND td2.source_sha256 = NEW.source_sha256
            )
          )
        )
      ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template document inspection metadata must match an inspected same-org source document';
      END IF;
    END IF;
  ELSIF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json)
        IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template document inspection metadata is system-managed';
  END IF;

  IF NEW.updated_at IS NOT DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := pg_catalog.now();
  END IF;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS template_document_guard ON ludy_sign.template_document;
CREATE TRIGGER template_document_guard
  BEFORE INSERT OR UPDATE OR DELETE ON ludy_sign.template_document
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_document_guard();

DROP TRIGGER IF EXISTS template_document_sync ON ludy_sign.template_document;
CREATE TRIGGER template_document_sync
  AFTER INSERT OR UPDATE OR DELETE ON ludy_sign.template_document
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_document_sync();

-- Automatically revoke any active direct link if template becomes multi-doc (> 1 document).
CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_sync_on_document()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_tpl_id uuid := COALESCE(NEW.template_id, OLD.template_id);
  v_doc_count integer := 0;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF v_org IS NULL OR v_tpl_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org
    AND td.template_id = v_tpl_id;

  IF v_doc_count > 1 THEN
    UPDATE ludy_sign.template_direct_link
    SET enabled = false,
        listed_on_public_hub = false,
        revoked_at = v_now,
        updated_at = v_now
    WHERE org_id = v_org
      AND template_id = v_tpl_id
      AND revoked_at IS NULL;

    UPDATE ludy_sign.signing_otp o
    SET invalidated_at = v_now
    WHERE o.org_id = v_org
      AND o.direct_link_id IN (
        SELECT l.id FROM ludy_sign.template_direct_link l
        WHERE l.org_id = v_org AND l.template_id = v_tpl_id
      )
      AND o.invalidated_at IS NULL;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS template_direct_link_sync_on_document ON ludy_sign.template_document;
CREATE TRIGGER template_direct_link_sync_on_document
  AFTER INSERT OR DELETE ON ludy_sign.template_document
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_direct_link_sync_on_document();

-- Restate template_guard() to allow template_document_sync() updates via transaction-local GUC
-- and allow inspected-reuse matching envelope_document / template_document.
CREATE OR REPLACE FUNCTION ludy_sign.template_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_old jsonb;
  v_new jsonb;
  v_keep text[] := ARRAY['version', 'updated_at'];
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
  v_doc_sync_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.template_document_sync()'::pg_catalog.regprocedure);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NEW.inspect_status = 'passed' AND NEW.page_count IS NULL THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'passed template inspection requires page_count';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'active' THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_ACTIVE' USING ERRCODE = '42501', DETAIL = 'active template must be archived instead of deleted';
    END IF;
    IF OLD.status = 'archived' THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'archived template cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.inspect_status = 'failed' OR NEW.inspect_error IS NOT NULL THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template inspection errors are system-managed';
    END IF;
    IF NEW.inspect_status = 'passed'
       OR NEW.page_count IS NOT NULL
       OR NEW.page_dimensions_json IS NOT NULL
       OR NEW.detected_tags_json IS NOT NULL THEN
      IF NEW.inspect_status <> 'passed'
         OR NEW.page_count IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.file f
           WHERE f.org_id = NEW.org_id
             AND f.id = NEW.source_file_id
             AND f.storage_key = NEW.source_storage_key
             AND f.generation IS NOT DISTINCT FROM NEW.source_generation
             AND f.sha256 = NEW.source_sha256
             AND f.content_type = 'application/pdf'
         )
         OR NOT (
           EXISTS (
             SELECT 1 FROM ludy_sign.envelope e
             WHERE e.org_id = NEW.org_id
               AND e.inspect_status = 'passed'
               AND e.page_count IS NOT NULL
               AND e.page_count IS NOT DISTINCT FROM NEW.page_count
               AND e.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND e.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND e.source_file_id = NEW.source_file_id
               AND e.source_storage_key = NEW.source_storage_key
               AND e.source_generation = NEW.source_generation
               AND e.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_document ed
             WHERE ed.org_id = NEW.org_id
               AND ed.inspect_status = 'passed'
               AND ed.page_count IS NOT NULL
               AND ed.page_count IS NOT DISTINCT FROM NEW.page_count
               AND ed.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND ed.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND ed.file_id = NEW.source_file_id
               AND ed.storage_key = NEW.source_storage_key
               AND ed.generation = NEW.source_generation
               AND ed.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.template t
             WHERE t.org_id = NEW.org_id
               AND t.inspect_status = 'passed'
               AND t.page_count IS NOT NULL
               AND t.page_count IS NOT DISTINCT FROM NEW.page_count
               AND t.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND t.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND t.source_file_id = NEW.source_file_id
               AND t.source_storage_key = NEW.source_storage_key
               AND t.source_generation = NEW.source_generation
               AND t.source_sha256 = NEW.source_sha256
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.template_document td
             WHERE td.org_id = NEW.org_id
               AND td.inspect_status = 'passed'
               AND td.page_count IS NOT NULL
               AND td.page_count IS NOT DISTINCT FROM NEW.page_count
               AND td.page_dimensions_json IS NOT DISTINCT FROM NEW.page_dimensions_json
               AND td.detected_tags_json IS NOT DISTINCT FROM NEW.detected_tags_json
               AND td.file_id = NEW.source_file_id
               AND td.storage_key = NEW.source_storage_key
               AND td.generation = NEW.source_generation
               AND td.source_sha256 = NEW.source_sha256
           )
         ) THEN
        RAISE EXCEPTION 'SIGN_TEMPLATE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template inspection metadata must match an inspected same-org source document';
      END IF;
    END IF;
    IF NEW.share_summary_with_signers IS TRUE OR NEW.shared_summary_json IS NOT NULL THEN
      IF v_actor <> 'user'
         OR ludy_kernel.ctx_agent_id() IS NOT NULL
         OR ludy_kernel.ctx_user_id() IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM ludy_kernel.tenant_member m
           WHERE m.org_id = NEW.org_id
             AND m.user_id = ludy_kernel.ctx_user_id()
             AND m.role IN ('owner', 'admin', 'member')
             AND (m.role IN ('owner', 'admin') OR m.user_id = NEW.created_by)
         ) THEN
        RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'counterparty summary requires human review by the template creator, owner, or admin';
      END IF;
    END IF;
    IF NEW.status = 'active' AND (NEW.inspect_status <> 'passed' OR NEW.page_count IS NULL) THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'source PDF must pass inspection before template becomes active';
    END IF;
    IF NEW.status = 'archived' AND NEW.archived_at IS NULL THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVE_INVALID' USING ERRCODE = '42501', DETAIL = 'archived template requires archived_at timestamp';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE by tenant user
  v_old := pg_catalog.to_jsonb(OLD) - v_keep;
  v_new := pg_catalog.to_jsonb(NEW) - v_keep;
  IF v_old IS NOT DISTINCT FROM v_new THEN
    RETURN NEW;
  END IF;
  IF OLD.status IN ('draft', 'active')
     AND NEW.status = OLD.status
     AND v_doc_sync_owner IS NOT NULL
     AND v_cur_role = v_doc_sync_owner
     AND pg_catalog.current_setting('ludy.sign_tpl_doc_sync', true) = NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY[
           'source_file_id', 'source_storage_key', 'source_generation', 'source_sha256',
           'source_docx_file_id', 'source_docx_storage_key', 'source_docx_generation', 'source_docx_sha256',
           'merge_variables_json',
           'inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json',
           'updated_at'
         ])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
           'source_file_id', 'source_storage_key', 'source_generation', 'source_sha256',
           'source_docx_file_id', 'source_docx_storage_key', 'source_docx_generation', 'source_docx_sha256',
           'merge_variables_json',
           'inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json',
           'updated_at'
         ]) THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.source_file_id, NEW.source_storage_key, NEW.source_generation, NEW.source_sha256, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.source_file_id, OLD.source_storage_key, OLD.source_generation, OLD.source_sha256, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'template identity and source document columns are immutable';
  END IF;
  IF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json)
     IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'template inspection metadata is system-managed';
  END IF;
  IF OLD.status = 'archived' THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'archived template cannot be modified';
  END IF;
  IF (NEW.share_summary_with_signers, NEW.shared_summary_json)
     IS DISTINCT FROM (OLD.share_summary_with_signers, OLD.shared_summary_json) THEN
    IF v_actor <> 'user'
       OR ludy_kernel.ctx_agent_id() IS NOT NULL
       OR ludy_kernel.ctx_user_id() IS NULL
       OR NOT EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = NEW.org_id
           AND m.user_id = ludy_kernel.ctx_user_id()
           AND m.role IN ('owner', 'admin', 'member')
           AND (m.role IN ('owner', 'admin') OR m.user_id = OLD.created_by)
       ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the template creator, owner, or admin can update the counterparty summary';
    END IF;
  END IF;
  IF OLD.status IS DISTINCT FROM 'active' AND NEW.status = 'active' AND (OLD.inspect_status <> 'passed' OR OLD.page_count IS NULL) THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_INSPECTED' USING ERRCODE = '42501', DETAIL = 'source PDF must pass inspection before template becomes active';
  END IF;
  IF NEW.status NOT IN ('draft', 'archived') AND NEW.inspect_status = 'passed' AND NEW.page_count IS NULL THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'passed template inspection requires page_count';
  END IF;
  IF NEW.status = 'archived' AND NEW.archived_at IS NULL THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVE_INVALID' USING ERRCODE = '42501', DETAIL = 'archived template requires archived_at timestamp';
  END IF;
  RETURN NEW;
END $$;

-- Update template_field_guard() to allow doc_index = 1 or an existing template_document doc_index.
CREATE OR REPLACE FUNCTION ludy_sign.template_field_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_tpl_id uuid := COALESCE(OLD.template_id, NEW.template_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_tpl_status text;
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  SELECT t.status INTO v_tpl_status FROM ludy_sign.template t WHERE t.org_id = v_org AND t.id = v_tpl_id FOR SHARE;
  IF v_tpl_status IS NULL OR v_tpl_status NOT IN ('draft', 'active') THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'template fields can only be modified while template is draft or active';
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.doc_index > 1 THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = NEW.org_id
        AND td.template_id = NEW.template_id
        AND td.doc_index = NEW.doc_index
    ) THEN
      RAISE EXCEPTION 'SIGN_DOCUMENT_NOT_FOUND' USING ERRCODE = '42501', DETAIL = 'template field doc_index does not exist on template';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.org_id, NEW.id, NEW.template_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.template_id, OLD.created_at) THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_FIELD_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

-- Inherit inspected PDF metadata onto one envelope_document from a passed template_document.
CREATE OR REPLACE FUNCTION ludy_sign.template_inherit_inspect_document(
  p_template_document_id uuid,
  p_envelope_document_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
  v_td record;
  v_ed record;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_template_document_id IS NULL OR p_envelope_document_id IS NULL THEN
    RAISE EXCEPTION 'SIGN_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN_ACTOR' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT
    td.id, td.inspect_status, td.page_count, td.page_dimensions_json, td.detected_tags_json,
    td.file_id, td.storage_key, td.generation, td.source_sha256, t.status AS template_status
  INTO v_td
  FROM ludy_sign.template_document td
  JOIN ludy_sign.template t
    ON t.org_id = td.org_id
   AND t.id = td.template_id
  WHERE td.org_id = v_org
    AND td.id = p_template_document_id
  FOR SHARE;

  IF NOT FOUND OR v_td.template_status NOT IN ('draft', 'active') OR v_td.inspect_status <> 'passed' OR v_td.page_count IS NULL THEN
    RETURN false;
  END IF;

  SELECT
    ed.id, ed.inspect_status, ed.file_id, ed.storage_key, ed.generation, ed.source_sha256,
    e.status AS envelope_status, e.source_kind, e.source_id, e.created_by, e.retained_org_visible, e.retained_reader_ids
  INTO v_ed
  FROM ludy_sign.envelope_document ed
  JOIN ludy_sign.envelope e
    ON e.org_id = ed.org_id
   AND e.id = ed.envelope_id
  WHERE ed.org_id = v_org
    AND ed.id = p_envelope_document_id
  FOR UPDATE OF ed;

  IF NOT FOUND OR v_ed.envelope_status <> 'draft' OR v_ed.inspect_status <> 'pending' THEN
    RETURN false;
  END IF;
  IF v_actor = 'user'
     AND v_ed.source_kind = 'hr_contract'
     AND v_user IS DISTINCT FROM v_ed.created_by
     AND v_role NOT IN ('owner', 'admin') THEN
    RETURN false;
  END IF;
  IF v_actor = 'user'
     AND v_ed.source_kind = 'meeting_minutes'
     AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
       v_org, v_ed.source_id, v_ed.created_by, v_ed.envelope_status, v_ed.retained_org_visible, v_ed.retained_reader_ids
     ) THEN
    RETURN false;
  END IF;
  IF v_ed.file_id IS DISTINCT FROM v_td.file_id
     OR v_ed.storage_key IS DISTINCT FROM v_td.storage_key
     OR v_ed.generation IS DISTINCT FROM v_td.generation
     OR v_ed.source_sha256 IS DISTINCT FROM v_td.source_sha256 THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_SOURCE_MISMATCH' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_inherit', p_envelope_document_id::text, true);
  BEGIN
    UPDATE ludy_sign.envelope_document
    SET inspect_status = 'passed',
        inspect_error = NULL,
        page_count = v_td.page_count,
        page_dimensions_json = v_td.page_dimensions_json,
        detected_tags_json = v_td.detected_tags_json,
        updated_at = pg_catalog.now()
    WHERE org_id = v_org AND id = p_envelope_document_id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_inherit', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_tpl_doc_inherit', '', true);

  RETURN true;
END $$;

-- Update envelope_document_guard() to permit template_inherit_inspect_document() GUC promotions.
CREATE OR REPLACE FUNCTION ludy_sign.envelope_document_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_env_status text;
  v_env_sealed_file_id uuid;
  v_env_source_file_id uuid;
  v_env_source_storage_key text;
  v_env_source_generation text;
  v_env_source_sha256 text;
  v_env_inspect_status text;
  v_env_inspect_error text;
  v_env_page_count integer;
  v_env_page_dimensions_json jsonb;
  v_env_detected_tags_json jsonb;
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_doc_inherit_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.template_inherit_inspect_document(uuid,uuid)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;

  SELECT
    e.status,
    e.sealed_file_id,
    e.source_file_id,
    e.source_storage_key,
    e.source_generation,
    e.source_sha256,
    e.inspect_status,
    e.inspect_error,
    e.page_count,
    e.page_dimensions_json,
    e.detected_tags_json
  INTO
    v_env_status,
    v_env_sealed_file_id,
    v_env_source_file_id,
    v_env_source_storage_key,
    v_env_source_generation,
    v_env_source_sha256,
    v_env_inspect_status,
    v_env_inspect_error,
    v_env_page_count,
    v_env_page_dimensions_json,
    v_env_detected_tags_json
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = v_env_id
  FOR UPDATE;

  IF TG_OP = 'DELETE' THEN
    IF v_env_status = 'draft' THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'documents cannot change after envelope leaves draft';
  END IF;

  IF v_env_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'documents cannot change after envelope leaves draft';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF (
      NEW.doc_index = 1
      AND NEW.file_id = v_env_source_file_id
      AND NEW.storage_key = v_env_source_storage_key
      AND NEW.generation = v_env_source_generation
      AND NEW.source_sha256 = v_env_source_sha256
      AND (
        (
          NEW.inspect_status = 'pending'
          AND NEW.inspect_error IS NULL
          AND NEW.page_count IS NULL
          AND NEW.page_dimensions_json IS NULL
          AND NEW.detected_tags_json IS NULL
        )
        OR (
          NEW.inspect_status IS NOT DISTINCT FROM v_env_inspect_status
          AND NEW.inspect_error IS NOT DISTINCT FROM v_env_inspect_error
          AND NEW.page_count IS NOT DISTINCT FROM v_env_page_count
          AND NEW.page_dimensions_json IS NOT DISTINCT FROM v_env_page_dimensions_json
          AND NEW.detected_tags_json IS NOT DISTINCT FROM v_env_detected_tags_json
        )
      )
    ) THEN
      RETURN NEW;
    END IF;

    IF NOT (
      NEW.inspect_status = 'pending'
      AND NEW.inspect_error IS NULL
      AND NEW.page_count IS NULL
      AND NEW.page_dimensions_json IS NULL
      AND NEW.detected_tags_json IS NULL
    ) THEN
      RAISE EXCEPTION 'ENVELOPE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'new packet documents start pending inspection unless lazily materialized from the draft envelope';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM ludy_kernel.file f
      WHERE f.org_id = NEW.org_id
        AND f.id = NEW.file_id
        AND f.source = 'sign_document'
        AND f.content_type = 'application/pdf'
        AND f.storage_key = NEW.storage_key
        AND f.generation = NEW.generation
        AND f.sha256 = NEW.source_sha256
    ) THEN
      RAISE EXCEPTION 'ENVELOPE_DOCUMENT_INVALID_FILE' USING ERRCODE = '42501', DETAIL = 'envelope document must match an uploaded PDF sign_document file row';
    END IF;

    RETURN NEW;
  END IF;

  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.file_id, NEW.storage_key, NEW.generation, NEW.source_sha256, NEW.created_at)
     IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.file_id, OLD.storage_key, OLD.generation, OLD.source_sha256, OLD.created_at) THEN
    RAISE EXCEPTION 'ENVELOPE_DOCUMENT_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'document identity and source file columns are immutable';
  END IF;

  IF OLD.inspect_status = 'pending'
     AND NEW.inspect_status = 'passed'
     AND NEW.page_count IS NOT NULL
     AND v_doc_inherit_owner IS NOT NULL
     AND v_cur_role = v_doc_inherit_owner
     AND pg_catalog.current_setting('ludy.sign_tpl_doc_inherit', true) IS NOT DISTINCT FROM NEW.id::text
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['inspect_status', 'inspect_error', 'page_count', 'page_dimensions_json', 'detected_tags_json', 'updated_at']) THEN
    RETURN NEW;
  END IF;

  IF (NEW.inspect_status, NEW.inspect_error, NEW.page_count, NEW.page_dimensions_json, NEW.detected_tags_json)
     IS DISTINCT FROM (OLD.inspect_status, OLD.inspect_error, OLD.page_count, OLD.page_dimensions_json, OLD.detected_tags_json) THEN
    RAISE EXCEPTION 'ENVELOPE_DOCUMENT_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'document inspection metadata is system-managed';
  END IF;

  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- 7. File read & export authorization for child template_document rows
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.can_read_sign_file(p_file_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_role text;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_file_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor = 'system' THEN
    RETURN true;
  END IF;
  IF v_actor <> 'user' OR v_user IS NULL THEN
    RETURN false;
  END IF;

  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org AND m.user_id = v_user;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    WHERE f.org_id = v_org
      AND f.id = p_file_id
      AND f.source = 'sign_attachment'
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.field fld
    WHERE fld.org_id = v_org
      AND fld.attachment_file_id = p_file_id
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_org
      AND ed.signer_proof_file_id = p_file_id
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND (
        e.source_file_id = p_file_id
        OR e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    IF NOT EXISTS (
      SELECT 1 FROM ludy_sign.template t
      WHERE t.org_id = v_org
        AND (t.source_file_id = p_file_id OR t.source_docx_file_id = p_file_id)
    ) AND NOT EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org
        AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
    ) THEN
      RETURN false;
    END IF;
  END IF;

  IF v_role IN ('owner', 'admin', 'member')
     AND EXISTS (
       SELECT 1 FROM ludy_sign.deposit_profile dp
       WHERE dp.org_id = v_org
         AND dp.vietqr_file_id = p_file_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.envelope e
       WHERE e.org_id = v_org
         AND e.source_kind IN ('hr_contract', 'meeting_minutes')
         AND (
           e.source_file_id = p_file_id
           OR e.sealed_file_id = p_file_id
           OR e.certificate_file_id = p_file_id
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_document ed
             WHERE ed.org_id = e.org_id
               AND ed.envelope_id = e.id
               AND ed.file_id = p_file_id
           )
         )
     ) THEN
    RETURN true;
  END IF;

  IF (
    EXISTS (
      SELECT 1 FROM ludy_sign.template t
      WHERE t.org_id = v_org
        AND (t.source_file_id = p_file_id OR t.source_docx_file_id = p_file_id)
    )
    OR EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org
        AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template t2
        WHERE t2.org_id = v_org
          AND t2.source_file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template_document td2
        JOIN ludy_sign.template t2
          ON t2.org_id = td2.org_id
         AND t2.id = td2.template_id
        WHERE td2.org_id = v_org
          AND td2.file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND (
        (e.source_kind = 'hr_contract' AND v_role NOT IN ('owner', 'admin') AND e.created_by <> v_user)
        OR (
          e.source_kind = 'meeting_minutes'
          AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
            v_org,
            e.source_id,
            e.created_by,
            e.status,
            e.retained_org_visible,
            e.retained_reader_ids
          )
        )
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
  ) THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    WHERE f.org_id = v_org
      AND f.id = p_file_id
      AND (
        (f.source IN ('sign_document', 'sign_template_docx') AND f.created_by = v_user)
        OR (f.source = 'sign_deposit_qr' AND f.created_by = v_user AND v_role IN ('owner', 'admin'))
      )
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.is_exportable_sign_file(
  p_org_id uuid,
  p_file_id uuid,
  p_source text
) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
BEGIN
  IF v_org IS NULL OR p_org_id IS DISTINCT FROM v_org OR p_file_id IS NULL OR v_actor IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor <> 'system' THEN
    IF v_actor <> 'user' OR v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role = 'owner'
    ) THEN
      RETURN false;
    END IF;
  END IF;

  IF p_source IS DISTINCT FROM 'sign_document'
     AND p_source IS DISTINCT FROM 'sign_sealed'
     AND p_source IS DISTINCT FROM 'sign_certificate'
     AND p_source IS DISTINCT FROM 'sign_attachment'
     AND p_source IS DISTINCT FROM 'sign_deposit_qr'
     AND p_source IS DISTINCT FROM 'sign_template_docx'
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.envelope e
       WHERE e.org_id = v_org
         AND (
           e.source_file_id = p_file_id
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_document ed
             WHERE ed.org_id = e.org_id
               AND ed.envelope_id = e.id
               AND ed.file_id = p_file_id
           )
           OR e.sealed_file_id = p_file_id
           OR e.certificate_file_id = p_file_id
           OR EXISTS (
             SELECT 1 FROM ludy_sign.ca_signing_request r
             WHERE r.org_id = e.org_id
               AND r.envelope_id = e.id
               AND r.pades_file_id = p_file_id
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.field fld
             WHERE fld.org_id = e.org_id
               AND fld.envelope_id = e.id
               AND fld.attachment_file_id = p_file_id
           )
           OR EXISTS (
             SELECT 1 FROM ludy_sign.envelope_deposit ed
             WHERE ed.org_id = e.org_id
               AND ed.envelope_id = e.id
               AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
           )
         )
     ) THEN
    RETURN true;
  END IF;

  IF p_source = 'sign_attachment'
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.field fld
       WHERE fld.org_id = v_org
         AND fld.attachment_file_id = p_file_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM ludy_sign.envelope_deposit ed
       WHERE ed.org_id = v_org
         AND ed.signer_proof_file_id = p_file_id
     ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
      AND NOT ludy_sign.is_exportable_envelope_id(v_org, e.id)
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.ca_signing_request r
          WHERE r.org_id = e.org_id
            AND r.envelope_id = e.id
            AND r.pades_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.field fld
          WHERE fld.org_id = e.org_id
            AND fld.envelope_id = e.id
            AND fld.attachment_file_id = p_file_id
        )
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_deposit ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND (ed.snapshot_vietqr_file_id = p_file_id OR ed.signer_proof_file_id = p_file_id)
        )
      )
  ) THEN
    RETURN true;
  END IF;

  IF (
    EXISTS (
      SELECT 1 FROM ludy_sign.template t
      WHERE t.org_id = v_org
        AND (t.source_file_id = p_file_id OR t.source_docx_file_id = p_file_id)
    )
    OR EXISTS (
      SELECT 1 FROM ludy_sign.template_document td
      WHERE td.org_id = v_org
        AND (td.file_id = p_file_id OR td.source_docx_file_id = p_file_id)
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND NOT ludy_sign.is_exportable_envelope_id(v_org, e.id)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template t2
        WHERE t2.org_id = v_org
          AND t2.source_file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.template_document td2
        JOIN ludy_sign.template t2
          ON t2.org_id = td2.org_id
         AND t2.id = td2.template_id
        WHERE td2.org_id = v_org
          AND td2.file_id = p_file_id
          AND t2.created_at <= e.created_at
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
      AND NOT ludy_sign.is_exportable_envelope_id(v_org, e.id)
      AND NOT EXISTS (
        SELECT 1 FROM ludy_sign.envelope e2
        WHERE e2.org_id = v_org
          AND (
            e2.source_file_id = p_file_id
            OR EXISTS (
              SELECT 1 FROM ludy_sign.envelope_document ed2
              WHERE ed2.org_id = e2.org_id
                AND ed2.envelope_id = e2.id
                AND ed2.file_id = p_file_id
            )
          )
          AND e2.source_kind = e.source_kind
          AND e2.source_id IS NOT DISTINCT FROM e.source_id
          AND ludy_sign.is_exportable_envelope_id(v_org, e2.id)
      )
  ) THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND (
        e.source_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
  ) THEN
    RETURN true;
  END IF;

  IF EXISTS (
    SELECT 1 FROM ludy_sign.deposit_profile dp
    WHERE dp.org_id = v_org
      AND dp.vietqr_file_id = p_file_id
  ) AND NOT EXISTS (
    SELECT 1 FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.source_kind IN ('hr_contract', 'meeting_minutes')
      AND (
        e.source_file_id = p_file_id
        OR e.sealed_file_id = p_file_id
        OR e.certificate_file_id = p_file_id
        OR EXISTS (
          SELECT 1 FROM ludy_sign.envelope_document ed
          WHERE ed.org_id = e.org_id
            AND ed.envelope_id = e.id
            AND ed.file_id = p_file_id
        )
      )
  ) THEN
    RETURN true;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM ludy_kernel.file f
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = f.org_id AND m.user_id = f.created_by
    WHERE f.org_id = v_org
      AND f.id = p_file_id
      AND f.source IN ('sign_document', 'sign_deposit_qr', 'sign_template_docx')
      AND m.role = 'owner'
  );
END $$;

-- ---------------------------------------------------------------------------
-- 8. Refuse direct links & public hub on multi-document templates (> 1 doc)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_set_v3(
  p_template_id uuid,
  p_enabled boolean,
  p_require_email_otp boolean DEFAULT false,
  p_token_sha256 text DEFAULT NULL,
  p_max_uses integer DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_update_limits boolean DEFAULT false,
  p_listed_on_public_hub boolean DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_tpl record;
  v_doc_count integer;
  v_non_cc_count integer;
  v_existing record;
  v_creator uuid;
  v_link_id uuid;
  v_revoked_count integer := 0;
  v_next_max_uses integer;
  v_next_expires_at timestamptz;
  v_next_hub boolean;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_template_id IS NULL OR p_enabled IS NULL THEN
    RAISE EXCEPTION 'SIGN_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN_ACTOR' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    IF v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_max_uses IS NOT NULL AND (p_max_uses < 1 OR p_max_uses > 100000) THEN
    RAISE EXCEPTION 'SIGN_INVALID_MAX_USES' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NOT NULL AND p_expires_at <= v_now THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT t.id, t.status, t.inspect_status, t.page_count, t.created_by, t.merge_variables_json
  INTO v_tpl
  FROM ludy_sign.template t
  WHERE t.org_id = v_org AND t.id = p_template_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  v_creator := COALESCE(v_user, v_tpl.created_by);

  IF NOT p_enabled THEN
    WITH revoked AS (
      UPDATE ludy_sign.template_direct_link
      SET enabled = false,
          listed_on_public_hub = false,
          revoked_at = v_now,
          revoked_by = v_user,
          updated_at = v_now
      WHERE org_id = v_org AND template_id = p_template_id AND revoked_at IS NULL
      RETURNING id
    )
    SELECT pg_catalog.count(*)::integer INTO v_revoked_count FROM revoked;

    UPDATE ludy_sign.signing_otp o
    SET invalidated_at = v_now
    WHERE o.org_id = v_org
      AND o.direct_link_id IN (
        SELECT l.id FROM ludy_sign.template_direct_link l
        WHERE l.org_id = v_org AND l.template_id = p_template_id
      )
      AND o.invalidated_at IS NULL;

    RETURN pg_catalog.jsonb_build_object(
      'id', NULL,
      'enabled', false,
      'requireEmailOtp', COALESCE(p_require_email_otp, false),
      'listedOnPublicHub', false,
      'maxUses', NULL,
      'usesCount', 0,
      'expiresAt', NULL,
      'minted', false,
      'revokedCount', v_revoked_count,
      'lastRotatedAt', NULL
    );
  END IF;

  IF v_tpl.status <> 'active' THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_tpl.inspect_status <> 'passed' OR v_tpl.page_count IS NULL THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_INSPECTED' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.jsonb_array_length(v_tpl.merge_variables_json) > 0 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org AND td.template_id = p_template_id;

  IF v_doc_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_non_cc_count
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_org AND r.template_id = p_template_id AND r.signer_role <> 'cc';

  IF v_non_cc_count <> 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
  END IF;

  SELECT l.id, l.enabled, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.uses_count, l.expires_at, l.last_rotated_at
  INTO v_existing
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_org AND l.template_id = p_template_id AND l.revoked_at IS NULL
  FOR UPDATE;

  IF FOUND AND v_existing.enabled AND p_token_sha256 IS NULL THEN
    v_next_max_uses := CASE WHEN COALESCE(p_update_limits, false) THEN p_max_uses ELSE v_existing.max_uses END;
    v_next_expires_at := CASE WHEN COALESCE(p_update_limits, false) THEN p_expires_at ELSE v_existing.expires_at END;
    v_next_hub := COALESCE(p_listed_on_public_hub, v_existing.listed_on_public_hub, false);
    IF v_next_max_uses IS NOT NULL AND v_next_max_uses < v_existing.uses_count THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_MAX_USES_EXCEEDED' USING ERRCODE = '22023';
    END IF;

    UPDATE ludy_sign.template_direct_link
    SET require_email_otp = COALESCE(p_require_email_otp, false),
        listed_on_public_hub = v_next_hub,
        max_uses = v_next_max_uses,
        expires_at = v_next_expires_at,
        updated_at = v_now
    WHERE org_id = v_org AND id = v_existing.id;

    RETURN pg_catalog.jsonb_build_object(
      'id', v_existing.id,
      'enabled', true,
      'requireEmailOtp', COALESCE(p_require_email_otp, false),
      'listedOnPublicHub', v_next_hub,
      'maxUses', v_next_max_uses,
      'usesCount', v_existing.uses_count,
      'expiresAt', v_next_expires_at,
      'minted', false,
      'revokedCount', 0,
      'lastRotatedAt', v_existing.last_rotated_at
    );
  END IF;

  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SIGN_INVALID_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;

  IF FOUND THEN
    UPDATE ludy_sign.template_direct_link
    SET enabled = false,
        listed_on_public_hub = false,
        revoked_at = v_now,
        revoked_by = v_user,
        updated_at = v_now
    WHERE org_id = v_org AND template_id = p_template_id AND revoked_at IS NULL;
    v_revoked_count := 1;
  END IF;

  v_next_hub := COALESCE(p_listed_on_public_hub, false);

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, COALESCE(p_require_email_otp, false), v_next_hub,
    p_max_uses, 0, p_expires_at, v_creator, v_now, v_now
  )
  RETURNING id INTO v_link_id;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_link_id,
    'enabled', true,
    'requireEmailOtp', COALESCE(p_require_email_otp, false),
    'listedOnPublicHub', v_next_hub,
    'maxUses', p_max_uses,
    'usesCount', 0,
    'expiresAt', p_expires_at,
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', NULL
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_rotate_v3(
  p_template_id uuid,
  p_token_sha256 text,
  p_require_email_otp boolean DEFAULT NULL,
  p_max_uses integer DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_update_limits boolean DEFAULT false,
  p_listed_on_public_hub boolean DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_tpl record;
  v_doc_count integer;
  v_non_cc_count integer;
  v_prev record;
  v_revoked_count integer := 0;
  v_creator uuid;
  v_link_id uuid;
  v_effective_otp boolean;
  v_effective_hub boolean;
  v_effective_max_uses integer;
  v_effective_expires_at timestamptz;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_template_id IS NULL THEN
    RAISE EXCEPTION 'SIGN_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN_ACTOR' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    IF v_user IS NULL OR NOT EXISTS (
      SELECT 1 FROM ludy_kernel.tenant_member m
      WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SIGN_INVALID_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;
  IF p_max_uses IS NOT NULL AND (p_max_uses < 1 OR p_max_uses > 100000) THEN
    RAISE EXCEPTION 'SIGN_INVALID_MAX_USES' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NOT NULL AND p_expires_at <= v_now THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT t.id, t.status, t.inspect_status, t.page_count, t.created_by, t.merge_variables_json
  INTO v_tpl
  FROM ludy_sign.template t
  WHERE t.org_id = v_org AND t.id = p_template_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF v_tpl.status <> 'active' THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_tpl.inspect_status <> 'passed' OR v_tpl.page_count IS NULL THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_NOT_INSPECTED' USING ERRCODE = '42501';
  END IF;
  IF pg_catalog.jsonb_array_length(v_tpl.merge_variables_json) > 0 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org AND td.template_id = p_template_id;

  IF v_doc_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_non_cc_count
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_org AND r.template_id = p_template_id AND r.signer_role <> 'cc';

  IF v_non_cc_count <> 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
  END IF;

  SELECT l.id, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.expires_at
  INTO v_prev
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_org AND l.template_id = p_template_id AND l.revoked_at IS NULL
  FOR UPDATE;

  IF FOUND THEN
    UPDATE ludy_sign.template_direct_link
    SET enabled = false,
        listed_on_public_hub = false,
        revoked_at = v_now,
        revoked_by = v_user,
        updated_at = v_now
    WHERE org_id = v_org AND template_id = p_template_id AND revoked_at IS NULL;
    v_revoked_count := 1;

    UPDATE ludy_sign.signing_otp o
    SET invalidated_at = v_now
    WHERE o.org_id = v_org
      AND o.direct_link_id = v_prev.id
      AND o.invalidated_at IS NULL;

    v_effective_otp := COALESCE(p_require_email_otp, v_prev.require_email_otp, false);
    v_effective_hub := COALESCE(p_listed_on_public_hub, v_prev.listed_on_public_hub, false);
    v_effective_max_uses := CASE WHEN COALESCE(p_update_limits, false) THEN p_max_uses ELSE v_prev.max_uses END;
    v_effective_expires_at := CASE WHEN COALESCE(p_update_limits, false) THEN p_expires_at ELSE v_prev.expires_at END;
  ELSE
    v_effective_otp := COALESCE(p_require_email_otp, false);
    v_effective_hub := COALESCE(p_listed_on_public_hub, false);
    v_effective_max_uses := p_max_uses;
    v_effective_expires_at := p_expires_at;
  END IF;

  v_creator := COALESCE(v_user, v_tpl.created_by);

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, last_rotated_at, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, v_effective_otp, v_effective_hub,
    v_effective_max_uses, 0, v_effective_expires_at, v_now, v_creator, v_now, v_now
  )
  RETURNING id INTO v_link_id;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_link_id,
    'enabled', true,
    'requireEmailOtp', v_effective_otp,
    'listedOnPublicHub', v_effective_hub,
    'maxUses', v_effective_max_uses,
    'usesCount', 0,
    'expiresAt', v_effective_expires_at,
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', v_now
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_enabled(p_template_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_template_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor NOT IN ('user', 'system', 'agent') THEN
    RETURN false;
  END IF;
  IF v_actor = 'agent' AND COALESCE(ludy_kernel.ctx_verified() ->> 'kind', '') = 'mcp_member' THEN
    RETURN false;
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_sign.template_direct_link l
    JOIN ludy_sign.template tpl
      ON tpl.org_id = l.org_id
     AND tpl.id = l.template_id
    WHERE l.org_id = v_org
      AND l.template_id = p_template_id
      AND l.enabled = true
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now())
      AND pg_catalog.jsonb_array_length(tpl.merge_variables_json) = 0
      AND (
        SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.template_document td
        WHERE td.org_id = tpl.org_id
          AND td.template_id = tpl.id
      ) <= 1
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_hub_list(
  p_org_slug text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_now timestamptz := pg_catalog.now();
  v_tenant record;
  v_items jsonb := '[]'::jsonb;
BEGIN
  IF v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id, t.slug, t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'templateId', q.template_id,
        'title', q.title,
        'description', q.description,
        'roleLabel', q.role_label,
        'signerRole', CASE WHEN q.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
        'requireEmailOtp', q.effective_otp,
        'pageCount', q.page_count
      )
      ORDER BY q.title ASC, q.template_id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM (
    SELECT
      tpl.id AS template_id,
      tpl.title,
      tpl.description,
      tpl.page_count,
      r.role_label,
      r.signer_role,
      (COALESCE(l.require_email_otp, false) OR COALESCE(r.require_email_otp, false)) AS effective_otp
    FROM ludy_sign.template_direct_link l
    JOIN ludy_sign.template tpl
      ON tpl.org_id = l.org_id
     AND tpl.id = l.template_id
    JOIN LATERAL (
      SELECT
        pg_catalog.count(*)::integer AS non_cc_count,
        (pg_catalog.array_agg(tr.id ORDER BY tr.routing_order ASC, tr.created_at ASC, tr.id ASC))[1] AS role_id,
        (pg_catalog.array_agg(tr.role_label ORDER BY tr.routing_order ASC, tr.created_at ASC, tr.id ASC))[1] AS role_label,
        (pg_catalog.array_agg(tr.signer_role ORDER BY tr.routing_order ASC, tr.created_at ASC, tr.id ASC))[1] AS signer_role,
        pg_catalog.bool_or(tr.require_email_otp) AS require_email_otp
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
    ) r ON r.non_cc_count = 1
    WHERE l.org_id = v_tenant.org_id
      AND l.enabled = true
      AND l.listed_on_public_hub = true
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > v_now)
      AND (l.max_uses IS NULL OR l.uses_count < l.max_uses)
      AND tpl.status = 'active'
      AND tpl.inspect_status = 'passed'
      AND tpl.page_count IS NOT NULL
      AND pg_catalog.jsonb_array_length(tpl.merge_variables_json) = 0
      AND (
        SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.template_document td
        WHERE td.org_id = tpl.org_id
          AND td.template_id = tpl.id
      ) <= 1
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.template_field f_oob
        WHERE f_oob.org_id = l.org_id
          AND f_oob.template_id = tpl.id
          AND f_oob.template_role_id = r.role_id
          AND f_oob.page_number > tpl.page_count
      )
      AND (
        r.signer_role = 'approver'
        OR EXISTS (
          SELECT 1
          FROM ludy_sign.template_field f_sig
          WHERE f_sig.org_id = l.org_id
            AND f_sig.template_id = tpl.id
            AND f_sig.template_role_id = r.role_id
            AND f_sig.field_type IN ('signature', 'stamp')
        )
      )
    ORDER BY tpl.title ASC, tpl.id ASC
    LIMIT 100
  ) q;

  IF pg_catalog.jsonb_array_length(v_items) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tenant.org_id,
    'orgSlug', v_tenant.slug,
    'orgName', v_tenant.name,
    'items', v_items
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_resolve(
  p_token_sha256 text,
  p_claim_sha256 text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_doc_count integer := 0;
  v_non_cc_count integer := 0;
  v_role record;
  v_field_count integer := 0;
  v_effective_otp boolean := false;
  v_verified_email text := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    l.id AS direct_link_id,
    l.org_id,
    l.template_id,
    l.enabled,
    l.require_email_otp AS link_require_otp,
    l.revoked_at,
    l.expires_at AS link_expires_at,
    l.max_uses,
    l.uses_count,
    tpl.title,
    tpl.description,
    tpl.message,
    tpl.status AS template_status,
    tpl.inspect_status,
    tpl.page_count,
    tpl.page_dimensions_json,
    tpl.share_summary_with_signers,
    tpl.shared_summary_json,
    tpl.merge_variables_json,
    t.name AS org_name,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.template_direct_link l
  JOIN ludy_sign.template tpl
    ON tpl.org_id = l.org_id
   AND tpl.id = l.template_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = l.org_id
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_row.org_id
    AND td.template_id = v_row.template_id;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR NOT v_row.enabled
     OR v_row.revoked_at IS NOT NULL
     OR (v_row.link_expires_at IS NOT NULL AND v_row.link_expires_at <= v_now)
     OR (v_row.max_uses IS NOT NULL AND v_row.uses_count >= v_row.max_uses)
     OR v_row.template_status <> 'active'
     OR v_row.inspect_status <> 'passed'
     OR v_row.page_count IS NULL
     OR pg_catalog.jsonb_array_length(v_row.merge_variables_json) > 0
     OR v_doc_count > 1 THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_non_cc_count
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc';

  IF v_non_cc_count <> 1 THEN
    RETURN NULL;
  END IF;

  SELECT r.id, r.signer_role, r.role_label, r.delivery_mode, r.require_email_otp
  INTO v_role
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc'
  LIMIT 1;

  v_effective_otp := COALESCE(v_row.link_require_otp, false) OR COALESCE(v_role.require_email_otp, false);

  IF p_claim_sha256 IS NOT NULL AND p_claim_sha256 ~ '^[0-9a-f]{64}$' THEN
    SELECT o.email
    INTO v_verified_email
    FROM ludy_sign.signing_otp o
    WHERE o.org_id = v_row.org_id
      AND o.direct_link_id = v_row.direct_link_id
      AND o.claim_sha256 = p_claim_sha256
      AND o.verified_at IS NOT NULL
      AND o.invalidated_at IS NULL
      AND o.claim_used_at IS NULL
      AND o.expires_at > v_now
    LIMIT 1;
  END IF;

  IF v_effective_otp AND v_verified_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'directLinkId', v_row.direct_link_id,
      'templateId', v_row.template_id,
      'state', 'otp_required',
      'orgName', v_row.org_name,
      'title', v_row.title,
      'description', v_row.description,
      'roleLabel', v_role.role_label,
      'signerRole', CASE WHEN v_role.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'requireEmailOtp', true
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_field_count
  FROM ludy_sign.template_field f
  WHERE f.org_id = v_row.org_id
    AND f.template_id = v_row.template_id
    AND f.template_role_id = v_role.id;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'directLinkId', v_row.direct_link_id,
    'templateId', v_row.template_id,
    'state', 'ready',
    'orgName', v_row.org_name,
    'title', v_row.title,
    'description', v_row.description,
    'message', v_row.message,
    'roleLabel', v_role.role_label,
    'signerRole', CASE WHEN v_role.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'emailRequired', v_effective_otp OR v_role.delivery_mode = 'email',
    'requireEmailOtp', v_effective_otp,
    'otpVerified', v_verified_email IS NOT NULL,
    'verifiedEmail', v_verified_email,
    'pageCount', v_row.page_count,
    'pageDimensions', COALESCE(v_row.page_dimensions_json, '[]'::jsonb),
    'fieldCount', v_field_count,
    'sharedSummary', CASE
      WHEN v_row.share_summary_with_signers AND v_row.shared_summary_json IS NOT NULL THEN v_row.shared_summary_json
      ELSE NULL
    END
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_start(
  p_token_sha256 text,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_lookup record;
  v_tpl record;
  v_link record;
  v_tenant record;
  v_doc_count integer := 0;
  v_non_cc_count integer := 0;
  v_role record;
  v_cc_role record;
  v_effective_otp boolean := false;
  v_name text := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_name, ''), '[[:cntrl:]]+', ' ', 'g'));
  v_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, ''))), '');
  v_otp record;
  v_otp_verified_at timestamptz := NULL;
  v_delivery_mode text := 'link';
  v_recent_link_starts integer := 0;
  v_recent_email_starts integer := 0;
  v_sig_field_count integer := 0;
  v_oob_field_count integer := 0;
  v_env_expires_at timestamptz;
  v_token_expires_at timestamptz;
  v_env_id uuid;
  v_signer_id uuid;
  v_signing_token_id uuid;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT l.id AS direct_link_id, l.org_id, l.template_id
  INTO v_lookup
  FROM ludy_sign.template_direct_link l
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_lookup.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT tpl.*
  INTO v_tpl
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_lookup.org_id
    AND tpl.id = v_lookup.template_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT l.*
  INTO v_link
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_lookup.org_id
    AND l.id = v_lookup.direct_link_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_lookup.org_id
    AND td.template_id = v_lookup.template_id;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR NOT v_link.enabled
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now)
     OR (v_link.max_uses IS NOT NULL AND v_link.uses_count >= v_link.max_uses)
     OR v_tpl.status <> 'active'
     OR v_tpl.inspect_status <> 'passed'
     OR v_tpl.page_count IS NULL
     OR pg_catalog.jsonb_array_length(v_tpl.merge_variables_json) > 0
     OR v_doc_count > 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_non_cc_count
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc';

  IF v_non_cc_count <> 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT r.id, r.role_key, r.signer_role, r.role_label, r.routing_order, r.delivery_mode, r.require_email_otp
  INTO v_role
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc'
  LIMIT 1;

  IF p_signing_token_sha256 IS NULL OR p_signing_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid signing token digest'
    );
  END IF;

  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Recipient name must be between 1 and 200 characters'
    );
  END IF;

  IF v_email IS NOT NULL AND NOT ludy_sign.is_single_mail_address(v_email) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid recipient email address'
    );
  END IF;

  v_effective_otp := COALESCE(v_link.require_email_otp, false) OR COALESCE(v_role.require_email_otp, false);

  IF v_effective_otp THEN
    IF p_claim_sha256 IS NULL OR p_claim_sha256 !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Email OTP verification is required before starting signing'
      );
    END IF;

    SELECT o.id, o.email, o.otp_sha256, o.verified_at, o.expires_at, o.invalidated_at, o.claim_used_at
    INTO v_otp
    FROM ludy_sign.signing_otp o
    WHERE o.org_id = v_lookup.org_id
      AND o.direct_link_id = v_link.id
      AND o.claim_sha256 = p_claim_sha256
    FOR UPDATE;

    IF NOT FOUND
       OR v_otp.verified_at IS NULL
       OR v_otp.invalidated_at IS NOT NULL
       OR v_otp.claim_used_at IS NOT NULL
       OR v_otp.expires_at <= v_now THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Email OTP verification is required or has expired'
      );
    END IF;

    IF v_email IS NOT NULL AND v_email <> pg_catalog.lower(v_otp.email) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_OTP_EMAIL_MISMATCH',
        'httpStatus', 403,
        'message', 'Submitted email must match the OTP-verified email address'
      );
    END IF;

    v_email := pg_catalog.lower(v_otp.email);
    v_otp_verified_at := v_otp.verified_at;
    v_delivery_mode := 'email';
  ELSIF v_role.delivery_mode = 'email' AND v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_EMAIL_REQUIRED',
      'httpStatus', 422,
      'message', 'Email address is required for this template'
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_recent_link_starts
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.direct_link_id = v_link.id
    AND e.created_at > v_now - interval '1 hour';

  IF v_recent_link_starts >= 30 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DIRECT_START_RATE_LIMITED',
      'httpStatus', 429,
      'message', 'Too many signing sessions started for this link; wait before trying again'
    );
  END IF;

  IF v_email IS NOT NULL THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_recent_email_starts
    FROM ludy_sign.envelope e
    JOIN ludy_sign.signer s
      ON s.org_id = e.org_id
     AND s.envelope_id = e.id
    WHERE e.org_id = v_lookup.org_id
      AND e.direct_link_id = v_link.id
      AND e.created_at > v_now - interval '1 hour'
      AND s.signer_role <> 'cc'
      AND pg_catalog.lower(s.email) = v_email;

    IF v_recent_email_starts >= 5 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_DIRECT_START_RATE_LIMITED',
        'httpStatus', 429,
        'message', 'Too many signing sessions started for this email address; wait before trying again'
      );
    END IF;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE f.field_type IN ('signature', 'stamp'))::integer,
    pg_catalog.count(*) FILTER (WHERE f.page_number > v_tpl.page_count)::integer
  INTO v_sig_field_count, v_oob_field_count
  FROM ludy_sign.template_field f
  WHERE f.org_id = v_lookup.org_id
    AND f.template_id = v_tpl.id
    AND f.template_role_id = v_role.id;

  IF v_oob_field_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_FIELD_OUT_OF_BOUNDS',
      'httpStatus', 409,
      'message', 'Template contains fields outside the inspected PDF page bounds'
    );
  END IF;

  IF v_role.signer_role = 'signer' AND v_sig_field_count < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_SIGNATURE_FIELD_REQUIRED',
      'httpStatus', 409,
      'message', 'Template requires at least one signature or stamp field before signing'
    );
  END IF;

  UPDATE ludy_sign.template_direct_link
  SET uses_count = uses_count + 1,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_link.id
    AND enabled = true
    AND revoked_at IS NULL
    AND (max_uses IS NULL OR uses_count < max_uses);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_effective_otp THEN
    UPDATE ludy_sign.signing_otp
    SET claim_used_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_otp.id
      AND claim_used_at IS NULL;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Email OTP verification has already been used'
      );
    END IF;
  END IF;

  v_env_expires_at := CASE
    WHEN v_tpl.expires_in_hours IS NOT NULL THEN v_now + pg_catalog.make_interval(hours => v_tpl.expires_in_hours)
    ELSE NULL
  END;
  IF v_link.expires_at IS NOT NULL AND (v_env_expires_at IS NULL OR v_link.expires_at < v_env_expires_at) THEN
    v_env_expires_at := v_link.expires_at;
  END IF;

  v_token_expires_at := LEAST(
    COALESCE(v_env_expires_at, v_now + interval '720 hours'),
    v_now + interval '720 hours'
  );
  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_actor_label := pg_catalog.left(COALESCE(v_email, v_name), 254);

  INSERT INTO ludy_sign.envelope (
    org_id, title, subject, message, status, routing_mode, allow_delegation,
    source_kind, source_id, direct_link_id, source_file_id, source_storage_key, source_generation, source_sha256,
    inspect_status, page_count, page_dimensions_json, detected_tags_json,
    share_summary_with_signers, shared_summary_json,
    expires_at, sent_at, version, created_by, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_tpl.title, v_tpl.subject, v_tpl.message, 'sent', v_tpl.routing_mode, v_tpl.allow_delegation,
    'standalone', NULL, v_link.id, v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    'passed', v_tpl.page_count, v_tpl.page_dimensions_json, v_tpl.detected_tags_json,
    v_tpl.share_summary_with_signers, v_tpl.shared_summary_json,
    v_env_expires_at, v_now, 2, v_link.created_by, v_now, v_now
  )
  RETURNING id INTO v_env_id;

  INSERT INTO ludy_sign.signer (
    org_id, envelope_id, role_key, routing_order, signer_role, role_label,
    name, email, phone, delivery_mode, require_email_otp,
    status, otp_verified_at, signer_ip_hash, signer_user_agent, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_env_id, v_role.role_key, v_role.routing_order, v_role.signer_role, v_role.role_label,
    v_name, v_email, NULL, v_delivery_mode, v_effective_otp,
    'pending', v_otp_verified_at, v_ip_hash, v_ua, v_now, v_now
  )
  RETURNING id INTO v_signer_id;

  FOR v_cc_role IN
    SELECT r.role_key, r.routing_order, r.role_label
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_lookup.org_id
      AND r.template_id = v_tpl.id
      AND r.signer_role = 'cc'
    ORDER BY r.routing_order ASC, r.created_at ASC, r.id ASC
  LOOP
    INSERT INTO ludy_sign.signer (
      org_id, envelope_id, role_key, routing_order, signer_role, role_label,
      name, email, phone, delivery_mode, require_email_otp,
      status, created_at, updated_at
    )
    VALUES (
      v_lookup.org_id, v_env_id, v_cc_role.role_key, v_cc_role.routing_order, 'cc', v_cc_role.role_label,
      v_cc_role.role_label, NULL, NULL, 'link', false,
      'waiting', v_now, v_now
    );
  END LOOP;

  INSERT INTO ludy_sign.field (
    org_id, envelope_id, signer_id, field_type, page_number,
    x_norm, y_norm, w_norm, h_norm, label, required, proposed_by_ai, font_size_pt, options_json,
    created_at, updated_at
  )
  SELECT
    v_lookup.org_id, v_env_id, v_signer_id, f.field_type, f.page_number,
    f.x_norm, f.y_norm, f.w_norm, f.h_norm, f.label, f.required, false, f.font_size_pt, f.options_json,
    v_now, v_now
  FROM ludy_sign.template_field f
  WHERE f.org_id = v_lookup.org_id
    AND f.template_id = v_tpl.id
    AND f.template_role_id = v_role.id
  ORDER BY f.page_number ASC, f.id ASC;

  INSERT INTO ludy_sign.signing_token (
    org_id, envelope_id, signer_id, token_sha256, expires_at, created_by, created_at
  )
  VALUES (
    v_lookup.org_id, v_env_id, v_signer_id, p_signing_token_sha256, v_token_expires_at, v_link.created_by, v_now
  )
  RETURNING id INTO v_signing_token_id;

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env_id,
    NULL,
    'envelope_created',
    'system',
    'system:sign-direct-link',
    v_tpl.source_sha256,
    pg_catalog.jsonb_build_object(
      'templateId', v_tpl.id::text,
      'directLinkId', v_link.id::text,
      'routingMode', v_tpl.routing_mode,
      'sourceKind', 'standalone'
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env_id,
    v_signer_id,
    'envelope_sent',
    'system',
    'system:sign-direct-link',
    v_tpl.source_sha256,
    pg_catalog.jsonb_build_object(
      'templateId', v_tpl.id::text,
      'directLinkId', v_link.id::text,
      'activeSignerIds', pg_catalog.jsonb_build_array(v_signer_id::text)
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  PERFORM ludy_sign.webhook_enqueue_internal(
    v_lookup.org_id,
    v_env_id,
    'sign.envelope.sent',
    'sent',
    v_now,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL,
    NULL
  );

  IF v_effective_otp AND v_otp_verified_at IS NOT NULL THEN
    INSERT INTO ludy_sign.signing_otp (
      org_id, signer_id, signing_token_id, direct_link_id, email, otp_sha256,
      expires_at, attempts, verified_at, created_at
    )
    VALUES (
      v_lookup.org_id, v_signer_id, v_signing_token_id, NULL, v_email, v_otp.otp_sha256,
      v_token_expires_at, 0, v_otp_verified_at, v_now
    );

    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env_id,
      v_signer_id,
      'signer_otp_verified',
      'signer',
      v_actor_label,
      v_tpl.source_sha256,
      pg_catalog.jsonb_build_object('otpId', v_otp.id::text, 'directLinkId', v_link.id::text),
      v_ip_hash,
      v_ua,
      v_now
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'templateId', v_tpl.id,
    'directLinkId', v_link.id,
    'envelopeId', v_env_id,
    'signerId', v_signer_id,
    'signingTokenId', v_signing_token_id,
    'expiresAt', pg_catalog.to_char(v_token_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

-- ---------------------------------------------------------------------------
-- 9. Worker recovery: child template_document inspections & multi-doc merge exclusion
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.template_work_recovery_candidates(
  p_older_than timestamptz,
  p_limit integer DEFAULT 100,
  p_org_id uuid DEFAULT NULL,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_org_id uuid DEFAULT NULL,
  p_after_template_id uuid DEFAULT NULL
)
RETURNS TABLE(org_id uuid, template_id uuid, updated_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_has_cursor boolean := p_after_updated_at IS NOT NULL
    AND p_after_org_id IS NOT NULL
    AND p_after_template_id IS NOT NULL;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (p_after_updated_at IS NULL) <> (p_after_org_id IS NULL)
     OR (p_after_updated_at IS NULL) <> (p_after_template_id IS NULL) THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT t.org_id, t.id AS template_id, t.updated_at
  FROM ludy_sign.template t
  JOIN ludy_kernel.tenant tn ON tn.org_id = t.org_id
  WHERE tn.status = 'active'
    AND (p_org_id IS NULL OR t.org_id = p_org_id)
    AND ludy_kernel.org_app_on(t.org_id, 'sign')
    AND t.status IN ('draft', 'active')
    AND (
      t.inspect_status = 'pending'
      OR EXISTS (
        SELECT 1
        FROM ludy_sign.template_document td
        WHERE td.org_id = t.org_id
          AND td.template_id = t.id
          AND td.inspect_status = 'pending'
      )
    )
    AND t.updated_at <= p_older_than
    AND (NOT v_has_cursor OR (t.updated_at, t.org_id, t.id) > (p_after_updated_at, p_after_org_id, p_after_template_id))
  ORDER BY t.updated_at ASC, t.org_id ASC, t.id ASC
  LIMIT v_limit;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.work_recovery_candidates(
  p_older_than timestamptz,
  p_limit integer DEFAULT 100,
  p_org_id uuid DEFAULT NULL,
  p_after_updated_at timestamptz DEFAULT NULL,
  p_after_org_id uuid DEFAULT NULL,
  p_after_envelope_id uuid DEFAULT NULL
)
RETURNS TABLE(work_kind text, org_id uuid, envelope_id uuid, updated_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
  v_has_cursor boolean := p_after_updated_at IS NOT NULL
    AND p_after_org_id IS NOT NULL
    AND p_after_envelope_id IS NOT NULL;
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF (p_after_updated_at IS NULL) <> (p_after_org_id IS NULL)
     OR (p_after_updated_at IS NULL) <> (p_after_envelope_id IS NULL) THEN
    RAISE EXCEPTION 'SIGN_RECOVERY_INVALID_CURSOR' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  SELECT q.work_kind, q.org_id, q.envelope_id, q.updated_at
  FROM (
    SELECT 'inspect'::text AS work_kind, u.org_id, u.envelope_id, u.updated_at
    FROM (
      SELECT DISTINCT ON (s.org_id, s.envelope_id)
        s.org_id, s.envelope_id, s.updated_at
      FROM (
        SELECT e.org_id, e.id AS envelope_id, e.updated_at
        FROM ludy_sign.envelope e
        JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
        WHERE t.status = 'active'
          AND (p_org_id IS NULL OR e.org_id = p_org_id)
          AND ludy_kernel.org_app_on(e.org_id, 'sign')
          AND e.status = 'draft'
          AND e.inspect_status = 'pending'
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_sign.signing_event se
            WHERE se.org_id = e.org_id
              AND se.envelope_id = e.id
              AND se.event_type = 'envelope_created'
              AND se.payload_json->>'pendingDocxMerge' = 'true'
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_sign.envelope_document ed_plain
                WHERE ed_plain.org_id = e.org_id
                  AND ed_plain.envelope_id = e.id
                  AND ed_plain.inspect_status = 'pending'
                  AND NOT (
                    CASE
                      WHEN pg_catalog.jsonb_typeof(se.payload_json->'pendingDocxMergeDocIds') = 'array'
                        THEN (se.payload_json->'pendingDocxMergeDocIds') ? ed_plain.id::text
                      ELSE ed_plain.doc_index = 1
                    END
                  )
              )
          )
          AND e.updated_at <= p_older_than
          AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
        UNION ALL
        SELECT e.org_id, e.id AS envelope_id, e.updated_at
        FROM ludy_sign.envelope_document ed
        JOIN ludy_sign.envelope e
          ON e.org_id = ed.org_id AND e.id = ed.envelope_id
        JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
        WHERE ed.inspect_status = 'pending'
          AND e.status = 'draft'
          AND t.status = 'active'
          AND (p_org_id IS NULL OR e.org_id = p_org_id)
          AND ludy_kernel.org_app_on(e.org_id, 'sign')
          AND NOT (
            e.inspect_status = 'pending'
            AND EXISTS (
              SELECT 1
              FROM ludy_sign.signing_event se
              WHERE se.org_id = e.org_id
                AND se.envelope_id = e.id
                AND se.event_type = 'envelope_created'
                AND se.payload_json->>'pendingDocxMerge' = 'true'
                AND (
                  CASE
                    WHEN pg_catalog.jsonb_typeof(se.payload_json->'pendingDocxMergeDocIds') = 'array'
                      THEN (se.payload_json->'pendingDocxMergeDocIds') ? ed.id::text
                    ELSE ed.doc_index = 1
                  END
                )
            )
          )
          AND e.updated_at <= p_older_than
          AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
      ) s
      ORDER BY s.org_id, s.envelope_id
    ) u
    UNION ALL
    SELECT 'seal'::text AS work_kind, e.org_id, e.id AS envelope_id, e.updated_at
    FROM ludy_sign.envelope e
    JOIN ludy_kernel.tenant t ON t.org_id = e.org_id
    WHERE t.status = 'active'
      AND (p_org_id IS NULL OR e.org_id = p_org_id)
      AND ludy_kernel.org_app_on(e.org_id, 'sign')
      AND e.status = 'completed'
      AND e.seal_status IS NULL
      AND e.updated_at <= p_older_than
      AND (NOT v_has_cursor OR (e.updated_at, e.org_id, e.id) > (p_after_updated_at, p_after_org_id, p_after_envelope_id))
  ) q
  ORDER BY q.updated_at ASC, q.org_id ASC, q.envelope_id ASC
  LIMIT v_limit;
END $$;

-- ---------------------------------------------------------------------------
-- 10. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.can_attach_confidential_source_file(uuid, uuid, text, uuid, timestamptz, boolean),
  ludy_sign.can_attach_template_source(uuid, uuid, uuid, text),
  ludy_sign.can_attach_envelope_document_file(uuid, uuid, uuid, text),
  ludy_sign.template_document_sync(),
  ludy_sign.template_document_guard(),
  ludy_sign.template_direct_link_sync_on_document(),
  ludy_sign.template_guard(),
  ludy_sign.template_field_guard(),
  ludy_sign.template_inherit_inspect_document(uuid, uuid),
  ludy_sign.envelope_document_guard(),
  ludy_sign.can_read_sign_file(uuid),
  ludy_sign.is_exportable_sign_file(uuid, uuid, text),
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_enabled(uuid),
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, text, text),
  ludy_sign.template_work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid),
  ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' OR rolname LIKE 'crove\_%')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.can_attach_confidential_source_file(uuid, uuid, text, uuid, timestamptz, boolean), '
      || 'ludy_sign.can_attach_template_source(uuid, uuid, uuid, text), '
      || 'ludy_sign.can_attach_envelope_document_file(uuid, uuid, uuid, text), '
      || 'ludy_sign.template_document_sync(), '
      || 'ludy_sign.template_document_guard(), '
      || 'ludy_sign.template_direct_link_sync_on_document(), '
      || 'ludy_sign.template_guard(), '
      || 'ludy_sign.template_field_guard(), '
      || 'ludy_sign.template_inherit_inspect_document(uuid, uuid), '
      || 'ludy_sign.envelope_document_guard(), '
      || 'ludy_sign.can_read_sign_file(uuid), '
      || 'ludy_sign.is_exportable_sign_file(uuid, uuid, text), '
      || 'ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.template_direct_link_enabled(uuid), '
      || 'ludy_sign.public_hub_list(text), '
      || 'ludy_sign.public_direct_resolve(text, text), '
      || 'ludy_sign.public_direct_start(text, text, text, text, text, text, text), '
      || 'ludy_sign.template_work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid), '
      || 'ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.can_attach_confidential_source_file(uuid, uuid, text, uuid, timestamptz, boolean),
  ludy_sign.can_attach_template_source(uuid, uuid, uuid, text),
  ludy_sign.can_attach_envelope_document_file(uuid, uuid, uuid, text),
  ludy_sign.template_inherit_inspect_document(uuid, uuid),
  ludy_sign.can_read_sign_file(uuid),
  ludy_sign.is_exportable_sign_file(uuid, uuid, text),
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_enabled(uuid)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, text, text)
TO ludy_app;

GRANT EXECUTE ON FUNCTION
  ludy_sign.template_work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid),
  ludy_sign.work_recovery_candidates(timestamptz, integer, uuid, timestamptz, uuid, uuid)
TO ludy_worker;
