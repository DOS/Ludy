-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 19A Slice 1 (#8700, Refs #8697, ADR-0062, ADR-0058, ADR-0053):
--   * ludy_projects.project_intake_form: add bounded custom_questions jsonb (<= 8 questions,
--     <= 8192 bytes) and column-level UPDATE (custom_questions) grant to ludy_tenant so forms
--     can be edited in place without rotating token_hash and PDPL erasure can redact in place.
--   * ludy_projects.project_triage_item: add bounded custom_answers jsonb (<= 8 answers,
--     <= 8192 bytes) populated atomically with tainted = true by public intake submission.
--   * Update ludy_projects.project_intake_form_view(text) to return customQuestions.
--   * Add 8-arg ludy_projects.project_intake_form_submit(..., p_custom_answers jsonb) validating
--     custom answers atomically against v_form.custom_questions, and update 7-arg overload to
--     enforce required custom questions while keeping an active direct org_app_on check on both.
--   * Update ludy_projects.portal_link_open(text, text) to add milestoneId and latestVerdict on
--     each allowlisted task, customQuestions on embedded intakeForm, and top-level milestones[]
--     derived strictly from allowlisted visible portal_task rows (zero internal leakage).
-- Idempotent; strictly ludy_projects only.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Bounded JSONB columns on project_intake_form and project_triage_item
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_projects.project_intake_form
  ADD COLUMN IF NOT EXISTS custom_questions jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE ludy_projects.project_intake_form
  DROP CONSTRAINT IF EXISTS project_intake_form_custom_questions_check;
ALTER TABLE ludy_projects.project_intake_form
  ADD CONSTRAINT project_intake_form_custom_questions_check
  CHECK (
    pg_catalog.jsonb_typeof(custom_questions) = 'array'
    AND pg_catalog.jsonb_array_length(custom_questions) <= 8
    AND pg_catalog.octet_length(custom_questions::text) <= 8192
  );

GRANT UPDATE (custom_questions)
  ON TABLE ludy_projects.project_intake_form TO ludy_tenant;

ALTER TABLE ludy_projects.project_triage_item
  ADD COLUMN IF NOT EXISTS custom_answers jsonb;

ALTER TABLE ludy_projects.project_triage_item
  DROP CONSTRAINT IF EXISTS project_triage_item_custom_answers_check;
ALTER TABLE ludy_projects.project_triage_item
  ADD CONSTRAINT project_triage_item_custom_answers_check
  CHECK (
    custom_answers IS NULL
    OR (
      pg_catalog.jsonb_typeof(custom_answers) = 'array'
      AND pg_catalog.jsonb_array_length(custom_answers) <= 8
      AND pg_catalog.octet_length(custom_answers::text) <= 8192
    )
  );

-- ---------------------------------------------------------------------------
-- 2. SECURITY DEFINER: ludy_projects.project_intake_form_view(text)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_projects.project_intake_form_view(p_token_hash text)
RETURNS TABLE (page jsonb)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_form ludy_projects.project_intake_form;
  v_org_name text;
  v_project_name text;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;

  SELECT f.* INTO v_form
  FROM ludy_projects.project_intake_form f
  WHERE f.token_hash = p_token_hash;

  IF v_form.id IS NULL
     OR v_form.revoked_at IS NOT NULL
     OR (v_form.expires_at IS NOT NULL AND v_form.expires_at <= pg_catalog.now()) THEN
    RETURN;
  END IF;

  SELECT t.name INTO v_org_name
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_form.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT p.name, p.visibility, p.owner_user_id
  INTO v_project_name, v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_form.org_id
    AND p.id = v_form.project_id
    AND p.is_template = false
    AND p.status <> 'archived';
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT tm.role INTO v_creator_role
  FROM ludy_kernel.tenant_member tm
  JOIN ludy_kernel.user_account u
    ON u.id = tm.user_id
   AND u.disabled_at IS NULL
  WHERE tm.org_id = v_form.org_id
    AND tm.user_id = v_form.created_by;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_form.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_form.org_id
         AND pm.project_id = v_form.project_id
         AND pm.user_id = v_form.created_by
     ) THEN
    RETURN;
  END IF;

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'title', v_form.title,
    'description', v_form.description,
    'projectName', pg_catalog.left(v_project_name, 160),
    'org', pg_catalog.left(v_org_name, 200),
    'allowedFields', pg_catalog.jsonb_build_object(
      'description', COALESCE((v_form.allowed_fields ->> 'description')::boolean, true),
      'priority', COALESCE((v_form.allowed_fields ->> 'priority')::boolean, true),
      'submitterName', COALESCE((v_form.allowed_fields ->> 'submitterName')::boolean, true),
      'submitterContact', COALESCE((v_form.allowed_fields ->> 'submitterContact')::boolean, true)
    ),
    'customQuestions', v_form.custom_questions,
    'expiresAt', CASE
      WHEN v_form.expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_form.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_view(text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.project_intake_form_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. SECURITY DEFINER: ludy_projects.project_intake_form_submit(text x 7, jsonb)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_projects.project_intake_form_submit(
  p_token_hash text,
  p_title text,
  p_description text,
  p_priority text,
  p_submitter_name text,
  p_submitter_contact text,
  p_ip_hash text,
  p_custom_answers jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_form ludy_projects.project_intake_form;
  v_portal ludy_projects.portal_link;
  v_project_visibility text;
  v_project_owner uuid;
  v_creator_role text;
  v_allow_description boolean;
  v_allow_priority boolean;
  v_allow_name boolean;
  v_allow_contact boolean;
  v_title text;
  v_desc text;
  v_priority text := 'none';
  v_name text;
  v_contact text;
  v_parts text[] := ARRAY[]::text[];
  v_final_desc text;
  v_recent_count integer := 0;
  v_ans_elem jsonb;
  v_ans_key text;
  v_ans_raw text;
  v_ans_val text;
  v_seen_keys text[] := ARRAY[]::text[];
  v_q_elem jsonb;
  v_q_key text;
  v_q_label text;
  v_q_type text;
  v_q_required boolean;
  v_parsed_date date;
  v_normalized_answers jsonb := '[]'::jsonb;
  v_final_answers jsonb := NULL;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;
  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Dữ liệu gửi lên không hợp lệ'
    );
  END IF;

  -- Resolve either a direct project_intake_form token or an active non-OTP portal_link
  -- whose project has an active project_intake_form.
  SELECT f.* INTO v_form
  FROM ludy_projects.project_intake_form f
  WHERE f.token_hash = p_token_hash;

  IF v_form.id IS NULL THEN
    SELECT l.* INTO v_portal
    FROM ludy_projects.portal_link l
    WHERE l.token_hash = p_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > v_now
      AND (l.allowed_emails IS NULL OR pg_catalog.cardinality(l.allowed_emails) = 0);

    IF v_portal.id IS NULL THEN
      RETURN NULL;
    END IF;

    -- Verify portal link creator standing before resolving the project's active intake form.
    PERFORM 1
    FROM ludy_kernel.tenant t
    JOIN ludy_projects.project p
      ON p.org_id = t.org_id
     AND p.id = v_portal.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member tm
      ON tm.org_id = v_portal.org_id
     AND tm.user_id = v_portal.created_by
    JOIN ludy_kernel.user_account u
      ON u.id = tm.user_id
     AND u.disabled_at IS NULL
    WHERE t.org_id = v_portal.org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'projects')
      AND (
        p.visibility = 'org'
        OR tm.role IN ('owner', 'admin')
        OR p.owner_user_id = v_portal.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm
          WHERE pm.org_id = p.org_id
            AND pm.project_id = p.id
            AND pm.user_id = v_portal.created_by
        )
      );
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;

    SELECT f.* INTO v_form
    FROM ludy_projects.project_intake_form f
    JOIN ludy_projects.project p
      ON p.org_id = f.org_id
     AND p.id = f.project_id
     AND p.is_template = false
     AND p.status <> 'archived'
    JOIN ludy_kernel.tenant_member ftm
      ON ftm.org_id = f.org_id
     AND ftm.user_id = f.created_by
    JOIN ludy_kernel.user_account fu
      ON fu.id = ftm.user_id
     AND fu.disabled_at IS NULL
    WHERE f.org_id = v_portal.org_id
      AND f.project_id = v_portal.project_id
      AND f.revoked_at IS NULL
      AND (f.expires_at IS NULL OR f.expires_at > v_now)
      AND (
        p.visibility = 'org'
        OR ftm.role IN ('owner', 'admin')
        OR p.owner_user_id = f.created_by
        OR EXISTS (
          SELECT 1
          FROM ludy_projects.project_member pm2
          WHERE pm2.org_id = p.org_id
            AND pm2.project_id = p.id
            AND pm2.user_id = f.created_by
        )
      )
    ORDER BY f.created_at DESC, f.id DESC
    LIMIT 1;
  END IF;

  IF v_form.id IS NULL
     OR v_form.revoked_at IS NOT NULL
     OR (v_form.expires_at IS NOT NULL AND v_form.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_form.org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT p.visibility, p.owner_user_id
  INTO v_project_visibility, v_project_owner
  FROM ludy_projects.project p
  WHERE p.org_id = v_form.org_id
    AND p.id = v_form.project_id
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
  WHERE tm.org_id = v_form.org_id
    AND tm.user_id = v_form.created_by;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_project_visibility <> 'org'
     AND v_creator_role NOT IN ('owner', 'admin')
     AND v_project_owner IS DISTINCT FROM v_form.created_by
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_projects.project_member pm
       WHERE pm.org_id = v_form.org_id
         AND pm.project_id = v_form.project_id
         AND pm.user_id = v_form.created_by
     ) THEN
    RETURN NULL;
  END IF;

  -- Lock the form row to serialize hourly submission cap checks and atomic question validation.
  SELECT f.* INTO v_form
  FROM ludy_projects.project_intake_form f
  WHERE f.org_id = v_form.org_id
    AND f.id = v_form.id
  FOR UPDATE;

  v_now := pg_catalog.clock_timestamp();
  IF v_form.id IS NULL
     OR v_form.revoked_at IS NOT NULL
     OR (v_form.expires_at IS NOT NULL AND v_form.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_recent_count
  FROM ludy_projects.project_triage_item pti
  WHERE pti.org_id = v_form.org_id
    AND pti.project_id = v_form.project_id
    AND pti.source_type = 'projects.intake_form'
    AND pti.source_id = v_form.id
    AND pti.created_at > v_now - interval '1 hour';

  IF v_recent_count >= 100 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'INTAKE_RATE_LIMIT',
      'httpStatus', 429,
      'message', 'Biểu mẫu tạm đạt giới hạn tiếp nhận trong giờ này, vui lòng thử lại sau'
    );
  END IF;

  v_title := pg_catalog.btrim(COALESCE(p_title, ''));
  IF v_title = '' OR pg_catalog.length(v_title) > 300 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tiêu đề yêu cầu không hợp lệ (1-300 ký tự)'
    );
  END IF;

  v_allow_description := COALESCE((v_form.allowed_fields ->> 'description')::boolean, true);
  v_allow_priority := COALESCE((v_form.allowed_fields ->> 'priority')::boolean, true);
  v_allow_name := COALESCE((v_form.allowed_fields ->> 'submitterName')::boolean, true);
  v_allow_contact := COALESCE((v_form.allowed_fields ->> 'submitterContact')::boolean, true);

  IF v_allow_priority AND p_priority IS NOT NULL AND pg_catalog.btrim(p_priority) <> '' THEN
    IF pg_catalog.lower(pg_catalog.btrim(p_priority)) IN ('urgent', 'high', 'medium', 'low', 'none') THEN
      v_priority := pg_catalog.lower(pg_catalog.btrim(p_priority));
    ELSE
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Mức ưu tiên không hợp lệ'
      );
    END IF;
  END IF;

  IF v_allow_description AND p_description IS NOT NULL THEN
    IF pg_catalog.length(p_description) > 8000 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Mô tả vượt quá độ dài cho phép'
      );
    END IF;
    v_desc := NULLIF(pg_catalog.btrim(p_description), '');
    IF v_desc IS NOT NULL THEN
      v_parts := pg_catalog.array_append(v_parts, v_desc);
    END IF;
  END IF;

  IF v_allow_name AND p_submitter_name IS NOT NULL THEN
    IF pg_catalog.length(p_submitter_name) > 120 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Tên người gửi không hợp lệ'
      );
    END IF;
    v_name := NULLIF(pg_catalog.btrim(p_submitter_name), '');
  END IF;

  IF v_allow_contact AND p_submitter_contact IS NOT NULL THEN
    IF pg_catalog.length(p_submitter_contact) > 200 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Thông tin liên hệ không hợp lệ'
      );
    END IF;
    v_contact := NULLIF(pg_catalog.btrim(p_submitter_contact), '');
  END IF;

  -- Atomically validate p_custom_answers against locked v_form.custom_questions.
  IF p_custom_answers IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_custom_answers) <> 'array'
       OR pg_catalog.jsonb_array_length(p_custom_answers) > 8
       OR pg_catalog.octet_length(p_custom_answers::text) > 8192 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Câu trả lời tùy chỉnh không hợp lệ'
      );
    END IF;

    FOR v_ans_elem IN
      SELECT elem FROM pg_catalog.jsonb_array_elements(p_custom_answers) AS elem
    LOOP
      IF pg_catalog.jsonb_typeof(v_ans_elem) <> 'object'
         OR pg_catalog.jsonb_typeof(v_ans_elem -> 'key') <> 'string'
         OR pg_catalog.jsonb_typeof(v_ans_elem -> 'value') <> 'string' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Định dạng câu trả lời tùy chỉnh không hợp lệ'
        );
      END IF;

      v_ans_key := pg_catalog.btrim(v_ans_elem ->> 'key');
      IF v_ans_key !~ '^[a-z][a-z0-9_-]{0,31}$' OR v_ans_key = ANY (v_seen_keys) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Mã câu hỏi tùy chỉnh không hợp lệ hoặc bị trùng'
        );
      END IF;
      v_seen_keys := pg_catalog.array_append(v_seen_keys, v_ans_key);

      IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_array_elements(v_form.custom_questions) AS q(elem)
        WHERE pg_catalog.jsonb_typeof(q.elem) = 'object'
          AND (q.elem ->> 'key') = v_ans_key
      ) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Câu hỏi không tồn tại trong biểu mẫu'
        );
      END IF;
    END LOOP;
  END IF;

  FOR v_q_elem IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(v_form.custom_questions) WITH ORDINALITY AS q(elem, ord)
    ORDER BY q.ord ASC
  LOOP
    IF pg_catalog.jsonb_typeof(v_q_elem) <> 'object' THEN
      CONTINUE;
    END IF;

    v_q_key := v_q_elem ->> 'key';
    v_q_label := COALESCE(v_q_elem ->> 'label', v_q_key);
    v_q_type := v_q_elem ->> 'type';
    v_q_required := COALESCE((v_q_elem ->> 'required')::boolean, false);
    v_ans_raw := NULL;

    IF p_custom_answers IS NOT NULL THEN
      SELECT a.elem ->> 'value'
      INTO v_ans_raw
      FROM pg_catalog.jsonb_array_elements(p_custom_answers) AS a(elem)
      WHERE pg_catalog.btrim(a.elem ->> 'key') = v_q_key
      LIMIT 1;
    END IF;

    IF v_ans_raw IS NOT NULL AND pg_catalog.strpos(v_ans_raw, pg_catalog.chr(0)) > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Nội dung câu trả lời chứa ký tự không hợp lệ'
      );
    END IF;

    v_ans_val := NULLIF(pg_catalog.btrim(COALESCE(v_ans_raw, '')), '');

    IF v_ans_val IS NULL THEN
      IF v_q_required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Vui lòng điền đầy đủ câu hỏi bắt buộc'
        );
      END IF;
      CONTINUE;
    END IF;

    IF pg_catalog.length(v_ans_val) > 500 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Câu trả lời vượt quá độ dài tối đa 500 ký tự'
      );
    END IF;

    IF v_q_type = 'select' THEN
      IF pg_catalog.jsonb_typeof(v_q_elem -> 'options') <> 'array'
         OR NOT EXISTS (
           SELECT 1
           FROM pg_catalog.jsonb_array_elements_text(v_q_elem -> 'options') AS opt(val)
           WHERE opt.val = v_ans_val
         ) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Lựa chọn không nằm trong danh sách cho phép'
        );
      END IF;
    ELSIF v_q_type = 'date' THEN
      IF v_ans_val !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Ngày không đúng định dạng YYYY-MM-DD'
        );
      END IF;
      BEGIN
        v_parsed_date := v_ans_val::date;
        IF pg_catalog.to_char(v_parsed_date, 'YYYY-MM-DD') <> v_ans_val THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'VALIDATION',
            'httpStatus', 422,
            'message', 'Ngày không hợp lệ'
          );
        END IF;
      EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Ngày không hợp lệ'
        );
      END;
    ELSIF v_q_type = 'url' THEN
      IF v_ans_val !~* '^https?://[^/\s@]+(?:/[^\s]*)?$'
         OR v_ans_val ~ '[\x00-\x1f\x7f]' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'VALIDATION',
          'httpStatus', 422,
          'message', 'Liên kết phải bắt đầu bằng http:// hoặc https://'
        );
      END IF;
    ELSIF v_q_type NOT IN ('text', 'textarea') THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Loại câu hỏi không hợp lệ'
      );
    END IF;

    v_normalized_answers := v_normalized_answers || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'key', v_q_key,
        'label', pg_catalog.left(v_q_label, 100),
        'type', v_q_type,
        'value', v_ans_val
      )
    );
  END LOOP;

  IF pg_catalog.octet_length(v_normalized_answers::text) > 8192 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Tổng dung lượng câu trả lời vượt quá giới hạn'
    );
  END IF;

  IF pg_catalog.jsonb_array_length(v_normalized_answers) > 0 THEN
    v_final_answers := v_normalized_answers;
  END IF;

  IF v_name IS NOT NULL OR v_contact IS NOT NULL THEN
    v_parts := pg_catalog.array_append(
      v_parts,
      pg_catalog.concat_ws(
        E'\n',
        CASE WHEN v_name IS NOT NULL THEN 'Người gửi: ' || v_name ELSE NULL END,
        CASE WHEN v_contact IS NOT NULL THEN 'Liên hệ: ' || v_contact ELSE NULL END
      )
    );
  END IF;

  IF pg_catalog.cardinality(v_parts) > 0 THEN
    v_final_desc := pg_catalog.left(pg_catalog.array_to_string(v_parts, E'\n\n'), 10000);
  ELSE
    v_final_desc := NULL;
  END IF;

  INSERT INTO ludy_projects.project_triage_item (
    org_id,
    project_id,
    source_type,
    source_id,
    status,
    priority,
    title,
    description,
    custom_answers,
    tainted,
    created_by,
    created_at,
    updated_at
  )
  VALUES (
    v_form.org_id,
    v_form.project_id,
    'projects.intake_form',
    v_form.id,
    'pending',
    v_priority,
    v_title,
    v_final_desc,
    v_final_answers,
    true,
    NULL,
    v_now,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text, jsonb)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text, jsonb) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text, jsonb) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. SECURITY DEFINER: 7-arg ludy_projects.project_intake_form_submit wrapper
--    Keeps active direct ludy_kernel.org_app_on check (mode: 'direct') while
--    enforcing required custom questions via the 8-arg implementation.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_projects.project_intake_form_submit(
  p_token_hash text,
  p_title text,
  p_description text,
  p_priority text,
  p_submitter_name text,
  p_submitter_contact text,
  p_ip_hash text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_id uuid;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT f.org_id INTO v_org_id
  FROM ludy_projects.project_intake_form f
  WHERE f.token_hash = p_token_hash;

  IF v_org_id IS NULL THEN
    SELECT l.org_id INTO v_org_id
    FROM ludy_projects.portal_link l
    WHERE l.token_hash = p_token_hash
      AND l.revoked_at IS NULL
      AND l.expires_at > pg_catalog.now()
      AND (l.allowed_emails IS NULL OR pg_catalog.cardinality(l.allowed_emails) = 0);
  END IF;

  IF v_org_id IS NULL THEN
    RETURN NULL;
  END IF;

  PERFORM 1
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'projects');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN ludy_projects.project_intake_form_submit(
    p_token_hash,
    p_title,
    p_description,
    p_priority,
    p_submitter_name,
    p_submitter_contact,
    p_ip_hash,
    NULL::jsonb
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.project_intake_form_submit(text, text, text, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. SECURITY DEFINER: ludy_projects.portal_link_open(text, text)
--    Adds milestoneId + latestVerdict per task, allowlist-derived milestones[]
--    progress (zero unshared task or milestone leakage), and customQuestions
--    on embedded non-OTP intakeForm.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_projects.portal_link_open(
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
  v_tasks jsonb;
  v_milestones jsonb;
  v_updates jsonb;
  v_feedback jsonb;
  v_deliverables jsonb;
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
        'brand', NULL::jsonb,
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

  RETURN QUERY SELECT pg_catalog.jsonb_build_object(
    'requiresEmailOtp', false,
    'org', pg_catalog.left(v_org_name, 200),
    'brand', NULL::jsonb,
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
    'esignAcceptance', v_esign_acceptance
  );
END $$;

REVOKE ALL ON FUNCTION ludy_projects.portal_link_open(text, text)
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
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_projects.portal_link_open(text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_projects.portal_link_open(text, text) TO ludy_app;
