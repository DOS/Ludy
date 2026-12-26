-- SPDX-License-Identifier: AGPL-3.0-only
-- Dedicated file source and staged upload purpose 'expense_receipt' for standalone TK 141 expense-claim receipts (#13193; Refs #13186).
-- Stored on ludy_kernel.file without Finance extraction (never emits kernel.file.ingested, never appears in the Inbox)
-- while allowing reuse of existing upload/email invoice files and preserving agreement/eSign isolation.
-- Also updates ludy_kernel.file_upload_entity() so a one-time promotion of a social or expense_receipt file into a
-- Finance document may backfill upload_entity_id from NULL to a visible legal entity, and updates
-- ludy_finance.document_request_public_record_upload from 20270601200000_ludy_finance_audit_r7_hardening.sql
-- so a partner uploading the same bytes via a public document-request link promotes an existing expense_receipt once
-- and persists the request's legal_entity_id on upload_entity_id.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_kernel.file DROP CONSTRAINT IF EXISTS file_source_check;
ALTER TABLE ludy_kernel.file
  ADD CONSTRAINT file_source_check CHECK (
    source IN (
      'upload',
      'email',
      'social',
      'import',
      'meeting_audio',
      'meeting_video',
      'sign_document',
      'sign_sealed',
      'sign_certificate',
      'sign_attachment',
      'sign_deposit_qr',
      'sign_template_docx',
      'agreement',
      'expense_receipt'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file VALIDATE CONSTRAINT file_source_check;

ALTER TABLE ludy_kernel.file_upload DROP CONSTRAINT IF EXISTS file_upload_purpose_check;
ALTER TABLE ludy_kernel.file_upload
  ADD CONSTRAINT file_upload_purpose_check CHECK (
    purpose IN (
      'document',
      'social',
      'import',
      'meeting_audio',
      'meeting_video',
      'sign_document',
      'agreement',
      'expense_receipt'
    )
  ) NOT VALID;
ALTER TABLE ludy_kernel.file_upload VALIDATE CONSTRAINT file_upload_purpose_check;

-- Allow one-time NULL -> visible legal_entity backfill of upload_entity_id when promoting a social or expense_receipt
-- file into a Finance document before its first extraction (#13193). Every other change remains immutable.
CREATE OR REPLACE FUNCTION ludy_kernel.file_upload_entity() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.upload_entity_id IS DISTINCT FROM OLD.upload_entity_id THEN
      IF OLD.upload_entity_id IS NULL
         AND NEW.upload_entity_id IS NOT NULL
         AND OLD.source IN ('social', 'expense_receipt')
         AND pg_catalog.current_setting('ludy.file_promotion_entity_set', true) = '1'
         AND NOT EXISTS (
           SELECT 1
           FROM ludy_kernel.extraction x
           WHERE x.org_id = NEW.org_id
             AND x.file_id = NEW.id
         ) THEN
        IF NOT EXISTS (
          SELECT 1
          FROM ludy_kernel.legal_entity e
          WHERE e.org_id = NEW.org_id
            AND e.id = NEW.upload_entity_id
        ) THEN
          RAISE EXCEPTION 'LEGAL_ENTITY_NOT_ALLOWED' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'LEGAL_ENTITY_IMMUTABLE' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('table', 'ludy_kernel.file')::text;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.upload_entity_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM ludy_kernel.legal_entity e WHERE e.org_id = NEW.org_id AND e.id = NEW.upload_entity_id) THEN
    RAISE EXCEPTION 'LEGAL_ENTITY_NOT_ALLOWED' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_kernel.file_upload_entity() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- migration-lint: cross-module update ludy_finance.document_request_public_record_upload to allow promoting an existing expense_receipt file on public document-request upload (#13193).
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
  v_already_attached boolean := false;
  v_emit_ingested boolean := false;
  v_skip_reason text := NULL;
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
    r.general_file_ids,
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
         AND (
           tm.role IN ('owner', 'admin')
           OR NOT EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = v_req.org_id
               AND ra.user_id = tm.user_id
           )
           OR EXISTS (
             SELECT 1
             FROM ludy_kernel.role_assignment ra
             WHERE ra.org_id = v_req.org_id
               AND ra.user_id = tm.user_id
               AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = v_req.legal_entity_id)
           )
         )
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
    SELECT i.id, i.status, i.received_file_ids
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
    SELECT f.id, f.source, f.upload_entity_id, f.original_deleted_at
    INTO v_existing_file
    FROM ludy_kernel.file f
    WHERE f.org_id = v_req.org_id
      AND f.sha256 = p_sha256
    FOR UPDATE;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'validation_error');
    END IF;

    -- Eliminate SHA-256 existence oracle & cross-entity file attachment (#9824):
    -- on denylisted source (import, sign_*, agreement, meeting_*) or conflicting upload_entity_id,
    -- do NOT return a distinguishable 422 and do NOT cross-attach the conflicting file.id.
    -- Standalone expense_receipt files (#13193) are eligible for single-emission document promotion.
    IF v_existing_file.source NOT IN ('upload', 'email', 'social', 'expense_receipt') THEN
      v_skip_reason := 'conflict_source_skipped';
      v_duplicate := true;
    ELSIF v_existing_file.upload_entity_id IS NOT NULL
      AND v_existing_file.upload_entity_id <> v_req.legal_entity_id THEN
      v_skip_reason := 'conflict_entity_skipped';
      v_duplicate := true;
    ELSE
      v_file_id := v_existing_file.id;
      IF v_existing_file.original_deleted_at IS NOT NULL THEN
        PERFORM pg_catalog.set_config('ludy.file_generation_refresh', '1', true);
        UPDATE ludy_kernel.file
        SET generation = p_generation,
            original_deleted_at = NULL
        WHERE org_id = v_req.org_id
          AND id = v_file_id;
        PERFORM pg_catalog.set_config('ludy.file_generation_refresh', '', true);
      END IF;

      IF v_existing_file.source IN ('social', 'expense_receipt')
         AND NOT EXISTS (
           SELECT 1 FROM ludy_kernel.extraction x WHERE x.org_id = v_req.org_id AND x.file_id = v_file_id
         )
         AND NOT EXISTS (
           SELECT 1
           FROM ludy_kernel.activity a
           WHERE a.org_id = v_req.org_id
             AND a.record_type = 'kernel.file'
             AND a.record_id = v_file_id
             AND a.kind = 'file.received'
         ) THEN
        IF v_existing_file.upload_entity_id IS NULL AND v_req.legal_entity_id IS NOT NULL THEN
          PERFORM pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true);
          UPDATE ludy_kernel.file
          SET upload_entity_id = v_req.legal_entity_id
          WHERE org_id = v_req.org_id
            AND id = v_file_id
            AND upload_entity_id IS NULL;
          PERFORM pg_catalog.set_config('ludy.file_promotion_entity_set', '', true);
        END IF;
        v_emit_ingested := true;
      ELSE
        v_duplicate := true;
      END IF;
    END IF;
  END IF;

  v_next_status := CASE WHEN v_req.status IN ('draft', 'sent') THEN 'partially_received' ELSE v_req.status END;

  IF v_skip_reason IS NOT NULL THEN
    -- Keep public /view counters and projected statuses indistinguishable from a normal accepted upload
    -- without mutating internal item/request status or attaching the conflicting file.id (#9824).
    IF p_item_id IS NOT NULL THEN
      UPDATE ludy_finance.document_request_item
      SET public_upload_count = GREATEST(public_upload_count, pg_catalog.cardinality(received_file_ids)) + 1
      WHERE org_id = v_req.org_id
        AND id = v_item.id;
    END IF;

    UPDATE ludy_finance.document_request
    SET upload_count = upload_count + 1,
        updated_at = v_now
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
      NULL,
      'finance.document_request.record_public_upload',
      ludy_kernel.uuid_v7(),
      'ok',
      'finance.document_request',
      v_req.id,
      p_sha256,
      pg_catalog.jsonb_build_object(
        'actor', 'finance.document_request_link',
        'requestId', v_req.id,
        'legalEntityId', v_req.legal_entity_id,
        'itemId', p_item_id,
        'fileId', NULL,
        'duplicate', true,
        'alreadyAttached', false,
        'skipReason', v_skip_reason,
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
    v_already_attached := (v_file_id = ANY(COALESCE(v_item.received_file_ids, '{}'::uuid[])));
    UPDATE ludy_finance.document_request_item
    SET received_file_ids = CASE
          WHEN v_already_attached THEN received_file_ids
          ELSE pg_catalog.array_append(received_file_ids, v_file_id)
        END,
        public_upload_count = GREATEST(public_upload_count, pg_catalog.cardinality(received_file_ids)) + 1,
        received_at = v_now,
        status = CASE WHEN status = 'pending' THEN 'received' ELSE status END
    WHERE org_id = v_req.org_id
      AND id = v_item.id;
  ELSE
    v_already_attached := (v_file_id = ANY(COALESCE(v_req.general_file_ids, '{}'::uuid[])));
  END IF;

  -- Always increment upload_count on every accepted upload to prevent repeat-upload amplification & side-channels (#9824).
  UPDATE ludy_finance.document_request
  SET upload_count = upload_count + 1,
      status = v_next_status,
      updated_at = v_now,
      general_file_ids = CASE
        WHEN p_item_id IS NOT NULL THEN general_file_ids
        WHEN v_already_attached THEN general_file_ids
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
    NULL,
    'finance.document_request.record_public_upload',
    ludy_kernel.uuid_v7(),
    'ok',
    'finance.document_request',
    v_req.id,
    p_sha256,
    pg_catalog.jsonb_build_object(
      'actor', 'finance.document_request_link',
      'requestId', v_req.id,
      'legalEntityId', v_req.legal_entity_id,
      'itemId', p_item_id,
      'fileId', v_file_id,
      'duplicate', v_duplicate,
      'alreadyAttached', v_already_attached,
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

-- migration-lint: cross-module preserve least-privilege EXECUTE grants on updated ludy_finance.document_request_public_record_upload (#13193).
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    -- migration-lint: cross-module revoke execute on updated ludy_finance.document_request_public_record_upload from all non-runner roles (#13193).
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module grant execute on updated ludy_finance.document_request_public_record_upload exclusively to ludy_app (#13193).
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) TO ludy_app;
