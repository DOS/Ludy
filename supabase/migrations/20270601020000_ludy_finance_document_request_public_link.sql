-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 4B Step 2-1 (#9725): Public upload link token lifecycle, counters, file references,
-- and narrow SECURITY DEFINER gate/view/preflight functions on ludy_finance.document_request.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.document_request
  ADD COLUMN IF NOT EXISTS link_token_hash text,
  ADD COLUMN IF NOT EXISTS link_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS link_revoked_at timestamptz,
  ADD COLUMN IF NOT EXISTS link_issued_by uuid,
  ADD COLUMN IF NOT EXISTS max_uploads integer NOT NULL DEFAULT 20 CHECK (max_uploads BETWEEN 1 AND 50),
  ADD COLUMN IF NOT EXISTS upload_count integer NOT NULL DEFAULT 0 CHECK (upload_count >= 0),
  ADD COLUMN IF NOT EXISTS general_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[];

ALTER TABLE ludy_finance.document_request_item
  ADD COLUMN IF NOT EXISTS received_file_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  ADD COLUMN IF NOT EXISTS received_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS document_request_link_token_hash_uq
  ON ludy_finance.document_request (link_token_hash)
  WHERE link_token_hash IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_finance.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
  v_hash text;
BEGIN
  IF p_kind = 'document_request_link' THEN
    IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{43}$' THEN
      RETURN NULL;
    END IF;
    v_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_key, 'UTF8')), 'hex');
    SELECT t.org_id INTO v_org
    FROM ludy_finance.document_request r
    JOIN ludy_kernel.tenant t
      ON t.org_id = r.org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'finance')
    WHERE r.link_token_hash = v_hash
      AND r.link_revoked_at IS NULL
      AND r.link_expires_at IS NOT NULL
      AND r.link_expires_at > pg_catalog.now()
      AND r.status IN ('draft', 'sent', 'partially_received')
      AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.tenant_member tm
        JOIN ludy_kernel.user_account u
          ON u.id = tm.user_id
         AND u.disabled_at IS NULL
        WHERE tm.org_id = r.org_id
          AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
          AND tm.role IN ('owner', 'admin', 'member')
      );
    RETURN v_org;
  ELSE
    RAISE EXCEPTION 'unknown finance public page kind' USING ERRCODE = '22023';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_public_view(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_req record;
  v_items jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    r.org_id,
    r.id,
    t.name AS org_name,
    r.due_date,
    r.note,
    r.status,
    r.upload_count,
    r.max_uploads
  INTO v_req
  FROM ludy_finance.document_request r
  JOIN ludy_kernel.tenant t
    ON t.org_id = r.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE r.link_token_hash = p_token_hash
    AND r.link_revoked_at IS NULL
    AND r.link_expires_at IS NOT NULL
    AND r.link_expires_at > pg_catalog.now()
    AND r.status IN ('draft', 'sent', 'partially_received')
    AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
      WHERE tm.org_id = r.org_id
        AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
        AND tm.role IN ('owner', 'admin', 'member')
    );

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', i.id,
        'bankDate', pg_catalog.to_char(bl.value_date, 'YYYY-MM-DD'),
        'amount', bl.amount::text,
        'description', bl.description,
        'status', i.status,
        'receivedCount', pg_catalog.cardinality(i.received_file_ids)
      )
      ORDER BY bl.value_date ASC, bl.position ASC, i.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM ludy_finance.document_request_item i
  JOIN ludy_finance.bank_line bl
    ON bl.org_id = i.org_id
   AND bl.id = i.bank_line_id
  WHERE i.org_id = v_req.org_id
    AND i.request_id = v_req.id
    AND i.status <> 'waived';

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_req.org_name,
    'dueDate', pg_catalog.to_char(v_req.due_date, 'YYYY-MM-DD'),
    'note', v_req.note,
    'status', v_req.status,
    'uploadCount', v_req.upload_count,
    'maxUploads', v_req.max_uploads,
    'items', v_items
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_public_preflight(p_token_hash text, p_item_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_req record;
  v_item_ok boolean;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    r.org_id,
    r.id,
    r.legal_entity_id,
    r.upload_count,
    r.max_uploads
  INTO v_req
  FROM ludy_finance.document_request r
  JOIN ludy_kernel.tenant t
    ON t.org_id = r.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE r.link_token_hash = p_token_hash
    AND r.link_revoked_at IS NULL
    AND r.link_expires_at IS NOT NULL
    AND r.link_expires_at > pg_catalog.now()
    AND r.status IN ('draft', 'sent', 'partially_received')
    AND COALESCE(r.link_issued_by, r.created_by) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member tm
      JOIN ludy_kernel.user_account u
        ON u.id = tm.user_id
       AND u.disabled_at IS NULL
      WHERE tm.org_id = r.org_id
        AND tm.user_id = COALESCE(r.link_issued_by, r.created_by)
        AND tm.role IN ('owner', 'admin', 'member')
    );

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_req.upload_count >= v_req.max_uploads THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'limit_reached',
      'orgId', v_req.org_id,
      'uploadCount', v_req.upload_count,
      'maxUploads', v_req.max_uploads
    );
  END IF;

  IF p_item_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.document_request_item i
      WHERE i.org_id = v_req.org_id
        AND i.request_id = v_req.id
        AND i.id = p_item_id
        AND i.status IN ('pending', 'received')
    ) INTO v_item_ok;

    IF NOT v_item_ok THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'invalid_item',
        'orgId', v_req.org_id
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_req.org_id,
    'requestId', v_req.id,
    'legalEntityId', v_req.legal_entity_id,
    'uploadCount', v_req.upload_count,
    'maxUploads', v_req.max_uploads
  );
END $$;

-- migration-lint: cross-module orgless public upload definer inserts uploaded invoice into ludy_kernel.file, activity, outbox_event/outbox_pending, and audit_event atomically under ludy_app (same pattern as ludy_sign.public_record_attachment)
CREATE OR REPLACE FUNCTION ludy_finance.document_request_public_record_upload(
  p_token_hash text,
  p_item_id uuid,
  p_filename text,
  p_content_type text,
  p_size_bytes integer,
  p_sha256 text,
  p_storage_key text,
  p_generation text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_req record;
  v_item record;
  v_clean_filename text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_filename, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 255);
  v_expected_key text;
  v_file_id uuid;
  v_existing_file record;
  v_duplicate boolean := false;
  v_emit_ingested boolean := false;
  v_event_id uuid;
  v_next_status text;
  v_new_count integer;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    r.org_id,
    r.id,
    r.legal_entity_id,
    r.status,
    r.upload_count,
    r.max_uploads,
    r.link_expires_at,
    r.link_revoked_at,
    r.link_issued_by,
    r.created_by
  INTO v_req
  FROM ludy_finance.document_request r
  JOIN ludy_kernel.tenant t
    ON t.org_id = r.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'finance')
  WHERE r.link_token_hash = p_token_hash
  FOR UPDATE OF r;

  IF NOT FOUND
     OR v_req.link_revoked_at IS NOT NULL
     OR v_req.link_expires_at IS NULL
     OR v_req.link_expires_at <= v_now
     OR v_req.status NOT IN ('draft', 'sent', 'partially_received')
     OR COALESCE(v_req.link_issued_by, v_req.created_by) IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_kernel.tenant_member tm
       JOIN ludy_kernel.user_account u
         ON u.id = tm.user_id
        AND u.disabled_at IS NULL
       WHERE tm.org_id = v_req.org_id
         AND tm.user_id = COALESCE(v_req.link_issued_by, v_req.created_by)
         AND tm.role IN ('owner', 'admin', 'member')
     ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_req.upload_count >= v_req.max_uploads THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'limit_reached',
      'uploadCount', v_req.upload_count,
      'maxUploads', v_req.max_uploads
    );
  END IF;

  v_expected_key := 'org/' || v_req.org_id::text || '/' || COALESCE(p_sha256, '');
  IF v_clean_filename IS NULL
     OR p_content_type IS NULL
     OR p_content_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/xml')
     OR p_size_bytes IS NULL
     OR p_size_bytes < 1
     OR p_size_bytes > 10485760
     OR p_sha256 IS NULL
     OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_storage_key IS DISTINCT FROM v_expected_key
     OR p_generation IS NULL
     OR pg_catalog.length(p_generation) > 1028
     OR p_generation !~ '^(?:s3|gcs):[!-~]+$|^content:[0-9a-f]{64}$'
     OR (p_generation LIKE 'content:%' AND p_generation <> ('content:' || p_sha256)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'validation_error');
  END IF;

  IF p_item_id IS NOT NULL THEN
    SELECT i.id, i.status
    INTO v_item
    FROM ludy_finance.document_request_item i
    WHERE i.org_id = v_req.org_id
      AND i.request_id = v_req.id
      AND i.id = p_item_id
      AND i.status IN ('pending', 'received')
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'invalid_item');
    END IF;
  END IF;

  INSERT INTO ludy_kernel.file (
    org_id,
    sha256,
    storage_key,
    generation,
    filename,
    content_type,
    size_bytes,
    source,
    upload_entity_id,
    created_by
  )
  VALUES (
    v_req.org_id,
    p_sha256,
    p_storage_key,
    p_generation,
    v_clean_filename,
    p_content_type,
    p_size_bytes::bigint,
    'upload',
    v_req.legal_entity_id,
    NULL
  )
  ON CONFLICT (org_id, sha256) DO NOTHING
  RETURNING id INTO v_file_id;

  IF v_file_id IS NOT NULL THEN
    v_emit_ingested := true;
  ELSE
    SELECT f.id, f.source, f.original_deleted_at
    INTO v_existing_file
    FROM ludy_kernel.file f
    WHERE f.org_id = v_req.org_id
      AND f.sha256 = p_sha256
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'validation_error');
    END IF;

    IF v_existing_file.source IN (
      'import',
      'sign_document',
      'sign_sealed',
      'sign_certificate',
      'sign_attachment',
      'sign_deposit_qr',
      'sign_template_docx',
      'agreement'
    ) THEN
      RETURN pg_catalog.jsonb_build_object('status', 'validation_error');
    END IF;

    v_file_id := v_existing_file.id;
    IF v_existing_file.original_deleted_at IS NOT NULL THEN
      UPDATE ludy_kernel.file
      SET original_deleted_at = NULL
      WHERE org_id = v_req.org_id
        AND id = v_file_id;
    END IF;

    IF v_existing_file.source = 'social' AND NOT EXISTS (
      SELECT 1 FROM ludy_kernel.extraction x WHERE x.org_id = v_req.org_id AND x.file_id = v_file_id
    ) THEN
      v_emit_ingested := true;
    ELSE
      v_duplicate := true;
    END IF;
  END IF;

  IF v_emit_ingested THEN
    INSERT INTO ludy_kernel.activity (org_id, record_type, record_id, kind, summary, legal_entity_id)
    VALUES (v_req.org_id, 'kernel.file', v_file_id, 'file.received', 'Nhận chứng từ', v_req.legal_entity_id);

    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (v_req.org_id, 'kernel.file.ingested', pg_catalog.jsonb_build_object('fileId', v_file_id), 'system')
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
    VALUES (v_req.org_id, v_event_id);
  END IF;

  IF p_item_id IS NOT NULL THEN
    UPDATE ludy_finance.document_request_item
    SET received_file_ids = CASE
          WHEN v_file_id = ANY(received_file_ids) THEN received_file_ids
          ELSE pg_catalog.array_append(received_file_ids, v_file_id)
        END,
        received_at = v_now,
        status = CASE WHEN status = 'pending' THEN 'received' ELSE status END
    WHERE org_id = v_req.org_id
      AND id = v_item.id;
  END IF;

  v_next_status := CASE WHEN v_req.status IN ('draft', 'sent') THEN 'partially_received' ELSE v_req.status END;

  UPDATE ludy_finance.document_request
  SET upload_count = upload_count + 1,
      status = v_next_status,
      updated_at = v_now,
      general_file_ids = CASE
        WHEN p_item_id IS NOT NULL THEN general_file_ids
        WHEN v_file_id = ANY(general_file_ids) THEN general_file_ids
        ELSE pg_catalog.array_append(general_file_ids, v_file_id)
      END
  WHERE org_id = v_req.org_id
    AND id = v_req.id
  RETURNING upload_count INTO v_new_count;

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  )
  VALUES (
    v_req.org_id,
    'system',
    'finance.document_request_link',
    'finance.document_request.record_public_upload',
    ludy_kernel.uuid_v7(),
    'ok',
    'finance.document_request',
    v_req.id,
    p_sha256,
    pg_catalog.jsonb_build_object(
      'requestId', v_req.id,
      'legalEntityId', v_req.legal_entity_id,
      'itemId', p_item_id,
      'fileId', v_file_id,
      'duplicate', v_duplicate,
      'uploadCount', v_new_count,
      'maxUploads', v_req.max_uploads
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'itemId', p_item_id,
    'uploadCount', v_new_count,
    'maxUploads', v_req.max_uploads
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_finance.document_request_link_issuer_active(p_org uuid, p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_org IS NULL OR p_user IS NULL OR ludy_kernel.ctx_org_id() IS DISTINCT FROM p_org THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member tm
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE tm.org_id = p_org
      AND tm.user_id = p_user
      AND tm.role IN ('owner', 'admin', 'member')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.public_page_org(text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_view(text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_link_issuer_active(uuid, uuid) TO ludy_tenant;
