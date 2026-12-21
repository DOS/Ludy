-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Wave 36A follow-up (#11080):
--   1. Add SECURITY DEFINER ludy_projects.work_order_public_delete_attachment(text, uuid)
--      allowing a subcontractor with an active magic-link token to remove an unsubmitted
--      pending attachment (submission_id IS NULL) before submitting, returning storage_key
--      for immediate blob cleanup while the AFTER DELETE trigger also enqueues async cleanup.
--   2. Align row lock order across public work-order write definers
--      (work_order_public_delete_attachment, work_order_public_record_attachment,
--      work_order_public_submit) to lock ludy_projects.project FOR KEY SHARE before locking
--      ludy_projects.project_work_order FOR UPDATE, matching projects.work_order.accept and
--      projects.project.archive to eliminate cross-path deadlock retries.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. SECURITY DEFINER: ludy_projects.work_order_public_delete_attachment(text, uuid)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_delete_attachment(
  p_token_hash text,
  p_attachment_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid;
  v_project_id uuid;
  v_wo_id uuid;
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_att ludy_projects.project_work_order_attachment;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_attachment_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Unlocked pre-check avoids acquiring row locks for unknown, revoked, expired, or closed links.
  SELECT wo.org_id, wo.project_id, wo.id
  INTO v_org_id, v_project_id, v_wo_id
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash
    AND wo.link_revoked_at IS NULL
    AND (wo.link_expires_at IS NULL OR wo.link_expires_at > v_now)
    AND wo.status IN ('sent', 'submitted', 'revision_requested');

  IF v_wo_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock project FOR KEY SHARE before project_work_order FOR UPDATE to match
  -- projects.work_order.accept and projects.project.archive lock acquisition order.
  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_org_id
    AND p.id = v_project_id
    AND p.is_template = false
    AND p.status <> 'archived'
  FOR KEY SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.org_id = v_org_id
    AND wo.project_id = v_project_id
    AND wo.id = v_wo_id
    AND wo.token_hash = p_token_hash
  FOR UPDATE;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= v_now)
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('projects.wo.attach:' || v_wo.org_id::text || ':' || v_wo.id::text, 0)
  );

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã đóng, không thể xóa tệp đính kèm'
    );
  END IF;

  SELECT a.* INTO v_att
  FROM ludy_projects.project_work_order_attachment a
  WHERE a.org_id = v_wo.org_id
    AND a.project_id = v_wo.project_id
    AND a.work_order_id = v_wo.id
    AND a.id = p_attachment_id
  FOR UPDATE;

  IF v_att.id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'PROJECT_WORK_ORDER_ATTACHMENT_NOT_FOUND',
      'httpStatus', 404,
      'message', 'Không tìm thấy tệp đính kèm này'
    );
  END IF;

  IF v_att.submission_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_INVALID',
      'httpStatus', 409,
      'message', 'Tệp đính kèm đã gắn với vòng nộp trước nên không thể xóa'
    );
  END IF;

  DELETE FROM ludy_projects.project_work_order_attachment a
  WHERE a.org_id = v_wo.org_id
    AND a.project_id = v_wo.project_id
    AND a.work_order_id = v_wo.id
    AND a.id = v_att.id
    AND a.submission_id IS NULL;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'attachmentId', v_att.id,
    'storageKey', v_att.storage_key
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_delete_attachment(text, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_delete_attachment(text, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_delete_attachment(text, uuid) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 2. SECURITY DEFINER: ludy_projects.work_order_public_record_attachment(...)
--    Aligns lock order to project FOR KEY SHARE -> project_work_order FOR UPDATE.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_record_attachment(
  p_token_hash text,
  p_attachment_id uuid,
  p_filename text,
  p_content_type text,
  p_size_bytes integer,
  p_sha256 text,
  p_storage_key text,
  p_ip_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid;
  v_project_id uuid;
  v_wo_id uuid;
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_pending_count integer;
  v_total_count integer;
  v_filename text;
  v_now timestamptz := pg_catalog.now();
  v_expected_key text;
  v_inserted ludy_projects.project_work_order_attachment;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_attachment_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Unlocked pre-check avoids acquiring row locks for unknown, revoked, expired, or closed links.
  SELECT wo.org_id, wo.project_id, wo.id
  INTO v_org_id, v_project_id, v_wo_id
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash
    AND wo.link_revoked_at IS NULL
    AND (wo.link_expires_at IS NULL OR wo.link_expires_at > v_now)
    AND wo.status IN ('sent', 'submitted', 'revision_requested');

  IF v_wo_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock project FOR KEY SHARE before project_work_order FOR UPDATE to match
  -- projects.work_order.accept and projects.project.archive lock acquisition order.
  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_org_id
    AND p.id = v_project_id
    AND p.is_template = false
    AND p.status <> 'archived'
  FOR KEY SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.org_id = v_org_id
    AND wo.project_id = v_project_id
    AND wo.id = v_wo_id
    AND wo.token_hash = p_token_hash
  FOR UPDATE;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= v_now)
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('projects.wo.attach:' || v_wo.org_id::text || ':' || v_wo.id::text, 0)
  );

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã đóng, không thể tải thêm tệp'
    );
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE a.submission_id IS NULL),
    pg_catalog.count(*)
  INTO v_pending_count, v_total_count
  FROM ludy_projects.project_work_order_attachment a
  WHERE a.org_id = v_wo.org_id
    AND a.project_id = v_wo.project_id
    AND a.work_order_id = v_wo.id;

  IF v_pending_count >= 5 OR v_total_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_LIMIT',
      'httpStatus', 422,
      'message', 'Đã đạt giới hạn số lượng tệp đính kèm cho lệnh giao việc này'
    );
  END IF;

  v_filename := pg_catalog.btrim(COALESCE(p_filename, ''));
  v_expected_key := 'projects/' || v_wo.org_id::text || '/' || p_attachment_id::text;

  IF pg_catalog.char_length(v_filename) < 1 OR pg_catalog.char_length(v_filename) > 255
     OR p_content_type NOT IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'application/zip')
     OR p_size_bytes IS NULL OR p_size_bytes < 1 OR p_size_bytes > 10485760
     OR p_sha256 IS NULL OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR p_storage_key IS DISTINCT FROM v_expected_key
     OR p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin tệp đính kèm không hợp lệ'
    );
  END IF;

  INSERT INTO ludy_projects.project_work_order_attachment (
    org_id,
    id,
    work_order_id,
    project_id,
    submission_id,
    filename,
    content_type,
    size_bytes,
    sha256,
    storage_key,
    uploader_ip_hash,
    tainted,
    created_at,
    updated_at
  )
  VALUES (
    v_wo.org_id,
    p_attachment_id,
    v_wo.id,
    v_wo.project_id,
    NULL,
    v_filename,
    p_content_type,
    p_size_bytes,
    p_sha256,
    p_storage_key,
    p_ip_hash,
    true,
    v_now,
    v_now
  )
  RETURNING * INTO v_inserted;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'attachment', pg_catalog.jsonb_build_object(
      'id', v_inserted.id,
      'workOrderId', v_inserted.work_order_id,
      'submissionId', v_inserted.submission_id,
      'filename', v_inserted.filename,
      'contentType', v_inserted.content_type,
      'sizeBytes', v_inserted.size_bytes,
      'createdAt', v_inserted.created_at
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_record_attachment(text, uuid, text, text, integer, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER: ludy_projects.work_order_public_submit(...)
--    Aligns lock order to project FOR KEY SHARE -> project_work_order FOR UPDATE.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.work_order_public_submit(
  p_token_hash text,
  p_claimed_amount numeric,
  p_delivery_note text,
  p_deliverable_links jsonb,
  p_bank_info jsonb,
  p_invoice_ref text,
  p_submitter_name text,
  p_attachment_ids uuid[],
  p_ip_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid;
  v_project_id uuid;
  v_wo_id uuid;
  v_wo ludy_projects.project_work_order;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_now timestamptz := pg_catalog.now();
  v_next_round integer;
  v_links jsonb;
  v_note text;
  v_invoice_ref text;
  v_submitter_name text;
  v_dedup_att_ids uuid[];
  v_att_requested integer;
  v_att_matched integer;
  v_sub ludy_projects.project_work_order_submission;
  v_linked_ids uuid[];
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  -- Unlocked pre-check avoids acquiring row locks for unknown, revoked, expired, or closed links.
  SELECT wo.org_id, wo.project_id, wo.id
  INTO v_org_id, v_project_id, v_wo_id
  FROM ludy_projects.project_work_order wo
  WHERE wo.token_hash = p_token_hash
    AND wo.link_revoked_at IS NULL
    AND (wo.link_expires_at IS NULL OR wo.link_expires_at > v_now)
    AND wo.status IN ('sent', 'submitted', 'revision_requested');

  IF v_wo_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock project FOR KEY SHARE before project_work_order FOR UPDATE to match
  -- projects.work_order.accept and projects.project.archive lock acquisition order.
  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_org_id
    AND p.id = v_project_id
    AND p.is_template = false
    AND p.status <> 'archived'
  FOR KEY SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT wo.* INTO v_wo
  FROM ludy_projects.project_work_order wo
  WHERE wo.org_id = v_org_id
    AND wo.project_id = v_project_id
    AND wo.id = v_wo_id
    AND wo.token_hash = p_token_hash
  FOR UPDATE;

  IF v_wo.id IS NULL
     OR v_wo.link_revoked_at IS NOT NULL
     OR (v_wo.link_expires_at IS NOT NULL AND v_wo.link_expires_at <= v_now)
     OR v_wo.status NOT IN ('sent', 'submitted', 'revision_requested') THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_wo.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_wo.org_id
    AND tm.user_id = v_wo.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_wo.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_wo.org_id
         AND pm.project_id = v_wo.project_id
         AND pm.user_id = v_wo.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_wo.status NOT IN ('sent', 'revision_requested') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_NOT_SUBMITTABLE',
      'httpStatus', 409,
      'message', 'Lệnh giao việc hiện đang chờ duyệt hoặc đã hoàn tất'
    );
  END IF;

  IF p_claimed_amount IS NULL
     OR p_claimed_amount <= 0
     OR p_claimed_amount > 999999999999.9999
     OR pg_catalog.round(p_claimed_amount, 4) <= 0
     OR p_claimed_amount <> pg_catalog.round(p_claimed_amount, 4) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Số tiền đề nghị thanh toán phải lớn hơn 0 và tối đa 4 chữ số thập phân'
    );
  END IF;

  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Dữ liệu yêu cầu không hợp lệ'
    );
  END IF;

  v_links := COALESCE(p_deliverable_links, '[]'::jsonb);
  IF pg_catalog.jsonb_typeof(v_links) <> 'array' OR pg_catalog.jsonb_array_length(v_links) > 10 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Danh sách liên kết bàn giao không hợp lệ'
    );
  END IF;

  IF p_bank_info IS NOT NULL AND pg_catalog.jsonb_typeof(p_bank_info) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Thông tin tài khoản ngân hàng không hợp lệ'
    );
  END IF;

  v_note := NULLIF(pg_catalog.btrim(COALESCE(p_delivery_note, '')), '');
  IF v_note IS NOT NULL AND pg_catalog.char_length(v_note) > 4000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Ghi chú bàn giao vượt quá 4.000 ký tự'
    );
  END IF;

  v_invoice_ref := NULLIF(pg_catalog.btrim(COALESCE(p_invoice_ref, '')), '');
  IF v_invoice_ref IS NOT NULL AND pg_catalog.char_length(v_invoice_ref) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Số hóa đơn/chứng từ vượt quá 120 ký tự'
    );
  END IF;

  v_submitter_name := NULLIF(pg_catalog.btrim(COALESCE(p_submitter_name, '')), '');
  IF v_submitter_name IS NOT NULL AND pg_catalog.char_length(v_submitter_name) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tên người nộp vượt quá 120 ký tự'
    );
  END IF;

  SELECT COALESCE(MAX(s.round_no), 0) + 1 INTO v_next_round
  FROM ludy_projects.project_work_order_submission s
  WHERE s.org_id = v_wo.org_id
    AND s.project_id = v_wo.project_id
    AND s.work_order_id = v_wo.id;

  IF v_next_round > 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_MAX_ROUNDS',
      'httpStatus', 422,
      'message', 'Đã đạt số vòng nộp bàn giao tối đa cho lệnh giao việc này'
    );
  END IF;

  v_dedup_att_ids := ARRAY(
    SELECT DISTINCT x
    FROM pg_catalog.unnest(COALESCE(p_attachment_ids, ARRAY[]::uuid[])) AS x
    WHERE x IS NOT NULL
  );
  v_att_requested := COALESCE(pg_catalog.cardinality(v_dedup_att_ids), 0);
  IF v_att_requested > 5 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_wo.org_id,
      'status', 'error',
      'code', 'WORK_ORDER_ATTACHMENT_LIMIT',
      'httpStatus', 422,
      'message', 'Tối đa 5 tệp đính kèm cho mỗi lần nộp bàn giao'
    );
  END IF;

  IF v_att_requested > 0 THEN
    SELECT pg_catalog.count(*) INTO v_att_matched
    FROM ludy_projects.project_work_order_attachment a
    WHERE a.org_id = v_wo.org_id
      AND a.project_id = v_wo.project_id
      AND a.work_order_id = v_wo.id
      AND a.submission_id IS NULL
      AND a.id = ANY (v_dedup_att_ids);

    IF v_att_matched <> v_att_requested THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_wo.org_id,
        'status', 'error',
        'code', 'WORK_ORDER_ATTACHMENT_INVALID',
        'httpStatus', 422,
        'message', 'Tệp đính kèm không hợp lệ hoặc đã gắn với vòng nộp trước'
      );
    END IF;
  END IF;

  INSERT INTO ludy_projects.project_work_order_submission (
    org_id,
    work_order_id,
    project_id,
    round_no,
    claimed_amount,
    delivery_note,
    deliverable_links,
    bank_info,
    invoice_ref,
    submitter_name,
    tainted,
    ip_hash,
    decision,
    created_at,
    updated_at
  )
  VALUES (
    v_wo.org_id,
    v_wo.id,
    v_wo.project_id,
    v_next_round,
    p_claimed_amount,
    v_note,
    v_links,
    p_bank_info,
    v_invoice_ref,
    v_submitter_name,
    true,
    p_ip_hash,
    'pending',
    v_now,
    v_now
  )
  RETURNING * INTO v_sub;

  IF v_att_requested > 0 THEN
    WITH linked AS (
      UPDATE ludy_projects.project_work_order_attachment a
         SET submission_id = v_sub.id,
             updated_at = v_now
       WHERE a.org_id = v_wo.org_id
         AND a.project_id = v_wo.project_id
         AND a.work_order_id = v_wo.id
         AND a.submission_id IS NULL
         AND a.id = ANY (v_dedup_att_ids)
       RETURNING a.id
    )
    SELECT COALESCE(pg_catalog.array_agg(id ORDER BY id), ARRAY[]::uuid[])
      INTO v_linked_ids
      FROM linked;
  ELSE
    v_linked_ids := ARRAY[]::uuid[];
  END IF;

  UPDATE ludy_projects.project_work_order
     SET status = 'submitted',
         updated_at = v_now
   WHERE org_id = v_wo.org_id
     AND id = v_wo.id;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_wo.org_id,
    'projectId', v_wo.project_id,
    'workOrderId', v_wo.id,
    'workOrderStatus', 'submitted',
    'submission', pg_catalog.jsonb_build_object(
      'id', v_sub.id,
      'roundNo', v_sub.round_no,
      'claimedAmount', v_sub.claimed_amount::text,
      'deliveryNote', v_sub.delivery_note,
      'deliverableLinks', v_sub.deliverable_links,
      'hasBankInfo', (v_sub.bank_info IS NOT NULL),
      'invoiceRef', v_sub.invoice_ref,
      'submitterName', v_sub.submitter_name,
      'decision', v_sub.decision,
      'createdAt', v_sub.created_at
    ),
    'linkedAttachmentIds', pg_catalog.to_jsonb(v_linked_ids)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.work_order_public_submit(text, numeric, text, jsonb, jsonb, text, text, uuid[], text) TO ludy_app;
