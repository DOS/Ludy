-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Audit R7-1 (#9824, parent #9823): Harden Finance public document-request upload links
-- (issuer role_assignment le_scope check, S3 generation refresh on deleted-original resurrection,
-- SHA-256 existence oracle & cross-entity attachment elimination, unconditional upload_count increment)
-- and add the missing partial index on ludy_finance.purchase_line (org_id, source_kind, source_id).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.document_request_item
  ADD COLUMN IF NOT EXISTS public_upload_count integer NOT NULL DEFAULT 0 CHECK (public_upload_count >= 0);

UPDATE ludy_finance.document_request_item
SET public_upload_count = pg_catalog.cardinality(received_file_ids)
WHERE public_upload_count < pg_catalog.cardinality(received_file_ids);

-- migration-lint: cross-module allow SECURITY DEFINER resurrection of original_deleted_at to refresh generation on re-upload (#9824)
CREATE OR REPLACE FUNCTION ludy_kernel.file_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF (NEW.id, NEW.sha256, NEW.storage_key, NEW.filename, NEW.content_type, NEW.size_bytes, NEW.source,
      NEW.created_by, NEW.created_at, NEW.duration_ms)
     IS DISTINCT FROM (OLD.id, OLD.sha256, OLD.storage_key, OLD.filename, OLD.content_type, OLD.size_bytes,
      OLD.source, OLD.created_by, OLD.created_at, OLD.duration_ms) THEN
    RAISE EXCEPTION 'FILE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a file reference (key, generation, sha256) never changes';
  END IF;
  IF NEW.generation IS DISTINCT FROM OLD.generation
     AND NOT (OLD.original_deleted_at IS NOT NULL
              AND NEW.original_deleted_at IS NULL
              AND NEW.generation IS NOT NULL
              AND pg_catalog.pg_has_role(CURRENT_USER, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
              AND pg_catalog.current_setting('ludy.file_generation_refresh', true) = '1') THEN
    RAISE EXCEPTION 'FILE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a file reference (key, generation, sha256) never changes';
  END IF;
  -- pg_trigger_depth() > 1: the update is the foreign key's own action (ON DELETE SET NULL), not a statement of a role.
  -- Today no other trigger updates a file; one that did would get the same right to clear the link (never to set it).
  IF NEW.inbound_message_id IS DISTINCT FROM OLD.inbound_message_id
     AND NOT (NEW.inbound_message_id IS NULL AND pg_catalog.pg_trigger_depth() > 1) THEN
    RAISE EXCEPTION 'FILE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'the mail a file came in is recorded once, and cleared only when the mail is deleted';
  END IF;
  IF (NEW.image_width, NEW.image_height) IS DISTINCT FROM (OLD.image_width, OLD.image_height)
     AND NOT (OLD.image_width IS NULL AND OLD.image_height IS NULL
              AND NEW.image_width IS NOT NULL AND NEW.image_height IS NOT NULL
              AND ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system') THEN
    RAISE EXCEPTION 'FILE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'an image size is recorded once, by the system';
  END IF;
  IF (NEW.held_until, NEW.hold_attempted_at, NEW.hold_attempts, NEW.hold_error)
     IS DISTINCT FROM (OLD.held_until, OLD.hold_attempted_at, OLD.hold_attempts, OLD.hold_error)
     AND NOT (ludy_kernel.ctx_actor_type() IS NOT DISTINCT FROM 'system'
              AND (OLD.held_until IS NULL OR coalesce(NEW.held_until >= OLD.held_until, false))) THEN
    RAISE EXCEPTION 'FILE_IMMUTABLE' USING ERRCODE = '42501', DETAIL = 'a retention hold is recorded by the system and never shortened';
  END IF;
  RETURN NEW;
END $$;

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
          AND (
            tm.role IN ('owner', 'admin')
            OR NOT EXISTS (
              SELECT 1
              FROM ludy_kernel.role_assignment ra
              WHERE ra.org_id = r.org_id
                AND ra.user_id = tm.user_id
            )
            OR EXISTS (
              SELECT 1
              FROM ludy_kernel.role_assignment ra
              WHERE ra.org_id = r.org_id
                AND ra.user_id = tm.user_id
                AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = r.legal_entity_id)
            )
          )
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
        AND (
          tm.role IN ('owner', 'admin')
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = r.org_id
              AND ra.user_id = tm.user_id
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = r.org_id
              AND ra.user_id = tm.user_id
              AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = r.legal_entity_id)
          )
        )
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
        'status', CASE WHEN i.status = 'pending' AND i.public_upload_count > 0 THEN 'received' ELSE i.status END,
        'receivedCount', GREATEST(pg_catalog.cardinality(i.received_file_ids), i.public_upload_count)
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
    'status', CASE WHEN v_req.status IN ('draft', 'sent') AND v_req.upload_count > 0 THEN 'partially_received' ELSE v_req.status END,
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
        AND (
          tm.role IN ('owner', 'admin')
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = r.org_id
              AND ra.user_id = tm.user_id
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_kernel.role_assignment ra
            WHERE ra.org_id = r.org_id
              AND ra.user_id = tm.user_id
              AND (ra.legal_entity_id IS NULL OR ra.legal_entity_id = r.legal_entity_id)
          )
        )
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
    IF v_existing_file.source NOT IN ('upload', 'email', 'social') THEN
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

      IF v_existing_file.source = 'social'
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

-- Track 3 index (#9824): avoid full-org scan in sales-order-settlement.ts
CREATE INDEX IF NOT EXISTS purchase_line_source_idx
  ON ludy_finance.purchase_line (org_id, source_kind, source_id)
  WHERE source_kind IS NOT NULL;

-- migration-lint: cross-module revoke PUBLIC/role execute on updated ludy_kernel.file_guard trigger function
REVOKE ALL ON FUNCTION ludy_kernel.file_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.public_page_org(text, text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_view(text) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) FROM %I', r.rolname);
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_finance.public_page_org(text, text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_view(text) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_preflight(text, uuid) TO ludy_app;
GRANT EXECUTE ON FUNCTION ludy_finance.document_request_public_record_upload(text, uuid, text, text, integer, text, text, text) TO ludy_app;
