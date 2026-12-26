-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy eSign Wave 53B (Slice 185, #12994): Grouped Vietnam SME Web Form Sections,
-- CCCD/Dropdown/Checkbox Intake Types & Conditional showWhen Evaluation on /-/sign/d.
--   1. Update ludy_sign.is_valid_direct_intake_schema(jsonb) to allow optional section
--      header labels, bounded dropdown options, single-level showWhen: { key, equals }
--      conditional visibility, and new field types: cccd, dropdown, checkbox.
--   2. Update 9-arg ludy_sign.public_direct_start (same signature) to evaluate showWhen
--      conditions, strictly strip hidden conditional field values server-side so stale
--      values never leak into envelopes, and validate cccd/dropdown/checkbox values.
-- Idempotent; ludy_sign schema only; zero new tables; zero shared-core changes.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Update linear-time direct intake schema validator
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.is_valid_direct_intake_schema(
  p_schema jsonb
) RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_len integer;
  v_elem jsonb;
  v_k text;
  v_field_key text;
  v_label text;
  v_type text;
  v_max_len integer;
  v_placeholder text;
  v_section text;
  v_options jsonb;
  v_opt_len integer;
  v_opt_elem jsonb;
  v_opt_val text;
  v_opt_seen text[];
  v_show_when jsonb;
  v_sw_k text;
  v_sw_key text;
  v_sw_equals text;
  v_seen text[] := ARRAY[]::text[];
  v_conditional_keys text[] := ARRAY[]::text[];
BEGIN
  IF p_schema IS NULL OR pg_catalog.jsonb_typeof(p_schema) <> 'array' THEN
    RETURN false;
  END IF;

  v_len := pg_catalog.jsonb_array_length(p_schema);
  IF v_len < 1 OR v_len > 30 THEN
    RETURN false;
  END IF;

  FOR v_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(p_schema) LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object' THEN
      RETURN false;
    END IF;

    FOR v_k IN SELECT pg_catalog.jsonb_object_keys(v_elem) LOOP
      IF v_k NOT IN (
        'key', 'label', 'type', 'required', 'maxLength', 'placeholder',
        'section', 'options', 'showWhen'
      ) THEN
        RETURN false;
      END IF;
    END LOOP;

    IF NOT (v_elem ? 'key') OR pg_catalog.jsonb_typeof(v_elem -> 'key') <> 'string' THEN
      RETURN false;
    END IF;
    v_field_key := v_elem ->> 'key';
    IF v_field_key !~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'
       OR pg_catalog.lower(v_field_key) IN ('__proto__', 'constructor', 'prototype')
       OR v_field_key = ANY(v_seen) THEN
      RETURN false;
    END IF;
    v_seen := pg_catalog.array_append(v_seen, v_field_key);

    IF NOT (v_elem ? 'label') OR pg_catalog.jsonb_typeof(v_elem -> 'label') <> 'string' THEN
      RETURN false;
    END IF;
    v_label := v_elem ->> 'label';
    IF v_label ~ '[[:cntrl:]]'
       OR pg_catalog.char_length(pg_catalog.btrim(v_label)) < 1
       OR pg_catalog.char_length(v_label) > 120 THEN
      RETURN false;
    END IF;

    IF NOT (v_elem ? 'type') OR pg_catalog.jsonb_typeof(v_elem -> 'type') <> 'string' THEN
      RETURN false;
    END IF;
    v_type := v_elem ->> 'type';
    IF v_type NOT IN (
      'text', 'tax_code', 'cccd', 'email', 'phone', 'address', 'number', 'date',
      'dropdown', 'checkbox'
    ) THEN
      RETURN false;
    END IF;

    IF NOT (v_elem ? 'required') OR pg_catalog.jsonb_typeof(v_elem -> 'required') <> 'boolean' THEN
      RETURN false;
    END IF;

    IF (v_elem ? 'maxLength') AND pg_catalog.jsonb_typeof(v_elem -> 'maxLength') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_elem -> 'maxLength') <> 'number'
         OR (v_elem ->> 'maxLength') !~ '^[0-9]{1,3}$' THEN
        RETURN false;
      END IF;
      v_max_len := (v_elem ->> 'maxLength')::integer;
      IF v_max_len < 1 OR v_max_len > 500 THEN
        RETURN false;
      END IF;
    END IF;

    IF (v_elem ? 'placeholder') AND pg_catalog.jsonb_typeof(v_elem -> 'placeholder') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_elem -> 'placeholder') <> 'string' THEN
        RETURN false;
      END IF;
      v_placeholder := v_elem ->> 'placeholder';
      IF v_placeholder ~ '[[:cntrl:]]' OR pg_catalog.char_length(v_placeholder) > 120 THEN
        RETURN false;
      END IF;
    END IF;

    IF (v_elem ? 'section') AND pg_catalog.jsonb_typeof(v_elem -> 'section') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_elem -> 'section') <> 'string' THEN
        RETURN false;
      END IF;
      v_section := v_elem ->> 'section';
      IF v_section ~ '[[:cntrl:]]'
         OR pg_catalog.char_length(pg_catalog.btrim(v_section)) < 1
         OR pg_catalog.char_length(v_section) > 80 THEN
        RETURN false;
      END IF;
    END IF;

    IF v_type = 'dropdown' THEN
      IF NOT (v_elem ? 'options') OR pg_catalog.jsonb_typeof(v_elem -> 'options') <> 'array' THEN
        RETURN false;
      END IF;
      v_options := v_elem -> 'options';
      v_opt_len := pg_catalog.jsonb_array_length(v_options);
      IF v_opt_len < 1 OR v_opt_len > 20 THEN
        RETURN false;
      END IF;
      v_opt_seen := ARRAY[]::text[];
      FOR v_opt_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(v_options) LOOP
        IF pg_catalog.jsonb_typeof(v_opt_elem) <> 'string' THEN
          RETURN false;
        END IF;
        v_opt_val := v_opt_elem #>> '{}';
        IF v_opt_val ~ '[[:cntrl:]]'
           OR pg_catalog.char_length(pg_catalog.btrim(v_opt_val)) < 1
           OR pg_catalog.char_length(v_opt_val) > 100 THEN
          RETURN false;
        END IF;
        IF pg_catalog.btrim(v_opt_val) = ANY(v_opt_seen) THEN
          RETURN false;
        END IF;
        v_opt_seen := pg_catalog.array_append(v_opt_seen, pg_catalog.btrim(v_opt_val));
      END LOOP;
    ELSE
      IF (v_elem ? 'options') AND pg_catalog.jsonb_typeof(v_elem -> 'options') <> 'null' THEN
        RETURN false;
      END IF;
    END IF;

    IF (v_elem ? 'showWhen') AND pg_catalog.jsonb_typeof(v_elem -> 'showWhen') <> 'null' THEN
      v_show_when := v_elem -> 'showWhen';
      IF pg_catalog.jsonb_typeof(v_show_when) <> 'object' THEN
        RETURN false;
      END IF;
      FOR v_sw_k IN SELECT pg_catalog.jsonb_object_keys(v_show_when) LOOP
        IF v_sw_k NOT IN ('key', 'equals') THEN
          RETURN false;
        END IF;
      END LOOP;
      IF NOT (v_show_when ? 'key') OR pg_catalog.jsonb_typeof(v_show_when -> 'key') <> 'string' THEN
        RETURN false;
      END IF;
      IF NOT (v_show_when ? 'equals') OR pg_catalog.jsonb_typeof(v_show_when -> 'equals') <> 'string' THEN
        RETURN false;
      END IF;
      v_sw_key := v_show_when ->> 'key';
      v_sw_equals := v_show_when ->> 'equals';
      IF v_sw_key !~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'
         OR pg_catalog.lower(v_sw_key) IN ('__proto__', 'constructor', 'prototype')
         OR v_sw_key = v_field_key THEN
        RETURN false;
      END IF;
      IF v_sw_equals ~ '[[:cntrl:]]'
         OR pg_catalog.char_length(pg_catalog.btrim(v_sw_equals)) < 1
         OR pg_catalog.char_length(v_sw_equals) > 120 THEN
        RETURN false;
      END IF;
      v_conditional_keys := pg_catalog.array_append(v_conditional_keys, v_field_key);
    END IF;
  END LOOP;

  -- Second pass: ensure every showWhen.key references an existing unconditional field (no cycles or dangling keys).
  FOR v_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(p_schema) LOOP
    IF (v_elem ? 'showWhen') AND pg_catalog.jsonb_typeof(v_elem -> 'showWhen') = 'object' THEN
      v_sw_key := v_elem -> 'showWhen' ->> 'key';
      IF NOT (v_sw_key = ANY(v_seen)) OR (v_sw_key = ANY(v_conditional_keys)) THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  RETURN true;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Update 9-arg ludy_sign.public_direct_start (same signature)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, ludy_kernel.org_app_on, and enqueues ludy_kernel.outbox_event/outbox_pending to preserve direct link start (#12994).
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
  v_raw_intake_vals text := NULLIF(pg_catalog.current_setting('ludy_sign.direct_intake_values', true), '');
  v_intake_values jsonb := NULL;
  v_trimmed_intake jsonb := NULL;
  v_intake_types jsonb := NULL;
  v_hidden_intake_keys text[] := ARRAY[]::text[];
  v_hidden_merge_overrides jsonb := '{}'::jsonb;
  v_clean_intake_values jsonb := NULL;
  v_intake_key_count integer := 0;
  v_unknown_intake_count integer := 0;
  v_total_intake_chars integer := 0;
  v_if jsonb;
  v_if_key text;
  v_if_type text;
  v_if_required boolean;
  v_if_max_len integer;
  v_show_when jsonb;
  v_sw_key text;
  v_sw_equals text;
  v_sw_actual text;
  v_is_visible boolean;
  v_raw_ival text;
  v_ival text;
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
  v_effective_merge_input jsonb := NULL;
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
  v_env_title text;
  v_env_subject text;
  v_env_message text;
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
  v_created_payload jsonb;
BEGIN
  PERFORM pg_catalog.set_config('ludy_sign.direct_intake_values', '', true);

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

  -- Verify OTP before template-content / intake schema checks so unauthenticated callers cannot probe schema metadata.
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

  -- Strictly validate intakeValues against v_link.intake_schema_json (if configured),
  -- evaluating showWhen conditions and stripping hidden field values server-side.
  IF v_raw_intake_vals IS NOT NULL THEN
    BEGIN
      v_intake_values := v_raw_intake_vals::jsonb;
    EXCEPTION WHEN invalid_text_representation THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_INTAKE_VALUE',
        'httpStatus', 422,
        'message', 'Submitted intake values must be a JSON object'
      );
    END;
    IF pg_catalog.jsonb_typeof(v_intake_values) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_INTAKE_VALUE',
        'httpStatus', 422,
        'message', 'Submitted intake values must be a JSON object'
      );
    END IF;
  END IF;

  IF v_link.intake_schema_json IS NULL THEN
    IF v_intake_values IS NOT NULL AND v_intake_values <> '{}'::jsonb THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_INTAKE_VALUE',
        'httpStatus', 422,
        'message', 'This direct link does not configure an intake form'
      );
    END IF;
  ELSE
    v_intake_values := COALESCE(v_intake_values, '{}'::jsonb);

    SELECT
      pg_catalog.count(*)::integer,
      pg_catalog.count(*) FILTER (
        WHERE NOT EXISTS (
          SELECT 1
          FROM pg_catalog.jsonb_array_elements(v_link.intake_schema_json) sf(item)
          WHERE (sf.item ->> 'key') = e.k
        )
      )::integer
    INTO v_intake_key_count, v_unknown_intake_count
    FROM pg_catalog.jsonb_each(v_intake_values) e(k, v);

    IF v_intake_key_count > 30 OR v_unknown_intake_count > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_INTAKE_VALUE',
        'httpStatus', 422,
        'message', 'Submitted intake values contain unknown or excessive field keys'
      );
    END IF;

    -- Pass 1: validate string types / control chars and collect trimmed values & field types for showWhen evaluation.
    v_trimmed_intake := '{}'::jsonb;
    v_intake_types := '{}'::jsonb;

    FOR v_if IN SELECT value FROM pg_catalog.jsonb_array_elements(v_link.intake_schema_json) LOOP
      v_if_key := v_if ->> 'key';
      v_if_type := v_if ->> 'type';
      v_intake_types := v_intake_types || pg_catalog.jsonb_build_object(v_if_key, v_if_type);

      IF (v_intake_values ? v_if_key) AND pg_catalog.jsonb_typeof(v_intake_values -> v_if_key) <> 'null' THEN
        IF pg_catalog.jsonb_typeof(v_intake_values -> v_if_key) <> 'string' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake field value must be a string'
          );
        END IF;
        v_raw_ival := v_intake_values ->> v_if_key;
        IF v_raw_ival ~ '[[:cntrl:]]' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake field value must not contain control characters'
          );
        END IF;
        v_ival := NULLIF(pg_catalog.btrim(v_raw_ival), '');
        IF v_ival IS NOT NULL THEN
          v_trimmed_intake := v_trimmed_intake || pg_catalog.jsonb_build_object(v_if_key, v_ival);
        END IF;
      END IF;
    END LOOP;

    -- Pass 2: evaluate showWhen, strictly strip hidden conditional fields, and validate visible fields.
    v_clean_intake_values := '{}'::jsonb;

    FOR v_if IN SELECT value FROM pg_catalog.jsonb_array_elements(v_link.intake_schema_json) LOOP
      v_if_key := v_if ->> 'key';
      v_if_type := v_if ->> 'type';
      v_if_required := COALESCE((v_if ->> 'required')::boolean, false);
      v_if_max_len := LEAST(GREATEST(COALESCE((v_if ->> 'maxLength')::integer, 200), 1), 500);
      v_is_visible := true;

      IF (v_if ? 'showWhen') AND pg_catalog.jsonb_typeof(v_if -> 'showWhen') = 'object' THEN
        v_show_when := v_if -> 'showWhen';
        v_sw_key := v_show_when ->> 'key';
        v_sw_equals := pg_catalog.btrim(v_show_when ->> 'equals');
        v_sw_actual := v_trimmed_intake ->> v_sw_key;
        IF v_sw_actual IS NULL AND (v_intake_types ->> v_sw_key) = 'checkbox' THEN
          v_sw_actual := 'false';
        END IF;
        v_is_visible := (COALESCE(v_sw_actual, '') = v_sw_equals);
      END IF;

      IF NOT v_is_visible THEN
        -- Strictly strip hidden conditional field values so stale data never leaks into envelopes.
        v_hidden_intake_keys := pg_catalog.array_append(v_hidden_intake_keys, v_if_key);
        CONTINUE;
      END IF;

      v_ival := v_trimmed_intake ->> v_if_key;

      IF v_if_type = 'checkbox' THEN
        IF v_ival IS NOT NULL AND v_ival NOT IN ('true', 'false') THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake checkbox field must be true or false'
          );
        END IF;
        IF v_if_required AND COALESCE(v_ival, 'false') <> 'true' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'All required intake fields must be filled'
          );
        END IF;
      ELSIF v_if_required AND v_ival IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_INTAKE_VALUE',
          'httpStatus', 422,
          'message', 'All required intake fields must be filled'
        );
      END IF;

      IF v_ival IS NOT NULL THEN
        IF v_if_type NOT IN ('dropdown', 'checkbox') AND pg_catalog.char_length(v_ival) > v_if_max_len THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake field value exceeds maximum allowed length'
          );
        END IF;

        v_total_intake_chars := v_total_intake_chars + pg_catalog.char_length(v_ival);
        IF v_total_intake_chars > 20000 THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Submitted intake payload exceeds total size limit'
          );
        END IF;

        IF v_if_type = 'tax_code' AND v_ival !~ '^[0-9]{10}(-[0-9]{3})?$' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Tax code must be 10 digits or 10-3 branch format'
          );
        ELSIF v_if_type = 'cccd' AND v_ival !~ '^([0-9]{9}|[0-9]{12})$' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'CCCD/CMND must be 9 or 12 digits'
          );
        ELSIF v_if_type = 'email' AND NOT ludy_sign.is_single_mail_address(pg_catalog.lower(v_ival)) THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake email field must be a valid email address'
          );
        ELSIF v_if_type = 'phone' AND v_ival !~ '^[+0-9][0-9 \-().]{6,19}$' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake phone field must be a valid phone number'
          );
        ELSIF v_if_type = 'number' AND v_ival !~ '^-?[0-9]+(\.[0-9]+)?$' THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Intake number field must be a valid decimal number'
          );
        ELSIF v_if_type = 'dropdown'
              AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.jsonb_array_elements_text(COALESCE(v_if -> 'options', '[]'::jsonb)) opt(v)
                WHERE pg_catalog.btrim(opt.v) = v_ival
              ) THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'SIGN_INVALID_INTAKE_VALUE',
            'httpStatus', 422,
            'message', 'Selected option is not allowed for this intake dropdown field'
          );
        ELSIF v_if_type = 'date' THEN
          IF v_ival !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN
            RETURN pg_catalog.jsonb_build_object(
              'status', 'error',
              'code', 'SIGN_INVALID_INTAKE_VALUE',
              'httpStatus', 422,
              'message', 'Intake date field must use YYYY-MM-DD format'
            );
          END IF;
          BEGIN
            IF pg_catalog.to_char(v_ival::date, 'YYYY-MM-DD') <> v_ival THEN
              RETURN pg_catalog.jsonb_build_object(
                'status', 'error',
                'code', 'SIGN_INVALID_INTAKE_VALUE',
                'httpStatus', 422,
                'message', 'Intake date field must be a valid calendar date'
              );
            END IF;
          EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
            RETURN pg_catalog.jsonb_build_object(
              'status', 'error',
              'code', 'SIGN_INVALID_INTAKE_VALUE',
              'httpStatus', 422,
              'message', 'Intake date field must be a valid calendar date'
            );
          END;
        END IF;

        v_clean_intake_values := v_clean_intake_values || pg_catalog.jsonb_build_object(v_if_key, v_ival);
      END IF;
    END LOOP;
  END IF;

  IF v_has_merge_vars THEN
    IF p_merge_values IS NOT NULL AND pg_catalog.jsonb_typeof(p_merge_values) <> 'object' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'Merge variable values are required for this Word template'
      );
    END IF;

    IF p_merge_values IS NOT NULL THEN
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
    END IF;

    IF p_merge_values IS NOT NULL AND v_clean_intake_values IS NOT NULL THEN
      IF EXISTS (
        SELECT 1
        FROM pg_catalog.jsonb_each_text(p_merge_values) e(k, v)
        WHERE (v_clean_intake_values ? e.k)
          AND pg_catalog.btrim(e.v) IS DISTINCT FROM (v_clean_intake_values ->> e.k)
      ) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_INTAKE_VALUE',
          'httpStatus', 422,
          'message', 'Conflicting merge and intake values for the same variable key'
        );
      END IF;
    END IF;

    IF pg_catalog.array_length(v_hidden_intake_keys, 1) IS NOT NULL THEN
      SELECT COALESCE(pg_catalog.jsonb_object_agg(mv.k, ''::text), '{}'::jsonb)
      INTO v_hidden_merge_overrides
      FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k)
      WHERE mv.k = ANY(v_hidden_intake_keys);
    END IF;

    v_effective_merge_input :=
      COALESCE(p_merge_values, '{}'::jsonb)
      || COALESCE(v_clean_intake_values, '{}'::jsonb)
      || v_hidden_merge_overrides;

    SELECT pg_catalog.count(*)::integer
    INTO v_missing_merge_count
    FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k)
    WHERE NOT (mv.k = ANY(v_hidden_intake_keys))
      AND (
        NOT (v_effective_merge_input ? mv.k)
        OR pg_catalog.jsonb_typeof(v_effective_merge_input -> mv.k) <> 'string'
        OR pg_catalog.length(pg_catalog.btrim(v_effective_merge_input ->> mv.k)) < 1
      );

    IF v_missing_merge_count > 0 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_INVALID_MERGE_VARIABLE',
        'httpStatus', 422,
        'message', 'All template merge variables must be filled with a non-empty value'
      );
    END IF;

    SELECT pg_catalog.jsonb_object_agg(mv.k, v_effective_merge_input -> mv.k)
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
        SELECT tf.id, tf.field_key, tf.field_type, tf.required, tf.options_json
        FROM ludy_sign.template_field tf
        WHERE tf.org_id = v_lookup.org_id
          AND tf.template_id = v_tpl.id
          AND tf.template_role_id = v_role.id
          AND tf.field_type IN ('text', 'date', 'number', 'checkbox', 'dropdown', 'radio')
        ORDER BY tf.page_number ASC, tf.y_norm ASC, tf.x_norm ASC, tf.id ASC
      LOOP
        IF v_tf.field_key IS NOT NULL AND v_tf.field_key = ANY(v_hidden_intake_keys) THEN
          -- Hidden conditional intake branch: skip required check and strip any stale field value.
          CONTINUE;
        END IF;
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

          IF v_val_text IS NULL
             AND v_clean_intake_values IS NOT NULL
             AND v_tf.field_key IS NOT NULL
             AND (v_clean_intake_values ? v_tf.field_key)
             AND (
               v_tf.field_type IN ('text', 'date')
               OR (
                 v_tf.field_type = 'number'
                 AND (v_clean_intake_values ->> v_tf.field_key) ~ '^[0-9]+(\.[0-9]+)?$'
               )
             ) THEN
            v_val_text := v_clean_intake_values ->> v_tf.field_key;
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

  v_env_title := CASE
    WHEN v_clean_intake_values IS NOT NULL THEN ludy_sign.substitute_intake_placeholders(v_tpl.title, v_clean_intake_values, 300)
    ELSE v_tpl.title
  END;
  v_env_subject := CASE
    WHEN v_clean_intake_values IS NOT NULL AND v_tpl.subject IS NOT NULL
      THEN ludy_sign.substitute_intake_placeholders(v_tpl.subject, v_clean_intake_values, 300)
    ELSE v_tpl.subject
  END;
  v_env_message := CASE
    WHEN v_clean_intake_values IS NOT NULL AND v_tpl.message IS NOT NULL
      THEN ludy_sign.substitute_intake_placeholders(v_tpl.message, v_clean_intake_values, 5000)
    ELSE v_tpl.message
  END;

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
    v_lookup.org_id, v_env_title, v_env_subject, v_env_message,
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
    v_lookup.org_id, v_env_id, 1, v_env_title,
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
    f.x_norm, f.y_norm, f.w_norm, f.h_norm,
    CASE
      WHEN v_clean_intake_values IS NOT NULL AND f.label IS NOT NULL
        THEN ludy_sign.substitute_intake_placeholders(f.label, v_clean_intake_values, 200)
      ELSE f.label
    END,
    CASE
      WHEN f.field_key IS NOT NULL AND f.field_key = ANY(v_hidden_intake_keys) THEN false
      ELSE f.required
    END,
    false, f.font_size_pt, f.options_json,
    f.condition_json, f.formula_json, f.validation_json,
    CASE
      WHEN f.field_key IS NOT NULL AND f.field_key = ANY(v_hidden_intake_keys) THEN NULL
      WHEN v_clean_field_values IS NOT NULL
           AND f.field_type IN ('text', 'date', 'number', 'dropdown', 'radio')
           AND (v_clean_field_values ? (f.id::text))
        THEN (v_clean_field_values -> (f.id::text) ->> 'valueText')
      WHEN v_clean_intake_values IS NOT NULL
           AND f.field_key IS NOT NULL
           AND (v_clean_intake_values ? f.field_key)
           AND (
             f.field_type IN ('text', 'date')
             OR (
               f.field_type = 'number'
               AND (v_clean_intake_values ->> f.field_key) ~ '^[0-9]+(\.[0-9]+)?$'
             )
           )
        THEN (v_clean_intake_values ->> f.field_key)
      ELSE NULL
    END,
    CASE
      WHEN f.field_key IS NOT NULL AND f.field_key = ANY(v_hidden_intake_keys) THEN NULL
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
      f.x_norm, f.y_norm, f.w_norm, f.h_norm,
      CASE
        WHEN v_clean_intake_values IS NOT NULL AND f.label IS NOT NULL
          THEN ludy_sign.substitute_intake_placeholders(f.label, v_clean_intake_values, 200)
        ELSE f.label
      END,
      f.required, false, f.font_size_pt, f.options_json,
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

  v_created_payload := pg_catalog.jsonb_build_object(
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
  );

  IF v_clean_intake_values IS NOT NULL AND v_clean_intake_values <> '{}'::jsonb THEN
    v_created_payload := v_created_payload || pg_catalog.jsonb_build_object('intakeValues', v_clean_intake_values);
  END IF;

  IF v_has_merge_vars THEN
    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env_id,
      NULL,
      'envelope_created',
      'system',
      'system:sign-direct-link',
      v_tpl.source_sha256,
      v_created_payload || pg_catalog.jsonb_build_object(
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
      v_created_payload,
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

-- ---------------------------------------------------------------------------
-- 3. Explicit REVOKE ALL / GRANT EXECUTE matrix
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.is_valid_direct_intake_schema(jsonb),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb)
FROM PUBLIC;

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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.is_valid_direct_intake_schema(jsonb), '
      || 'ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.is_valid_direct_intake_schema(jsonb)
TO ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb)
TO ludy_app;
