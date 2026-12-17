-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 33C / Slice 98 (#9616):
--   1. Add validation_json jsonb column and safe linear-time validator
--      ludy_sign.is_valid_text_validation(jsonb) on ludy_sign.field and
--      ludy_sign.template_field (zero arbitrary regex / zero ReDoS).
--   2. Extend field_type CHECK constraint on ludy_sign.field and
--      ludy_sign.template_field to include 'image' (13 field types total).
--   3. Relax signature_png_base64 length CHECK on ludy_sign.field so
--      field_type = 'image' allows up to 700000 base64 chars (~512 KB PNG)
--      while keeping <= 360000 for signature/initials/stamp.
--   4. Update ludy_sign.public_record_view, ludy_sign.public_submit_context,
--      and ludy_sign.public_submit_evaluated to project validation_json and
--      support inline image fields.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Safe linear-time text validation schema validator
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_sign.is_valid_text_validation(
  p_val jsonb
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_key text;
  v_preset text;
  v_min integer := NULL;
  v_max integer := NULL;
BEGIN
  IF p_val IS NULL OR pg_catalog.jsonb_typeof(p_val) <> 'object' THEN
    RETURN false;
  END IF;

  FOR v_key IN SELECT pg_catalog.jsonb_object_keys(p_val) LOOP
    IF v_key NOT IN ('preset', 'minLength', 'maxLength', 'hint') THEN
      RETURN false;
    END IF;
  END LOOP;

  IF NOT (p_val ? 'preset') OR pg_catalog.jsonb_typeof(p_val->'preset') <> 'string' THEN
    RETURN false;
  END IF;

  v_preset := p_val->>'preset';
  IF v_preset NOT IN ('none', 'vn_mst', 'vn_cccd', 'vn_phone', 'email', 'digits_only', 'alphanumeric_code') THEN
    RETURN false;
  END IF;

  IF (p_val ? 'minLength') AND pg_catalog.jsonb_typeof(p_val->'minLength') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_val->'minLength') <> 'number'
       OR (p_val->>'minLength') !~ '^[0-9]{1,4}$' THEN
      RETURN false;
    END IF;
    v_min := (p_val->>'minLength')::integer;
    IF v_min < 0 OR v_min > 500 THEN
      RETURN false;
    END IF;
  END IF;

  IF (p_val ? 'maxLength') AND pg_catalog.jsonb_typeof(p_val->'maxLength') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_val->'maxLength') <> 'number'
       OR (p_val->>'maxLength') !~ '^[0-9]{1,4}$' THEN
      RETURN false;
    END IF;
    v_max := (p_val->>'maxLength')::integer;
    IF v_max < 1 OR v_max > 500 THEN
      RETURN false;
    END IF;
  END IF;

  IF v_min IS NOT NULL AND v_max IS NOT NULL AND v_min > v_max THEN
    RETURN false;
  END IF;

  IF (p_val ? 'hint') AND pg_catalog.jsonb_typeof(p_val->'hint') <> 'null' THEN
    IF pg_catalog.jsonb_typeof(p_val->'hint') <> 'string'
       OR pg_catalog.char_length(p_val->>'hint') > 120 THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Extend ludy_sign.field and ludy_sign.template_field columns & CHECKs
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_sign.field
  ADD COLUMN IF NOT EXISTS validation_json jsonb;

ALTER TABLE ludy_sign.field
  DROP CONSTRAINT IF EXISTS field_field_type_check;
ALTER TABLE ludy_sign.field
  ADD CONSTRAINT field_field_type_check
  CHECK (field_type IN ('signature', 'initials', 'stamp', 'date', 'text', 'number', 'formula', 'checkbox', 'dropdown', 'radio', 'attachment', 'pricing_table', 'image'));

ALTER TABLE ludy_sign.field
  DROP CONSTRAINT IF EXISTS field_validation_json_check;
ALTER TABLE ludy_sign.field
  ADD CONSTRAINT field_validation_json_check
  CHECK (
    validation_json IS NULL
    OR (field_type = 'text' AND ludy_sign.is_valid_text_validation(validation_json))
  );

ALTER TABLE ludy_sign.field
  DROP CONSTRAINT IF EXISTS field_signature_png_base64_check;
ALTER TABLE ludy_sign.field
  ADD CONSTRAINT field_signature_png_base64_check
  CHECK (
    signature_png_base64 IS NULL
    OR (field_type = 'image' AND pg_catalog.length(signature_png_base64) <= 700000)
    OR (field_type <> 'image' AND pg_catalog.length(signature_png_base64) <= 360000)
  );

ALTER TABLE ludy_sign.template_field
  ADD COLUMN IF NOT EXISTS validation_json jsonb;

ALTER TABLE ludy_sign.template_field
  DROP CONSTRAINT IF EXISTS template_field_field_type_check;
ALTER TABLE ludy_sign.template_field
  ADD CONSTRAINT template_field_field_type_check
  CHECK (field_type IN ('signature', 'initials', 'stamp', 'date', 'text', 'number', 'formula', 'checkbox', 'dropdown', 'radio', 'attachment', 'pricing_table', 'image'));

ALTER TABLE ludy_sign.template_field
  DROP CONSTRAINT IF EXISTS template_field_validation_json_check;
ALTER TABLE ludy_sign.template_field
  ADD CONSTRAINT template_field_validation_json_check
  CHECK (
    validation_json IS NULL
    OR (field_type = 'text' AND ludy_sign.is_valid_text_validation(validation_json))
  );

-- ---------------------------------------------------------------------------
-- 3. Update ludy_sign.public_record_view (project validation_json on fields)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate ceremony view (#9616).
CREATE OR REPLACE FUNCTION ludy_sign.public_record_view(
  p_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_in_person boolean := false;
  v_comments_enabled boolean := false;
  v_is_sealed boolean := false;
  v_has_sealed_pdf boolean := false;
  v_has_certificate boolean := false;
  v_signer_identity_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_fields jsonb := '[]'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_signers_progress jsonb := '[]'::jsonb;
  v_deposit jsonb;
  v_deposit_preview jsonb := NULL;
  v_dep_values jsonb := '{}'::jsonb;
  v_installments jsonb := '[]'::jsonb;
  v_installment_bank jsonb := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR (
       v_signer.user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_lookup.org_id
           AND m.user_id = v_signer.user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_in_person := v_tok.in_person_host_user_id IS NOT NULL;
  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'seq', i.seq,
          'label', i.label,
          'amount', pg_catalog.trunc(i.amount)::text,
          'currency', i.currency,
          'percent', CASE WHEN i.percent IS NOT NULL THEN pg_catalog.trim_scale(i.percent)::text ELSE NULL END,
          'dueDate', CASE WHEN i.due_date IS NOT NULL THEN pg_catalog.to_char(i.due_date, 'YYYY-MM-DD') ELSE NULL END,
          'dueTrigger', i.due_trigger,
          'paymentCode', i.memo_token,
          'status', i.status,
          'paidAt', CASE WHEN i.paid_at IS NOT NULL
            THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY i.seq ASC, i.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_installments
    FROM ludy_sign.envelope_installment i
    WHERE i.org_id = v_lookup.org_id
      AND i.envelope_id = v_env.id;

    IF pg_catalog.jsonb_array_length(v_installments) > 0 THEN
      SELECT pg_catalog.jsonb_build_object(
        'bankCode', dp.bank_code,
        'bankName', dp.bank_name,
        'accountNumber', dp.account_number,
        'accountHolder', dp.account_holder
      )
      INTO v_installment_bank
      FROM ludy_sign.deposit_profile dp
      WHERE dp.org_id = v_lookup.org_id
        AND dp.is_default = true
      LIMIT 1;
    END IF;
  END IF;

  -- Direct-link .docx merge handshake before document inspection passes.
  IF v_env.direct_link_id IS NOT NULL
     AND v_env.status = 'draft'
     AND v_signer.status = 'waiting'
     AND v_signer.user_id IS NULL
     AND v_tok.used_at IS NULL
     AND NOT v_in_person
     AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now) THEN
    IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'passcode_required',
        'passcodeRequired', true,
        'orgName', v_tenant.name,
        'title', v_env.title,
        'passcodeHint', v_signer.passcode_hint,
        'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
        'inPerson', false
      );
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;
    IF v_env.inspect_status = 'pending' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'preparing',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
    IF v_env.inspect_status = 'failed' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'prepare_failed',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
  END IF;

  IF v_tok.used_at IS NOT NULL
     AND v_signer.status = 'signed'
     AND NOT v_in_person
     AND v_env.status IN ('sent', 'in_progress', 'completed')
     AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
    v_is_sealed := (v_env.status = 'completed' AND v_env.seal_status IS NOT DISTINCT FROM 'sealed');
    IF v_deposit IS NULL
       AND pg_catalog.jsonb_array_length(v_installments) = 0
       AND NOT v_is_sealed THEN
      RETURN NULL;
    END IF;
    IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'passcode_required',
        'passcodeRequired', true,
        'orgName', v_tenant.name,
        'title', v_env.title,
        'passcodeHint', v_signer.passcode_hint,
        'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
        'inPerson', false
      );
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;

    v_has_sealed_pdf := (
      v_is_sealed
      AND v_env.sealed_storage_key IS NOT NULL
      AND v_env.sealed_generation IS NOT NULL
      AND v_env.sealed_sha256 IS NOT NULL
    );
    v_has_certificate := (
      v_is_sealed
      AND v_env.certificate_storage_key IS NOT NULL
      AND v_env.certificate_generation IS NOT NULL
      AND v_env.certificate_sha256 IS NOT NULL
    );

    -- Safe signer completion progress (display name, role, status, timestamp only; no emails/phones).
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'name', s2.name,
          'roleLabel', s2.role_label,
          'signerRole', CASE WHEN s2.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
          'routingOrder', s2.routing_order,
          'status', s2.status,
          'signedAt', CASE WHEN s2.signed_at IS NOT NULL
            THEN pg_catalog.to_char(s2.signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY s2.routing_order ASC, s2.created_at ASC, s2.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_signers_progress
    FROM ludy_sign.signer s2
    WHERE s2.org_id = v_lookup.org_id
      AND s2.envelope_id = v_env.id
      AND s2.signer_role <> 'cc';

    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'completedAt', CASE WHEN v_env.completed_at IS NOT NULL
        THEN pg_catalog.to_char(v_env.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasSealedPdf', v_has_sealed_pdf,
      'hasCertificate', v_has_certificate,
      'signers', v_signers_progress,
      'deposit', v_deposit,
      'installments', v_installments,
      'installmentBank', v_installment_bank
    );
  END IF;

  IF v_tok.used_at IS NOT NULL
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR v_env.inspect_status IS DISTINCT FROM 'passed'
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'passcode_required',
      'passcodeRequired', true,
      'orgName', v_tenant.name,
      'title', v_env.title,
      'passcodeHint', v_signer.passcode_hint,
      'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
      'inPerson', v_in_person
    );
  END IF;

  UPDATE ludy_sign.signing_token
  SET last_viewed_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id;

  IF v_signer.status = 'pending' THEN
    v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
    v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
    v_actor_label := pg_catalog.left(v_actor_label, 254);

    UPDATE ludy_sign.signer
    SET status = 'viewed',
        viewed_at = COALESCE(v_signer.viewed_at, v_now),
        signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
        signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    IF v_tok.in_person_host_user_id IS NOT NULL THEN
      PERFORM ludy_sign.public_append_event_with_host(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object(
          'routingOrder', v_signer.routing_order,
          'hostUserId', v_tok.in_person_host_user_id::text
        ),
        v_ip_hash,
        v_ua,
        v_now,
        v_tok.in_person_host_user_id
      );
    ELSE
      PERFORM ludy_sign.public_append_event(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object('routingOrder', v_signer.routing_order),
        v_ip_hash,
        v_ua,
        v_now
      );
    END IF;
  END IF;

  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'otp_required',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'maskedEmail', ludy_sign.mask_email(v_signer.email),
      'inPerson', v_in_person
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'docIndex', d.doc_index,
        'title', d.title,
        'pageCount', COALESCE(d.page_count, 1),
        'pageDimensions', COALESCE(d.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', d.source_sha256
      )
      ORDER BY d.doc_index ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_documents
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  IF pg_catalog.jsonb_array_length(v_documents) = 0 THEN
    v_documents := pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'id', NULL,
        'docIndex', 1,
        'title', v_env.title,
        'pageCount', COALESCE(v_env.page_count, 1),
        'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', v_env.source_sha256
      )
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'documentId', f.document_id,
        'fieldKey', f.field_key,
        'fieldType', f.field_type,
        'pageNumber', f.page_number,
        'xNorm', f.x_norm::text,
        'yNorm', f.y_norm::text,
        'wNorm', f.w_norm::text,
        'hNorm', f.h_norm::text,
        'label', f.label,
        'required', f.required,
        'fontSizePt', f.font_size_pt,
        'valueText', f.value_text,
        'valueChecked', f.value_checked,
        'options', f.options_json,
        'condition', f.condition_json,
        'formula', f.formula_json,
        'validation', f.validation_json,
        'attachment', CASE WHEN f.attachment_file_id IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'fileId', f.attachment_file_id,
          'filename', f.attachment_filename,
          'contentType', f.attachment_content_type,
          'sizeBytes', f.attachment_size_bytes,
          'sha256', f.attachment_sha256,
          'uploadedAt', CASE WHEN f.filled_at IS NOT NULL
            THEN pg_catalog.to_char(f.filled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ELSE NULL END
      )
      ORDER BY COALESCE(d.doc_index, 1) ASC, f.page_number, f.y_norm, f.x_norm, f.id
    ),
    '[]'::jsonb
  )
  INTO v_fields
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values
  INTO v_dep_values
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  IF NOT v_in_person AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT pg_catalog.jsonb_build_object(
      'amountMode', 'formula',
      'formulaFieldKey', ed.formula_field_key,
      'depositPercent', ed.deposit_percent
    )
    INTO v_deposit_preview
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL
    LIMIT 1;
  END IF;

  v_comments_enabled :=
    (NOT v_in_person)
    AND (v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes'))
    AND v_signer.require_email_otp
    AND v_otp_verified;

  IF v_comments_enabled THEN
    v_signer_identity_hash := pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_lookup.org_id::text
            || '|' || v_signer.id::text
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.name, '')))
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.email, '')))
            || '|' || v_signer.delegation_count::text,
          'UTF8'
        )
      ),
      'hex'
    );
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', sub.id,
          'parentCommentId', sub.parent_comment_id,
          'documentId', sub.document_id,
          'docIndex', sub.doc_index,
          'pageNumber', sub.page_number,
          'quoteExcerpt', sub.quote_excerpt,
          'authorType', sub.author_type,
          'authorLabel', sub.author_label,
          'body', sub.body,
          'status', sub.status,
          'tainted', sub.tainted,
          'createdAt', pg_catalog.to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'resolvedAt', CASE WHEN sub.resolved_at IS NOT NULL
            THEN pg_catalog.to_char(sub.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY sub.created_at ASC, sub.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_comments
    FROM (
      SELECT c.*
      FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_lookup.org_id
        AND c.envelope_id = v_env.id
        AND c.signer_id = v_signer.id
        AND c.signer_identity_hash = v_signer_identity_hash
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200
    ) sub;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'state', 'ready',
    'orgName', v_tenant.name,
    'title', v_env.title,
    'message', v_env.message,
    'signerName', v_signer.name,
    'roleLabel', v_signer.role_label,
    'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'expiresAt', pg_catalog.to_char(v_tok.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pageCount', COALESCE(v_env.page_count, 1),
    'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
    'documents', v_documents,
    'requireEmailOtp', v_signer.require_email_otp,
    'otpVerified', v_otp_verified,
    'allowDelegation', (v_env.allow_delegation AND v_tok.in_person_host_user_id IS NULL AND v_signer.user_id IS NULL AND v_signer.signer_role IN ('signer', 'approver') AND v_signer.delegation_count < 2),
    'delegationCount', v_signer.delegation_count,
    'delegatedFromName', v_signer.delegated_from_name,
    'inPerson', v_in_person,
    'fields', v_fields,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'depositPreview', v_deposit_preview,
    'commentsEnabled', v_comments_enabled,
    'comments', v_comments,
    'installments', v_installments,
    'installmentBank', v_installment_bank,
    'sharedSummary', CASE
      WHEN v_env.share_summary_with_signers AND v_env.shared_summary_json IS NOT NULL THEN v_env.shared_summary_json
      ELSE NULL
    END
  );
END $$;

-- ---------------------------------------------------------------------------
-- 4. Update ludy_sign.public_submit_context (project validation_json)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate submit context (#9616).
CREATE OR REPLACE FUNCTION ludy_sign.public_submit_context(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_fields jsonb := '[]'::jsonb;
  v_dep_values jsonb := '{}'::jsonb;
  v_dep_hash text;
  v_has_logic boolean := false;
  v_has_number boolean := false;
  v_dep_row record;
  v_target_field record;
  v_target_json jsonb := NULL;
  v_target_hash text := NULL;
  v_formula_deposit jsonb := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT e.id, e.status, e.inspect_status, e.direct_link_id, e.expires_at, e.source_kind
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id;

  SELECT s.id, s.signer_role, s.status, s.user_id, s.require_email_otp, s.passcode_hash, s.passcode_verified_at
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id;

  SELECT tok.id, tok.revoked_at, tok.used_at, tok.expires_at
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR v_signer.status IN ('voided', 'expired')
     OR v_env.status IN ('voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now)
     OR (
       v_signer.user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_lookup.org_id
           AND m.user_id = v_signer.user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF v_env.inspect_status IS DISTINCT FROM 'passed'
     AND (
       v_env.status IN ('sent', 'in_progress')
       OR (v_env.direct_link_id IS NOT NULL AND v_env.status = 'draft' AND v_signer.status = 'waiting' AND v_signer.user_id IS NULL)
     ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_inspected');
  END IF;

  IF v_signer.status = 'waiting' OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN NULL;
  END IF;

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'passcode_required');
  END IF;

  IF v_signer.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'otp_required');
  END IF;

  SELECT
    COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', f.id,
          'fieldKey', f.field_key,
          'fieldType', f.field_type,
          'required', f.required,
          'valueText', f.value_text,
          'valueChecked', f.value_checked,
          'options', f.options_json,
          'condition', f.condition_json,
          'formula', f.formula_json,
          'validation', f.validation_json,
          'hasAttachment', (f.attachment_file_id IS NOT NULL)
        )
        ORDER BY COALESCE(d.doc_index, 1) ASC, f.id ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(pg_catalog.bool_or(f.condition_json IS NOT NULL OR f.field_type IN ('formula', 'pricing_table')), false),
    COALESCE(pg_catalog.bool_or(f.field_type = 'number'), false)
  INTO v_fields, v_has_logic, v_has_number
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values, dc.dependency_hash
  INTO v_dep_values, v_dep_hash
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT
      ed.formula_field_key,
      ed.deposit_percent,
      ed.snapshot_bank_code,
      ed.snapshot_account_number,
      ed.memo_token
    INTO v_dep_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.amount IS NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL;

    IF FOUND THEN
      SELECT f.id, f.signer_id, f.field_type, f.value_text, (f.filled_at IS NOT NULL) AS filled
      INTO v_target_field
      FROM ludy_sign.field f
      WHERE f.org_id = v_lookup.org_id
        AND f.envelope_id = v_env.id
        AND f.field_key = v_dep_row.formula_field_key
        AND f.field_type IN ('number', 'formula', 'pricing_table')
      LIMIT 1;

      IF FOUND THEN
        v_target_json := pg_catalog.jsonb_build_object(
          'id', v_target_field.id,
          'signerId', v_target_field.signer_id,
          'fieldType', v_target_field.field_type,
          'valueText', v_target_field.value_text,
          'filled', v_target_field.filled
        );
        v_target_hash := pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to(v_target_json::text, 'UTF8')),
          'hex'
        );
      ELSE
        v_target_json := NULL;
        v_target_hash := pg_catalog.encode(
          pg_catalog.sha256(pg_catalog.convert_to('none', 'UTF8')),
          'hex'
        );
      END IF;

      v_formula_deposit := pg_catalog.jsonb_build_object(
        'signerId', v_signer.id,
        'formulaFieldKey', v_dep_row.formula_field_key,
        'depositPercent', v_dep_row.deposit_percent,
        'bankCode', v_dep_row.snapshot_bank_code,
        'accountNumber', v_dep_row.snapshot_account_number,
        'memoToken', v_dep_row.memo_token,
        'targetField', v_target_json,
        'targetHash', v_target_hash
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ready',
    'orgId', v_lookup.org_id,
    'signerId', v_signer.id,
    'hasLogic', v_has_logic,
    'hasNumber', v_has_number,
    'dependencyHash', v_dep_hash,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'fields', v_fields,
    'formulaDeposit', v_formula_deposit
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Update ludy_sign.public_submit_evaluated (support field_type = 'image')
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate signing submit (#9616).
CREATE OR REPLACE FUNCTION ludy_sign.public_submit_evaluated(
  p_token_sha256 text,
  p_consent_accepted boolean,
  p_signature_kind text,
  p_signature_typed_text text,
  p_fields jsonb,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_message_id_domain text DEFAULT 'crove.invalid',
  p_server_eval jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_field record;
  v_sub jsonb;
  v_sub_text text;
  v_sub_png text;
  v_raw_b64 text;
  v_png_bytes bytea;
  v_sub_checked boolean;
  v_saw_sig_png boolean := false;
  v_filled_count integer := 0;
  v_doc_count integer := 1;
  v_sig_kind text;
  v_typed_text text := pg_catalog.left(NULLIF(pg_catalog.btrim(COALESCE(p_signature_typed_text, '')), ''), 200);
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_total_signers integer := 0;
  v_remaining integer := 0;
  v_all_completed boolean := false;
  v_next_env_status text;
  v_next_order integer;
  v_outbox_id uuid;
  v_domain text := CASE WHEN p_message_id_domain IS NOT NULL AND pg_catalog.btrim(p_message_id_domain) ~ '^[A-Za-z0-9.-]{1,120}$'
    THEN pg_catalog.lower(pg_catalog.btrim(p_message_id_domain)) ELSE 'crove.invalid' END;
  v_org_name text;
  v_doc_title text;
  v_next_signer record;
  v_to_email text;
  v_to_hash text;
  v_suppressed boolean;
  v_invalid_field_count integer := 0;
  v_dup_field_count integer := 0;
  v_deposit jsonb;
  v_has_logic boolean := false;
  v_dep_hash text;
  v_hidden_ids uuid[] := ARRAY[]::uuid[];
  v_invalid_hidden_count integer := 0;
  v_is_hidden boolean := false;
  v_computed_val text;
  v_pricing_json jsonb;
  v_deposit_row record;
  v_has_formula_deposit boolean := false;
  v_target_field record;
  v_target_json jsonb;
  v_target_hash text;
  v_target_numeric_text text;
  v_resolved_amount numeric;
  v_resolved_amount_text text;
  v_eval_amount text;
  v_eval_emvco text;
  v_emvco_amount_tag text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  -- Canonical lock order: envelope -> signer (all envelope signers ORDER BY id) -> signing_token -> field (ORDER BY id) -> envelope_deposit.
  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  PERFORM 1
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
  ORDER BY s.id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.id = v_lookup.signer_id;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR v_signer.status IN ('voided', 'expired')
     OR v_env.status IN ('voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now)
     OR (
       v_signer.user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_lookup.org_id
           AND m.user_id = v_signer.user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF v_env.inspect_status IS DISTINCT FROM 'passed'
     AND (
       v_env.status IN ('sent', 'in_progress')
       OR (v_env.direct_link_id IS NOT NULL AND v_env.status = 'draft' AND v_signer.status = 'waiting' AND v_signer.user_id IS NULL)
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DOCUMENT_NOT_INSPECTED',
      'httpStatus', 409,
      'message', 'Document inspection has not passed yet'
    );
  END IF;

  IF v_signer.status = 'waiting' OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_env.routing_mode = 'sequential'
     AND NOT EXISTS (
       SELECT 1
       FROM ludy_sign.signer s_rem
       WHERE s_rem.org_id = v_lookup.org_id
         AND s_rem.envelope_id = v_env.id
         AND s_rem.id <> v_signer.id
         AND s_rem.signer_role <> 'cc'
         AND s_rem.status <> 'signed'
         AND s_rem.routing_order <= v_signer.routing_order
     ) THEN
    SELECT pg_catalog.min(s_nxt.routing_order)
    INTO v_next_order
    FROM ludy_sign.signer s_nxt
    WHERE s_nxt.org_id = v_lookup.org_id
      AND s_nxt.envelope_id = v_env.id
      AND s_nxt.signer_role <> 'cc'
      AND s_nxt.status = 'waiting';

    IF v_next_order IS NOT NULL AND EXISTS (
      SELECT 1
      FROM ludy_sign.signer s_bad
      WHERE s_bad.org_id = v_lookup.org_id
        AND s_bad.envelope_id = v_env.id
        AND s_bad.signer_role <> 'cc'
        AND s_bad.status = 'waiting'
        AND s_bad.routing_order = v_next_order
        AND s_bad.user_id IS NOT NULL
        AND NOT ludy_sign.signer_token_writer_allowed(v_lookup.org_id, s_bad.user_id)
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_COUNTERSIGNER_UNAVAILABLE',
        'httpStatus', 409,
        'message', 'Next internal countersigner is no longer an active organization writer'
      );
    END IF;
    v_next_order := NULL;
  END IF;

  IF NOT COALESCE(p_consent_accepted, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_CONSENT_REQUIRED',
      'httpStatus', 422,
      'message', 'Electronic signature consent must be accepted before submitting'
    );
  END IF;

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before signing'
    );
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before signing'
    );
  END IF;

  IF p_signature_kind IS NOT NULL AND p_signature_kind NOT IN ('draw', 'type') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid signature kind');
  END IF;

  IF p_fields IS NULL OR pg_catalog.jsonb_typeof(p_fields) <> 'array' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'fields must be an array');
  END IF;

  SELECT GREATEST(pg_catalog.count(*)::integer, 1)
  INTO v_doc_count
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  SELECT pg_catalog.count(*)::integer
  INTO v_invalid_field_count
  FROM pg_catalog.jsonb_array_elements(p_fields) elem
  WHERE pg_catalog.jsonb_typeof(elem) <> 'object'
     OR COALESCE(elem->>'fieldId', '') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
     OR NOT EXISTS (
       SELECT 1
       FROM ludy_sign.field f
       WHERE f.org_id = v_lookup.org_id
         AND f.envelope_id = v_env.id
         AND f.signer_id = v_signer.id
         AND f.id = (elem->>'fieldId')::uuid
     );

  IF v_invalid_field_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 422,
      'message', 'Submitted field is not assigned to this signer'
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_dup_field_count
  FROM (
    SELECT (elem->>'fieldId')::uuid AS fid
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    GROUP BY (elem->>'fieldId')::uuid
    HAVING pg_catalog.count(*) > 1
  ) dup;

  IF v_dup_field_count > 0 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DUPLICATE_FIELD',
      'httpStatus', 422,
      'message', 'Duplicate submission for the same field'
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
      AND (f.condition_json IS NOT NULL OR f.field_type IN ('formula', 'pricing_table'))
  )
  INTO v_has_logic;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT ed.*
    INTO v_deposit_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.amount IS NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL;
    v_has_formula_deposit := FOUND;
  END IF;

  IF v_has_logic THEN
    IF p_server_eval IS NULL OR pg_catalog.jsonb_typeof(p_server_eval) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Server logic evaluation payload is required for conditional, formula, or pricing table fields'
      );
    END IF;

    SELECT dc.dependency_hash
    INTO v_dep_hash
    FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

    IF COALESCE(p_server_eval->>'dependencyHash', '') IS DISTINCT FROM v_dep_hash THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'STALE_DEPENDENCY',
        'httpStatus', 409,
        'message', 'Referenced upstream field values changed; retry submission'
      );
    END IF;

    IF p_server_eval ? 'hiddenFieldIds' THEN
      IF pg_catalog.jsonb_typeof(p_server_eval->'hiddenFieldIds') <> 'array' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD',
          'httpStatus', 422,
          'message', 'hiddenFieldIds must be an array'
        );
      END IF;

      SELECT pg_catalog.count(*)::integer
      INTO v_invalid_hidden_count
      FROM pg_catalog.jsonb_array_elements_text(p_server_eval->'hiddenFieldIds') AS hid(val)
      WHERE hid.val !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
         OR NOT EXISTS (
           SELECT 1
           FROM ludy_sign.field f
           WHERE f.org_id = v_lookup.org_id
             AND f.envelope_id = v_env.id
             AND f.signer_id = v_signer.id
             AND f.id = hid.val::uuid
             AND f.condition_json IS NOT NULL
             AND f.field_type NOT IN ('signature', 'stamp', 'initials')
         );

      IF v_invalid_hidden_count > 0 THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD',
          'httpStatus', 422,
          'message', 'hiddenFieldIds contains an unconditioned or foreign field'
        );
      END IF;

      SELECT COALESCE(
        ARRAY(
          SELECT DISTINCT hid.val::uuid
          FROM pg_catalog.jsonb_array_elements_text(p_server_eval->'hiddenFieldIds') AS hid(val)
        ),
        ARRAY[]::uuid[]
      )
      INTO v_hidden_ids;
    END IF;

    IF (p_server_eval ? 'computedFormulas')
       AND pg_catalog.jsonb_typeof(p_server_eval->'computedFormulas') <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'computedFormulas must be an object'
      );
    END IF;

    IF (p_server_eval ? 'computedPricingTables')
       AND pg_catalog.jsonb_typeof(p_server_eval->'computedPricingTables') <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'computedPricingTables must be an object'
      );
    END IF;
  ELSIF p_server_eval IS NOT NULL THEN
    IF pg_catalog.jsonb_typeof(p_server_eval) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Invalid server evaluation payload'
      );
    END IF;
    IF (p_server_eval ? 'hiddenFieldIds')
       AND pg_catalog.jsonb_typeof(p_server_eval->'hiddenFieldIds') = 'array'
       AND pg_catalog.jsonb_array_length(p_server_eval->'hiddenFieldIds') > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'hiddenFieldIds is not allowed when signer has no conditional fields'
      );
    END IF;
  END IF;

  IF v_has_formula_deposit AND p_server_eval IS NOT NULL AND p_server_eval ? 'formulaDeposit' THEN
    IF pg_catalog.jsonb_typeof(p_server_eval->'formulaDeposit') <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD',
        'httpStatus', 422,
        'message', 'Invalid formulaDeposit payload'
      );
    END IF;

    SELECT f.id, f.signer_id, f.field_type, f.value_text, (f.filled_at IS NOT NULL) AS filled
    INTO v_target_field
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.field_key = v_deposit_row.formula_field_key
      AND f.field_type IN ('number', 'formula', 'pricing_table')
    LIMIT 1;

    IF FOUND THEN
      v_target_json := pg_catalog.jsonb_build_object(
        'id', v_target_field.id,
        'signerId', v_target_field.signer_id,
        'fieldType', v_target_field.field_type,
        'valueText', v_target_field.value_text,
        'filled', v_target_field.filled
      );
      v_target_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_target_json::text, 'UTF8')),
        'hex'
      );
    ELSE
      v_target_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to('none', 'UTF8')),
        'hex'
      );
    END IF;

    IF COALESCE(p_server_eval->'formulaDeposit'->>'targetHash', '') IS DISTINCT FROM v_target_hash THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'STALE_DEPENDENCY',
        'httpStatus', 409,
        'message', 'Referenced upstream field values changed; retry submission'
      );
    END IF;
  END IF;

  FOR v_field IN
    SELECT f.*, d.doc_index AS doc_index, d.title AS doc_title
    FROM ludy_sign.field f
    LEFT JOIN ludy_sign.envelope_document d
      ON d.org_id = f.org_id
     AND d.id = f.document_id
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
    ORDER BY COALESCE(d.doc_index, 1) ASC, f.id ASC
    FOR UPDATE OF f
  LOOP
    v_is_hidden := v_field.id = ANY(v_hidden_ids);
    IF v_is_hidden THEN
      CONTINUE;
    END IF;

    SELECT elem INTO v_sub
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    WHERE (elem->>'fieldId')::uuid = v_field.id
    LIMIT 1;

    IF v_field.field_type IN ('signature', 'stamp') THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Signature text exceeds maximum length');
      END IF;
      IF v_sub_png IS NOT NULL THEN
        v_raw_b64 := CASE
          WHEN v_sub_png LIKE 'data:image/png;base64,%' THEN pg_catalog.substr(v_sub_png, 23)
          WHEN v_sub_png LIKE 'data:%' THEN NULL
          ELSE v_sub_png
        END;
        IF v_raw_b64 IS NULL OR pg_catalog.length(v_raw_b64) > 360000 OR v_raw_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp PNG is malformed');
        END IF;
        BEGIN
          v_png_bytes := pg_catalog.decode(v_raw_b64, 'base64');
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp PNG base64 decode failed');
        END;
        IF pg_catalog.octet_length(v_png_bytes) < 45
           OR pg_catalog.octet_length(v_png_bytes) > 262144
           OR pg_catalog.substr(v_png_bytes, 1, 8) IS DISTINCT FROM '\x89504e470d0a1a0a'::bytea THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Signature or stamp payload does not contain a valid PNG image');
        END IF;
        v_saw_sig_png := true;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', CASE WHEN v_field.field_type = 'stamp'
            THEN 'Required stamp field is missing a PNG stamp'
            ELSE 'Required signature field is missing a PNG signature' END
        );
      END IF;
    ELSIF v_field.field_type = 'image' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        v_raw_b64 := CASE
          WHEN v_sub_png LIKE 'data:image/png;base64,%' THEN pg_catalog.substr(v_sub_png, 23)
          WHEN v_sub_png LIKE 'data:%' THEN NULL
          ELSE v_sub_png
        END;
        IF v_raw_b64 IS NULL OR pg_catalog.length(v_raw_b64) > 700000 OR v_raw_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Image field PNG is malformed');
        END IF;
        BEGIN
          v_png_bytes := pg_catalog.decode(v_raw_b64, 'base64');
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Image field PNG base64 decode failed');
        END;
        IF pg_catalog.octet_length(v_png_bytes) < 45
           OR pg_catalog.octet_length(v_png_bytes) > 524288
           OR pg_catalog.substr(v_png_bytes, 1, 8) IS DISTINCT FROM '\x89504e470d0a1a0a'::bytea THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Image field payload does not contain a valid PNG image');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required image field is missing a PNG image'
        );
      END IF;
    ELSIF v_field.field_type = 'initials' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Initials text exceeds maximum length');
      END IF;
      IF v_sub_png IS NOT NULL THEN
        v_raw_b64 := CASE
          WHEN v_sub_png LIKE 'data:image/png;base64,%' THEN pg_catalog.substr(v_sub_png, 23)
          WHEN v_sub_png LIKE 'data:%' THEN NULL
          ELSE v_sub_png
        END;
        IF v_raw_b64 IS NULL OR pg_catalog.length(v_raw_b64) > 360000 OR v_raw_b64 !~ '^[A-Za-z0-9+/]+={0,2}$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials PNG is malformed');
        END IF;
        BEGIN
          v_png_bytes := pg_catalog.decode(v_raw_b64, 'base64');
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials PNG base64 decode failed');
        END;
        IF pg_catalog.octet_length(v_png_bytes) < 45
           OR pg_catalog.octet_length(v_png_bytes) > 262144
           OR pg_catalog.substr(v_png_bytes, 1, 8) IS DISTINCT FROM '\x89504e470d0a1a0a'::bytea THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_SIGNATURE_PNG', 'httpStatus', 422, 'message', 'Initials payload does not contain a valid PNG image');
        END IF;
      END IF;
      IF v_sub_png IS NULL AND v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required initials field must be provided');
      END IF;
    ELSIF v_field.field_type = 'text' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueText' THEN
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      ELSE
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_field.value_text, '')), '');
      END IF;
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Field text exceeds maximum length');
      END IF;
      IF v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required text or date field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'number' THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        IF pg_catalog.length(v_sub_text) > 64 OR v_sub_text !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Number field must contain a valid decimal number');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required number field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'formula' THEN
      v_computed_val := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'computedFormulas'->>(v_field.id::text), '')), '');
      IF v_computed_val IS NULL OR pg_catalog.length(v_computed_val) > 64 OR v_computed_val !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_FIELD', 'httpStatus', 422, 'message', 'Formula field is missing a valid server-computed decimal value');
      END IF;
    ELSIF v_field.field_type = 'pricing_table' THEN
      v_computed_val := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'computedPricingTables'->>(v_field.id::text), '')), '');
      IF v_computed_val IS NOT NULL THEN
        IF pg_catalog.length(v_computed_val) > 2000 THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_FIELD', 'httpStatus', 422, 'message', 'Pricing table server-computed payload exceeds maximum length');
        END IF;
        BEGIN
          v_pricing_json := v_computed_val::jsonb;
        EXCEPTION WHEN OTHERS THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_FIELD', 'httpStatus', 422, 'message', 'Pricing table server-computed payload is malformed JSON');
        END;
        IF pg_catalog.jsonb_typeof(v_pricing_json) <> 'object'
           OR COALESCE(v_pricing_json->>'grandTotal', '') !~ '^[0-9]+(\.[0-9]+)?$'
           OR pg_catalog.length(pg_catalog.btrim(COALESCE(v_pricing_json->>'summaryText', ''))) < 1 THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_INVALID_FIELD', 'httpStatus', 422, 'message', 'Pricing table field is missing a valid server-computed total');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required pricing table field must have a selected package'
        );
      END IF;
    ELSIF v_field.field_type = 'date' THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL AND pg_catalog.length(v_sub_text) > 2000 THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Field text exceeds maximum length');
      END IF;
      IF v_sub_text IS NULL AND v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required text or date field must not be empty');
      END IF;
    ELSIF v_field.field_type = 'checkbox' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueChecked' THEN
        IF pg_catalog.jsonb_typeof(v_sub->'valueChecked') <> 'boolean' THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Checkbox value must be a boolean');
        END IF;
        v_sub_checked := (v_sub->>'valueChecked')::boolean;
        IF v_field.required AND v_sub_checked IS DISTINCT FROM true THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required checkbox field must be checked');
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SIGN_FIELD_REQUIRED', 'httpStatus', 422, 'documentId', v_field.document_id, 'message', 'Required checkbox field must be checked');
      END IF;
    ELSIF v_field.field_type IN ('dropdown', 'radio') THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        IF v_field.options_json IS NULL OR NOT EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements_text(v_field.options_json) AS opt(val)
          WHERE opt.val = v_sub_text
        ) THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_FIELD_OPTION',
            'httpStatus', 422,
            'message', 'Submitted choice is not among the allowed options for this field'
          );
        END IF;
      ELSIF v_field.required THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_FIELD_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required choice field must have a selected option'
        );
      END IF;
    ELSIF v_field.field_type = 'attachment' THEN
      IF v_field.required AND v_field.attachment_file_id IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_ATTACHMENT_REQUIRED',
          'httpStatus', 422,
          'documentId', v_field.document_id,
          'message', 'Required supporting attachment must be uploaded before submitting'
        );
      END IF;
    END IF;
  END LOOP;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  IF v_tok.expires_at <= v_now
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  UPDATE ludy_sign.signing_token
  SET used_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id
    AND used_at IS NULL
    AND revoked_at IS NULL
    AND expires_at > v_now;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  FOR v_field IN
    SELECT f.*
    FROM ludy_sign.field f
    WHERE f.org_id = v_lookup.org_id
      AND f.envelope_id = v_env.id
      AND f.signer_id = v_signer.id
    ORDER BY f.id
  LOOP
    v_is_hidden := v_field.id = ANY(v_hidden_ids);
    IF v_is_hidden THEN
      UPDATE ludy_sign.field
      SET value_text = NULL,
          value_checked = NULL,
          signature_png_base64 = NULL,
          attachment_file_id = NULL,
          attachment_filename = NULL,
          attachment_content_type = NULL,
          attachment_size_bytes = NULL,
          attachment_sha256 = NULL,
          filled_at = NULL,
          updated_at = v_now
      WHERE org_id = v_lookup.org_id AND id = v_field.id;
      CONTINUE;
    END IF;

    SELECT elem INTO v_sub
    FROM pg_catalog.jsonb_array_elements(p_fields) elem
    WHERE (elem->>'fieldId')::uuid = v_field.id
    LIMIT 1;

    IF v_field.field_type = 'signature' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        IF v_sub_png LIKE 'data:image/png;base64,%' THEN
          v_sub_png := pg_catalog.substr(v_sub_png, 23);
        END IF;
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = COALESCE(v_typed_text, NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '')),
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'stamp' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        IF v_sub_png LIKE 'data:image/png;base64,%' THEN
          v_sub_png := pg_catalog.substr(v_sub_png, 23);
        END IF;
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), ''),
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'image' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL THEN
        IF v_sub_png LIKE 'data:image/png;base64,%' THEN
          v_sub_png := pg_catalog.substr(v_sub_png, 23);
        END IF;
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = NULL,
            value_checked = NULL,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'initials' THEN
      v_sub_png := NULLIF(v_sub->>'signaturePngBase64', '');
      IF v_sub_png IS NOT NULL AND v_sub_png LIKE 'data:image/png;base64,%' THEN
        v_sub_png := pg_catalog.substr(v_sub_png, 23);
      END IF;
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_png IS NOT NULL OR v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET signature_png_base64 = v_sub_png,
            value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'text' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueText' THEN
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      ELSE
        v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_field.value_text, '')), '');
      END IF;
      IF v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      ELSIF v_field.value_text IS NOT NULL THEN
        UPDATE ludy_sign.field
        SET value_text = NULL,
            filled_at = NULL,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'formula' THEN
      v_computed_val := pg_catalog.btrim(p_server_eval->'computedFormulas'->>(v_field.id::text));
      v_filled_count := v_filled_count + 1;
      UPDATE ludy_sign.field
      SET value_text = v_computed_val,
          value_checked = NULL,
          signature_png_base64 = NULL,
          filled_at = v_now,
          updated_at = v_now
      WHERE org_id = v_lookup.org_id AND id = v_field.id;
    ELSIF v_field.field_type = 'pricing_table' THEN
      v_computed_val := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'computedPricingTables'->>(v_field.id::text), '')), '');
      IF v_computed_val IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_text = v_computed_val,
            value_checked = NULL,
            signature_png_base64 = NULL,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type IN ('date', 'dropdown', 'radio', 'number') THEN
      v_sub_text := NULLIF(pg_catalog.btrim(COALESCE(v_sub->>'valueText', '')), '');
      IF v_sub_text IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_text = v_sub_text,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'checkbox' THEN
      IF v_sub IS NOT NULL AND v_sub ? 'valueChecked' THEN
        v_filled_count := v_filled_count + 1;
        UPDATE ludy_sign.field
        SET value_checked = (v_sub->>'valueChecked')::boolean,
            filled_at = v_now,
            updated_at = v_now
        WHERE org_id = v_lookup.org_id AND id = v_field.id;
      END IF;
    ELSIF v_field.field_type = 'attachment' THEN
      IF v_field.attachment_file_id IS NOT NULL THEN
        v_filled_count := v_filled_count + 1;
      END IF;
    END IF;
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_sig_kind := COALESCE(p_signature_kind, CASE WHEN v_typed_text IS NOT NULL THEN 'type' WHEN v_saw_sig_png THEN 'draw' ELSE NULL END);

  UPDATE ludy_sign.signer
  SET status = 'signed',
      signed_at = v_now,
      consent_accepted_at = COALESCE(v_signer.consent_accepted_at, v_now),
      signature_kind = v_sig_kind,
      signature_typed_text = v_typed_text,
      signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
      signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_signer.id;

  SELECT
    pg_catalog.count(*) FILTER (WHERE s.signer_role <> 'cc')::integer,
    pg_catalog.count(*) FILTER (WHERE s.signer_role <> 'cc' AND s.status <> 'signed')::integer
  INTO v_total_signers, v_remaining
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_env.id;

  v_all_completed := v_remaining = 0;
  v_next_env_status := CASE WHEN v_all_completed THEN 'completed' ELSE 'in_progress' END;

  UPDATE ludy_sign.envelope
  SET status = v_next_env_status,
      completed_at = CASE WHEN v_all_completed THEN v_now ELSE completed_at END,
      version = v_env.version + 1,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_env.id;

  IF v_all_completed AND v_has_formula_deposit THEN
    SELECT ed.*
    INTO v_deposit_row
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
    FOR UPDATE;

    IF FOUND
       AND v_deposit_row.amount_mode = 'formula'
       AND v_deposit_row.snapshot_frozen_at IS NOT NULL
       AND v_deposit_row.amount IS NULL
       AND v_deposit_row.formula_field_key IS NOT NULL
       AND v_deposit_row.deposit_percent IS NOT NULL THEN
      SELECT f.field_type, f.value_text, f.filled_at
      INTO v_target_field
      FROM ludy_sign.field f
      WHERE f.org_id = v_lookup.org_id
        AND f.envelope_id = v_env.id
        AND f.field_key = v_deposit_row.formula_field_key
        AND f.field_type IN ('number', 'formula', 'pricing_table')
      LIMIT 1;

      IF FOUND
         AND v_target_field.filled_at IS NOT NULL
         AND v_target_field.value_text IS NOT NULL THEN
        IF v_target_field.field_type = 'pricing_table' THEN
          BEGIN
            v_target_numeric_text := NULLIF(pg_catalog.btrim(COALESCE((v_target_field.value_text::jsonb)->>'grandTotal', '')), '');
          EXCEPTION WHEN OTHERS THEN
            v_target_numeric_text := NULL;
          END;
        ELSE
          v_target_numeric_text := v_target_field.value_text;
        END IF;

        IF v_target_numeric_text IS NOT NULL
           AND pg_catalog.length(v_target_numeric_text) <= 64
           AND v_target_numeric_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
          v_resolved_amount := pg_catalog.round(
            (v_target_numeric_text::numeric * v_deposit_row.deposit_percent::numeric) / 100.0,
            0
          );
          IF v_resolved_amount > 0 AND v_resolved_amount <= 9999999999999999 THEN
            v_resolved_amount_text := pg_catalog.trunc(v_resolved_amount)::text;
            v_eval_amount := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'formulaDeposit'->>'amount', '')), '');
            v_eval_emvco := NULLIF(pg_catalog.btrim(COALESCE(p_server_eval->'formulaDeposit'->>'emvcoPayload', '')), '');
            v_emvco_amount_tag := '54' || pg_catalog.lpad(pg_catalog.char_length(v_resolved_amount_text)::text, 2, '0') || v_resolved_amount_text;

            IF v_eval_amount IS DISTINCT FROM v_resolved_amount_text THEN
              v_eval_emvco := NULL;
            END IF;
            IF v_eval_emvco IS NOT NULL AND (
              pg_catalog.char_length(v_eval_emvco) > 512
              OR v_eval_emvco !~ '^000201010212.*5303704.*5802VN.*6304[0-9A-F]{4}$'
              OR pg_catalog.strpos(v_eval_emvco, v_deposit_row.snapshot_account_number) = 0
              OR pg_catalog.strpos(v_eval_emvco, v_deposit_row.memo_token) = 0
              OR pg_catalog.strpos(v_eval_emvco, v_emvco_amount_tag) = 0
            ) THEN
              v_eval_emvco := NULL;
            END IF;

            PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', v_env.id::text, true);
            BEGIN
              UPDATE ludy_sign.envelope_deposit ed
              SET amount = pg_catalog.trunc(v_resolved_amount),
                  snapshot_emvco_payload = v_eval_emvco,
                  updated_at = v_now
              WHERE ed.org_id = v_lookup.org_id
                AND ed.id = v_deposit_row.id;
            EXCEPTION WHEN OTHERS THEN
              PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', '', true);
              RAISE;
            END;
            PERFORM pg_catalog.set_config('ludy.sign_deposit_resolve', '', true);
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  IF v_tok.in_person_host_user_id IS NOT NULL THEN
    PERFORM ludy_sign.public_append_event_with_host(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'in_person_signed',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'routingOrder', v_signer.routing_order,
        'signatureKind', v_sig_kind,
        'filledFields', v_filled_count,
        'documentCount', v_doc_count,
        'hostUserId', v_tok.in_person_host_user_id::text
      ),
      v_ip_hash,
      v_ua,
      v_now,
      v_tok.in_person_host_user_id
    );
  ELSE
    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'signer_signed',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'routingOrder', v_signer.routing_order,
        'signatureKind', v_sig_kind,
        'filledFields', v_filled_count,
        'documentCount', v_doc_count
      ),
      v_ip_hash,
      v_ua,
      v_now
    );
  END IF;

  PERFORM ludy_sign.webhook_enqueue_internal(
    v_lookup.org_id,
    v_env.id,
    'sign.signer.signed',
    v_next_env_status,
    v_now,
    v_signer.id,
    v_signer.signer_role,
    v_now,
    NULL,
    NULL,
    NULL
  );

  IF v_all_completed THEN
    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      NULL,
      'envelope_completed',
      'system',
      'system:sign-public',
      v_env.source_sha256,
      pg_catalog.jsonb_build_object('completedSignerCount', v_total_signers, 'documentCount', v_doc_count),
      NULL,
      NULL,
      v_now
    );

    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (
      v_lookup.org_id,
      'sign.envelope.seal_queued',
      pg_catalog.jsonb_build_object('envelopeId', v_env.id::text),
      'system'
    )
    RETURNING id INTO v_outbox_id;

    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
    VALUES (v_lookup.org_id, v_outbox_id);

    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  ELSIF v_env.routing_mode = 'sequential' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_sign.signer s
      WHERE s.org_id = v_lookup.org_id
        AND s.envelope_id = v_env.id
        AND s.signer_role <> 'cc'
        AND s.status <> 'signed'
        AND s.routing_order <= v_signer.routing_order
    ) THEN
      SELECT pg_catalog.min(s.routing_order)
      INTO v_next_order
      FROM ludy_sign.signer s
      WHERE s.org_id = v_lookup.org_id
        AND s.envelope_id = v_env.id
        AND s.signer_role <> 'cc'
        AND s.status = 'waiting';

      IF v_next_order IS NOT NULL THEN
        v_org_name := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tenant.name, '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
        v_doc_title := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_env.title, '[[:cntrl:]]+', ' ', 'g')), 300), ''), 'Tai lieu');

        FOR v_next_signer IN
          UPDATE ludy_sign.signer s
          SET status = 'pending',
              updated_at = v_now
          WHERE s.org_id = v_lookup.org_id
            AND s.envelope_id = v_env.id
            AND s.signer_role <> 'cc'
            AND s.status = 'waiting'
            AND s.routing_order = v_next_order
            AND ludy_sign.signer_token_writer_allowed(v_lookup.org_id, s.user_id)
          RETURNING s.id, s.delivery_mode, s.email, s.role_label
        LOOP
          IF v_next_signer.delivery_mode = 'email' AND v_next_signer.email IS NOT NULL THEN
            v_to_email := pg_catalog.lower(pg_catalog.btrim(v_next_signer.email));
            v_to_hash := ludy_kernel.mail_address_hash(v_to_email);
            IF v_to_hash IS NOT NULL THEN
              SELECT EXISTS (
                SELECT 1
                FROM ludy_kernel.mail_suppression ms
                WHERE ms.org_id = v_lookup.org_id
                  AND ms.to_hash = v_to_hash
                  AND ms.scope = 'all'
                  AND ms.lifted_at IS NULL
              )
              INTO v_suppressed;

              INSERT INTO ludy_kernel.mail_message (
                org_id, stream, source, source_id, template_key, to_address, to_hash,
                subject, payload, message_id_header, status, created_by
              )
              VALUES (
                v_lookup.org_id,
                'transactional',
                'sign.envelope.send',
                v_next_signer.id,
                'sign.invite',
                v_to_email,
                v_to_hash,
                pg_catalog.left('Moi ky: ' || v_doc_title, 300),
                pg_catalog.jsonb_build_object(
                  'lang', 'vi',
                  'orgName', v_org_name,
                  'envelopeId', v_env.id::text,
                  'signerId', v_next_signer.id::text,
                  'docTitle', v_doc_title,
                  'roleLabel', COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_next_signer.role_label, '[[:cntrl:]]+', ' ', 'g')), 120), ''), 'Nguoi ky'),
                  'expiresAt', CASE WHEN v_env.expires_at IS NOT NULL
                    THEN pg_catalog.to_char(v_env.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                    ELSE NULL END
                ),
                '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
                CASE WHEN v_suppressed THEN 'suppressed' ELSE 'queued' END,
                NULL
              );
            END IF;
          END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;

  IF v_tok.in_person_host_user_id IS NULL THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'signerId', v_signer.id,
    'signerStatus', 'signed',
    'envelopeStatus', v_next_env_status,
    'completed', v_all_completed,
    'inPerson', v_tok.in_person_host_user_id IS NOT NULL,
    'signedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'deposit', v_deposit
  );
END $$;

-- ---------------------------------------------------------------------------
-- 6. Update public_direct_start and api_key_create_draft_from_template
--    to preserve validation_json when instantiating template fields
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, ludy_kernel.org_app_on, and enqueues ludy_kernel.outbox_event/outbox_pending to preserve direct link start (#7736).
CREATE OR REPLACE FUNCTION ludy_sign.public_direct_start(
  p_token_sha256 text,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_merge_values jsonb,
  p_ip_hash text,
  p_user_agent text,
  p_field_values jsonb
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
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_role record;
  v_counter_role_id uuid := NULL;
  v_counter_role_key text := NULL;
  v_counter_signer_role text := NULL;
  v_counter_role_label text := NULL;
  v_counter_routing_order integer := NULL;
  v_counter_delivery_mode text := NULL;
  v_counter_require_otp boolean := false;
  v_counter_fixed_user_id uuid := NULL;
  v_counter_user record;
  v_counter_name text;
  v_counter_email text;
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
  v_ctr_sig_field_count integer := 0;
  v_oob_field_count integer := 0;
  v_has_merge_vars boolean := false;
  v_merge_key_count integer := 0;
  v_unknown_merge_count integer := 0;
  v_missing_merge_count integer := 0;
  v_invalid_val_count integer := 0;
  v_total_merge_chars integer := 0;
  v_clean_merge_values jsonb := NULL;
  v_fv_key_count integer := 0;
  v_unknown_fv_count integer := 0;
  v_tf record;
  v_fv jsonb;
  v_raw_text text;
  v_val_text text;
  v_val_checked boolean;
  v_clean_field_values jsonb := NULL;
  v_env_expires_at timestamptz;
  v_token_expires_at timestamptz;
  v_env_id uuid;
  v_env_doc_id uuid;
  v_signer_id uuid;
  v_counter_signer_id uuid;
  v_signing_token_id uuid;
  v_outbox_id uuid;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_effective_routing text;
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

  v_has_merge_vars := pg_catalog.jsonb_array_length(COALESCE(v_tpl.merge_variables_json, '[]'::jsonb)) > 0;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR NOT v_link.enabled
     OR v_link.revoked_at IS NOT NULL
     OR (v_link.expires_at IS NOT NULL AND v_link.expires_at <= v_now)
     OR (v_link.max_uses IS NOT NULL AND v_link.uses_count >= v_link.max_uses)
     OR v_tpl.status <> 'active'
     OR v_tpl.inspect_status <> 'passed'
     OR v_tpl.page_count IS NULL
     OR v_doc_count > 1
     OR (
       v_has_merge_vars
       AND (
         v_tpl.source_docx_file_id IS NULL
         OR v_tpl.source_docx_storage_key IS NULL
         OR v_tpl.source_docx_generation IS NULL
         OR v_tpl.source_docx_sha256 IS NULL
       )
     ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_tpl.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;

    SELECT r.id, r.role_key, r.signer_role, r.role_label, r.routing_order, r.delivery_mode, r.require_email_otp, r.fixed_user_id
    INTO v_counter_role_id, v_counter_role_key, v_counter_signer_role, v_counter_role_label,
         v_counter_routing_order, v_counter_delivery_mode, v_counter_require_otp, v_counter_fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_lookup.org_id
      AND r.template_id = v_lookup.template_id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL
    LIMIT 1;

    -- Read live internal member name/email under lock; fail opaque not_found if member left or was disabled.
    SELECT m.user_id, u.display_name, u.email
    INTO v_counter_user
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
     AND u.disabled_at IS NULL
    WHERE m.org_id = v_lookup.org_id
      AND m.user_id = v_counter_fixed_user_id
      AND m.role IN ('owner', 'admin', 'member')
    FOR SHARE OF u;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('status', 'not_found');
    END IF;

    v_counter_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_counter_user.email, ''))), '');
    v_counter_name := COALESCE(
      NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_counter_user.display_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
      NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_counter_role_label, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
      NULLIF(pg_catalog.split_part(COALESCE(v_counter_email, ''), '@', 1), ''),
      'Signer'
    );
    v_counter_name := pg_catalog.left(v_counter_name, 200);
  END IF;

  SELECT r.id, r.role_key, r.signer_role, r.role_label, r.routing_order, r.delivery_mode, r.require_email_otp
  INTO v_role
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc'
    AND r.fixed_user_id IS NULL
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

  -- Effective OTP reads external unfixed role only (never r2 internal countersigner).
  -- Verify OTP before template-content checks (merge variables and PDF form fields) so unauthenticated callers cannot probe field metadata,
  -- while deferring claim_used_at consumption until after all input/template validations succeed.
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

  IF v_has_merge_vars THEN
    IF p_merge_values IS NULL OR pg_catalog.jsonb_typeof(p_merge_values) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'Merge variable values are required for this Word template'
      );
    END IF;

    SELECT
      pg_catalog.count(*)::integer,
      pg_catalog.count(*) FILTER (
        WHERE NOT EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k)
          WHERE mv.k = e.k
        )
      )::integer,
      pg_catalog.count(*) FILTER (
        WHERE pg_catalog.jsonb_typeof(e.v) <> 'string'
           OR pg_catalog.length(e.v #>> '{}') > 500
      )::integer,
      COALESCE(pg_catalog.sum(pg_catalog.length(e.v #>> '{}'))::integer, 0)
    INTO v_merge_key_count, v_unknown_merge_count, v_invalid_val_count, v_total_merge_chars
    FROM pg_catalog.jsonb_each(p_merge_values) e(k, v);

    IF v_merge_key_count > 40
       OR v_unknown_merge_count > 0
       OR v_invalid_val_count > 0
       OR v_total_merge_chars > 500000 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'Submitted merge variables contain invalid or unknown keys or exceed size limits'
      );
    END IF;

    SELECT pg_catalog.count(*)::integer
    INTO v_missing_merge_count
    FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k)
    WHERE NOT (p_merge_values ? mv.k)
       OR pg_catalog.jsonb_typeof(p_merge_values -> mv.k) <> 'string'
       OR pg_catalog.length(pg_catalog.btrim(p_merge_values ->> mv.k)) < 1;

    IF v_missing_merge_count > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'All template merge variables must be filled with a non-empty value'
      );
    END IF;

    SELECT pg_catalog.jsonb_object_agg(mv.k, p_merge_values -> mv.k)
    INTO v_clean_merge_values
    FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k);

    IF p_field_values IS NOT NULL
       AND (pg_catalog.jsonb_typeof(p_field_values) <> 'object' OR p_field_values <> '{}'::jsonb) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_FIELD_VALUE',
        'httpStatus', 422,
        'message', 'Form field pre-population is not supported on Word merge templates'
      );
    END IF;
  ELSE
    IF p_merge_values IS NOT NULL
       AND (pg_catalog.jsonb_typeof(p_merge_values) <> 'object' OR p_merge_values <> '{}'::jsonb) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'This template does not define Word merge variables'
      );
    END IF;

    IF p_field_values IS NOT NULL THEN
      IF pg_catalog.jsonb_typeof(p_field_values) <> 'object' THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD_VALUE',
          'httpStatus', 422,
          'message', 'Submitted form field values must be an object'
        );
      END IF;

      SELECT
        pg_catalog.count(*)::integer,
        pg_catalog.count(*) FILTER (
          WHERE NOT EXISTS (
            SELECT 1
            FROM ludy_sign.template_field tf
            WHERE tf.org_id = v_lookup.org_id
              AND tf.template_id = v_tpl.id
              AND tf.template_role_id = v_role.id
              AND tf.field_type IN ('text', 'date', 'number', 'checkbox', 'dropdown', 'radio')
              AND tf.id::text = e.k
          )
        )::integer
      INTO v_fv_key_count, v_unknown_fv_count
      FROM pg_catalog.jsonb_each(p_field_values) e(k, v);

      IF v_fv_key_count > 100 OR v_unknown_fv_count > 0 THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_FIELD_VALUE',
          'httpStatus', 422,
          'message', 'Submitted form fields contain unknown or non-fillable field identifiers'
        );
      END IF;

      v_clean_field_values := '{}'::jsonb;

      FOR v_tf IN
        SELECT tf.id, tf.field_type, tf.required, tf.options_json
        FROM ludy_sign.template_field tf
        WHERE tf.org_id = v_lookup.org_id
          AND tf.template_id = v_tpl.id
          AND tf.template_role_id = v_role.id
          AND tf.field_type IN ('text', 'date', 'number', 'checkbox', 'dropdown', 'radio')
        ORDER BY tf.page_number ASC, tf.y_norm ASC, tf.x_norm ASC, tf.id ASC
      LOOP
        v_fv := p_field_values -> (v_tf.id::text);
        IF v_fv IS NOT NULL AND pg_catalog.jsonb_typeof(v_fv) <> 'object' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_FIELD_VALUE',
            'httpStatus', 422,
            'message', 'Each submitted form field entry must be an object'
          );
        END IF;

        IF v_tf.field_type = 'checkbox' THEN
          v_val_checked := NULL;
          IF v_fv IS NOT NULL
             AND (v_fv ? 'valueChecked')
             AND pg_catalog.jsonb_typeof(v_fv -> 'valueChecked') <> 'null' THEN
            IF pg_catalog.jsonb_typeof(v_fv -> 'valueChecked') <> 'boolean' THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Checkbox field value must be a boolean'
              );
            END IF;
            v_val_checked := (v_fv ->> 'valueChecked')::boolean;
          END IF;

          IF v_tf.required AND v_val_checked IS DISTINCT FROM true THEN
            RETURN pg_catalog.jsonb_build_object(
              'status', 'error',
              'code', 'SIGN_INVALID_FIELD_VALUE',
              'httpStatus', 422,
              'message', 'Required checkbox field must be checked'
            );
          END IF;

          IF v_val_checked IS NOT NULL THEN
            v_clean_field_values := v_clean_field_values || pg_catalog.jsonb_build_object(
              v_tf.id::text,
              pg_catalog.jsonb_build_object('valueChecked', v_val_checked)
            );
          END IF;
        ELSE
          v_val_text := NULL;
          IF v_fv IS NOT NULL
             AND (v_fv ? 'valueText')
             AND pg_catalog.jsonb_typeof(v_fv -> 'valueText') <> 'null' THEN
            IF pg_catalog.jsonb_typeof(v_fv -> 'valueText') <> 'string' THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Field text value must be a string'
              );
            END IF;
            v_raw_text := v_fv ->> 'valueText';
            IF v_raw_text ~ '[[:cntrl:]]' THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Field text value must not contain control characters'
              );
            END IF;
            v_val_text := NULLIF(pg_catalog.btrim(v_raw_text), '');
            IF v_val_text IS NOT NULL AND pg_catalog.length(v_val_text) > 2000 THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Field text value exceeds 2000 character limit'
              );
            END IF;
          END IF;

          IF v_tf.required AND v_val_text IS NULL THEN
            RETURN pg_catalog.jsonb_build_object(
              'status', 'error',
              'code', 'SIGN_INVALID_FIELD_VALUE',
              'httpStatus', 422,
              'message', 'All required form fields must be filled'
            );
          END IF;

          IF v_val_text IS NOT NULL THEN
            IF v_tf.field_type = 'number' AND v_val_text !~ '^[0-9]+(\.[0-9]+)?$' THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Number field must be a non-negative decimal number'
              );
            END IF;

            IF v_tf.field_type IN ('dropdown', 'radio')
               AND NOT EXISTS (
                 SELECT 1
                 FROM pg_catalog.jsonb_array_elements_text(COALESCE(v_tf.options_json, '[]'::jsonb)) opt(v)
                 WHERE opt.v = v_val_text
               ) THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_FIELD_VALUE',
                'httpStatus', 422,
                'message', 'Selected option is not allowed for this choice field'
              );
            END IF;

            v_clean_field_values := v_clean_field_values || pg_catalog.jsonb_build_object(
              v_tf.id::text,
              pg_catalog.jsonb_build_object('valueText', v_val_text)
            );
          END IF;
        END IF;
      END LOOP;
    END IF;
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
      AND s.user_id IS NULL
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

  IF v_fixed_count = 1 THEN
    SELECT
      pg_catalog.count(*) FILTER (WHERE f.field_type IN ('signature', 'stamp'))::integer,
      v_oob_field_count + pg_catalog.count(*) FILTER (WHERE f.page_number > v_tpl.page_count)::integer
    INTO v_ctr_sig_field_count, v_oob_field_count
    FROM ludy_sign.template_field f
    WHERE f.org_id = v_lookup.org_id
      AND f.template_id = v_tpl.id
      AND f.template_role_id = v_counter_role_id;
  END IF;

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

  IF v_fixed_count = 1 AND v_counter_signer_role = 'signer' AND v_ctr_sig_field_count < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_SIGNATURE_FIELD_REQUIRED',
      'httpStatus', 409,
      'message', 'Countersigner role requires at least one signature or stamp field before signing'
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
  v_effective_routing := CASE WHEN v_fixed_count = 1 THEN 'sequential' ELSE v_tpl.routing_mode END;

  INSERT INTO ludy_sign.envelope (
    org_id, title, subject, message, status, routing_mode, allow_delegation,
    source_kind, source_id, direct_link_id,
    source_file_id, source_storage_key, source_generation, source_sha256,
    pending_merge_values_json,
    inspect_status, page_count, page_dimensions_json, detected_tags_json,
    share_summary_with_signers, shared_summary_json,
    expires_at, sent_at, version, created_by, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_tpl.title, v_tpl.subject, v_tpl.message,
    CASE WHEN v_has_merge_vars THEN 'draft' ELSE 'sent' END,
    v_effective_routing, v_tpl.allow_delegation,
    'standalone', NULL, v_link.id,
    v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    v_clean_merge_values,
    CASE WHEN v_has_merge_vars THEN 'pending' ELSE 'passed' END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.page_count END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.page_dimensions_json END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.detected_tags_json END,
    v_tpl.share_summary_with_signers, v_tpl.shared_summary_json,
    v_env_expires_at,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_now END,
    CASE WHEN v_has_merge_vars THEN 1 ELSE 2 END,
    v_link.created_by, v_now, v_now
  )
  RETURNING id INTO v_env_id;

  INSERT INTO ludy_sign.envelope_document (
    org_id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
    inspect_status, page_count, page_dimensions_json, detected_tags_json, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_env_id, 1, v_tpl.title,
    v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    CASE WHEN v_has_merge_vars THEN 'pending' ELSE 'passed' END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.page_count END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.page_dimensions_json END,
    CASE WHEN v_has_merge_vars THEN NULL ELSE v_tpl.detected_tags_json END,
    v_now, v_now
  )
  RETURNING id INTO v_env_doc_id;

  INSERT INTO ludy_sign.signer (
    org_id, envelope_id, role_key, routing_order, signer_role, role_label,
    name, email, phone, user_id, delivery_mode, require_email_otp,
    status, otp_verified_at, signer_ip_hash, signer_user_agent, created_at, updated_at
  )
  VALUES (
    v_lookup.org_id, v_env_id, v_role.role_key, v_role.routing_order, v_role.signer_role, v_role.role_label,
    v_name, v_email, NULL, NULL, v_delivery_mode, v_effective_otp,
    CASE WHEN v_has_merge_vars THEN 'waiting' ELSE 'pending' END,
    v_otp_verified_at, v_ip_hash, v_ua, v_now, v_now
  )
  RETURNING id INTO v_signer_id;

  IF v_fixed_count = 1 THEN
    INSERT INTO ludy_sign.signer (
      org_id, envelope_id, role_key, routing_order, signer_role, role_label,
      name, email, phone, user_id, delivery_mode, require_email_otp,
      status, created_at, updated_at
    )
    VALUES (
      v_lookup.org_id, v_env_id, v_counter_role_key, v_counter_routing_order,
      v_counter_signer_role, v_counter_role_label,
      v_counter_name, v_counter_email, NULL, v_counter_fixed_user_id,
      v_counter_delivery_mode, COALESCE(v_counter_require_otp, false),
      'waiting', v_now, v_now
    )
    RETURNING id INTO v_counter_signer_id;
  END IF;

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
      name, email, phone, user_id, delivery_mode, require_email_otp,
      status, created_at, updated_at
    )
    VALUES (
      v_lookup.org_id, v_env_id, v_cc_role.role_key, v_cc_role.routing_order, 'cc', v_cc_role.role_label,
      v_cc_role.role_label, NULL, NULL, NULL, 'link', false,
      'waiting', v_now, v_now
    );
  END LOOP;

  INSERT INTO ludy_sign.field (
    org_id, envelope_id, document_id, signer_id, field_key, field_type, page_number,
    x_norm, y_norm, w_norm, h_norm, label, required, proposed_by_ai, font_size_pt, options_json,
    condition_json, formula_json, validation_json,
    value_text, value_checked, filled_at,
    created_at, updated_at
  )
  SELECT
    v_lookup.org_id, v_env_id, v_env_doc_id, v_signer_id, f.field_key, f.field_type, f.page_number,
    f.x_norm, f.y_norm, f.w_norm, f.h_norm, f.label, f.required, false, f.font_size_pt, f.options_json,
    f.condition_json, f.formula_json, f.validation_json,
    CASE
      WHEN v_clean_field_values IS NOT NULL
           AND f.field_type IN ('text', 'date', 'number', 'dropdown', 'radio')
           AND (v_clean_field_values ? (f.id::text))
        THEN (v_clean_field_values -> (f.id::text) ->> 'valueText')
      ELSE NULL
    END,
    CASE
      WHEN v_clean_field_values IS NOT NULL
           AND f.field_type = 'checkbox'
           AND (v_clean_field_values ? (f.id::text))
        THEN ((v_clean_field_values -> (f.id::text) ->> 'valueChecked')::boolean)
      ELSE NULL
    END,
    NULL,
    v_now, v_now
  FROM ludy_sign.template_field f
  WHERE f.org_id = v_lookup.org_id
    AND f.template_id = v_tpl.id
    AND f.template_role_id = v_role.id
  ORDER BY f.page_number ASC, f.id ASC;

  IF v_fixed_count = 1 THEN
    INSERT INTO ludy_sign.field (
      org_id, envelope_id, document_id, signer_id, field_key, field_type, page_number,
      x_norm, y_norm, w_norm, h_norm, label, required, proposed_by_ai, font_size_pt, options_json,
      condition_json, formula_json, validation_json,
      created_at, updated_at
    )
    SELECT
      v_lookup.org_id, v_env_id, v_env_doc_id, v_counter_signer_id, f.field_key, f.field_type, f.page_number,
      f.x_norm, f.y_norm, f.w_norm, f.h_norm, f.label, f.required, false, f.font_size_pt, f.options_json,
      f.condition_json, f.formula_json, f.validation_json,
      v_now, v_now
    FROM ludy_sign.template_field f
    WHERE f.org_id = v_lookup.org_id
      AND f.template_id = v_tpl.id
      AND f.template_role_id = v_counter_role_id
    ORDER BY f.page_number ASC, f.id ASC;
  END IF;

  INSERT INTO ludy_sign.signing_token (
    org_id, envelope_id, signer_id, token_sha256, expires_at, created_by, created_at
  )
  VALUES (
    v_lookup.org_id, v_env_id, v_signer_id, p_signing_token_sha256, v_token_expires_at, v_link.created_by, v_now
  )
  RETURNING id INTO v_signing_token_id;

  IF v_has_merge_vars THEN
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
        'routingMode', v_effective_routing,
        'sourceKind', 'standalone',
        'documentCount', 1,
        'requiredSignerIds', CASE
          WHEN v_fixed_count = 1 THEN pg_catalog.jsonb_build_array(v_signer_id::text, v_counter_signer_id::text)
          ELSE pg_catalog.jsonb_build_array(v_signer_id::text)
        END,
        'preMergeDetectedTags', COALESCE(v_tpl.detected_tags_json, '[]'::jsonb),
        'pendingDocxMerge', true,
        'pendingDocxMergeDocIds', pg_catalog.jsonb_build_array(v_env_doc_id::text),
        'pendingDocxMergeDocs', pg_catalog.jsonb_build_array(
          pg_catalog.jsonb_build_object(
            'documentId', v_env_doc_id::text,
            'docIndex', 1,
            'sourceDocxFileId', v_tpl.source_docx_file_id::text,
            'sourceDocxStorageKey', v_tpl.source_docx_storage_key,
            'sourceDocxGeneration', v_tpl.source_docx_generation,
            'sourceDocxSha256', v_tpl.source_docx_sha256
          )
        )
      ),
      v_ip_hash,
      v_ua,
      v_now
    );

    INSERT INTO ludy_kernel.outbox_event (org_id, type, payload, actor_type)
    VALUES (
      v_lookup.org_id,
      'sign.docx_merge.queued',
      pg_catalog.jsonb_build_object(
        'envelopeId', v_env_id::text,
        'templateId', v_tpl.id::text,
        'documentId', v_env_doc_id::text,
        'docIndex', 1,
        'sourceDocxFileId', v_tpl.source_docx_file_id::text,
        'sourceDocxStorageKey', v_tpl.source_docx_storage_key,
        'sourceDocxGeneration', v_tpl.source_docx_generation,
        'sourceDocxSha256', v_tpl.source_docx_sha256,
        'createdBy', v_link.created_by::text
      ),
      'system'
    )
    RETURNING id INTO v_outbox_id;

    INSERT INTO ludy_kernel.outbox_pending (org_id, event_id)
    VALUES (v_lookup.org_id, v_outbox_id);

    PERFORM pg_catalog.pg_notify('ludy_outbox', '');
  ELSE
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
        'routingMode', v_effective_routing,
        'sourceKind', 'standalone',
        'documentCount', 1,
        'requiredSignerIds', CASE
          WHEN v_fixed_count = 1 THEN pg_catalog.jsonb_build_array(v_signer_id::text, v_counter_signer_id::text)
          ELSE pg_catalog.jsonb_build_array(v_signer_id::text)
        END,
        'preMergeDetectedTags', COALESCE(v_tpl.detected_tags_json, '[]'::jsonb)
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
  END IF;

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
    'preparing', v_has_merge_vars,
    'expiresAt', pg_catalog.to_char(v_token_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, and ludy_kernel.user_account to enforce org status, fixed signers, and default pre-send approvers (restates #5466, #6346).
CREATE OR REPLACE FUNCTION ludy_sign.api_key_create_draft_from_template(
  p_key_sha256 text,
  p_template_id uuid,
  p_title text DEFAULT NULL,
  p_subject text DEFAULT NULL,
  p_message text DEFAULT NULL,
  p_expires_at timestamptz DEFAULT NULL,
  p_allow_delegation boolean DEFAULT NULL,
  p_recipients jsonb DEFAULT '[]'::jsonb,
  p_text_defaults jsonb DEFAULT NULL,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_tpl record;
  v_creator uuid;
  v_title text;
  v_subject text;
  v_message text;
  v_env_expires_at timestamptz;
  v_rec jsonb;
  v_rec_key text;
  v_seen_keys text[] := ARRAY[]::text[];
  v_role record;
  v_approver record;
  v_fixed_user record;
  v_bound_email text;
  v_supplied_email text;
  v_name text;
  v_email text;
  v_phone text;
  v_fixed_uid uuid;
  v_delivery_mode text;
  v_require_otp boolean;
  v_env_id uuid;
  v_signer_id uuid;
  v_field record;
  v_default_val text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    ak.created_by,
    ak.last_used_at,
    t.slug AS org_slug,
    t.status AS tenant_status,
    t.created_by AS tenant_created_by,
    ludy_kernel.org_app_on(ak.org_id, 'sign') AS app_on
  INTO v_ak
  FROM ludy_sign.api_key ak
  JOIN ludy_kernel.tenant t ON t.org_id = ak.org_id
  WHERE ak.key_sha256 = p_key_sha256
    AND ak.revoked_at IS NULL
    AND (ak.expires_at IS NULL OR ak.expires_at > v_now);

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_ak.org_id) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_ak.tenant_status IS DISTINCT FROM 'active' OR NOT v_ak.app_on THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF NOT ('sign:draft' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_sign.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  IF p_template_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  SELECT tpl.*
  INTO v_tpl
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_ak.org_id
    AND tpl.id = p_template_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'template_not_found');
  END IF;

  IF v_tpl.status = 'archived' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_TEMPLATE_ARCHIVED',
      'httpStatus', 409,
      'message', 'Archived templates cannot instantiate envelopes'
    );
  END IF;

  IF v_tpl.status IS DISTINCT FROM 'active' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_TEMPLATE_NOT_ACTIVE',
      'httpStatus', 409,
      'message', 'Only active templates can instantiate envelopes'
    );
  END IF;

  IF v_tpl.inspect_status = 'failed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INSPECT_FAILED',
      'httpStatus', 409,
      'message', 'Template PDF failed inspection and cannot create envelopes'
    );
  END IF;

  IF v_tpl.inspect_status <> 'passed' OR v_tpl.page_count IS NULL OR v_tpl.page_count < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DOCUMENT_NOT_INSPECTED',
      'httpStatus', 409,
      'message', 'Template PDF must pass inspection before creating envelopes'
    );
  END IF;

  IF p_expires_at IS NOT NULL THEN
    IF p_expires_at <= v_now OR p_expires_at > v_now + interval '720 hours' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_EXPIRY',
        'httpStatus', 422,
        'message', 'Envelope expiry must be in the future and at most 30 days ahead'
      );
    END IF;
    v_env_expires_at := p_expires_at;
  ELSIF v_tpl.expires_in_hours IS NOT NULL THEN
    v_env_expires_at := v_now + pg_catalog.make_interval(hours => LEAST(v_tpl.expires_in_hours, 720));
  ELSE
    v_env_expires_at := NULL;
  END IF;

  IF p_recipients IS NULL OR pg_catalog.jsonb_typeof(p_recipients) <> 'array' OR pg_catalog.jsonb_array_length(p_recipients) > 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'recipients must be an array of at most 20 items'
    );
  END IF;

  IF p_text_defaults IS NOT NULL AND pg_catalog.jsonb_typeof(p_text_defaults) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'textDefaults must be an object mapping field labels to strings'
    );
  END IF;

  FOR v_rec IN SELECT elem FROM pg_catalog.jsonb_array_elements(p_recipients) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_rec) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Each recipient entry must be an object'
      );
    END IF;
    v_rec_key := pg_catalog.btrim(COALESCE(v_rec->>'roleKey', ''));
    IF v_rec_key = '' OR NOT EXISTS (
      SELECT 1 FROM ludy_sign.template_role r
      WHERE r.org_id = v_ak.org_id AND r.template_id = v_tpl.id AND r.role_key = v_rec_key
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_UNKNOWN_ROLE_KEY',
        'httpStatus', 422,
        'message', 'Unknown template roleKey'
      );
    END IF;
    IF v_rec_key = ANY (v_seen_keys) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_DUPLICATE_ROLE_KEY',
        'httpStatus', 422,
        'message', 'Duplicate roleKey in recipients'
      );
    END IF;
    v_seen_keys := array_append(v_seen_keys, v_rec_key);
  END LOOP;

  FOR v_role IN
    SELECT r.role_key, r.role_label, r.fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id
      AND r.template_id = v_tpl.id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL
    ORDER BY r.routing_order ASC, r.created_at ASC, r.id ASC
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_role.fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_SIGNER',
        'httpStatus', 422,
        'message', 'Assigned member is no longer an active writer in this organization'
      );
    END IF;
  END LOOP;

  FOR v_approver IN
    SELECT ta.approver_user_id
    FROM ludy_sign.template_approver ta
    WHERE ta.org_id = v_ak.org_id
      AND ta.template_id = v_tpl.id
    ORDER BY ta.step_order ASC, ta.created_at ASC, ta.id ASC
  LOOP
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_approver.approver_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_APPROVAL_INVALID_APPROVER',
        'httpStatus', 422,
        'message', 'Default template approver is no longer an active writer in this organization'
      );
    END IF;
  END LOOP;

  FOR v_role IN
    SELECT r.role_key
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id
      AND r.template_id = v_tpl.id
      AND r.signer_role IN ('signer', 'approver')
      AND r.fixed_user_id IS NULL
  LOOP
    IF NOT (v_role.role_key = ANY (v_seen_keys)) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_RECIPIENT_REQUIRED',
        'httpStatus', 422,
        'message', 'Recipient is required for every unfixed signer and approver role'
      );
    END IF;
  END LOOP;

  v_title := COALESCE(
    NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_title, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
    v_tpl.title
  );
  IF pg_catalog.length(v_title) < 1 OR pg_catalog.length(v_title) > 300 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope title must be between 1 and 300 characters'
    );
  END IF;

  v_subject := CASE
    WHEN p_subject IS NOT NULL THEN NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(p_subject, '[[:cntrl:]]+', ' ', 'g')), '')
    ELSE v_tpl.subject
  END;
  IF v_subject IS NOT NULL AND pg_catalog.length(v_subject) > 300 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope subject must be at most 300 characters'
    );
  END IF;

  v_message := CASE
    WHEN p_message IS NOT NULL THEN NULLIF(pg_catalog.btrim(p_message), '')
    ELSE v_tpl.message
  END;
  IF v_message IS NOT NULL AND pg_catalog.length(v_message) > 5000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Envelope message must be at most 5000 characters'
    );
  END IF;

  v_creator := COALESCE(v_ak.created_by, v_tpl.created_by, v_ak.tenant_created_by);

  INSERT INTO ludy_sign.envelope (
    org_id, title, subject, message, status, routing_mode, approval_mode, allow_delegation,
    source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256,
    inspect_status, inspect_error, page_count, page_dimensions_json, detected_tags_json,
    share_summary_with_signers, shared_summary_json, expires_at, sent_at, version,
    created_by, created_at, updated_at
  )
  VALUES (
    v_ak.org_id, v_title, v_subject, v_message, 'draft', v_tpl.routing_mode, v_tpl.approval_mode,
    COALESCE(p_allow_delegation, v_tpl.allow_delegation),
    'standalone', NULL, v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    'passed', NULL, v_tpl.page_count, v_tpl.page_dimensions_json, v_tpl.detected_tags_json,
    (v_tpl.share_summary_with_signers AND v_tpl.shared_summary_json IS NOT NULL),
    CASE WHEN v_tpl.share_summary_with_signers THEN v_tpl.shared_summary_json ELSE NULL END,
    v_env_expires_at, NULL, 1, v_creator, v_now, v_now
  )
  RETURNING id INTO v_env_id;

  INSERT INTO ludy_sign.envelope_approval_step (
    org_id, envelope_id, round, step_order, approver_user_id, status, created_at, updated_at
  )
  SELECT
    v_ak.org_id, v_env_id, 0, ta.step_order, ta.approver_user_id, 'configured', v_now, v_now
  FROM ludy_sign.template_approver ta
  WHERE ta.org_id = v_ak.org_id
    AND ta.template_id = v_tpl.id
  ORDER BY ta.step_order ASC, ta.created_at ASC, ta.id ASC;

  FOR v_role IN
    SELECT r.id, r.role_key, r.signer_role, r.role_label, r.routing_order, r.delivery_mode, r.require_email_otp, r.fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_ak.org_id AND r.template_id = v_tpl.id
    ORDER BY r.routing_order ASC, r.created_at ASC, r.id ASC
  LOOP
    SELECT elem INTO v_rec
    FROM pg_catalog.jsonb_array_elements(p_recipients) AS elem
    WHERE pg_catalog.btrim(COALESCE(elem->>'roleKey', '')) = v_role.role_key
    LIMIT 1;

    IF v_role.signer_role <> 'cc' AND v_role.fixed_user_id IS NOT NULL THEN
      SELECT m.user_id, u.display_name, u.email
      INTO v_fixed_user
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_ak.org_id
        AND m.user_id = v_role.fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
      FOR SHARE OF u;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
      END IF;

      v_bound_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_fixed_user.email, ''))), '');
      IF v_rec IS NOT NULL THEN
        v_supplied_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_rec->>'email', ''))), '');
        IF v_supplied_email IS NOT NULL AND v_bound_email IS NOT NULL AND v_supplied_email <> v_bound_email THEN
          RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
        END IF;
        v_delivery_mode := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_rec->>'deliveryMode', '')), ''), v_role.delivery_mode);
        v_require_otp := CASE
          WHEN v_rec ? 'requireEmailOtp' AND pg_catalog.jsonb_typeof(v_rec->'requireEmailOtp') = 'boolean'
            THEN (v_rec->>'requireEmailOtp')::boolean
          ELSE v_role.require_email_otp
        END;
      ELSE
        v_delivery_mode := v_role.delivery_mode;
        v_require_otp := v_role.require_email_otp;
      END IF;

      IF v_delivery_mode NOT IN ('email', 'link') THEN
        RAISE EXCEPTION 'SIGN_INVALID_DELIVERY_MODE' USING ERRCODE = '22023';
      END IF;
      IF (v_delivery_mode = 'email' OR v_require_otp) AND v_bound_email IS NULL THEN
        RAISE EXCEPTION 'SIGN_EMAIL_REQUIRED' USING ERRCODE = '22023';
      END IF;

      v_name := pg_catalog.left(
        COALESCE(
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_fixed_user.display_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_role.role_label, ''), '[[:cntrl:]]+', ' ', 'g')), ''),
          NULLIF(pg_catalog.split_part(COALESCE(v_bound_email, ''), '@', 1), ''),
          'Signer'
        ),
        200
      );
      v_email := v_bound_email;
      v_phone := NULL;
      v_fixed_uid := v_role.fixed_user_id;
    ELSE
      IF v_rec IS NULL THEN
        CONTINUE;
      END IF;

      v_name := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_rec->>'name', ''), '[[:cntrl:]]+', ' ', 'g'));
      IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 200 THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_NAME' USING ERRCODE = '22023';
      END IF;

      v_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(v_rec->>'email', ''))), '');
      IF v_email IS NOT NULL AND NOT ludy_sign.is_single_mail_address(v_email) THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_EMAIL' USING ERRCODE = '22023';
      END IF;

      v_phone := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_rec->>'phone', ''), '[[:cntrl:]]+', ' ', 'g')), '');
      IF v_phone IS NOT NULL AND NOT (pg_catalog.length(v_phone) BETWEEN 6 AND 32) THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_PHONE' USING ERRCODE = '22023';
      END IF;

      v_delivery_mode := COALESCE(NULLIF(pg_catalog.btrim(COALESCE(v_rec->>'deliveryMode', '')), ''), v_role.delivery_mode);
      IF v_delivery_mode NOT IN ('email', 'link') THEN
        RAISE EXCEPTION 'SIGN_INVALID_DELIVERY_MODE' USING ERRCODE = '22023';
      END IF;

      v_require_otp := CASE
        WHEN v_rec ? 'requireEmailOtp' AND pg_catalog.jsonb_typeof(v_rec->'requireEmailOtp') = 'boolean'
          THEN (v_rec->>'requireEmailOtp')::boolean
        ELSE v_role.require_email_otp
      END;

      IF v_role.signer_role = 'cc' AND v_require_otp THEN
        RAISE EXCEPTION 'SIGN_INVALID_SIGNER_OTP' USING ERRCODE = '22023';
      END IF;

      IF (v_delivery_mode = 'email' OR v_require_otp) AND v_email IS NULL THEN
        RAISE EXCEPTION 'SIGN_EMAIL_REQUIRED' USING ERRCODE = '22023';
      END IF;

      v_fixed_uid := NULL;
    END IF;

    INSERT INTO ludy_sign.signer (
      org_id, envelope_id, role_key, routing_order, signer_role, role_label,
      name, email, phone, delivery_mode, require_email_otp, user_id,
      status, created_at, updated_at
    )
    VALUES (
      v_ak.org_id, v_env_id, v_role.role_key, v_role.routing_order, v_role.signer_role, v_role.role_label,
      v_name, v_email, v_phone, v_delivery_mode, v_require_otp, v_fixed_uid,
      'waiting', v_now, v_now
    )
    RETURNING id INTO v_signer_id;

    FOR v_field IN
      SELECT
        f.id, f.field_key, f.field_type, f.page_number, f.x_norm, f.y_norm, f.w_norm, f.h_norm,
        f.label, f.required, f.font_size_pt, f.options_json, f.condition_json, f.formula_json, f.validation_json
      FROM ludy_sign.template_field f
      WHERE f.org_id = v_ak.org_id
        AND f.template_id = v_tpl.id
        AND f.template_role_id = v_role.id
      ORDER BY f.page_number ASC, f.id ASC
    LOOP
      v_default_val := NULL;
      IF v_field.field_type = 'text' AND p_text_defaults IS NOT NULL AND v_field.label IS NOT NULL THEN
        IF p_text_defaults ? (v_role.role_key || ':' || v_field.label)
           AND pg_catalog.jsonb_typeof(p_text_defaults->(v_role.role_key || ':' || v_field.label)) = 'string' THEN
          v_default_val := NULLIF(
            pg_catalog.btrim(pg_catalog.regexp_replace(p_text_defaults->>(v_role.role_key || ':' || v_field.label), '[[:cntrl:]]+', ' ', 'g')),
            ''
          );
        ELSIF p_text_defaults ? v_field.label
              AND pg_catalog.jsonb_typeof(p_text_defaults->v_field.label) = 'string' THEN
          v_default_val := NULLIF(
            pg_catalog.btrim(pg_catalog.regexp_replace(p_text_defaults->>v_field.label, '[[:cntrl:]]+', ' ', 'g')),
            ''
          );
        END IF;
        IF v_default_val IS NOT NULL AND pg_catalog.length(v_default_val) > 2000 THEN
          RAISE EXCEPTION 'SIGN_TEXT_DEFAULT_TOO_LONG' USING ERRCODE = '22023';
        END IF;
      END IF;

      INSERT INTO ludy_sign.field (
        org_id, envelope_id, signer_id, field_key, field_type, page_number,
        x_norm, y_norm, w_norm, h_norm, label, required, proposed_by_ai,
        font_size_pt, options_json, condition_json, formula_json, validation_json, value_text,
        created_at, updated_at
      )
      VALUES (
        v_ak.org_id, v_env_id, v_signer_id, v_field.field_key, v_field.field_type, v_field.page_number,
        v_field.x_norm, v_field.y_norm, v_field.w_norm, v_field.h_norm, v_field.label, v_field.required, false,
        v_field.font_size_pt, v_field.options_json, v_field.condition_json, v_field.formula_json, v_field.validation_json, v_default_val,
        v_now, v_now
      );
    END LOOP;
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_ak.org_id, p_ip_hash);

  PERFORM ludy_sign.public_append_event(
    v_ak.org_id,
    v_env_id,
    NULL,
    'envelope_created',
    'system',
    'api_key:' || v_ak.key_prefix,
    v_tpl.source_sha256,
    pg_catalog.jsonb_build_object(
      'templateId', v_tpl.id::text,
      'apiKeyId', v_ak.key_id::text,
      'routingMode', v_tpl.routing_mode,
      'sourceKind', 'standalone',
      'templatePageCount', v_tpl.page_count,
      'preMergeDetectedTags', COALESCE(v_tpl.detected_tags_json, '[]'::jsonb)
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'id', v_env_id,
    'orgSlug', v_ak.org_slug
  );
EXCEPTION
  WHEN SQLSTATE '22023' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', SQLERRM,
      'httpStatus', 422,
      'message', 'Invalid draft envelope request: ' || SQLERRM
    );
END $$;

-- ---------------------------------------------------------------------------
-- 7. Least-privilege grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_sign.is_valid_text_validation(jsonb),
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb),
  ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text)
FROM PUBLIC;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE rolname IN ('ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_definer_tenant')
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION
         ludy_sign.is_valid_text_validation(jsonb),
         ludy_sign.public_record_view(text, text, text),
         ludy_sign.public_submit_context(text),
         ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
         ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb),
         ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text)
       FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.is_valid_text_validation(jsonb)
TO ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb),
  ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text)
TO ludy_app;
