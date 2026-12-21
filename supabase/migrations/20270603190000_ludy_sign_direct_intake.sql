-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy eSign Wave 37B (Slice 104, #11264): Self-service Intake-to-Sign Direct Link.
--   1. Add nullable intake_schema_json jsonb column and safe linear-time validator
--      ludy_sign.is_valid_direct_intake_schema(jsonb) to ludy_sign.template_direct_link.
--   2. Add single-pass deterministic placeholder helper ludy_sign.substitute_intake_placeholders(text, jsonb, integer)
--      (no regex backtracking, no nested re-expansion).
--   3. Update ludy_sign.template_direct_link_state, template_direct_link_set_v3, and
--      template_direct_link_rotate_v3 (preserving exact SECURITY DEFINER signatures) to read/persist
--      intake_schema_json via transaction-local GUCs.
--   4. Update ludy_sign.public_direct_resolve (same signature) to expose intakeSchema in ready state
--      while withholding it pre-OTP.
--   5. Update 9-arg ludy_sign.public_direct_start (same signature) to strictly validate intakeValues
--      (passed via transaction-local GUC) against intake_schema_json, deterministically substitute
--      {{key}} placeholders into envelope metadata/fields and satisfy .docx merge variables, and record
--      submitted intakeValues on envelope_created.
-- Idempotent; ludy_sign schema only; zero new tables; zero shared-core changes.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Safe linear-time intake schema validator & single-pass {{key}} helper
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
  v_seen text[] := ARRAY[]::text[];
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
      IF v_k NOT IN ('key', 'label', 'type', 'required', 'maxLength', 'placeholder') THEN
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
    IF v_type NOT IN ('text', 'tax_code', 'email', 'phone', 'address', 'number', 'date') THEN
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
  END LOOP;

  RETURN true;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.substitute_intake_placeholders(
  p_text text,
  p_values jsonb,
  p_max_len integer DEFAULT 4000
) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_rem text;
  v_out text := '';
  v_open integer;
  v_close integer;
  v_token text;
  v_key text;
  v_limit integer := GREATEST(COALESCE(p_max_len, 4000), 1);
  v_steps integer := 0;
BEGIN
  IF p_text IS NULL OR p_values IS NULL OR pg_catalog.jsonb_typeof(p_values) <> 'object' THEN
    RETURN p_text;
  END IF;

  v_rem := p_text;
  LOOP
    v_steps := v_steps + 1;
    IF v_steps > 200 THEN
      v_out := v_out || v_rem;
      EXIT;
    END IF;

    v_open := pg_catalog.strpos(v_rem, '{{');
    IF v_open = 0 THEN
      v_out := v_out || v_rem;
      EXIT;
    END IF;

    v_out := v_out || pg_catalog.substr(v_rem, 1, v_open - 1);
    v_rem := pg_catalog.substr(v_rem, v_open + 2);

    v_close := pg_catalog.strpos(v_rem, '}}');
    IF v_close = 0 THEN
      v_out := v_out || '{{' || v_rem;
      EXIT;
    END IF;

    v_token := pg_catalog.substr(v_rem, 1, v_close - 1);
    v_key := pg_catalog.btrim(v_token);
    IF v_key ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'
       AND (p_values ? v_key)
       AND pg_catalog.jsonb_typeof(p_values -> v_key) = 'string' THEN
      v_out := v_out || (p_values ->> v_key);
    ELSE
      v_out := v_out || '{{' || v_token || '}}';
    END IF;

    v_rem := pg_catalog.substr(v_rem, v_close + 2);
  END LOOP;

  RETURN pg_catalog.left(v_out, v_limit);
END $$;

-- ---------------------------------------------------------------------------
-- 2. Add nullable intake_schema_json to ludy_sign.template_direct_link
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.template_direct_link
  ADD COLUMN IF NOT EXISTS intake_schema_json jsonb;

ALTER TABLE ludy_sign.template_direct_link
  DROP CONSTRAINT IF EXISTS template_direct_link_intake_schema_json_check;

ALTER TABLE ludy_sign.template_direct_link
  ADD CONSTRAINT template_direct_link_intake_schema_json_check
  CHECK (
    intake_schema_json IS NULL
    OR ludy_sign.is_valid_direct_intake_schema(intake_schema_json)
  );

-- ---------------------------------------------------------------------------
-- 3. Update template_direct_link_state / set_v3 / rotate_v3 (same signatures)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant_member and ludy_kernel.org_app_on to gate direct link state (#11264).
CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_state(
  p_template_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_row record;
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
      WHERE m.org_id = v_org AND m.user_id = v_user
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT l.id, l.enabled, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.uses_count, l.expires_at,
         l.intake_schema_json, l.last_rotated_at, l.created_at, l.updated_at
  INTO v_row
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_org AND l.template_id = p_template_id AND l.revoked_at IS NULL
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'enabled', v_row.enabled,
    'requireEmailOtp', v_row.require_email_otp,
    'listedOnPublicHub', v_row.listed_on_public_hub,
    'maxUses', v_row.max_uses,
    'usesCount', v_row.uses_count,
    'expiresAt', v_row.expires_at,
    'intakeSchema', v_row.intake_schema_json,
    'lastRotatedAt', v_row.last_rotated_at,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

-- migration-lint: cross-module reads ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate direct link set (#11264).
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
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_fixed_member_ok boolean := false;
  v_existing record;
  v_creator uuid;
  v_link_id uuid;
  v_revoked_count integer := 0;
  v_next_max_uses integer;
  v_next_expires_at timestamptz;
  v_next_hub boolean;
  v_update_intake boolean := (pg_catalog.current_setting('ludy_sign.direct_intake_schema_set', true) = '1');
  v_raw_intake text := NULLIF(pg_catalog.current_setting('ludy_sign.direct_intake_schema_json', true), '');
  v_parsed_intake jsonb := NULL;
  v_next_intake jsonb := NULL;
BEGIN
  PERFORM pg_catalog.set_config('ludy_sign.direct_intake_schema_set', '', true);
  PERFORM pg_catalog.set_config('ludy_sign.direct_intake_schema_json', '', true);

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

  IF v_update_intake AND v_raw_intake IS NOT NULL THEN
    BEGIN
      v_parsed_intake := v_raw_intake::jsonb;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'SIGN_INVALID_INTAKE_SCHEMA' USING ERRCODE = '22023';
    END;
    IF pg_catalog.jsonb_typeof(v_parsed_intake) = 'array'
       AND pg_catalog.jsonb_array_length(v_parsed_intake) = 0 THEN
      v_parsed_intake := NULL;
    ELSIF NOT ludy_sign.is_valid_direct_intake_schema(v_parsed_intake) THEN
      RAISE EXCEPTION 'SIGN_INVALID_INTAKE_SCHEMA' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT
    t.id, t.status, t.inspect_status, t.page_count, t.created_by, t.routing_mode,
    t.merge_variables_json, t.source_docx_file_id, t.source_docx_storage_key,
    t.source_docx_generation, t.source_docx_sha256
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
      'intakeSchema', NULL,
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

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org AND td.template_id = p_template_id;

  IF v_doc_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_array_length(COALESCE(v_tpl.merge_variables_json, '[]'::jsonb)) > 0
     AND (
       v_tpl.source_docx_file_id IS NULL
       OR v_tpl.source_docx_storage_key IS NULL
       OR v_tpl.source_docx_generation IS NULL
       OR v_tpl.source_docx_sha256 IS NULL
     ) THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_org
    AND r.template_id = p_template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_tpl.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM ludy_sign.template_role r2
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = r2.org_id
       AND m.user_id = r2.fixed_user_id
      JOIN ludy_kernel.user_account u
        ON u.id = r2.fixed_user_id
       AND u.disabled_at IS NULL
      WHERE r2.org_id = v_org
        AND r2.template_id = p_template_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    IF NOT v_fixed_member_ok THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT l.id, l.enabled, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.uses_count, l.expires_at,
         l.intake_schema_json, l.last_rotated_at
  INTO v_existing
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_org AND l.template_id = p_template_id AND l.revoked_at IS NULL
  FOR UPDATE;

  IF FOUND AND v_existing.enabled AND p_token_sha256 IS NULL THEN
    v_next_max_uses := CASE WHEN COALESCE(p_update_limits, false) THEN p_max_uses ELSE v_existing.max_uses END;
    v_next_expires_at := CASE WHEN COALESCE(p_update_limits, false) THEN p_expires_at ELSE v_existing.expires_at END;
    v_next_hub := COALESCE(p_listed_on_public_hub, v_existing.listed_on_public_hub, false);
    v_next_intake := CASE WHEN v_update_intake THEN v_parsed_intake ELSE v_existing.intake_schema_json END;
    IF v_next_max_uses IS NOT NULL AND v_next_max_uses < v_existing.uses_count THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_MAX_USES_EXCEEDED' USING ERRCODE = '22023';
    END IF;

    UPDATE ludy_sign.template_direct_link
    SET require_email_otp = COALESCE(p_require_email_otp, false),
        listed_on_public_hub = v_next_hub,
        max_uses = v_next_max_uses,
        expires_at = v_next_expires_at,
        intake_schema_json = v_next_intake,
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
      'intakeSchema', v_next_intake,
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
  v_next_intake := CASE WHEN v_update_intake THEN v_parsed_intake ELSE NULL END;

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, intake_schema_json, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, COALESCE(p_require_email_otp, false), v_next_hub,
    p_max_uses, 0, p_expires_at, v_next_intake, v_creator, v_now, v_now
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
    'intakeSchema', v_next_intake,
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', NULL
  );
END $$;

-- migration-lint: cross-module reads ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate direct link rotate (#11264).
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
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_fixed_member_ok boolean := false;
  v_prev record;
  v_creator uuid;
  v_link_id uuid;
  v_revoked_count integer := 0;
  v_effective_otp boolean;
  v_effective_hub boolean;
  v_effective_max_uses integer;
  v_effective_expires_at timestamptz;
  v_update_intake boolean := (pg_catalog.current_setting('ludy_sign.direct_intake_schema_set', true) = '1');
  v_raw_intake text := NULLIF(pg_catalog.current_setting('ludy_sign.direct_intake_schema_json', true), '');
  v_parsed_intake jsonb := NULL;
  v_effective_intake jsonb := NULL;
BEGIN
  PERFORM pg_catalog.set_config('ludy_sign.direct_intake_schema_set', '', true);
  PERFORM pg_catalog.set_config('ludy_sign.direct_intake_schema_json', '', true);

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

  IF v_update_intake AND v_raw_intake IS NOT NULL THEN
    BEGIN
      v_parsed_intake := v_raw_intake::jsonb;
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'SIGN_INVALID_INTAKE_SCHEMA' USING ERRCODE = '22023';
    END;
    IF pg_catalog.jsonb_typeof(v_parsed_intake) = 'array'
       AND pg_catalog.jsonb_array_length(v_parsed_intake) = 0 THEN
      v_parsed_intake := NULL;
    ELSIF NOT ludy_sign.is_valid_direct_intake_schema(v_parsed_intake) THEN
      RAISE EXCEPTION 'SIGN_INVALID_INTAKE_SCHEMA' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT
    t.id, t.status, t.inspect_status, t.page_count, t.created_by, t.routing_mode,
    t.merge_variables_json, t.source_docx_file_id, t.source_docx_storage_key,
    t.source_docx_generation, t.source_docx_sha256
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

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_org AND td.template_id = p_template_id;

  IF v_doc_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MULTI_DOC_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  IF pg_catalog.jsonb_array_length(COALESCE(v_tpl.merge_variables_json, '[]'::jsonb)) > 0
     AND (
       v_tpl.source_docx_file_id IS NULL
       OR v_tpl.source_docx_storage_key IS NULL
       OR v_tpl.source_docx_generation IS NULL
       OR v_tpl.source_docx_sha256 IS NULL
     ) THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_MERGE_VARS_UNSUPPORTED' USING ERRCODE = '22023';
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_org AND r.template_id = p_template_id AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_tpl.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM ludy_sign.template_role r2
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = r2.org_id
       AND m.user_id = r2.fixed_user_id
      JOIN ludy_kernel.user_account u
        ON u.id = r2.fixed_user_id
       AND u.disabled_at IS NULL
      WHERE r2.org_id = v_org
        AND r2.template_id = p_template_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    IF NOT v_fixed_member_ok THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_SINGLE_ROLE_REQUIRED' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT l.id, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.expires_at, l.intake_schema_json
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
    v_effective_intake := CASE WHEN v_update_intake THEN v_parsed_intake ELSE v_prev.intake_schema_json END;
  ELSE
    v_effective_otp := COALESCE(p_require_email_otp, false);
    v_effective_hub := COALESCE(p_listed_on_public_hub, false);
    v_effective_max_uses := p_max_uses;
    v_effective_expires_at := p_expires_at;
    v_effective_intake := CASE WHEN v_update_intake THEN v_parsed_intake ELSE NULL END;
  END IF;

  v_creator := COALESCE(v_user, v_tpl.created_by);

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, intake_schema_json, last_rotated_at, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, v_effective_otp, v_effective_hub,
    v_effective_max_uses, 0, v_effective_expires_at, v_effective_intake, v_now, v_creator, v_now, v_now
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
    'intakeSchema', v_effective_intake,
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', v_now
  );
END $$;

-- ---------------------------------------------------------------------------
-- 4. Update ludy_sign.public_direct_resolve (expose intakeSchema post-OTP)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to preserve direct link resolution and org branding (#11264).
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
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_role record;
  v_counter_role_id uuid := NULL;
  v_counter_role_label text := NULL;
  v_counter_fixed_user_id uuid := NULL;
  v_fixed_member_ok boolean := false;
  v_field_count integer := 0;
  v_effective_otp boolean := false;
  v_verified_email text := NULL;
  v_has_merge_vars boolean := false;
  v_form_fields jsonb := '[]'::jsonb;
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
    l.intake_schema_json,
    tpl.title,
    tpl.description,
    tpl.message,
    tpl.routing_mode,
    tpl.status AS template_status,
    tpl.inspect_status,
    tpl.page_count,
    tpl.page_dimensions_json,
    tpl.share_summary_with_signers,
    tpl.shared_summary_json,
    tpl.merge_variables_json,
    tpl.source_docx_file_id,
    tpl.source_docx_storage_key,
    tpl.source_docx_generation,
    tpl.source_docx_sha256,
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

  v_has_merge_vars := pg_catalog.jsonb_array_length(COALESCE(v_row.merge_variables_json, '[]'::jsonb)) > 0;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR NOT v_row.enabled
     OR v_row.revoked_at IS NOT NULL
     OR (v_row.link_expires_at IS NOT NULL AND v_row.link_expires_at <= v_now)
     OR (v_row.max_uses IS NOT NULL AND v_row.uses_count >= v_row.max_uses)
     OR v_row.template_status <> 'active'
     OR v_row.inspect_status <> 'passed'
     OR v_row.page_count IS NULL
     OR v_doc_count > 1
     OR (
       v_has_merge_vars
       AND (
         v_row.source_docx_file_id IS NULL
         OR v_row.source_docx_storage_key IS NULL
         OR v_row.source_docx_generation IS NULL
         OR v_row.source_docx_sha256 IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RETURN NULL;
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_row.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RETURN NULL;
    END IF;
    SELECT r.id, r.role_label, r.fixed_user_id
    INTO v_counter_role_id, v_counter_role_label, v_counter_fixed_user_id
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_row.org_id
      AND r.template_id = v_row.template_id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL
    LIMIT 1;

    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_row.org_id
        AND m.user_id = v_counter_fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;

    IF NOT v_fixed_member_ok THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT r.id, r.signer_role, r.role_label, r.delivery_mode, r.require_email_otp
  INTO v_role
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_row.org_id
    AND r.template_id = v_row.template_id
    AND r.signer_role <> 'cc'
    AND r.fixed_user_id IS NULL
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

  -- Pre-OTP oracle protection: withhold intakeSchema, mergeVariables, formFields, countersignerRoleLabel, sharedSummary, and field counts.
  IF v_effective_otp AND v_verified_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'directLinkId', v_row.direct_link_id,
      'templateId', v_row.template_id,
      'state', 'otp_required',
      'orgName', v_row.org_name,
      'branding', ludy_sign.org_branding_json(v_row.org_id),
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

  IF NOT v_has_merge_vars THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', f.id,
          'fieldKey', f.field_key,
          'fieldType', f.field_type,
          'label', f.label,
          'required', f.required,
          'options', CASE WHEN f.field_type IN ('dropdown', 'radio') THEN f.options_json ELSE NULL END
        )
        ORDER BY f.page_number ASC, f.y_norm ASC, f.x_norm ASC, f.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_form_fields
    FROM ludy_sign.template_field f
    WHERE f.org_id = v_row.org_id
      AND f.template_id = v_row.template_id
      AND f.template_role_id = v_role.id
      AND f.field_type IN ('text', 'date', 'number', 'checkbox', 'dropdown', 'radio');
  END IF;

  -- Never expose countersigner PII (name, email, fixed_user_id) on public intake endpoints.
  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'directLinkId', v_row.direct_link_id,
    'templateId', v_row.template_id,
    'state', 'ready',
    'orgName', v_row.org_name,
    'branding', ludy_sign.org_branding_json(v_row.org_id),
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
    'mergeVariables', COALESCE(v_row.merge_variables_json, '[]'::jsonb),
    'formFields', v_form_fields,
    'intakeSchema', v_row.intake_schema_json,
    'hasCountersigner', (v_fixed_count = 1),
    'countersignerRoleLabel', CASE WHEN v_fixed_count = 1 THEN v_counter_role_label ELSE NULL END,
    'sharedSummary', CASE
      WHEN v_row.share_summary_with_signers AND v_row.shared_summary_json IS NOT NULL THEN v_row.shared_summary_json
      ELSE NULL
    END
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Update 9-arg ludy_sign.public_direct_start (same signature)
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, ludy_kernel.org_app_on, and enqueues ludy_kernel.outbox_event/outbox_pending to preserve direct link start (#11264).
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
  v_clean_intake_values jsonb := NULL;
  v_intake_key_count integer := 0;
  v_unknown_intake_count integer := 0;
  v_total_intake_chars integer := 0;
  v_if jsonb;
  v_if_key text;
  v_if_type text;
  v_if_required boolean;
  v_if_max_len integer;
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

  -- Strictly validate intakeValues against v_link.intake_schema_json (if configured).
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

    v_clean_intake_values := '{}'::jsonb;

    FOR v_if IN SELECT value FROM pg_catalog.jsonb_array_elements(v_link.intake_schema_json) LOOP
      v_if_key := v_if ->> 'key';
      v_if_type := v_if ->> 'type';
      v_if_required := COALESCE((v_if ->> 'required')::boolean, false);
      v_if_max_len := LEAST(GREATEST(COALESCE((v_if ->> 'maxLength')::integer, 200), 1), 500);
      v_ival := NULL;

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
      END IF;

      IF v_if_required AND v_ival IS NULL THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'SIGN_INVALID_INTAKE_VALUE',
          'httpStatus', 422,
          'message', 'All required intake fields must be filled'
        );
      END IF;

      IF v_ival IS NOT NULL THEN
        IF pg_catalog.char_length(v_ival) > v_if_max_len THEN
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

    v_effective_merge_input := COALESCE(p_merge_values, '{}'::jsonb) || COALESCE(v_clean_intake_values, '{}'::jsonb);

    SELECT pg_catalog.count(*)::integer
    INTO v_missing_merge_count
    FROM pg_catalog.jsonb_array_elements_text(v_tpl.merge_variables_json) mv(k)
    WHERE NOT (v_effective_merge_input ? mv.k)
       OR pg_catalog.jsonb_typeof(v_effective_merge_input -> mv.k) <> 'string'
       OR pg_catalog.length(pg_catalog.btrim(v_effective_merge_input ->> mv.k)) < 1;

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
    f.required, false, f.font_size_pt, f.options_json,
    f.condition_json, f.formula_json, f.validation_json,
    CASE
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
-- 6. Explicit REVOKE ALL / GRANT EXECUTE matrix
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.is_valid_direct_intake_schema(jsonb),
  ludy_sign.substitute_intake_placeholders(text, jsonb, integer),
  ludy_sign.template_direct_link_state(uuid),
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean),
  ludy_sign.public_direct_resolve(text, text),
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
      || 'ludy_sign.substitute_intake_placeholders(text, jsonb, integer), '
      || 'ludy_sign.template_direct_link_state(uuid), '
      || 'ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.public_direct_resolve(text, text), '
      || 'ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.is_valid_direct_intake_schema(jsonb),
  ludy_sign.substitute_intake_placeholders(text, jsonb, integer)
TO ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.template_direct_link_state(uuid),
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text, jsonb)
TO ludy_app;
