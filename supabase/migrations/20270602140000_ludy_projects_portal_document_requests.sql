-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 32B Slice 1 (#10250): Client Portal Document Requests & Safe Tainted Upload Engine.
--   1. Creates ludy_projects.portal_document_request (PRIMARY KEY (org_id, id), apply_tenant_rls,
--      RESTRICTIVE briefing_sealed_closed, RESTRICTIVE project_visibility, RESTRICTIVE FOR SELECT
--      limited to user/system, tainted = true CHECK, composite FKs, and blob cleanup trigger).
--   2. Adds SECURITY DEFINER RPCs ludy_projects.portal_document_request_preflight(text, uuid, text)
--      and ludy_projects.portal_document_request_record_upload(text, uuid, text, text, text, text,
--      bigint, text, text, text) enforcing ludy_kernel.org_app_on + active creator + optional OTP.
--   3. Extends ludy_projects.portal_link_open_v2(text, text) to return documentRequests (omitting
--      storage_key, sha256, and uploader_email_hash), leaving v1 portal_link_open untouched (#8758).
--   4. Restates ludy_kernel.org_purge(integer) to delete ludy_projects.portal_document_request
--      before ludy_projects.portal_link and collect uploaded storage_key values for blob sweep.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_projects.portal_document_request
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_projects.portal_document_request (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  project_id uuid NOT NULL,
  portal_link_id uuid NOT NULL,
  portal_task_id uuid,
  title text NOT NULL CHECK (
    pg_catalog.length(title) BETWEEN 1 AND 200
    AND title = pg_catalog.btrim(title)
  ),
  description text CHECK (
    description IS NULL
    OR pg_catalog.length(description) <= 2000
  ),
  due_on date,
  status text NOT NULL DEFAULT 'requested' CHECK (
    status IN ('requested', 'uploaded', 'accepted', 'reupload_requested')
  ),
  reupload_note text CHECK (
    reupload_note IS NULL
    OR pg_catalog.length(reupload_note) <= 1000
  ),
  storage_key text CHECK (
    storage_key IS NULL
    OR storage_key ~ ('^projects/' || org_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
  ),
  filename text CHECK (
    filename IS NULL
    OR (
      pg_catalog.length(filename) BETWEEN 1 AND 255
      AND filename = pg_catalog.btrim(filename)
    )
  ),
  content_type text CHECK (
    content_type IS NULL
    OR pg_catalog.length(content_type) BETWEEN 1 AND 200
  ),
  size_bytes bigint CHECK (
    size_bytes IS NULL
    OR size_bytes BETWEEN 1 AND 10485760
  ),
  sha256 text CHECK (
    sha256 IS NULL
    OR sha256 ~ '^[0-9a-f]{64}$'
  ),
  uploaded_at timestamptz,
  uploader_name text CHECK (
    uploader_name IS NULL
    OR pg_catalog.length(uploader_name) <= 120
  ),
  uploader_email_hash text CHECK (
    uploader_email_hash IS NULL
    OR uploader_email_hash ~ '^[0-9a-f]{64}$'
  ),
  tainted boolean NOT NULL DEFAULT true CHECK (tainted = true),
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT portal_document_request_storage_key_uq UNIQUE (storage_key),
  CONSTRAINT portal_document_request_project_fk
    FOREIGN KEY (org_id, project_id)
    REFERENCES ludy_projects.project (org_id, id) ON DELETE CASCADE,
  CONSTRAINT portal_document_request_link_fk
    FOREIGN KEY (org_id, project_id, portal_link_id)
    REFERENCES ludy_projects.portal_link (org_id, project_id, id) ON DELETE CASCADE,
  CONSTRAINT portal_document_request_portal_task_fk
    FOREIGN KEY (org_id, portal_link_id, portal_task_id)
    REFERENCES ludy_projects.portal_task (org_id, portal_link_id, id) ON DELETE SET NULL (portal_task_id),
  CONSTRAINT portal_document_request_upload_fields_chk CHECK (
    (
      storage_key IS NULL
      AND filename IS NULL
      AND content_type IS NULL
      AND size_bytes IS NULL
      AND sha256 IS NULL
      AND uploaded_at IS NULL
    )
    OR (
      storage_key IS NOT NULL
      AND filename IS NOT NULL
      AND content_type IS NOT NULL
      AND size_bytes IS NOT NULL
      AND sha256 IS NOT NULL
      AND uploaded_at IS NOT NULL
    )
  ),
  CONSTRAINT portal_document_request_status_upload_chk CHECK (
    (status = 'requested' AND storage_key IS NULL)
    OR (status IN ('uploaded', 'accepted', 'reupload_requested') AND storage_key IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS portal_document_request_link_idx
  ON ludy_projects.portal_document_request (org_id, project_id, portal_link_id, created_at, id);

CREATE INDEX IF NOT EXISTS portal_document_request_project_idx
  ON ludy_projects.portal_document_request (org_id, project_id, status, created_at);

CREATE INDEX IF NOT EXISTS portal_document_request_task_idx
  ON ludy_projects.portal_document_request (org_id, portal_link_id, portal_task_id)
  WHERE portal_task_id IS NOT NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_projects.portal_document_request');

DROP POLICY IF EXISTS briefing_sealed_closed ON ludy_projects.portal_document_request;
CREATE POLICY briefing_sealed_closed ON ludy_projects.portal_document_request
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing')
  WITH CHECK (((SELECT ludy_kernel.ctx_verified()) ->> 'kind') IS DISTINCT FROM 'member_briefing');

DROP POLICY IF EXISTS project_visibility ON ludy_projects.portal_document_request;
CREATE POLICY project_visibility ON ludy_projects.portal_document_request
  AS RESTRICTIVE FOR ALL TO ludy_tenant
  USING (
    (SELECT ludy_projects.actor_bypasses_private_projects())
    OR ludy_projects.project_visible(org_id, project_id)
  )
  WITH CHECK (ludy_projects.project_visible(org_id, project_id));

DROP POLICY IF EXISTS portal_document_request_select ON ludy_projects.portal_document_request;
CREATE POLICY portal_document_request_select ON ludy_projects.portal_document_request
  AS RESTRICTIVE FOR SELECT TO ludy_tenant
  USING ((SELECT ludy_kernel.ctx_actor_type()) IN ('user', 'system'));

-- ---------------------------------------------------------------------------
-- 2. Blob cleanup trigger: enqueue replaced or deleted storage keys into
--    ludy_projects.task_attachment_blob_cleanup (reusing existing worker sweep)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_document_request_enqueue_cleanup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.storage_key IS NOT NULL THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.storage_key IS NOT NULL AND OLD.storage_key IS DISTINCT FROM NEW.storage_key THEN
      INSERT INTO ludy_projects.task_attachment_blob_cleanup (org_id, storage_key, not_before)
      VALUES (OLD.org_id, OLD.storage_key, pg_catalog.now())
      ON CONFLICT (storage_key) DO NOTHING;
    END IF;
    RETURN NEW;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_enqueue_cleanup()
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_enqueue_cleanup() FROM %I', r.rolname);
  END LOOP;
END $$;

DROP TRIGGER IF EXISTS portal_document_request_enqueue_cleanup ON ludy_projects.portal_document_request;
CREATE TRIGGER portal_document_request_enqueue_cleanup
  AFTER DELETE OR UPDATE OF storage_key ON ludy_projects.portal_document_request
  FOR EACH ROW EXECUTE FUNCTION ludy_projects.portal_document_request_enqueue_cleanup();

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER: ludy_projects.portal_document_request_preflight
--    Validates token, org_app_on, active creator, private-project visibility,
--    optional OTP, and uploadable request status before storing blob bytes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_document_request_preflight(
  p_token_hash text,
  p_request_id uuid,
  p_otp_email_hash text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_req ludy_projects.portal_document_request;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_verified boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_otp_email_hash IS NOT NULL AND p_otp_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_otp_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Cần xác thực email trước khi tải tài liệu lên'
      );
    END IF;
  END IF;

  SELECT r.* INTO v_req
  FROM ludy_projects.portal_document_request r
  WHERE r.org_id = v_link.org_id
    AND r.project_id = v_link.project_id
    AND r.portal_link_id = v_link.id
    AND r.id = p_request_id;
  IF v_req.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_req.status = 'accepted' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'DOC_REQUEST_ALREADY_ACCEPTED',
      'httpStatus', 409,
      'message', 'Tài liệu này đã được chấp nhận'
    );
  END IF;

  IF v_req.status = 'uploaded' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'DOC_REQUEST_ALREADY_UPLOADED',
      'httpStatus', 409,
      'message', 'Tài liệu này đã được tải lên và đang chờ kiểm duyệt'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'projectId', v_link.project_id,
    'portalLinkId', v_link.id,
    'requestId', v_req.id,
    'status', 'ok'
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_preflight(text, uuid, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_preflight(text, uuid, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_document_request_preflight(text, uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. SECURITY DEFINER: ludy_projects.portal_document_request_record_upload
--    Atomically locks the request row, re-verifies all portal/OTP invariants,
--    and records tainted upload metadata (firing blob cleanup on reupload).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_document_request_record_upload(
  p_token_hash text,
  p_request_id uuid,
  p_otp_email_hash text,
  p_storage_key text,
  p_filename text,
  p_content_type text,
  p_size_bytes bigint,
  p_sha256 text,
  p_uploader_name text,
  p_uploader_email_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_req ludy_projects.portal_document_request;
  v_updated ludy_projects.portal_document_request;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_verified boolean := false;
  v_filename text;
  v_uploader_name text;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_request_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash
  FOR SHARE;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN NULL;
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_otp_email_hash IS NOT NULL AND p_otp_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_otp_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_link.org_id,
        'status', 'error',
        'code', 'PORTAL_OTP_REQUIRED',
        'httpStatus', 403,
        'message', 'Cần xác thực email trước khi tải tài liệu lên'
      );
    END IF;
  END IF;

  SELECT r.* INTO v_req
  FROM ludy_projects.portal_document_request r
  WHERE r.org_id = v_link.org_id
    AND r.project_id = v_link.project_id
    AND r.portal_link_id = v_link.id
    AND r.id = p_request_id
  FOR UPDATE;
  IF v_req.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_req.status = 'accepted' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'DOC_REQUEST_ALREADY_ACCEPTED',
      'httpStatus', 409,
      'message', 'Tài liệu này đã được chấp nhận'
    );
  END IF;

  IF v_req.status = 'uploaded' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'DOC_REQUEST_ALREADY_UPLOADED',
      'httpStatus', 409,
      'message', 'Tài liệu này đã được tải lên và đang chờ kiểm duyệt'
    );
  END IF;

  v_filename := pg_catalog.btrim(COALESCE(p_filename, ''));
  IF p_storage_key IS NULL
     OR p_storage_key !~ ('^projects/' || v_link.org_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
     OR pg_catalog.length(v_filename) NOT BETWEEN 1 AND 255
     OR p_content_type IS NULL
     OR pg_catalog.length(p_content_type) NOT BETWEEN 1 AND 200
     OR p_size_bytes IS NULL
     OR p_size_bytes NOT BETWEEN 1 AND 10485760
     OR p_sha256 IS NULL
     OR p_sha256 !~ '^[0-9a-f]{64}$'
     OR (p_uploader_email_hash IS NOT NULL AND p_uploader_email_hash !~ '^[0-9a-f]{64}$') THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'INVALID_UPLOAD_METADATA',
      'httpStatus', 400,
      'message', 'Thông tin tệp tải lên không hợp lệ'
    );
  END IF;

  v_uploader_name := NULLIF(pg_catalog.btrim(COALESCE(p_uploader_name, '')), '');
  IF v_uploader_name IS NOT NULL AND pg_catalog.length(v_uploader_name) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_link.org_id,
      'status', 'error',
      'code', 'INVALID_UPLOADER_NAME',
      'httpStatus', 400,
      'message', 'Tên người gửi không vượt quá 120 ký tự'
    );
  END IF;

  UPDATE ludy_projects.portal_document_request r
     SET status = 'uploaded',
         reupload_note = NULL,
         storage_key = p_storage_key,
         filename = v_filename,
         content_type = p_content_type,
         size_bytes = p_size_bytes,
         sha256 = p_sha256,
         uploaded_at = v_now,
         uploader_name = v_uploader_name,
         uploader_email_hash = p_uploader_email_hash,
         tainted = true,
         reviewed_by = NULL,
         reviewed_at = NULL,
         updated_at = v_now
   WHERE r.org_id = v_req.org_id
     AND r.id = v_req.id
  RETURNING r.* INTO v_updated;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_link.org_id,
    'status', 'ok',
    'documentRequest', pg_catalog.jsonb_build_object(
      'id', v_updated.id,
      'portalTaskId', v_updated.portal_task_id,
      'title', v_updated.title,
      'description', v_updated.description,
      'dueOn', CASE
        WHEN v_updated.due_on IS NOT NULL THEN pg_catalog.to_char(v_updated.due_on, 'YYYY-MM-DD')
        ELSE NULL
      END,
      'status', v_updated.status,
      'reuploadNote', v_updated.reupload_note,
      'filename', v_updated.filename,
      'contentType', v_updated.content_type,
      'sizeBytes', v_updated.size_bytes,
      'uploadedAt', pg_catalog.to_char(v_updated.uploaded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'uploaderName', v_updated.uploader_name,
      'tainted', v_updated.tainted,
      'createdAt', pg_catalog.to_char(v_updated.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_record_upload(text, uuid, text, text, text, text, bigint, text, text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_document_request_record_upload(text, uuid, text, text, text, text, bigint, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_document_request_record_upload(text, uuid, text, text, text, text, bigint, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. SECURITY DEFINER: ludy_projects.portal_link_open_v2(text, text)
--    Adds documentRequests (omitting storage_key, sha256, uploader_email_hash).
--    Leaves v1 portal_link_open(text, text) untouched (#8758).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_projects.portal_link_open_v2(
  p_token_hash text,
  p_verified_email_hash text DEFAULT NULL
) RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_projects.portal_link;
  v_org_name text;
  v_org_slug text;
  v_project_visibility text;
  v_project_owner uuid;
  v_project_status text;
  v_creator_role text;
  v_creator_whole_org boolean;
  v_brand jsonb := NULL;
  v_tasks jsonb;
  v_milestones jsonb;
  v_updates jsonb;
  v_feedback jsonb;
  v_deliverables jsonb;
  v_doc_requests jsonb;
  v_intake_form jsonb := NULL;
  v_esign_acceptance jsonb := NULL;
  v_verified boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_projects.portal_link l
  WHERE l.token_hash = p_token_hash;

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN;
  END IF;

  SELECT t.name, t.slug INTO v_org_name, v_org_slug
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT p.visibility, p.owner_user_id, p.status
  INTO v_project_visibility, v_project_owner, v_project_status
  FROM ludy_projects.project p
  WHERE p.org_id = v_link.org_id
    AND p.id = v_link.project_id
    AND p.is_template = false;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_link.org_id
    AND tm.user_id = v_link.created_by;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_creator_whole_org := (
    v_creator_role IN ('owner', 'admin')
    OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
    )
    OR EXISTS (
      SELECT 1
      FROM ludy_kernel.role_assignment ra
      WHERE ra.org_id = v_link.org_id
        AND ra.user_id = v_link.created_by
        AND ra.legal_entity_id IS NULL
    )
  );

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_link.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_link.org_id
         AND pm.project_id = v_link.project_id
         AND pm.user_id = v_link.created_by
     ) THEN
    RETURN;
  END IF;

  IF v_link.brand_name IS NOT NULL
     OR v_link.brand_logo IS NOT NULL
     OR v_link.brand_accent IS NOT NULL
     OR v_link.hide_brand_footer = true THEN
    v_brand := pg_catalog.jsonb_build_object(
      'name', v_link.brand_name,
      'logo', v_link.brand_logo,
      'accent', v_link.brand_accent,
      'hideCrove', v_link.hide_brand_footer
    );
  END IF;

  IF v_link.allowed_emails IS NOT NULL AND pg_catalog.cardinality(v_link.allowed_emails) > 0 THEN
    IF p_verified_email_hash IS NOT NULL AND p_verified_email_hash ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(v_link.allowed_emails) AS ae
        WHERE ludy_projects.portal_email_sha256(ae) = p_verified_email_hash
      )
      INTO v_verified;
    END IF;
    IF NOT v_verified THEN
      RETURN QUERY SELECT pg_catalog.jsonb_build_object(
        'requiresEmailOtp', true,
        'org', pg_catalog.left(v_org_name, 200),
        'brand', v_brand,
        'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      );
      RETURN;
    END IF;
  END IF;

  -- Check for an already-existing active public eSign acceptance link on org-visible projects only
  -- (never mints tokens or exposes private/internal sign links; requires sign app active).
  IF v_project_visibility = 'org' AND ludy_kernel.org_app_on(v_link.org_id, 'sign') THEN
    SELECT pg_catalog.jsonb_build_object(
      'url', s.url,
      'title', s.title,
      'kind', s.kind
    )
    INTO v_esign_acceptance
    FROM (
      SELECT
        '/-/sign/p/' || v_org_slug AS url,
        pg_catalog.left(tpl.title, 200) AS title,
        'public_hub'::text AS kind,
        1 AS ord,
        e.updated_at AS sort_at
      FROM ludy_sign.envelope e
      JOIN ludy_sign.template_direct_link tdl
        ON tdl.org_id = e.org_id
       AND tdl.id = e.direct_link_id
       AND tdl.enabled = true
       AND tdl.revoked_at IS NULL
       AND tdl.listed_on_public_hub = true
       AND (tdl.expires_at IS NULL OR tdl.expires_at > pg_catalog.now())
       AND (tdl.max_uses IS NULL OR tdl.uses_count < tdl.max_uses)
      JOIN ludy_sign.template tpl
        ON tpl.org_id = tdl.org_id
       AND tpl.id = tdl.template_id
       AND tpl.archived_at IS NULL
       AND tpl.status = 'active'
       AND tpl.inspect_status = 'passed'
      WHERE e.org_id = v_link.org_id
        AND e.source_kind = 'project_acceptance'
        AND e.source_id = v_link.project_id
        AND e.status IN ('sent', 'in_progress', 'completed')
      UNION ALL
      SELECT
        '/-/sign/verify#code=' || e.certificate_code AS url,
        pg_catalog.left(e.title, 200) AS title,
        'verify'::text AS kind,
        2 AS ord,
        e.updated_at AS sort_at
      FROM ludy_sign.envelope e
      WHERE e.org_id = v_link.org_id
        AND e.source_kind = 'project_acceptance'
        AND e.source_id = v_link.project_id
        AND e.status = 'completed'
        AND e.certificate_code IS NOT NULL
        AND pg_catalog.btrim(e.certificate_code) <> ''
    ) s
    ORDER BY s.ord ASC, s.sort_at DESC
    LIMIT 1;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      CASE
        WHEN pg_catalog.jsonb_array_length(r.custom_fields) > 0 THEN
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'summary', r.summary,
            'status', r.status,
            'due', r.due,
            'milestoneId', r.milestone_id,
            'latestVerdict', r.latest_verdict,
            'customFields', r.custom_fields
          )
        ELSE
          pg_catalog.jsonb_build_object(
            'id', r.id,
            'title', r.title,
            'summary', r.summary,
            'status', r.status,
            'due', r.due,
            'milestoneId', r.milestone_id,
            'latestVerdict', r.latest_verdict
          )
      END
      ORDER BY r.sort_order ASC, r.created_at ASC, r.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_tasks
  FROM (
    SELECT
      pt.id,
      CASE
        WHEN m.from_meeting THEN pt.client_title
        ELSE COALESCE(pt.client_title, t.title)
      END AS title,
      pt.client_summary AS summary,
      t.status,
      CASE
        WHEN v_link.show_due_date AND t.due IS NOT NULL
          THEN pg_catalog.to_char(t.due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL
      END AS due,
      pjt.milestone_id,
      (
        SELECT pf.verdict
        FROM ludy_projects.portal_feedback pf
        WHERE pf.org_id = v_link.org_id
          AND pf.portal_link_id = v_link.id
          AND pf.project_id = v_link.project_id
          AND pf.portal_task_id = pt.id
        ORDER BY pf.created_at DESC, pf.id DESC
        LIMIT 1
      ) AS latest_verdict,
      COALESCE(
        (
          SELECT pg_catalog.jsonb_agg(
            pg_catalog.jsonb_build_object(
              'fieldId', pcf.id,
              'key', pcf.key,
              'name', pcf.name,
              'fieldType', pcf.field_type,
              'textValue', CASE
                WHEN pcf.field_type = 'text' THEN ptfv.text_value
                WHEN pcf.field_type = 'url' AND ptfv.text_value ~* '^https?://' THEN ptfv.text_value
                ELSE NULL
              END,
              'numericValue', CASE
                WHEN pcf.field_type IN ('number', 'money') AND ptfv.numeric_value IS NOT NULL
                  THEN pg_catalog.regexp_replace(ptfv.numeric_value::text, '(\.\d*?[1-9])0+$|\.0+$', '\1')
                ELSE NULL
              END,
              'currencyCode', CASE
                WHEN pcf.field_type = 'money' THEN ptfv.currency_code
                ELSE NULL
              END,
              'dateValue', CASE
                WHEN pcf.field_type = 'date' AND ptfv.date_value IS NOT NULL
                  THEN pg_catalog.to_char(ptfv.date_value, 'YYYY-MM-DD')
                ELSE NULL
              END,
              'boolValue', CASE
                WHEN pcf.field_type = 'checkbox' THEN ptfv.bool_value
                ELSE NULL
              END,
              'selectedOptions', CASE
                WHEN pcf.field_type IN ('select', 'multi_select') AND ptfv.option_keys IS NOT NULL
                  THEN COALESCE(
                    (
                      SELECT pg_catalog.jsonb_agg(opt ORDER BY ord)
                      FROM pg_catalog.jsonb_array_elements(pcf.options) WITH ORDINALITY AS o(opt, ord)
                      WHERE (o.opt ->> 'key') = ANY (ptfv.option_keys)
                    ),
                    '[]'::jsonb
                  )
                ELSE NULL
              END
            )
            ORDER BY pcf.position ASC, pcf.id ASC
          )
          FROM ludy_projects.project_task_field_value ptfv
          JOIN ludy_projects.project_custom_field pcf
            ON pcf.org_id = ptfv.org_id
           AND pcf.project_id = ptfv.project_id
           AND pcf.id = ptfv.field_id
          WHERE ptfv.org_id = v_link.org_id
            AND ptfv.project_id = v_link.project_id
            AND ptfv.task_id = pt.task_id
            AND pcf.archived_at IS NULL
            AND pcf.show_in_portal = true
            AND (
              (pcf.field_type = 'text' AND ptfv.text_value IS NOT NULL)
              OR (pcf.field_type = 'url' AND ptfv.text_value IS NOT NULL AND ptfv.text_value ~* '^https?://')
              OR (pcf.field_type IN ('number', 'money') AND ptfv.numeric_value IS NOT NULL)
              OR (pcf.field_type = 'date' AND ptfv.date_value IS NOT NULL)
              OR (pcf.field_type = 'checkbox' AND ptfv.bool_value IS NOT NULL)
              OR (pcf.field_type IN ('select', 'multi_select') AND ptfv.option_keys IS NOT NULL AND pg_catalog.cardinality(ptfv.option_keys) > 0)
            )
        ),
        '[]'::jsonb
      ) AS custom_fields,
      pt.sort_order,
      pt.created_at
    FROM ludy_projects.portal_task pt
    JOIN ludy_projects.project_task pjt
      ON pjt.org_id = pt.org_id
     AND pjt.project_id = pt.project_id
     AND pjt.task_id = pt.task_id
    JOIN ludy_kernel.task t
      ON t.org_id = pt.org_id
     AND t.id = pt.task_id
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        pg_catalog.jsonb_typeof(t.source_ref) = 'object'
        AND (
          pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
          OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
          OR (
            t.source_ref ->> 'type' = 'projects.roadmap_item'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.roadmap_signal rs
              WHERE rs.org_id = t.org_id
                AND rs.roadmap_item_id = CASE
                  WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                END
                AND rs.source_type = 'meetings.meeting'
            )
          )
        )
      ), false) AS from_meeting
    ) m
    WHERE pt.org_id = v_link.org_id
      AND pt.portal_link_id = v_link.id
      AND pt.project_id = v_link.project_id
      AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
      AND (
        t.legal_entity_id IS NULL
        OR v_creator_whole_org
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = v_link.org_id
            AND ra.user_id = v_link.created_by
            AND ra.legal_entity_id = t.legal_entity_id
        )
      )
    ORDER BY pt.sort_order ASC, pt.created_at ASC, pt.id ASC
    LIMIT 200
  ) r;

  -- Milestones progress derived strictly from the visible allowlisted v_tasks array only
  -- (never counts unshared internal tasks and never exposes milestones with zero allowlisted tasks).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', ms.id,
        'name', ms.name,
        'status', ms.status,
        'targetDate', CASE
          WHEN v_link.show_due_date AND ms.target_on IS NOT NULL
            THEN pg_catalog.to_char(ms.target_on, 'YYYY-MM-DD')
          ELSE NULL
        END,
        'totalTasks', ms.total_tasks,
        'doneTasks', ms.done_tasks,
        'progressPct', CASE
          WHEN ms.total_tasks > 0
            THEN pg_catalog.round((ms.done_tasks::numeric * 100) / ms.total_tasks::numeric)::integer
          ELSE 0
        END
      )
      ORDER BY ms.sort_key ASC, ms.created_at ASC, ms.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_milestones
  FROM (
    SELECT
      pm.id,
      pm.name,
      pm.status,
      pm.target_on,
      pm.sort_key,
      pm.created_at,
      pg_catalog.count(*)::integer AS total_tasks,
      pg_catalog.count(*) FILTER (WHERE vt.task_status = 'done')::integer AS done_tasks
    FROM (
      SELECT
        (elem ->> 'milestoneId')::uuid AS milestone_id,
        elem ->> 'status' AS task_status
      FROM pg_catalog.jsonb_array_elements(v_tasks) AS elem
      WHERE elem ->> 'milestoneId' IS NOT NULL
    ) vt
    JOIN ludy_projects.project_milestone pm
      ON pm.org_id = v_link.org_id
     AND pm.project_id = v_link.project_id
     AND pm.id = vt.milestone_id
    GROUP BY pm.id, pm.name, pm.status, pm.target_on, pm.sort_key, pm.created_at
  ) ms;

  -- Curated deliverable attachments explicitly opted in via task_attachment.portal_curated = true
  -- on allowlisted portal_task items visible to this portal link.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'portalTaskId', d.portal_task_id,
        'taskTitle', d.task_title,
        'filename', d.filename,
        'contentType', d.content_type,
        'sizeBytes', d.size_bytes
      )
      ORDER BY d.sort_order ASC, d.created_at ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_deliverables
  FROM (
    SELECT
      ta.id,
      pt.id AS portal_task_id,
      CASE
        WHEN m.from_meeting THEN pt.client_title
        ELSE COALESCE(pt.client_title, t.title)
      END AS task_title,
      ta.filename,
      ta.content_type,
      ta.size_bytes,
      pt.sort_order,
      ta.created_at
    FROM ludy_projects.task_attachment ta
    JOIN ludy_projects.portal_task pt
      ON pt.org_id = ta.org_id
     AND pt.portal_link_id = v_link.id
     AND pt.project_id = ta.project_id
     AND pt.task_id = ta.task_id
    JOIN ludy_projects.project_task pjt
      ON pjt.org_id = ta.org_id
     AND pjt.project_id = ta.project_id
     AND pjt.id = ta.project_task_id
     AND pjt.task_id = ta.task_id
    JOIN ludy_kernel.task t
      ON t.org_id = ta.org_id
     AND t.id = ta.task_id
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        pg_catalog.jsonb_typeof(t.source_ref) = 'object'
        AND (
          pg_catalog.left(t.source_ref ->> 'type', 9) = 'meetings.'
          OR pg_catalog.left(t.source_ref ->> 'via', 9) = 'meetings.'
          OR (
            t.source_ref ->> 'type' = 'projects.roadmap_item'
            AND EXISTS (
              SELECT 1
              FROM ludy_projects.roadmap_signal rs
              WHERE rs.org_id = t.org_id
                AND rs.roadmap_item_id = CASE
                  WHEN t.source_ref ->> 'id' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN (t.source_ref ->> 'id')::uuid
                END
                AND rs.source_type = 'meetings.meeting'
            )
          )
        )
      ), false) AS from_meeting
    ) m
    WHERE ta.org_id = v_link.org_id
      AND ta.project_id = v_link.project_id
      AND ta.portal_curated = true
      AND (pt.client_title IS NOT NULL OR NOT m.from_meeting)
      AND (
        t.legal_entity_id IS NULL
        OR v_creator_whole_org
        OR EXISTS (
          SELECT 1
          FROM ludy_kernel.role_assignment ra
          WHERE ra.org_id = v_link.org_id
            AND ra.user_id = v_link.created_by
            AND ra.legal_entity_id = t.legal_entity_id
        )
      )
    ORDER BY pt.sort_order ASC, ta.created_at ASC, ta.id ASC
    LIMIT 200
  ) d;

  -- Embedded intake form metadata for non-OTP Client Portals when the project has an active intake form.
  IF v_project_status <> 'archived'
     AND (v_link.allowed_emails IS NULL OR pg_catalog.cardinality(v_link.allowed_emails) = 0) THEN
    SELECT pg_catalog.jsonb_build_object(
      'title', f.title,
      'description', f.description,
      'allowedFields', pg_catalog.jsonb_build_object(
        'description', COALESCE((f.allowed_fields ->> 'description')::boolean, true),
        'priority', COALESCE((f.allowed_fields ->> 'priority')::boolean, true),
        'submitterName', COALESCE((f.allowed_fields ->> 'submitterName')::boolean, true),
        'submitterContact', COALESCE((f.allowed_fields ->> 'submitterContact')::boolean, true)
      ),
      'customQuestions', f.custom_questions
    )
    INTO v_intake_form
    FROM ludy_projects.project_intake_form f
    JOIN ludy_kernel.tenant_member ftm
      ON ftm.org_id = f.org_id
     AND ftm.user_id = f.created_by
    JOIN ludy_kernel.user_account fu
      ON fu.id = ftm.user_id
     AND fu.disabled_at IS NULL
    WHERE f.org_id = v_link.org_id
      AND f.project_id = v_link.project_id
      AND f.revoked_at IS NULL
      AND (f.expires_at IS NULL OR f.expires_at > pg_catalog.now())
      AND (
        v_project_visibility = 'org'
        OR ftm.role IN ('owner', 'admin')
        OR v_project_owner = f.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm2
          WHERE pm2.org_id = v_link.org_id
            AND pm2.project_id = v_link.project_id
            AND pm2.user_id = f.created_by
        )
      )
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT 1;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', u.id,
        'title', u.title,
        'bodyMd', u.body_md,
        'aiAssisted', u.ai_assisted,
        'publishedAt', pg_catalog.to_char(u.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY u.published_at DESC, u.created_at DESC, u.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_updates
  FROM (
    SELECT
      pu.id,
      pu.title,
      pu.body_md,
      pu.ai_assisted,
      pu.published_at,
      pu.created_at
    FROM ludy_projects.portal_update pu
    WHERE pu.org_id = v_link.org_id
      AND pu.portal_link_id = v_link.id
      AND pu.project_id = v_link.project_id
      AND pu.status = 'published'
      AND pu.published_at IS NOT NULL
    ORDER BY pu.published_at DESC, pu.created_at DESC, pu.id DESC
    LIMIT 200
  ) u;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'portalTaskId', f.portal_task_id,
        'verdict', f.verdict,
        'authorName', f.author_name,
        'body', f.body,
        'tainted', f.tainted,
        'replyBody', f.reply_body,
        'repliedAt', CASE
          WHEN f.replied_at IS NOT NULL
            THEN pg_catalog.to_char(f.replied_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'createdAt', pg_catalog.to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY f.created_at DESC, f.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_feedback
  FROM (
    SELECT
      pf.id,
      pf.portal_task_id,
      pf.verdict,
      pf.author_name,
      pf.body,
      pf.tainted,
      pf.reply_body,
      pf.replied_at,
      pf.created_at
    FROM ludy_projects.portal_feedback pf
    WHERE pf.org_id = v_link.org_id
      AND pf.portal_link_id = v_link.id
      AND pf.project_id = v_link.project_id
    ORDER BY pf.created_at DESC, pf.id DESC
    LIMIT 200
  ) f;

  -- Client Portal document requests (#10250): strictly omits storage_key, sha256, and uploader_email_hash.
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', dr.id,
        'portalTaskId', dr.portal_task_id,
        'title', dr.title,
        'description', dr.description,
        'dueOn', CASE
          WHEN dr.due_on IS NOT NULL THEN pg_catalog.to_char(dr.due_on, 'YYYY-MM-DD')
          ELSE NULL
        END,
        'status', dr.status,
        'reuploadNote', dr.reupload_note,
        'filename', dr.filename,
        'contentType', dr.content_type,
        'sizeBytes', dr.size_bytes,
        'uploadedAt', CASE
          WHEN dr.uploaded_at IS NOT NULL
            THEN pg_catalog.to_char(dr.uploaded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL
        END,
        'uploaderName', dr.uploader_name,
        'tainted', dr.tainted,
        'createdAt', pg_catalog.to_char(dr.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY dr.due_on ASC NULLS LAST, dr.created_at ASC, dr.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_doc_requests
  FROM (
    SELECT
      pdr.id,
      pdr.portal_task_id,
      pdr.title,
      pdr.description,
      pdr.due_on,
      pdr.status,
      pdr.reupload_note,
      pdr.filename,
      pdr.content_type,
      pdr.size_bytes,
      pdr.uploaded_at,
      pdr.uploader_name,
      pdr.tainted,
      pdr.created_at
    FROM ludy_projects.portal_document_request pdr
    WHERE pdr.org_id = v_link.org_id
      AND pdr.portal_link_id = v_link.id
      AND pdr.project_id = v_link.project_id
    ORDER BY pdr.due_on ASC NULLS LAST, pdr.created_at ASC, pdr.id ASC
    LIMIT 50
  ) dr;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', v_brand,
    'portalLabel', v_link.label,
    'expiresAt', pg_catalog.to_char(v_link.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'showDueDate', v_link.show_due_date,
    'allowClientFeedback', v_link.allow_client_feedback,
    'tasks', v_tasks,
    'milestones', v_milestones,
    'updates', v_updates,
    'feedback', v_feedback,
    'deliverables', v_deliverables,
    'intakeForm', v_intake_form,
    'esignAcceptance', v_esign_acceptance,
    'documentRequests', v_doc_requests
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_open_v2(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_open_v2(text, text) TO ludy_app;


-- ---------------------------------------------------------------------------
-- 6. ludy_kernel.org_purge(integer) restatement (#10250)
--    Deletes ludy_projects.portal_document_request before portal_link and
--    collects uploaded storage_key values into v_project_attachment_keys.
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #10250 org_purge restates the full cross-module table list from 20270602100000_ludy_hr_stage38b_kiosk_rotating_qr.sql to include ludy_projects.portal_document_request and collect its storage_key values
CREATE OR REPLACE FUNCTION ludy_kernel.org_purge(p_min_days integer)
 RETURNS TABLE(outcome text, counts jsonb, blob_keys text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_refusal text;
  v_n bigint;
  v_t text;
  v_deleted jsonb := '{}'::jsonb;
  v_pinned jsonb := '{}'::jsonb;
  v_anonymized bigint;
  v_keep_proposal uuid[];
  v_keep_task uuid[];
  v_keep_position uuid[];
  v_keep_run uuid[];
  v_keep_agent uuid[];
  v_keep_variant uuid[];
  v_keep_post uuid[];
  v_keep_connection uuid[];
  v_keep_party uuid[];
  v_keep_file uuid[];
  v_keep_signed_file uuid[];
  v_keys text[];
  v_conversation_keys text[];
  v_note_attachment_keys text[];
  v_project_attachment_keys text[];
  v_hr_cv_keys text[];
  v_prev_lc_messages text;
  v_pin_lc_messages boolean := false;
  -- Rows of these tables are deleted whole, in this order (children before the rows they reference).
  v_kernel_first text[] := ARRAY[
    'ludy_email.sequence_enrollment', 'ludy_email.sequence_step', 'ludy_email.sequence',
    'ludy_email.signup_form', 'ludy_email.topic',
    'ludy_email.template_version', 'ludy_email.template', 'ludy_email.dkim_key', 'ludy_email.sender_domain',
    'ludy_messenger.read_cursor', 'ludy_messenger.message_reaction', 'ludy_messenger.message', 'ludy_messenger.channel_member', 'ludy_messenger.channel',
    'ludy_analytics.anomaly_alert', 'ludy_analytics.query_usage_daily', 'ludy_analytics.saved_view', 'ludy_analytics.cohort_retention_daily', 'ludy_analytics.metric_daily', 'ludy_analytics.data_source',
    'ludy_kernel.contact_point',
    'ludy_sign.api_key',
    'ludy_sign.playbook_check', 'ludy_sign.playbook_rule',
    'ludy_sign.webhook_delivery', 'ludy_sign.webhook',
    'ludy_sign.brand_settings', 'ludy_sign.reminder_settings', 'ludy_sign.member_signature', 'ludy_sign.org_stamp',
    'ludy_sign.kyc_check',
    'ludy_sign.envelope_obligation',
    'ludy_sign.ca_signing_request', 'ludy_sign.ca_connection',
    'ludy_sign.bulk_send_recipient', 'ludy_sign.bulk_send',
    'ludy_sign.template_direct_link', 'ludy_sign.template_field', 'ludy_sign.template_role', 'ludy_sign.template_document', 'ludy_sign.template_approver', 'ludy_sign.template',
    'ludy_sign.envelope_anchor_receipt', 'ludy_sign.envelope_approval_step', 'ludy_sign.envelope_comment', 'ludy_sign.signing_otp', 'ludy_sign.signing_token', 'ludy_sign.ai_analysis', 'ludy_sign.field', 'ludy_sign.signer', 'ludy_sign.envelope_page_text', 'ludy_sign.envelope_document', 'ludy_sign.envelope_installment', 'ludy_sign.envelope_deposit', 'ludy_sign.deposit_profile', 'ludy_sign.envelope_star', 'ludy_sign.envelope_folder', 'ludy_sign.folder', 'ludy_sign.clause_snippet', 'ludy_sign.envelope',
    'ludy_kernel.member_vy_memory', 'ludy_kernel.member_vy_result',
    'ludy_hr.preboarding_invite', 'ludy_hr.record_minutes', 'ludy_hr.interview_booking_link', 'ludy_hr.interview_scorecard', 'ludy_hr.job_offer', 'ludy_hr.candidate', 'ludy_hr.job_opening',
    'ludy_hr.payroll_bank_template', 'ludy_hr.dependent_request', 'ludy_hr.payroll_dependent', 'ludy_hr.kiosk_offline_punch', 'ludy_hr.employee_kiosk_pin', 'ludy_hr.branch_qr_secret', 'ludy_hr.attendance_log', 'ludy_hr.kiosk_device', 'ludy_hr.attendance_qr_config', 'ludy_hr.workplace_geofence', 'ludy_hr.overtime_request', 'ludy_hr.probation_review', 'ludy_hr.leave_request', 'ludy_hr.payroll_leave_entry', 'ludy_hr.offboarding_task', 'ludy_hr.employee_asset_handover', 'ludy_hr.onboarding_submission', 'ludy_hr.one_on_one_note', 'ludy_hr.okr_key_result', 'ludy_hr.okr_objective', 'ludy_hr.shift_open_claim', 'ludy_hr.shift_open_slot', 'ludy_hr.shift_swap_request', 'ludy_hr.shift_assignment', 'ludy_hr.shift_staffing_target', 'ludy_hr.shift_template', 'ludy_hr.pulse_participation', 'ludy_hr.pulse_response', 'ludy_hr.pulse_survey_secret', 'ludy_hr.pulse_survey', 'ludy_hr.chat_delivery', 'ludy_hr.member_chat_link', 'ludy_hr.chat_channel_target', 'ludy_hr.chat_channel', 'ludy_hr.contractor_payout', 'ludy_hr.contractor_commitment', 'ludy_hr.contractor', 'ludy_hr.payroll_employee', 'ludy_hr.work_location', 'ludy_hr.department',
    'ludy_meetings.sample_dismissal', 'ludy_meetings.tracker_alert', 'ludy_meetings.tracker_term', 'ludy_meetings.glossary_term', 'ludy_meetings.minutes_template', 'ludy_meetings.chat_post_body', 'ludy_meetings.chat_post', 'ludy_meetings.chat_channel_target', 'ludy_meetings.chat_channel', 'ludy_meetings.morning_brief_lines', 'ludy_meetings.morning_notice', 'ludy_meetings.weekly_notice', 'ludy_meetings.calendar_agenda', 'ludy_meetings.bot_session', 'ludy_meetings.capture_session', 'ludy_meetings.hook_delivery', 'ludy_meetings.member_hook', 'ludy_meetings.minutes_version', 'ludy_meetings.translation', 'ludy_meetings.meeting_brief_draft', 'ludy_meetings.meeting_note', 'ludy_meetings.media_key', 'ludy_meetings.minutes_hr_link', 'ludy_meetings.minutes_link', 'ludy_meetings.meeting_label', 'ludy_meetings.action_item', 'ludy_meetings.meeting_result', 'ludy_meetings.transcript_segment', 'ludy_meetings.live_line', 'ludy_meetings.live_chunk', 'ludy_meetings.audio_segment', 'ludy_meetings.meeting_video', 'ludy_meetings.meeting_reader', 'ludy_meetings.meeting',
    'ludy_kernel.zalo_broadcast', 'ludy_kernel.zalo_broadcast_opt_out', 'ludy_kernel.zalo_broadcast_config',
    'ludy_crm.dy_action_bundle', 'ludy_crm.pre_meeting_brief',
    'ludy_kernel.saved_reply', 'ludy_kernel.conversation_setting', 'ludy_kernel.member_availability', 'ludy_kernel.conversation_composing', 'ludy_kernel.conversation_draft', 'ludy_kernel.contact_share_consent', 'ludy_kernel.conversation_note', 'ludy_kernel.conversation_read', 'ludy_kernel.conversation_attachment', 'ludy_kernel.conversation_message', 'ludy_kernel.conversation', 'ludy_kernel.conversation_identity', 'ludy_kernel.channel_access',
    'ludy_finance.ad_invoice_posting', 'ludy_ads.ad_style_profile', 'ludy_ads.ad_flag_setting', 'ludy_ads.ad_campaign_request', 'ludy_ads.ad_campaign_draft', 'ludy_ads.ad_spend_cap', 'ludy_ads.ad_org_setting', 'ludy_ads.ad_sync_run', 'ludy_ads.ad_spend_day', 'ludy_ads.ad_invoice', 'ludy_ads.ad_account',
    'ludy_kernel.member_coworker_thread', 'ludy_kernel.org_coworker_entitlement', 'ludy_kernel.member_home_layout', 'ludy_kernel.today_mail', 'ludy_kernel.saved_view', 'ludy_notes.todo_filter', 'ludy_notes.todo_feed', 'ludy_notes.link', 'ludy_notes.todo', 'ludy_notes.todo_list', 'ludy_notes.attachment', 'ludy_notes.note_version', 'ludy_notes.note_meta', 'ludy_notes.note_share_otp', 'ludy_notes.note_share_link', 'ludy_notes.note_comment', 'ludy_notes.note_read_ack', 'ludy_notes.note', 'ludy_notes.notebook', 'ludy_notes.note_template',
    'ludy_projects.roadmap_signal', 'ludy_projects.roadmap_announcement', 'ludy_projects.roadmap_vote', 'ludy_projects.roadmap_subscriber', 'ludy_projects.roadmap_otp', 'ludy_projects.roadmap_item', 'ludy_projects.roadmap_board',
    'ludy_projects.project_intake_form',
    'ludy_projects.portal_otp', 'ludy_projects.portal_feedback', 'ludy_projects.portal_update', 'ludy_projects.portal_document_request', 'ludy_projects.portal_task', 'ludy_projects.portal_link',
    'ludy_projects.github_webhook_notice', 'ludy_projects.github_webhook_hook', 'ludy_projects.github_sync_delivery', 'ludy_projects.github_task_link', 'ludy_projects.github_project_repo', 'ludy_projects.github_project_binding',
    'ludy_projects.project_cycle_snapshot', 'ludy_projects.project_cycle_task_history',
    'ludy_projects.project_comms_read', 'ludy_projects.project_comms_attachment', 'ludy_projects.project_comms_bookmark', 'ludy_projects.project_comms_message', 'ludy_projects.project_comms_thread', 'ludy_projects.project_comms_channel',
    'ludy_projects.task_attachment', 'ludy_projects.task_attachment_blob_cleanup', 'ludy_projects.project_automation_proposal', 'ludy_projects.project_automation_run', 'ludy_projects.project_automation_rule', 'ludy_projects.project_issue_template', 'ludy_projects.project_task_label', 'ludy_projects.project_label', 'ludy_projects.project_triage_item', 'ludy_projects.time_entry', 'ludy_projects.task_dependency', 'ludy_projects.project_task', 'ludy_projects.project_column', 'ludy_projects.project_cycle', 'ludy_projects.project_goal_link', 'ludy_projects.project_goal', 'ludy_projects.project_task_field_value', 'ludy_projects.project_custom_field', 'ludy_projects.project_meta_field_value', 'ludy_projects.project_meta_field', 'ludy_projects.sop_playbook_run', 'ludy_projects.sop_playbook', 'ludy_projects.project_milestone', 'ludy_projects.project_member', 'ludy_projects.member_capacity', 'ludy_projects.project_saved_view', 'ludy_projects.project',
    'ludy_kernel.activity', 'ludy_kernel.agent_wakeup', 'ludy_kernel.extraction',
    'ludy_kernel.push_subscription', 'ludy_kernel.native_push_device', 'ludy_kernel.native_push_sent', 'ludy_kernel.notification', 'ludy_kernel.notification_mute', 'ludy_kernel.inbox_item',
    'ludy_kernel.mail_event', 'ludy_kernel.mail_suppression', 'ludy_kernel.mail_message',
    'ludy_kernel.org_external_link', 'ludy_kernel.member_invite', 'ludy_kernel.auth_session_org', 'ludy_kernel.inbound_drop',
    'ludy_kernel.idempotency_key', 'ludy_kernel.extension_token', 'ludy_kernel.extension_auth_code', 'ludy_kernel.agent_wake_delivery', 'ludy_kernel.agent_wake_signal_seen', 'ludy_kernel.agent_grant_wake', 'ludy_kernel.agent_grant', 'ludy_kernel.oauth_state', 'ludy_kernel.outbox_pending', 'ludy_kernel.outbox_held',
    'ludy_kernel.proposal_policy', 'ludy_kernel.refusal_tally', 'ludy_kernel.tax_lookup_cache', 'ludy_kernel.tax_obligation_done',
    'ludy_kernel.usage_deferral', 'ludy_kernel.file_upload', 'ludy_kernel.record_le',
    'ludy_kernel.ai_step', 'ludy_kernel.coworker_provision_retry', 'ludy_kernel.ai_budget_reservation', 'ludy_kernel.budget_policy', 'ludy_kernel.kill_switch', 'ludy_kernel.credential', 'ludy_kernel.subject_key', 'ludy_kernel.calendar_credential',
    'ludy_finance.intake_item', 'ludy_finance.intake_classification_rule', 'ludy_finance.intake_batch', 'ludy_finance.vendor_account_rule', 'ludy_finance.categorization_rule', 'ludy_finance.stock_alias', 'ludy_finance.marketplace_column_profile', 'ludy_finance.marketplace_party', 'ludy_finance.einvoice_connection', 'ludy_finance.marketplace_hook_notice', 'ludy_finance.marketplace_hook', 'ludy_finance.marketplace_connection_file', 'ludy_finance.marketplace_vat_rate', 'ludy_finance.marketplace_stock_push_item', 'ludy_finance.marketplace_stock_push_batch', 'ludy_finance.marketplace_stock_listing', 'ludy_finance.marketplace_connection', 'ludy_finance.marketplace_column_check', 'ludy_finance.misa_amis_match', 'ludy_finance.misa_amis_match_check', 'ludy_finance.misa_amis_push', 'ludy_finance.misa_amis_connection', 'ludy_finance.einvoice_series', 'ludy_finance.export_template', 'ludy_finance.balance_confirmation_request', 'ludy_finance.document_request_item', 'ludy_finance.document_request', 'ludy_finance.bank_account_rule', 'ludy_finance.bank_party_rule', 'ludy_finance.payment_collection_webhook_event', 'ludy_finance.payment_collection_intent', 'ludy_finance.virtual_account_assignment', 'ludy_finance.payment_reminder_log', 'ludy_finance.customer_collection', 'ludy_finance.cash_forecast_item', 'ludy_finance.cit_year_input', 'ludy_finance.household_qtt_expense_override', 'ludy_finance.collection_setting', 'ludy_finance.bank_account_number', 'ludy_finance.bank_feed_webhook_notice', 'ludy_finance.bank_feed_hook', 'ludy_finance.bank_feed_account', 'ludy_finance.bank_feed_listed_account', 'ludy_crm.party_profile', 'ludy_crm.sales_target', 'ludy_crm.rep_style_profile', 'ludy_crm.party_attention_seen', 'ludy_crm.party_whatsapp_consent', 'ludy_crm.whatsapp_template_send', 'ludy_crm.whatsapp_template', 'ludy_crm.whatsapp_template_config', 'ludy_crm.party_zns_consent', 'ludy_crm.booking_feed', 'ludy_crm.booking_zns_send', 'ludy_crm.order_zns_template', 'ludy_crm.booking_zns_config', 'ludy_crm.booking', 'ludy_kernel.availability_rule',
    'ludy_kernel.calendar_event_link', 'ludy_kernel.calendar_event', 'ludy_kernel.calendar_connection', 'ludy_kernel.meeting_platform_recording', 'ludy_kernel.meeting_platform_credential', 'ludy_kernel.meeting_platform_connection', 'ludy_crm.enrichment_external_proposal', 'ludy_crm.enrichment_connector_secret', 'ludy_crm.enrichment_connector', 'ludy_crm.sales_order_shipment', 'ludy_crm.shipping_carrier_config', 'ludy_crm.sales_order_delivery', 'ludy_crm.sales_order_line', 'ludy_crm.sales_order', 'ludy_crm.quote_link', 'ludy_crm.quote_line', 'ludy_crm.quote', 'ludy_crm.quote_preset', 'ludy_crm.quote_setting', 'ludy_crm.deal_next_step', 'ludy_crm.deal_setting', 'ludy_crm.activity_log', 'ludy_crm.company_dossier', 'ludy_crm.deal_stage_history', 'ludy_crm.deal', 'ludy_crm.pipeline_stage', 'ludy_crm.enrichment_schedule', 'ludy_crm.enrichment_run', 'ludy_crm.import_row', 'ludy_crm.import_batch', 'ludy_crm.event_type'];
  v_social text[] := ARRAY[
    'ludy_social.account_snapshot', 'ludy_social.bio_click', 'ludy_social.bio_inquiry', 'ludy_social.bio_page', 'ludy_social.brand_voice',
    'ludy_social.calendar_feed', 'ludy_social.calendar_note', 'ludy_social.channel_policy',
    'ludy_social.channel_set', 'ludy_social.chat_alert_target', 'ludy_social.chat_alert',
    'ludy_social.feed_item', 'ludy_social.feed', 'ludy_social.idea_label', 'ludy_social.idea',
    'ludy_social.post_label', 'ludy_social.queue_slot', 'ludy_social.queue', 'ludy_social.label',
    'ludy_social.link_preview', 'ludy_social.listening_item', 'ludy_social.listening_source_secret', 'ludy_social.listening_source',
    'ludy_social.media_tag', 'ludy_social.metric_snapshot',
    'ludy_social.notification', 'ludy_social.notification_mail_off', 'ludy_social.notification_mute', 'ludy_social.occasion_off',
    'ludy_social.post_comment', 'ludy_social.post_media', 'ludy_social.post_version', 'ludy_social.publish_hold', 'ludy_social.report_link',
    'ludy_social.report_schedule_run', 'ludy_social.report_schedule', 'ludy_social.review_feedback',
    'ludy_social.review_link_post', 'ludy_social.review_link', 'ludy_social.short_link_click',
    'ludy_social.short_link', 'ludy_social.snippet', 'ludy_social.watermark', 'ludy_social.report_branding', 'ludy_social.goal', 'ludy_social.banned_word', 'ludy_social.external_import', 'ludy_social.external_post', 'ludy_social.review_check', 'ludy_social.digest_week', 'ludy_social.channel_option', 'ludy_social.media_attribution', 'ludy_social.saved_view', 'ludy_social.media_archive'];
BEGIN
  IF NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER') THEN
    RAISE EXCEPTION 'ORG_PURGE_WORKER_ONLY' USING ERRCODE = '42501';
  END IF;
  IF v_org IS NULL OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' THEN
    RAISE EXCEPTION 'ORG_PURGE_SYSTEM_CONTEXT' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('kernel.org.purge:' || v_org::text, 0));
  PERFORM 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_org FOR UPDATE;
  v_refusal := ludy_kernel.org_purge_refusal(v_org, p_min_days);
  IF v_refusal IS NOT NULL THEN
    outcome := v_refusal;
    RETURN NEXT;
    RETURN;
  END IF;

  PERFORM pg_catalog.set_config('ludy.org_purge', v_org::text, true);
  DELETE FROM ludy_email.campaign_link cl WHERE cl.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_link', v_n);
  DELETE FROM ludy_email.campaign_recipient cr WHERE cr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_recipient', v_n);
  DELETE FROM ludy_email.campaign_approval ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign_approval', v_n);
  DELETE FROM ludy_email.campaign c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.campaign', v_n);
  DELETE FROM ludy_email.audience_member am WHERE am.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience_member', v_n);
  DELETE FROM ludy_email.audience a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.audience', v_n);
  DELETE FROM ludy_email.marketing_setting ms WHERE ms.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.marketing_setting', v_n);
  DELETE FROM ludy_email.unsubscribe_revocation ur WHERE ur.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.unsubscribe_revocation', v_n);
  DELETE FROM ludy_email.opt_in_token oit WHERE oit.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.opt_in_token', v_n);
  DELETE FROM ludy_email.subscription sub WHERE sub.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.subscription', v_n);
  DELETE FROM ludy_email.consent_event ce WHERE ce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_email.consent_event', v_n);
  DELETE FROM ludy_kernel.task_comment c WHERE c.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task_comment', v_n);
  DELETE FROM ludy_social.post_approval a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_approval', v_n);
  DELETE FROM ludy_sign.signing_event se WHERE se.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_sign.signing_event', v_n);
  v_keep_signed_file := ARRAY(SELECT d.signed_file_id FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org AND d.signed_file_id IS NOT NULL);
  DELETE FROM ludy_finance.einvoice_notice n WHERE n.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_notice', v_n);
  DELETE FROM ludy_finance.supplier_payment sp WHERE sp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_payment', v_n);
  DELETE FROM ludy_finance.supplier_bank_account_change h WHERE h.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account_change', v_n);
  DELETE FROM ludy_finance.supplier_bank_account b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.supplier_bank_account', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice_run rsr WHERE rsr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice_run', v_n);
  DELETE FROM ludy_finance.recurring_sales_invoice rsi WHERE rsi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_sales_invoice', v_n);
  DELETE FROM ludy_finance.einvoice_draft_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft_line', v_n);
  DELETE FROM ludy_finance.einvoice_draft d WHERE d.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.einvoice_draft', v_n);
  DELETE FROM ludy_hr.review_participant rp WHERE rp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_participant', v_n);
  DELETE FROM ludy_hr.review_cycle rc WHERE rc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.review_cycle', v_n);
  DELETE FROM ludy_hr.candidate_email_delivery ced WHERE ced.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_email_delivery', v_n);
  DELETE FROM ludy_hr.candidate_stage_transition cst WHERE cst.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.candidate_stage_transition', v_n);
  DELETE FROM ludy_hr.attendance_import_batch aib WHERE aib.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_import_batch', v_n);
  DELETE FROM ludy_hr.employee_profile_change_request pcr WHERE pcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_profile_change_request', v_n);
  DELETE FROM ludy_hr.employment_letter_request elr WHERE elr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employment_letter_request', v_n);
  DELETE FROM ludy_hr.pit_finalization_item pfi WHERE pfi.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.pit_finalization_item', v_n);
  DELETE FROM ludy_hr.approval_delegation ad WHERE ad.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.approval_delegation', v_n);
  DELETE FROM ludy_hr.salary_advance_installment sai WHERE sai.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_installment', v_n);
  DELETE FROM ludy_hr.salary_advance_request r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.salary_advance_request', v_n);
  DELETE FROM ludy_hr.leave_carryover_entry lce WHERE lce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.leave_carryover_entry', v_n);
  DELETE FROM ludy_hr.employee_recognition_discipline erd WHERE erd.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_recognition_discipline', v_n);
  DELETE FROM ludy_hr.payroll_adjustment_item a WHERE a.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_adjustment_item', v_n);
  DELETE FROM ludy_hr.business_trip_expense bte WHERE bte.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_expense', v_n);
  DELETE FROM ludy_hr.kpi_commission_entry kce WHERE kce.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.kpi_commission_entry', v_n);
  DELETE FROM ludy_hr.recurring_allowance ra WHERE ra.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.recurring_allowance', v_n);
  DELETE FROM ludy_hr.comp_off_entry coe WHERE coe.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.comp_off_entry', v_n);
  DELETE FROM ludy_hr.timesheet_confirmation tc WHERE tc.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_confirmation', v_n);
  DELETE FROM ludy_hr.timesheet_period tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.timesheet_period', v_n);
  DELETE FROM ludy_hr.attendance_correction_request acr WHERE acr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.attendance_correction_request', v_n);
  DELETE FROM ludy_hr.org_holiday_override oho WHERE oho.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.org_holiday_override', v_n);
  DELETE FROM ludy_hr.business_trip_request b WHERE b.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.business_trip_request', v_n);
  DELETE FROM ludy_hr.payslip_email_delivery ped WHERE ped.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_email_delivery', v_n);
  DELETE FROM ludy_hr.payslip_receipt pr WHERE pr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payslip_receipt', v_n);
  DELETE FROM ludy_hr.policy_acknowledgement pa WHERE pa.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.policy_acknowledgement', v_n);
  DELETE FROM ludy_hr.bhxh_c12_reconcile bcr WHERE bcr.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.bhxh_c12_reconcile', v_n);
  DELETE FROM ludy_hr.payroll_line l WHERE l.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_line', v_n);
  DELETE FROM ludy_hr.payroll_run r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_run', v_n);
  DELETE FROM ludy_hr.contract_addendum ca WHERE ca.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.contract_addendum', v_n);
  DELETE FROM ludy_hr.employee_certificate ec WHERE ec.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_certificate', v_n);
  DELETE FROM ludy_hr.employee_document ed WHERE ed.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.employee_document', v_n);
  DELETE FROM ludy_hr.payroll_employment e WHERE e.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_hr.payroll_employment', v_n);
  -- ludy_kernel.tax_profile_purge_gate() (BEFORE DELETE trigger a_tax_profile_purge_gate) checks the exact
  -- PG_CONTEXT caller frame for the statement below: keep `DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;`
  -- verbatim inside the ludy.org_purge window (covered by books-regime-write-path.db.test.ts).
  -- Pin lc_messages to 'C' when running as superuser so non-English server locales do not translate PG_CONTEXT
  -- frames (#6293), then restore the prior lc_messages value immediately after.
  v_prev_lc_messages := pg_catalog.current_setting('lc_messages', true);
  v_pin_lc_messages := coalesce(v_prev_lc_messages, '') NOT IN ('C', 'POSIX')
    AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER AND r.rolsuper);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', 'C', true);
  END IF;
  DELETE FROM ludy_kernel.tax_profile tp WHERE tp.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tax_profile', v_n);
  IF v_pin_lc_messages THEN
    PERFORM pg_catalog.set_config('lc_messages', coalesce(v_prev_lc_messages, ''), true);
  END IF;
  PERFORM pg_catalog.set_config('ludy.org_purge', '', true);

  v_keep_proposal := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT d.proposal_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
      UNION
      SELECT c.proposal_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.proposal_id IS NOT NULL
      UNION
      SELECT j.proposal_id FROM ludy_finance.journal_voucher j WHERE j.org_id = v_org AND j.proposal_id IS NOT NULL
      UNION
      SELECT a.proposal_id FROM ludy_finance.employee_advance a WHERE a.org_id = v_org AND a.proposal_id IS NOT NULL
      UNION
      SELECT ec.proposal_id FROM ludy_finance.expense_claim ec WHERE ec.org_id = v_org AND ec.proposal_id IS NOT NULL
      UNION
      SELECT e.source_id FROM ludy_finance.journal_entry e
      WHERE e.org_id = v_org AND e.source_type = 'kernel.proposal' AND e.source_id IS NOT NULL
      UNION
      SELECT p.id FROM ludy_kernel.proposal p
      WHERE p.org_id = v_org AND p.command = 'finance.journal.reverse' AND p.status = 'executed'
        AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry e
                    WHERE e.org_id = v_org AND e.source_type = 'reversal' AND e.reverses_entry_id::pg_catalog.text = pg_catalog.lower(p.payload ->> 'entryId'))
      UNION
      SELECT r.resubmitted_from FROM ludy_kernel.proposal r JOIN k ON r.org_id = v_org AND r.id = k.id WHERE r.resubmitted_from IS NOT NULL
    ) SELECT id FROM k);
  v_keep_task := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT c.task_id FROM ludy_kernel.task_comment c WHERE c.org_id = v_org
      UNION
      SELECT r.source_task_id FROM ludy_kernel.proposal r
      WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.source_task_id IS NOT NULL
      UNION
      SELECT t.parent_task_id FROM ludy_kernel.task t JOIN k ON t.org_id = v_org AND t.id = k.id WHERE t.parent_task_id IS NOT NULL
    ) SELECT id FROM k);
  v_keep_run := ARRAY(
    SELECT t.checkout_run_id FROM ludy_kernel.task t
    WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.checkout_run_id IS NOT NULL
    UNION
    SELECT r.requested_by_run FROM ludy_kernel.proposal r
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND r.requested_by_run IS NOT NULL);
  v_keep_position := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT t.assignee_position_id FROM ludy_kernel.task t
      WHERE t.org_id = v_org AND t.id = ANY (v_keep_task) AND t.assignee_position_id IS NOT NULL
      UNION
      SELECT p.reports_to FROM ludy_kernel.position p JOIN k ON p.org_id = v_org AND p.id = k.id WHERE p.reports_to IS NOT NULL
    ) SELECT id FROM k);
  v_keep_agent := ARRAY(
    SELECT p.holder_agent_id FROM ludy_kernel.position p
    WHERE p.org_id = v_org AND p.id = ANY (v_keep_position) AND p.holder_agent_id IS NOT NULL
    UNION
    SELECT r.agent_id FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id = ANY (v_keep_run) AND r.agent_id IS NOT NULL
    UNION
    SELECT a.agent FROM ludy_kernel.proposal r
    CROSS JOIN LATERAL (VALUES (r.requested_by_agent), (r.decided_by_agent)) a(agent)
    WHERE r.org_id = v_org AND r.id = ANY (v_keep_proposal) AND a.agent IS NOT NULL);
  v_keep_variant := ARRAY(SELECT DISTINCT a.variant_id FROM ludy_social.post_approval a WHERE a.org_id = v_org);
  v_keep_post := ARRAY(
    WITH RECURSIVE k(id) AS (
      SELECT a.post_id FROM ludy_social.post_approval a WHERE a.org_id = v_org
      UNION
      SELECT s.src FROM ludy_social.post p JOIN k ON p.org_id = v_org AND p.id = k.id
      CROSS JOIN LATERAL (VALUES (p.repost_of), (p.recurrence_source_id)) s(src) WHERE s.src IS NOT NULL
    ) SELECT id FROM k);
  v_keep_connection := ARRAY(
    SELECT DISTINCT v.channel_connection_id FROM ludy_social.post_variant v
    WHERE v.org_id = v_org AND v.id = ANY (v_keep_variant) AND v.channel_connection_id IS NOT NULL);
  v_keep_party := ARRAY(
    SELECT d.party_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.party_id IS NOT NULL
    UNION
    SELECT c.party_id FROM ludy_finance.cash_voucher c WHERE c.org_id = v_org AND c.party_id IS NOT NULL
    UNION
    SELECT l.party_id FROM ludy_finance.journal_line l WHERE l.org_id = v_org AND l.party_id IS NOT NULL);
  v_keep_file := ARRAY(
    SELECT d.source_file_id FROM ludy_finance.purchase_document d WHERE d.org_id = v_org AND d.source_file_id IS NOT NULL
    UNION
    SELECT x.file_id
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.extraction x ON x.org_id = d.org_id AND x.original_of_proposal_id = d.proposal_id
    WHERE d.org_id = v_org AND d.proposal_id IS NOT NULL
    UNION
    SELECT l.file_id FROM ludy_finance.portal_invoice_list l WHERE l.org_id = v_org AND l.file_id IS NOT NULL
    UNION
    SELECT r.file_id FROM ludy_finance.tax_filing_receipt r WHERE r.org_id = v_org AND r.file_id IS NOT NULL
    UNION
    SELECT e.attachment_file_id FROM ludy_finance.tax_risk_explanation e WHERE e.org_id = v_org AND e.attachment_file_id IS NOT NULL);
  v_keep_file := v_keep_file || v_keep_signed_file;

  DELETE FROM ludy_finance.expense_claim_line WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim_line', v_n);
  DELETE FROM ludy_finance.expense_claim WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_claim', v_n);
  DELETE FROM ludy_finance.employee_advance WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.employee_advance', v_n);

  DELETE FROM ludy_finance.recurring_expense_generation WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_generation', v_n);
  DELETE FROM ludy_finance.recurring_expense_template WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.recurring_expense_template', v_n);
  DELETE FROM ludy_finance.expense_budget WHERE org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.expense_budget', v_n);

  DELETE FROM ludy_kernel.proposal r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_proposal);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.proposal', v_n);

  v_conversation_keys := ARRAY(
    SELECT a.storage_key FROM ludy_kernel.conversation_attachment a
    WHERE a.org_id = v_org AND a.state = 'stored' AND a.storage_key LIKE 'conversation/' || v_org::text || '/%' ORDER BY 1);
  v_note_attachment_keys := ARRAY(
    SELECT a.storage_key FROM ludy_notes.attachment a
    WHERE a.org_id = v_org AND a.storage_key LIKE 'notes/' || v_org::text || '/%' ORDER BY 1);
  v_project_attachment_keys := ARRAY(
    SELECT DISTINCT k FROM (
      SELECT a.storage_key AS k FROM ludy_projects.task_attachment a
      WHERE a.org_id = v_org AND a.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT ca.storage_key AS k FROM ludy_projects.project_comms_attachment ca
      WHERE ca.org_id = v_org AND ca.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.task_attachment_blob_cleanup d
      WHERE d.org_id = v_org AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
      UNION
      SELECT d.storage_key AS k FROM ludy_projects.portal_document_request d
      WHERE d.org_id = v_org AND d.storage_key IS NOT NULL AND d.storage_key LIKE 'projects/' || v_org::text || '/%'
    ) s ORDER BY 1);
  v_hr_cv_keys := ARRAY(
    SELECT DISTINCT c.cv_storage_key FROM ludy_hr.candidate c
    WHERE c.org_id = v_org AND c.cv_storage_key IS NOT NULL AND c.cv_storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = c.cv_storage_key)
    ORDER BY 1);

  -- The org's `gm` row is about to go with the other kernel rows: when it holds a gateway agent id, that id moves to the hand-off queue first, so the worker can still end the agent
  -- (#7291). The purge never calls the gateway and never waits for it; the queue entry outlives the purge with the org's kept tenant row.
  INSERT INTO ludy_kernel.coworker_agent_end (org_id, external_agent_id)
  SELECT e.org_id, e.external_agent_id
  FROM ludy_kernel.org_coworker_entitlement e
  WHERE e.org_id = v_org AND e.coworker_key = 'gm' AND e.external_agent_id IS NOT NULL
  ON CONFLICT (org_id, external_agent_id) DO NOTHING;

  FOREACH v_t IN ARRAY v_kernel_first || v_social LOOP
    EXECUTE pg_catalog.format('DELETE FROM %s WHERE org_id = $1', v_t::regclass) USING v_org;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_deleted := v_deleted || pg_catalog.jsonb_build_object(v_t, v_n);
  END LOOP;

  DELETE FROM ludy_finance.stock_lot l
  WHERE l.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_transfer_line tl WHERE tl.org_id = v_org AND tl.lot_id = l.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_count_line cl WHERE cl.org_id = v_org AND cl.lot_id = l.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_lot', v_n);

  DELETE FROM ludy_finance.stock_item i
  WHERE i.org_id = v_org
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_move m WHERE m.org_id = v_org AND m.item_id = i.id)
    AND NOT EXISTS (SELECT 1 FROM ludy_finance.stock_lot l WHERE l.org_id = v_org AND l.item_id = i.id);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_finance.stock_item', v_n);

  DELETE FROM ludy_social.post_variant v WHERE v.org_id = v_org AND v.id <> ALL (v_keep_variant);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post_variant', v_n);
  DELETE FROM ludy_social.post p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_post);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_social.post', v_n);
  DELETE FROM ludy_kernel.channel_connection c WHERE c.org_id = v_org AND c.id <> ALL (v_keep_connection);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.channel_connection', v_n);

  DELETE FROM ludy_ads.ad_token_seal s WHERE s.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_seal', v_n);
  DELETE FROM ludy_ads.ad_token_revoke r WHERE r.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_ads.ad_token_revoke', v_n);

  DELETE FROM ludy_kernel.task t WHERE t.org_id = v_org AND t.id <> ALL (v_keep_task);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.task', v_n);
  DELETE FROM ludy_kernel.ai_run r WHERE r.org_id = v_org AND r.id <> ALL (v_keep_run);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.ai_run', v_n);
  DELETE FROM ludy_kernel.position p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_position);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.position', v_n);
  DELETE FROM ludy_kernel.agent a WHERE a.org_id = v_org AND a.id <> ALL (v_keep_agent);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.agent', v_n);

  DELETE FROM ludy_kernel.tenant_member m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.tenant_member', v_n);

  UPDATE ludy_kernel.party p SET duplicate_of = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party) AND p.duplicate_of IS NOT NULL;
  UPDATE ludy_kernel.party p SET address = NULL, email = NULL, email_trust = NULL, email_source_conversation_id = NULL, phone = NULL, phone_trust = NULL, phone_source_conversation_id = NULL, job_title = NULL, website = NULL, verified_by = NULL
  WHERE p.org_id = v_org AND p.id = ANY (v_keep_party)
    AND (p.address IS NOT NULL OR p.email IS NOT NULL OR p.email_trust IS NOT NULL OR p.email_source_conversation_id IS NOT NULL OR p.phone IS NOT NULL OR p.phone_trust IS NOT NULL OR p.phone_source_conversation_id IS NOT NULL OR p.job_title IS NOT NULL OR p.website IS NOT NULL OR p.verified_by IS NOT NULL);
  GET DIAGNOSTICS v_anonymized = ROW_COUNT;
  DELETE FROM ludy_kernel.party p WHERE p.org_id = v_org AND p.id <> ALL (v_keep_party);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.party', v_n);

  WITH gone AS (
    DELETE FROM ludy_kernel.file f WHERE f.org_id = v_org AND f.id <> ALL (v_keep_file) RETURNING f.storage_key
  )
  SELECT pg_catalog.count(*), ARRAY(
    SELECT DISTINCT g.storage_key FROM gone g
    WHERE g.storage_key LIKE 'org/' || v_org::text || '/%'
      AND NOT EXISTS (SELECT 1 FROM ludy_kernel.file k WHERE k.org_id = v_org AND k.id = ANY (v_keep_file) AND k.storage_key = g.storage_key)
    ORDER BY 1)
  INTO v_n, v_keys FROM gone;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.file', v_n);
  v_keys := ARRAY(
    SELECT DISTINCT x FROM pg_catalog.unnest(COALESCE(v_keys, ARRAY[]::text[]) || v_hr_cv_keys) AS x ORDER BY 1
  ) || v_conversation_keys || v_note_attachment_keys || v_project_attachment_keys;

  DELETE FROM ludy_kernel.inbound_message m WHERE m.org_id = v_org;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_deleted := v_deleted || pg_catalog.jsonb_build_object('ludy_kernel.inbound_message', v_n);

  v_pinned := pg_catalog.jsonb_build_object(
    'ludy_kernel.task_comment', (SELECT pg_catalog.count(*) FROM ludy_kernel.task_comment c WHERE c.org_id = v_org),
    'ludy_kernel.task', pg_catalog.cardinality(v_keep_task),
    'ludy_kernel.ai_run', pg_catalog.cardinality(v_keep_run),
    'ludy_kernel.position', pg_catalog.cardinality(v_keep_position),
    'ludy_kernel.agent', pg_catalog.cardinality(v_keep_agent),
    'ludy_social.post_approval', (SELECT pg_catalog.count(*) FROM ludy_social.post_approval a WHERE a.org_id = v_org),
    'ludy_social.post_variant', pg_catalog.cardinality(v_keep_variant),
    'ludy_social.post', pg_catalog.cardinality(v_keep_post),
    'ludy_kernel.channel_connection', pg_catalog.cardinality(v_keep_connection),
    'ludy_finance.stock_lot', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_lot l WHERE l.org_id = v_org),
    'ludy_finance.stock_item', (SELECT pg_catalog.count(*) FROM ludy_finance.stock_item i WHERE i.org_id = v_org));

  UPDATE ludy_kernel.tenant t SET status = 'closed' WHERE t.org_id = v_org;

  outcome := 'ok';
  counts := pg_catalog.jsonb_build_object(
    'deleted', v_deleted,
    'pinned', v_pinned,
    'anonymized', pg_catalog.jsonb_build_object('ludy_kernel.party', v_anonymized),
    'keptFiles', pg_catalog.cardinality(v_keep_file),
    'keptParties', pg_catalog.cardinality(v_keep_party),
    'keptProposals', pg_catalog.cardinality(v_keep_proposal));
  blob_keys := v_keys;
  RETURN NEXT;
END $$;

-- migration-lint: cross-module #10250 restated org_purge EXECUTE matrix: revoke from PUBLIC
REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM PUBLIC;
-- migration-lint: cross-module #10250 restated org_purge EXECUTE matrix: revoke from non-owner roles
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #10250 restated org_purge EXECUTE matrix: revoke from non-owner roles
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.org_purge(integer) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #10250 restated org_purge EXECUTE matrix: grant to ludy_worker only
GRANT EXECUTE ON FUNCTION ludy_kernel.org_purge(integer) TO ludy_worker;
