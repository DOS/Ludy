-- SPDX-License-Identifier: AGPL-3.0-only
-- Projects Wave 36A follow-up (#11080):
--   Add SECURITY DEFINER ludy_projects.work_order_public_delete_attachment(text, uuid)
--   allowing a subcontractor with an active magic-link token to remove an unsubmitted
--   pending attachment (submission_id IS NULL) before submitting, returning storage_key
--   for immediate blob cleanup while the AFTER DELETE trigger also enqueues async cleanup.
--   Acquires ludy_projects.project FOR SHARE before ludy_projects.project_work_order
--   FOR UPDATE, matching work_order_public_record_attachment, work_order_public_submit
--   (aligned in 20270603150000_ludy_projects_work_order_submit_outbox_audit.sql),
--   projects.work_order.accept, and projects.project.archive to eliminate cross-path
--   lock inversion and deadlock retries.
SET LOCAL lock_timeout = '2s';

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

  -- Lock project FOR SHARE before project_work_order FOR UPDATE to match
  -- work_order_public_record_attachment, work_order_public_submit,
  -- projects.work_order.accept, and projects.project.archive lock acquisition order.
  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_org_id
    AND p.id = v_project_id
    AND p.is_template = false
    AND p.status <> 'archived'
  FOR SHARE OF p;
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
