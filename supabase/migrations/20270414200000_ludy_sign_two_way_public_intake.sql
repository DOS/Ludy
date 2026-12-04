-- SPDX-License-Identifier: AGPL-3.0-only
-- Wave 3 (Slice 7c-3, #6092): 2-way self-serve public .docx intake & internal countersign.
-- Extends ludy_sign.template_role (fixed_user_id) and ludy_sign.signer (user_id) with zero new tables,
-- allows 1-way and 2-way sequential templates (plus single-doc .docx merge templates) on Direct Link /
-- Public Hub, adds preparing/prepare_failed ceremony readiness, and fixes OTP evaluation to read only the
-- external unfixed role.

-- ---------------------------------------------------------------------------
-- 1. Schema extensions (zero new tables)
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.template_role
  ADD COLUMN IF NOT EXISTS fixed_user_id uuid NULL REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND t.relname = 'template_role'
      AND c.conname = 'template_role_fixed_user_signer_chk'
  ) THEN
    ALTER TABLE ludy_sign.template_role
      ADD CONSTRAINT template_role_fixed_user_signer_chk
      CHECK (fixed_user_id IS NULL OR signer_role IN ('signer', 'approver'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS template_role_fixed_user_idx
  ON ludy_sign.template_role (org_id, fixed_user_id)
  WHERE fixed_user_id IS NOT NULL;

ALTER TABLE ludy_sign.signer
  ADD COLUMN IF NOT EXISTS user_id uuid NULL REFERENCES ludy_kernel.user_account (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS signer_org_user_pending_idx
  ON ludy_sign.signer (org_id, user_id, status)
  WHERE user_id IS NOT NULL AND status IN ('pending', 'viewed');

-- Shared internal helper checking whether a signer/template role with non-null user_id
-- remains an active non-disabled writer in the org (SECURITY DEFINER for worker & public definer callers only).
CREATE OR REPLACE FUNCTION ludy_sign.signer_token_writer_allowed(
  p_org_id uuid,
  p_signer_user_id uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_signer_user_id IS NULL OR EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant_member m
    JOIN ludy_kernel.user_account u
      ON u.id = m.user_id
    WHERE m.org_id = p_org_id
      AND m.user_id = p_signer_user_id
      AND m.role IN ('owner', 'admin', 'member')
      AND u.disabled_at IS NULL
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. Direct link auto-revoke triggers on template & template_role
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_sync_on_template() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_fixed_count integer := 0;
  v_needs_revoke boolean := false;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM ludy_sign.template_direct_link l
    WHERE l.org_id = NEW.org_id AND l.template_id = NEW.id AND l.revoked_at IS NULL
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.status <> 'active'
     OR NEW.inspect_status <> 'passed'
     OR NEW.page_count IS NULL
     OR (pg_catalog.jsonb_array_length(COALESCE(NEW.merge_variables_json, '[]'::jsonb)) > 0
         AND (
           NEW.source_docx_file_id IS NULL
           OR NEW.source_docx_storage_key IS NULL
           OR NEW.source_docx_generation IS NULL
           OR NEW.source_docx_sha256 IS NULL
         )) THEN
    v_needs_revoke := true;
  ELSIF NEW.routing_mode <> 'sequential' THEN
    SELECT pg_catalog.count(*)::integer
    INTO v_fixed_count
    FROM ludy_sign.template_role r
    WHERE r.org_id = NEW.org_id
      AND r.template_id = NEW.id
      AND r.signer_role <> 'cc'
      AND r.fixed_user_id IS NOT NULL;
    IF v_fixed_count > 0 THEN
      v_needs_revoke := true;
    END IF;
  END IF;

  IF v_needs_revoke THEN
    UPDATE ludy_sign.template_direct_link
    SET enabled = false,
        listed_on_public_hub = false,
        revoked_at = v_now,
        revoked_by = ludy_kernel.ctx_user_id(),
        updated_at = v_now
    WHERE org_id = NEW.org_id AND template_id = NEW.id AND revoked_at IS NULL;

    UPDATE ludy_sign.signing_otp o
    SET invalidated_at = v_now
    WHERE o.org_id = NEW.org_id
      AND o.direct_link_id IN (
        SELECT l.id FROM ludy_sign.template_direct_link l
        WHERE l.org_id = NEW.org_id AND l.template_id = NEW.id
      )
      AND o.invalidated_at IS NULL;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS template_direct_link_sync_on_template ON ludy_sign.template;
CREATE TRIGGER template_direct_link_sync_on_template
  AFTER UPDATE ON ludy_sign.template
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_direct_link_sync_on_template();

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_sync_on_role() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_org uuid := COALESCE(NEW.org_id, OLD.org_id);
  v_tpl_id uuid := COALESCE(NEW.template_id, OLD.template_id);
  v_routing_mode text;
  v_unfixed_count integer := 0;
  v_fixed_count integer := 0;
  v_unfixed_order integer;
  v_fixed_order integer;
  v_fixed_member_ok boolean := false;
  v_valid boolean := false;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.signer_role IS NOT DISTINCT FROM NEW.signer_role
     AND OLD.fixed_user_id IS NOT DISTINCT FROM NEW.fixed_user_id
     AND OLD.routing_order IS NOT DISTINCT FROM NEW.routing_order THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM ludy_sign.template_direct_link l
    WHERE l.org_id = v_org AND l.template_id = v_tpl_id AND l.revoked_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  SELECT t.routing_mode
  INTO v_routing_mode
  FROM ludy_sign.template t
  WHERE t.org_id = v_org AND t.id = v_tpl_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_org
    AND r.template_id = v_tpl_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count = 1 AND v_fixed_count = 0 THEN
    v_valid := true;
  ELSIF v_unfixed_count = 1
        AND v_fixed_count = 1
        AND v_routing_mode = 'sequential'
        AND v_unfixed_order < v_fixed_order THEN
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
        AND r2.template_id = v_tpl_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    v_valid := v_fixed_member_ok;
  END IF;

  IF NOT v_valid THEN
    UPDATE ludy_sign.template_direct_link
    SET enabled = false,
        listed_on_public_hub = false,
        revoked_at = v_now,
        revoked_by = ludy_kernel.ctx_user_id(),
        updated_at = v_now
    WHERE org_id = v_org AND template_id = v_tpl_id AND revoked_at IS NULL;

    UPDATE ludy_sign.signing_otp o
    SET invalidated_at = v_now
    WHERE o.org_id = v_org
      AND o.direct_link_id IN (
        SELECT l.id FROM ludy_sign.template_direct_link l
        WHERE l.org_id = v_org AND l.template_id = v_tpl_id
      )
      AND o.invalidated_at IS NULL;
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS template_direct_link_sync_on_role ON ludy_sign.template_role;
CREATE CONSTRAINT TRIGGER template_direct_link_sync_on_role
  AFTER INSERT OR UPDATE OR DELETE ON ludy_sign.template_role
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_direct_link_sync_on_role();

-- ---------------------------------------------------------------------------
-- 3. Direct link configuration & lookup (1-way + 2-way sequential + .docx)
-- ---------------------------------------------------------------------------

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
BEGIN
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

  SELECT l.id, l.enabled, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.uses_count, l.expires_at, l.last_rotated_at
  INTO v_existing
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_org AND l.template_id = p_template_id AND l.revoked_at IS NULL
  FOR UPDATE;

  IF FOUND AND v_existing.enabled AND p_token_sha256 IS NULL THEN
    v_next_max_uses := CASE WHEN COALESCE(p_update_limits, false) THEN p_max_uses ELSE v_existing.max_uses END;
    v_next_expires_at := CASE WHEN COALESCE(p_update_limits, false) THEN p_expires_at ELSE v_existing.expires_at END;
    v_next_hub := COALESCE(p_listed_on_public_hub, v_existing.listed_on_public_hub, false);
    IF v_next_max_uses IS NOT NULL AND v_next_max_uses < v_existing.uses_count THEN
      RAISE EXCEPTION 'SIGN_DIRECT_LINK_MAX_USES_EXCEEDED' USING ERRCODE = '22023';
    END IF;

    UPDATE ludy_sign.template_direct_link
    SET require_email_otp = COALESCE(p_require_email_otp, false),
        listed_on_public_hub = v_next_hub,
        max_uses = v_next_max_uses,
        expires_at = v_next_expires_at,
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

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, COALESCE(p_require_email_otp, false), v_next_hub,
    p_max_uses, 0, p_expires_at, v_creator, v_now, v_now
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
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', NULL
  );
END $$;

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

  SELECT l.id, l.require_email_otp, l.listed_on_public_hub, l.max_uses, l.expires_at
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
  ELSE
    v_effective_otp := COALESCE(p_require_email_otp, false);
    v_effective_hub := COALESCE(p_listed_on_public_hub, false);
    v_effective_max_uses := p_max_uses;
    v_effective_expires_at := p_expires_at;
  END IF;

  v_creator := COALESCE(v_user, v_tpl.created_by);

  INSERT INTO ludy_sign.template_direct_link (
    org_id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub,
    max_uses, uses_count, expires_at, last_rotated_at, created_by, created_at, updated_at
  ) VALUES (
    v_org, p_template_id, p_token_sha256, true, v_effective_otp, v_effective_hub,
    v_effective_max_uses, 0, v_effective_expires_at, v_now, v_creator, v_now, v_now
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
    'minted', true,
    'revokedCount', v_revoked_count,
    'lastRotatedAt', v_now
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.template_direct_link_enabled(p_template_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
BEGIN
  IF v_org IS NULL OR v_actor IS NULL OR p_template_id IS NULL THEN
    RETURN false;
  END IF;
  IF v_actor NOT IN ('user', 'system', 'agent') THEN
    RETURN false;
  END IF;
  IF v_actor = 'agent' AND COALESCE(ludy_kernel.ctx_verified() ->> 'kind', '') = 'mcp_member' THEN
    RETURN false;
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1
    FROM ludy_sign.template_direct_link l
    JOIN ludy_sign.template tpl
      ON tpl.org_id = l.org_id
     AND tpl.id = l.template_id
    WHERE l.org_id = v_org
      AND l.template_id = p_template_id
      AND l.enabled = true
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > pg_catalog.now())
      AND tpl.status = 'active'
      AND tpl.inspect_status = 'passed'
      AND tpl.page_count IS NOT NULL
      AND (
        pg_catalog.jsonb_array_length(COALESCE(tpl.merge_variables_json, '[]'::jsonb)) = 0
        OR (
          tpl.source_docx_file_id IS NOT NULL
          AND tpl.source_docx_storage_key IS NOT NULL
          AND tpl.source_docx_generation IS NOT NULL
          AND tpl.source_docx_sha256 IS NOT NULL
        )
      )
      AND (
        SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.template_document td
        WHERE td.org_id = tpl.org_id
          AND td.template_id = tpl.id
      ) <= 1
      AND (
        SELECT
          pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NULL) = 1
          AND COALESCE(pg_catalog.bool_and(ludy_sign.signer_token_writer_allowed(tpl.org_id, tr.fixed_user_id)), false)
          AND (
            pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NOT NULL) = 0
            OR (
              pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NOT NULL) = 1
              AND tpl.routing_mode = 'sequential'
              AND pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NULL)
                  < pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NOT NULL)
            )
          )
        FROM ludy_sign.template_role tr
        WHERE tr.org_id = tpl.org_id
          AND tr.template_id = tpl.id
          AND tr.signer_role <> 'cc'
      )
  );
END $$;

-- ---------------------------------------------------------------------------
-- 4. Public Hub list & Public Direct resolve / pdf_source / OTP
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_hub_list(
  p_org_slug text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_now timestamptz := pg_catalog.now();
  v_tenant record;
  v_items jsonb := '[]'::jsonb;
BEGIN
  IF v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id, t.slug, t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'templateId', q.template_id,
        'title', q.title,
        'description', q.description,
        'roleLabel', q.role_label,
        'signerRole', CASE WHEN q.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
        'requireEmailOtp', q.effective_otp,
        'pageCount', q.page_count,
        'hasMergeVariables', q.has_merge_variables,
        'hasCountersigner', q.has_countersigner
      )
      ORDER BY q.title ASC, q.template_id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM (
    SELECT
      tpl.id AS template_id,
      tpl.title,
      tpl.description,
      tpl.page_count,
      r_ext.role_label,
      r_ext.signer_role,
      (COALESCE(l.require_email_otp, false) OR COALESCE(r_ext.require_email_otp, false)) AS effective_otp,
      (pg_catalog.jsonb_array_length(COALESCE(tpl.merge_variables_json, '[]'::jsonb)) > 0) AS has_merge_variables,
      (roles_shape.fixed_count = 1) AS has_countersigner
    FROM ludy_sign.template_direct_link l
    JOIN ludy_sign.template tpl
      ON tpl.org_id = l.org_id
     AND tpl.id = l.template_id
    JOIN LATERAL (
      SELECT
        pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NULL)::integer AS unfixed_count,
        pg_catalog.count(*) FILTER (WHERE tr.fixed_user_id IS NOT NULL)::integer AS fixed_count,
        pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NULL) AS unfixed_order,
        pg_catalog.min(tr.routing_order) FILTER (WHERE tr.fixed_user_id IS NOT NULL) AS fixed_order
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
    ) roles_shape ON roles_shape.unfixed_count = 1 AND roles_shape.fixed_count IN (0, 1)
    JOIN LATERAL (
      SELECT tr.id AS role_id, tr.role_label, tr.signer_role, tr.require_email_otp
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
        AND tr.fixed_user_id IS NULL
      LIMIT 1
    ) r_ext ON true
    LEFT JOIN LATERAL (
      SELECT tr.id AS role_id, tr.signer_role, tr.fixed_user_id
      FROM ludy_sign.template_role tr
      WHERE tr.org_id = l.org_id
        AND tr.template_id = l.template_id
        AND tr.signer_role <> 'cc'
        AND tr.fixed_user_id IS NOT NULL
      LIMIT 1
    ) r_ctr ON true
    WHERE l.org_id = v_tenant.org_id
      AND l.enabled = true
      AND l.listed_on_public_hub = true
      AND l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > v_now)
      AND (l.max_uses IS NULL OR l.uses_count < l.max_uses)
      AND tpl.status = 'active'
      AND tpl.inspect_status = 'passed'
      AND tpl.page_count IS NOT NULL
      AND (
        pg_catalog.jsonb_array_length(COALESCE(tpl.merge_variables_json, '[]'::jsonb)) = 0
        OR (
          tpl.source_docx_file_id IS NOT NULL
          AND tpl.source_docx_storage_key IS NOT NULL
          AND tpl.source_docx_generation IS NOT NULL
          AND tpl.source_docx_sha256 IS NOT NULL
        )
      )
      AND (
        SELECT pg_catalog.count(*)::integer
        FROM ludy_sign.template_document td
        WHERE td.org_id = tpl.org_id
          AND td.template_id = tpl.id
      ) <= 1
      AND (
        roles_shape.fixed_count = 0
        OR (
          tpl.routing_mode = 'sequential'
          AND roles_shape.unfixed_order < roles_shape.fixed_order
          AND r_ctr.role_id IS NOT NULL
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.tenant_member m
            JOIN ludy_kernel.user_account u
              ON u.id = m.user_id
             AND u.disabled_at IS NULL
            WHERE m.org_id = l.org_id
              AND m.user_id = r_ctr.fixed_user_id
              AND m.role IN ('owner', 'admin', 'member')
          )
          AND (
            r_ctr.signer_role = 'approver'
            OR EXISTS (
              SELECT 1
              FROM ludy_sign.template_field f_csig
              WHERE f_csig.org_id = l.org_id
                AND f_csig.template_id = tpl.id
                AND f_csig.template_role_id = r_ctr.role_id
                AND f_csig.field_type IN ('signature', 'stamp')
            )
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.template_field f_oob
        WHERE f_oob.org_id = l.org_id
          AND f_oob.template_id = tpl.id
          AND f_oob.template_role_id IN (r_ext.role_id, r_ctr.role_id)
          AND f_oob.page_number > tpl.page_count
      )
      AND (
        r_ext.signer_role = 'approver'
        OR EXISTS (
          SELECT 1
          FROM ludy_sign.template_field f_sig
          WHERE f_sig.org_id = l.org_id
            AND f_sig.template_id = tpl.id
            AND f_sig.template_role_id = r_ext.role_id
            AND f_sig.field_type IN ('signature', 'stamp')
        )
      )
    ORDER BY tpl.title ASC, tpl.id ASC
    LIMIT 100
  ) q;

  IF pg_catalog.jsonb_array_length(v_items) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tenant.org_id,
    'orgSlug', v_tenant.slug,
    'orgName', v_tenant.name,
    'items', v_items
  );
END $$;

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
       pg_catalog.jsonb_array_length(COALESCE(v_row.merge_variables_json, '[]'::jsonb)) > 0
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

  -- Pre-OTP oracle protection: withhold mergeVariables, countersignerRoleLabel, sharedSummary, and field counts.
  IF v_effective_otp AND v_verified_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'directLinkId', v_row.direct_link_id,
      'templateId', v_row.template_id,
      'state', 'otp_required',
      'orgName', v_row.org_name,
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

  -- Never expose countersigner PII (name, email, fixed_user_id) on public intake endpoints.
  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'directLinkId', v_row.direct_link_id,
    'templateId', v_row.template_id,
    'state', 'ready',
    'orgName', v_row.org_name,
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
    'hasCountersigner', (v_fixed_count = 1),
    'countersignerRoleLabel', CASE WHEN v_fixed_count = 1 THEN v_counter_role_label ELSE NULL END,
    'sharedSummary', CASE
      WHEN v_row.share_summary_with_signers AND v_row.shared_summary_json IS NOT NULL THEN v_row.shared_summary_json
      ELSE NULL
    END
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_pdf_source(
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
  v_ext_role_otp boolean := false;
  v_fixed_member_ok boolean := false;
  v_effective_otp boolean := false;
  v_otp_verified boolean := false;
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
    tpl.routing_mode,
    tpl.status AS template_status,
    tpl.inspect_status,
    tpl.page_count,
    tpl.source_storage_key,
    tpl.source_generation,
    tpl.source_sha256,
    tpl.merge_variables_json,
    tpl.source_docx_file_id,
    tpl.source_docx_storage_key,
    tpl.source_docx_generation,
    tpl.source_docx_sha256,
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
     OR (pg_catalog.jsonb_array_length(COALESCE(v_row.merge_variables_json, '[]'::jsonb)) > 0
         AND (
           v_row.source_docx_file_id IS NULL
           OR v_row.source_docx_storage_key IS NULL
           OR v_row.source_docx_generation IS NULL
           OR v_row.source_docx_sha256 IS NULL
         )) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL),
    COALESCE(pg_catalog.bool_or(r.fixed_user_id IS NULL AND r.require_email_otp), false)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order, v_ext_role_otp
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
    SELECT EXISTS (
      SELECT 1
      FROM ludy_sign.template_role r2
      JOIN ludy_kernel.tenant_member m
        ON m.org_id = r2.org_id
       AND m.user_id = r2.fixed_user_id
      JOIN ludy_kernel.user_account u
        ON u.id = r2.fixed_user_id
       AND u.disabled_at IS NULL
      WHERE r2.org_id = v_row.org_id
        AND r2.template_id = v_row.template_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    IF NOT v_fixed_member_ok THEN
      RETURN NULL;
    END IF;
  END IF;

  v_effective_otp := COALESCE(v_row.link_require_otp, false) OR COALESCE(v_ext_role_otp, false);

  IF v_effective_otp THEN
    IF p_claim_sha256 IS NOT NULL AND p_claim_sha256 ~ '^[0-9a-f]{64}$' THEN
      SELECT EXISTS (
        SELECT 1
        FROM ludy_sign.signing_otp o
        WHERE o.org_id = v_row.org_id
          AND o.direct_link_id = v_row.direct_link_id
          AND o.claim_sha256 = p_claim_sha256
          AND o.verified_at IS NOT NULL
          AND o.invalidated_at IS NULL
          AND o.claim_used_at IS NULL
          AND o.expires_at > v_now
      )
      INTO v_otp_verified;
    END IF;

    IF NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'orgId', v_row.org_id,
        'otpRequired', true
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'otpRequired', false,
    'templateId', v_row.template_id,
    'storageKey', v_row.source_storage_key,
    'generation', v_row.source_generation,
    'sha256', v_row.source_sha256
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_request_otp(
  p_token_sha256 text,
  p_email text,
  p_message_id_domain text DEFAULT 'crove.invalid'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_exp timestamptz := v_now + interval '10 minutes';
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
  v_ext_role_otp boolean := false;
  v_fixed_member_ok boolean := false;
  v_effective_otp boolean := false;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_to_hash text;
  v_suppressed boolean := false;
  v_recent_email integer := 0;
  v_recent_link integer := 0;
  v_final_exp timestamptz;
  v_otp_id uuid;
  v_domain text := CASE WHEN p_message_id_domain IS NOT NULL AND pg_catalog.btrim(p_message_id_domain) ~ '^[A-Za-z0-9.-]{1,120}$'
    THEN pg_catalog.lower(pg_catalog.btrim(p_message_id_domain)) ELSE 'crove.invalid' END;
  v_org_name text;
  v_doc_title text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.id AS direct_link_id, l.org_id, l.template_id
  INTO v_lookup
  FROM ludy_sign.template_direct_link l
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_lookup.org_id) THEN
    RETURN NULL;
  END IF;

  SELECT
    tpl.id, tpl.title, tpl.routing_mode, tpl.status, tpl.inspect_status, tpl.page_count,
    tpl.merge_variables_json, tpl.source_docx_file_id,
    tpl.source_docx_storage_key, tpl.source_docx_generation, tpl.source_docx_sha256
  INTO v_tpl
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_lookup.org_id
    AND tpl.id = v_lookup.template_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.*
  INTO v_link
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_lookup.org_id
    AND l.id = v_lookup.direct_link_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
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
     OR (pg_catalog.jsonb_array_length(COALESCE(v_tpl.merge_variables_json, '[]'::jsonb)) > 0
         AND (
           v_tpl.source_docx_file_id IS NULL
           OR v_tpl.source_docx_storage_key IS NULL
           OR v_tpl.source_docx_generation IS NULL
           OR v_tpl.source_docx_sha256 IS NULL
         )) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL),
    COALESCE(pg_catalog.bool_or(r.fixed_user_id IS NULL AND r.require_email_otp), false)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order, v_ext_role_otp
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RETURN NULL;
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_tpl.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RETURN NULL;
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
      WHERE r2.org_id = v_lookup.org_id
        AND r2.template_id = v_lookup.template_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    IF NOT v_fixed_member_ok THEN
      RETURN NULL;
    END IF;
  END IF;

  v_effective_otp := COALESCE(v_link.require_email_otp, false) OR COALESCE(v_ext_role_otp, false);
  IF NOT v_effective_otp THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_NOT_REQUIRED',
      'httpStatus', 409,
      'message', 'Email OTP verification is not required for this direct link'
    );
  END IF;

  IF NOT ludy_sign.is_single_mail_address(v_email) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid email address'
    );
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_to_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid email address'
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_lookup.org_id
      AND ms.to_hash = v_to_hash
      AND ms.scope = 'all'
      AND ms.lifted_at IS NULL
  )
  INTO v_suppressed;

  SELECT
    pg_catalog.count(*) FILTER (WHERE pg_catalog.lower(o.email) = v_email)::integer,
    pg_catalog.count(*)::integer
  INTO v_recent_email, v_recent_link
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.direct_link_id = v_link.id
    AND o.created_at > v_now - interval '1 hour';

  IF v_recent_email >= 3 OR v_recent_link >= 30 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_RATE_LIMITED',
      'httpStatus', 429,
      'message', 'Too many OTP requests; wait before trying again'
    );
  END IF;

  PERFORM 1
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.direct_link_id = v_link.id
    AND pg_catalog.lower(o.email) = v_email
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_lookup.org_id
    AND o.direct_link_id = v_link.id
    AND pg_catalog.lower(o.email) = v_email
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  v_final_exp := CASE WHEN v_link.expires_at IS NOT NULL THEN LEAST(v_link.expires_at, v_exp) ELSE v_exp END;

  INSERT INTO ludy_sign.signing_otp (
    org_id, signer_id, signing_token_id, direct_link_id, email, otp_sha256,
    expires_at, attempts, invalidated_at, created_at
  )
  VALUES (
    v_lookup.org_id, NULL, NULL, v_link.id, v_email, NULL,
    v_final_exp, 0, CASE WHEN v_suppressed THEN v_now ELSE NULL END, v_now
  )
  RETURNING id INTO v_otp_id;

  IF NOT v_suppressed THEN
    v_org_name := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tenant.name, '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
    v_doc_title := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tpl.title, '[[:cntrl:]]+', ' ', 'g')), 300), ''), 'Tai lieu');

    INSERT INTO ludy_kernel.mail_message (
      org_id, stream, source, source_id, template_key, to_address, to_hash,
      subject, payload, message_id_header, status, created_by
    )
    VALUES (
      v_lookup.org_id,
      'transactional',
      'sign.direct.request_otp',
      v_otp_id,
      'sign.direct_otp',
      v_email,
      v_to_hash,
      pg_catalog.left('Ma xac thuc ky tai lieu: ' || v_doc_title, 300),
      pg_catalog.jsonb_build_object(
        'lang', 'vi',
        'orgName', v_org_name,
        'directLinkId', v_link.id::text,
        'otpId', v_otp_id::text,
        'docTitle', v_doc_title,
        'expiresAt', pg_catalog.to_char(v_final_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ),
      '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
      'queued',
      NULL
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'otpId', v_otp_id,
    'sent', true,
    'expiresInMinutes', 10,
    'maskedEmail', ludy_sign.mask_email(v_email)
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_verify_otp(
  p_token_sha256 text,
  p_email text,
  p_code text,
  p_claim_sha256 text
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
  v_ext_role_otp boolean := false;
  v_fixed_member_ok boolean := false;
  v_effective_otp boolean := false;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_otp record;
  v_cand_hash text;
  v_next integer;
  v_locked boolean;
  v_claim_exp timestamptz := v_now + interval '15 minutes';
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.id AS direct_link_id, l.org_id, l.template_id
  INTO v_lookup
  FROM ludy_sign.template_direct_link l
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_ctx_org IS NOT NULL AND (ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'system' OR v_ctx_org IS DISTINCT FROM v_lookup.org_id) THEN
    RETURN NULL;
  END IF;

  SELECT
    tpl.id, tpl.routing_mode, tpl.status, tpl.inspect_status, tpl.page_count,
    tpl.merge_variables_json, tpl.source_docx_file_id,
    tpl.source_docx_storage_key, tpl.source_docx_generation, tpl.source_docx_sha256
  INTO v_tpl
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_lookup.org_id
    AND tpl.id = v_lookup.template_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT l.*
  INTO v_link
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_lookup.org_id
    AND l.id = v_lookup.direct_link_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.template_document td
  WHERE td.org_id = v_lookup.org_id
    AND td.template_id = v_lookup.template_id;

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
     OR (pg_catalog.jsonb_array_length(COALESCE(v_tpl.merge_variables_json, '[]'::jsonb)) > 0
         AND (
           v_tpl.source_docx_file_id IS NULL
           OR v_tpl.source_docx_storage_key IS NULL
           OR v_tpl.source_docx_generation IS NULL
           OR v_tpl.source_docx_sha256 IS NULL
         )) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE r.fixed_user_id IS NOT NULL)::integer,
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NULL),
    pg_catalog.min(r.routing_order) FILTER (WHERE r.fixed_user_id IS NOT NULL),
    COALESCE(pg_catalog.bool_or(r.fixed_user_id IS NULL AND r.require_email_otp), false)
  INTO v_unfixed_count, v_fixed_count, v_unfixed_order, v_fixed_order, v_ext_role_otp
  FROM ludy_sign.template_role r
  WHERE r.org_id = v_lookup.org_id
    AND r.template_id = v_lookup.template_id
    AND r.signer_role <> 'cc';

  IF v_unfixed_count <> 1 OR v_fixed_count > 1 THEN
    RETURN NULL;
  END IF;

  IF v_fixed_count = 1 THEN
    IF v_tpl.routing_mode <> 'sequential' OR v_unfixed_order >= v_fixed_order THEN
      RETURN NULL;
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
      WHERE r2.org_id = v_lookup.org_id
        AND r2.template_id = v_lookup.template_id
        AND r2.signer_role IN ('signer', 'approver')
        AND r2.fixed_user_id IS NOT NULL
        AND m.role IN ('owner', 'admin', 'member')
    )
    INTO v_fixed_member_ok;
    IF NOT v_fixed_member_ok THEN
      RETURN NULL;
    END IF;
  END IF;

  IF NOT ludy_sign.is_single_mail_address(v_email) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'validation_error', 'message', 'Invalid email address');
  END IF;

  IF p_code IS NULL OR p_code !~ '^\d{6}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'validation_error', 'message', 'OTP code must be 6 digits');
  END IF;

  IF p_claim_sha256 IS NULL OR p_claim_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'validation_error', 'message', 'Invalid OTP session claim');
  END IF;

  v_effective_otp := COALESCE(v_link.require_email_otp, false) OR COALESCE(v_ext_role_otp, false);
  IF NOT v_effective_otp THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_NOT_REQUIRED',
      'httpStatus', 409,
      'message', 'Email OTP verification is not required for this direct link'
    );
  END IF;

  SELECT o.id, o.otp_sha256, o.expires_at, o.attempts, o.invalidated_at
  INTO v_otp
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.direct_link_id = v_link.id
    AND pg_catalog.lower(o.email) = v_email
    AND o.verified_at IS NULL
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'locked', false, 'attemptsRemaining', 0);
  END IF;

  IF v_otp.invalidated_at IS NOT NULL OR v_otp.attempts >= 5 THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'locked', true, 'attemptsRemaining', 0);
  END IF;

  IF v_otp.expires_at <= v_now THEN
    UPDATE ludy_sign.signing_otp
    SET invalidated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_otp.id;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'locked', false, 'attemptsRemaining', 0, 'expired', true);
  END IF;

  IF v_otp.otp_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'ok', false,
      'locked', false,
      'attemptsRemaining', GREATEST(0, 5 - v_otp.attempts),
      'notReady', true
    );
  END IF;

  v_cand_hash := pg_catalog.encode(
    pg_catalog.sha256(
      pg_catalog.convert_to('crove:sign:direct-otp:v1:' || v_link.id::text || ':' || v_otp.id::text || ':' || p_code, 'UTF8')
    ),
    'hex'
  );

  IF v_cand_hash = v_otp.otp_sha256 THEN
    IF v_link.expires_at IS NOT NULL THEN
      v_claim_exp := LEAST(v_link.expires_at, v_claim_exp);
    END IF;
    UPDATE ludy_sign.signing_otp
    SET verified_at = v_now,
        claim_sha256 = p_claim_sha256,
        expires_at = GREATEST(expires_at, v_claim_exp)
    WHERE org_id = v_lookup.org_id
      AND id = v_otp.id;

    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'locked', false,
      'attemptsRemaining', GREATEST(0, 5 - v_otp.attempts),
      'verifiedEmail', v_email
    );
  END IF;

  v_next := v_otp.attempts + 1;
  v_locked := v_next >= 5;
  UPDATE ludy_sign.signing_otp
  SET attempts = v_next,
      invalidated_at = CASE WHEN v_locked THEN v_now ELSE NULL END
  WHERE org_id = v_lookup.org_id
    AND id = v_otp.id;

  RETURN pg_catalog.jsonb_build_object(
    'ok', false,
    'locked', v_locked,
    'attemptsRemaining', GREATEST(0, 5 - v_next)
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Public Direct / Hub start with .docx merge + 2-way countersigner
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_direct_start(
  p_token_sha256 text,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_merge_values jsonb,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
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
  -- Verify OTP before template-content checks (merge variables) so unauthenticated callers cannot probe variable names,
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
  ELSIF p_merge_values IS NOT NULL
        AND (pg_catalog.jsonb_typeof(p_merge_values) <> 'object' OR p_merge_values <> '{}'::jsonb) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_MERGE_VARIABLE',
      'httpStatus', 422,
      'message', 'This template does not define Word merge variables'
    );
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
    condition_json, formula_json,
    created_at, updated_at
  )
  SELECT
    v_lookup.org_id, v_env_id, v_env_doc_id, v_signer_id, f.field_key, f.field_type, f.page_number,
    f.x_norm, f.y_norm, f.w_norm, f.h_norm, f.label, f.required, false, f.font_size_pt, f.options_json,
    f.condition_json, f.formula_json,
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
      condition_json, formula_json,
      created_at, updated_at
    )
    SELECT
      v_lookup.org_id, v_env_id, v_env_doc_id, v_counter_signer_id, f.field_key, f.field_type, f.page_number,
      f.x_norm, f.y_norm, f.w_norm, f.h_norm, f.label, f.required, false, f.font_size_pt, f.options_json,
      f.condition_json, f.formula_json,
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

-- Keep 7-arg public_direct_start overload with explicit org_app_on check and delegation.
CREATE OR REPLACE FUNCTION ludy_sign.public_direct_start(
  p_token_sha256 text,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_lookup record;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT l.org_id
  INTO v_lookup
  FROM ludy_sign.template_direct_link l
  WHERE l.token_sha256 = p_token_sha256;

  IF NOT FOUND OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  RETURN ludy_sign.public_direct_start(
    p_token_sha256,
    p_name,
    p_email,
    p_claim_sha256,
    p_signing_token_sha256,
    NULL::jsonb,
    p_ip_hash,
    p_user_agent
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_hub_start(
  p_org_slug text,
  p_template_id uuid,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_merge_values jsonb,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_tenant record;
  v_token_sha256 text;
BEGIN
  IF p_template_id IS NULL OR v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT t.org_id, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  PERFORM 1
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_tenant.org_id
    AND tpl.id = p_template_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT l.token_sha256
  INTO v_token_sha256
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_tenant.org_id
    AND l.template_id = p_template_id
    AND l.enabled = true
    AND l.listed_on_public_hub = true
    AND l.revoked_at IS NULL
  FOR UPDATE;

  IF NOT FOUND OR v_token_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  RETURN ludy_sign.public_direct_start(
    v_token_sha256,
    p_name,
    p_email,
    p_claim_sha256,
    p_signing_token_sha256,
    p_merge_values,
    p_ip_hash,
    p_user_agent
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_hub_start(
  p_org_slug text,
  p_template_id uuid,
  p_name text,
  p_email text,
  p_claim_sha256 text,
  p_signing_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_tenant record;
  v_token_sha256 text;
BEGIN
  IF p_template_id IS NULL OR v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT t.org_id, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  PERFORM 1
  FROM ludy_sign.template tpl
  WHERE tpl.org_id = v_tenant.org_id
    AND tpl.id = p_template_id
  FOR SHARE;
  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT l.token_sha256
  INTO v_token_sha256
  FROM ludy_sign.template_direct_link l
  WHERE l.org_id = v_tenant.org_id
    AND l.template_id = p_template_id
    AND l.enabled = true
    AND l.listed_on_public_hub = true
    AND l.revoked_at IS NULL
  FOR UPDATE;

  IF NOT FOUND OR v_token_sha256 IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  RETURN ludy_sign.public_direct_start(
    v_token_sha256,
    p_name,
    p_email,
    p_claim_sha256,
    p_signing_token_sha256,
    NULL::jsonb,
    p_ip_hash,
    p_user_agent
  );
END $$;

-- ---------------------------------------------------------------------------
-- 6. Ceremony readiness handshake & inspect_status = 'passed' submission gate
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_token_resolve(
  p_token_sha256 text,
  p_allow_used boolean DEFAULT false
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_otp_verified_at timestamptz;
  v_is_preparing boolean := false;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.id AS token_id,
    tok.org_id,
    tok.envelope_id,
    tok.signer_id,
    tok.expires_at AS token_expires_at,
    tok.used_at AS token_used_at,
    tok.revoked_at AS token_revoked_at,
    tok.in_person_host_user_id,
    e.title,
    e.message,
    e.status AS envelope_status,
    e.inspect_status,
    e.direct_link_id,
    e.routing_mode,
    e.allow_delegation,
    e.source_sha256,
    e.page_count,
    e.page_dimensions_json,
    e.expires_at AS envelope_expires_at,
    s.routing_order,
    s.signer_role,
    s.role_label,
    s.name AS signer_name,
    s.email AS signer_email,
    s.user_id AS signer_user_id,
    s.require_email_otp,
    s.status AS signer_status,
    s.delegation_count,
    s.delegated_from_name,
    t.name AS org_name,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id
   AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id
   AND s.id = tok.signer_id
   AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.token_revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.signer_role = 'cc'
     OR (
       v_row.signer_user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_row.org_id
           AND m.user_id = v_row.signer_user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_is_preparing := (
    v_row.direct_link_id IS NOT NULL
    AND v_row.envelope_status = 'draft'
    AND v_row.inspect_status IN ('pending', 'failed')
    AND v_row.signer_status = 'waiting'
    AND v_row.signer_user_id IS NULL
    AND v_row.token_used_at IS NULL
    AND v_row.in_person_host_user_id IS NULL
    AND (v_row.envelope_expires_at IS NULL OR v_row.envelope_expires_at > v_now)
  );

  IF NOT v_is_preparing THEN
    IF v_row.signer_status IN ('waiting', 'voided', 'expired') THEN
      RETURN NULL;
    END IF;

    IF NOT COALESCE(p_allow_used, false) THEN
      IF v_row.token_used_at IS NOT NULL
         OR v_row.signer_status NOT IN ('pending', 'viewed')
         OR v_row.envelope_status NOT IN ('sent', 'in_progress')
         OR (v_row.envelope_expires_at IS NOT NULL AND v_row.envelope_expires_at <= v_now) THEN
        RETURN NULL;
      END IF;
    ELSE
      IF v_row.signer_status NOT IN ('pending', 'viewed', 'signed', 'declined')
         OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed', 'declined') THEN
        RETURN NULL;
      END IF;
      IF v_row.token_used_at IS NULL
         AND v_row.signer_status IN ('pending', 'viewed')
         AND v_row.envelope_expires_at IS NOT NULL
         AND v_row.envelope_expires_at <= v_now THEN
        RETURN NULL;
      END IF;
    END IF;
  END IF;

  v_otp_verified_at := ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id);

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'orgName', v_row.org_name,
    'tokenId', v_row.token_id,
    'envelopeId', v_row.envelope_id,
    'signerId', v_row.signer_id,
    'tokenUsed', v_row.token_used_at IS NOT NULL OR v_row.signer_status IN ('signed', 'declined'),
    'tokenExpiresAt', v_row.token_expires_at,
    'inPerson', v_row.in_person_host_user_id IS NOT NULL,
    'envelopeStatus', v_row.envelope_status,
    'inspectStatus', v_row.inspect_status,
    'directLinkId', v_row.direct_link_id,
    'signerStatus', v_row.signer_status,
    'signerRole', v_row.signer_role,
    'routingMode', v_row.routing_mode,
    'routingOrder', v_row.routing_order,
    'requireEmailOtp', v_row.require_email_otp,
    'otpVerifiedAt', v_otp_verified_at,
    'allowDelegation', (v_row.allow_delegation AND v_row.in_person_host_user_id IS NULL AND v_row.signer_user_id IS NULL AND v_row.signer_role IN ('signer', 'approver') AND v_row.delegation_count < 2),
    'delegationCount', v_row.delegation_count,
    'delegatedFromName', v_row.delegated_from_name,
    'title', v_row.title,
    'message', v_row.message,
    'roleLabel', v_row.role_label,
    'signerName', v_row.signer_name,
    'hasEmail', v_row.signer_email IS NOT NULL,
    'pageCount', v_row.page_count,
    'pageDimensions', v_row.page_dimensions_json,
    'sourceSha256', v_row.source_sha256
  );
END $$;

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
  v_signer_identity_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_fields jsonb := '[]'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_deposit jsonb;
  v_dep_values jsonb := '{}'::jsonb;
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

  -- Direct-link .docx merge handshake before document inspection passes.
  IF v_env.direct_link_id IS NOT NULL
     AND v_env.status = 'draft'
     AND v_signer.status = 'waiting'
     AND v_signer.user_id IS NULL
     AND v_tok.used_at IS NULL
     AND NOT v_in_person
     AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now) THEN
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
    IF v_deposit IS NULL THEN
      RETURN NULL;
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
    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'deposit', v_deposit
    );
  END IF;

  IF v_tok.used_at IS NOT NULL
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR v_env.inspect_status IS DISTINCT FROM 'passed'
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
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
        'options', f.options_json,
        'condition', f.condition_json,
        'formula', f.formula_json,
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
    'commentsEnabled', v_comments_enabled,
    'comments', v_comments,
    'sharedSummary', CASE
      WHEN v_env.share_summary_with_signers AND v_env.shared_summary_json IS NOT NULL THEN v_env.shared_summary_json
      ELSE NULL
    END
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_pdf_source(
  p_token_sha256 text,
  p_document_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_doc record;
  v_otp_verified boolean := false;
  v_storage_key text;
  v_generation text;
  v_sha256 text;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.id AS token_id,
    tok.org_id,
    tok.envelope_id,
    tok.signer_id,
    tok.expires_at AS token_expires_at,
    tok.used_at AS token_used_at,
    tok.revoked_at AS token_revoked_at,
    tok.in_person_host_user_id,
    e.status AS envelope_status,
    e.inspect_status,
    e.direct_link_id,
    e.expires_at AS envelope_expires_at,
    e.source_storage_key,
    e.source_generation,
    e.source_sha256,
    s.signer_role,
    s.status AS signer_status,
    s.user_id AS signer_user_id,
    s.require_email_otp,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id
   AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id
   AND s.id = tok.signer_id
   AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.token_revoked_at IS NOT NULL
     OR v_row.token_used_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.signer_role = 'cc'
     OR (
       v_row.signer_user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_row.org_id
           AND m.user_id = v_row.signer_user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NOT NULL;
  IF v_row.direct_link_id IS NOT NULL
     AND v_row.envelope_status = 'draft'
     AND v_row.signer_status = 'waiting'
     AND v_row.signer_user_id IS NULL
     AND v_row.in_person_host_user_id IS NULL
     AND (v_row.envelope_expires_at IS NULL OR v_row.envelope_expires_at > v_now) THEN
    IF v_row.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object('orgId', v_row.org_id, 'otpRequired', true);
    END IF;
    IF v_row.inspect_status = 'pending' THEN
      RETURN pg_catalog.jsonb_build_object('orgId', v_row.org_id, 'otpRequired', false, 'preparing', true);
    END IF;
    IF v_row.inspect_status = 'failed' THEN
      RETURN pg_catalog.jsonb_build_object('orgId', v_row.org_id, 'otpRequired', false, 'prepareFailed', true);
    END IF;
  END IF;

  IF v_row.signer_status NOT IN ('pending', 'viewed')
     OR v_row.envelope_status NOT IN ('sent', 'in_progress')
     OR v_row.inspect_status IS DISTINCT FROM 'passed'
     OR (v_row.envelope_expires_at IS NOT NULL AND v_row.envelope_expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_row.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'otpRequired', true
    );
  END IF;

  IF p_document_id IS NOT NULL THEN
    SELECT d.id, d.storage_key, d.generation, d.source_sha256
    INTO v_doc
    FROM ludy_sign.envelope_document d
    WHERE d.org_id = v_row.org_id
      AND d.envelope_id = v_row.envelope_id
      AND d.id = p_document_id;

    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    v_storage_key := v_doc.storage_key;
    v_generation := v_doc.generation;
    v_sha256 := v_doc.source_sha256;
  ELSE
    SELECT d.id, d.storage_key, d.generation, d.source_sha256
    INTO v_doc
    FROM ludy_sign.envelope_document d
    WHERE d.org_id = v_row.org_id
      AND d.envelope_id = v_row.envelope_id
    ORDER BY d.doc_index ASC, d.id ASC
    LIMIT 1;

    IF FOUND THEN
      v_storage_key := v_doc.storage_key;
      v_generation := v_doc.generation;
      v_sha256 := v_doc.source_sha256;
    ELSE
      v_storage_key := v_row.source_storage_key;
      v_generation := v_row.source_generation;
      v_sha256 := v_row.source_sha256;
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'otpRequired', false,
    'envelopeId', v_row.envelope_id,
    'signerId', v_row.signer_id,
    'documentId', v_doc.id,
    'storageKey', v_storage_key,
    'generation', v_generation,
    'sha256', v_sha256
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_pdf_source(p_token_sha256 text) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_lookup record;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.org_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign') THEN
    RETURN NULL;
  END IF;

  RETURN ludy_sign.public_pdf_source(p_token_sha256, NULL::uuid);
END $$;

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

  SELECT s.id, s.signer_role, s.status, s.user_id, s.require_email_otp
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
          'condition', f.condition_json,
          'formula', f.formula_json,
          'hasAttachment', (f.attachment_file_id IS NOT NULL)
        )
        ORDER BY COALESCE(d.doc_index, 1) ASC, f.id ASC
      ),
      '[]'::jsonb
    ),
    COALESCE(pg_catalog.bool_or(f.condition_json IS NOT NULL OR f.field_type = 'formula'), false),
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
        AND f.field_type IN ('number', 'formula')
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
  v_deposit_row record;
  v_has_formula_deposit boolean := false;
  v_target_field record;
  v_target_json jsonb;
  v_target_hash text;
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
      AND (f.condition_json IS NOT NULL OR f.field_type = 'formula')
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
        'message', 'Server logic evaluation payload is required for conditional or formula fields'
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
      AND f.field_type IN ('number', 'formula')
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
      SELECT f.value_text, f.filled_at
      INTO v_target_field
      FROM ludy_sign.field f
      WHERE f.org_id = v_lookup.org_id
        AND f.envelope_id = v_env.id
        AND f.field_key = v_deposit_row.formula_field_key
        AND f.field_type IN ('number', 'formula')
      LIMIT 1;

      IF FOUND
         AND v_target_field.filled_at IS NOT NULL
         AND v_target_field.value_text IS NOT NULL
         AND pg_catalog.length(v_target_field.value_text) <= 64
         AND v_target_field.value_text ~ '^-?[0-9]+(\.[0-9]+)?$' THEN
        v_resolved_amount := pg_catalog.round(
          (v_target_field.value_text::numeric * v_deposit_row.deposit_percent::numeric) / 100.0,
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
-- 7. ludy_sign.correct_signer_recipient: block altering fixed internal countersigners
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.correct_signer_recipient(
  p_envelope_id uuid,
  p_signer_id uuid,
  p_name text,
  p_email text,
  p_phone text,
  p_delivery_mode text,
  p_require_email_otp boolean,
  p_now timestamptz DEFAULT pg_catalog.now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_agent uuid := ludy_kernel.ctx_agent_id();
  v_now timestamptz := COALESCE(p_now, pg_catalog.now());
  v_role text;
  v_env record;
  v_signer record;
  v_name text := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_name, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, ''))), '');
  v_phone text := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_phone, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_delivery_mode text := pg_catalog.btrim(COALESCE(p_delivery_mode, ''));
  v_require_otp boolean := false;
  v_next_status text;
  v_next_version integer;
  v_revoked_tokens integer := 0;
  v_invalidated_otps integer := 0;
  v_to_hash text;
  v_suppressed boolean := false;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR v_agent IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org
    AND m.user_id = v_user;

  IF v_role IS NULL OR v_role NOT IN ('owner', 'admin', 'member') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_envelope_id IS NULL OR p_signer_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found', 'target', 'envelope');
  END IF;

  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = p_envelope_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found', 'target', 'envelope');
  END IF;

  IF v_env.source_kind = 'hr_contract'
     AND v_role NOT IN ('owner', 'admin')
     AND v_env.created_by IS DISTINCT FROM v_user THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found', 'target', 'envelope');
  END IF;

  IF v_env.source_kind = 'meeting_minutes'
     AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
       v_org, v_env.source_id, v_env.created_by, v_env.status, v_env.retained_org_visible, v_env.retained_reader_ids
     ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found', 'target', 'envelope');
  END IF;

  IF v_role NOT IN ('owner', 'admin') AND v_env.created_by IS DISTINCT FROM v_user THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_FORBIDDEN',
      'httpStatus', 403,
      'message', 'Only the envelope creator, owner, or admin can correct a recipient'
    );
  END IF;

  IF v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_ENVELOPE_NOT_ACTIVE',
      'httpStatus', 409,
      'message', 'Recipients can only be corrected while the envelope is sent or in progress'
    );
  END IF;

  IF v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_ENVELOPE_EXPIRED',
      'httpStatus', 409,
      'message', 'Envelope has expired'
    );
  END IF;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org
    AND s.envelope_id = v_env.id
    AND s.id = p_signer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found', 'target', 'signer');
  END IF;

  IF v_signer.user_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_FORBIDDEN',
      'httpStatus', 403,
      'message', 'Assigned internal countersigner recipient details cannot be modified'
    );
  END IF;

  v_require_otp := COALESCE(p_require_email_otp, v_signer.require_email_otp);

  IF v_signer.status NOT IN ('waiting', 'pending', 'viewed') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_SIGNER_ALREADY_COMPLETED',
      'httpStatus', 409,
      'message', 'Cannot correct a recipient who has already signed or declined'
    );
  END IF;

  IF v_name IS NULL OR pg_catalog.length(v_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Recipient name must be between 1 and 200 characters'
    );
  END IF;

  IF v_delivery_mode NOT IN ('link', 'email') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid delivery mode'
    );
  END IF;

  IF v_signer.signer_role = 'cc' AND v_require_otp THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_SIGNER',
      'httpStatus', 422,
      'message', 'CC recipients cannot require email OTP'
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

  IF (v_delivery_mode = 'email' OR v_require_otp) AND v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_EMAIL_REQUIRED',
      'httpStatus', 422,
      'message', 'Email address is required for email delivery or email OTP'
    );
  END IF;

  IF (v_delivery_mode = 'email' OR v_require_otp) AND v_email IS NOT NULL THEN
    v_to_hash := ludy_kernel.mail_address_hash(v_email);
    IF v_to_hash IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_EMAIL_SUPPRESSED',
        'httpStatus', 422,
        'message', 'Recipient email address cannot receive invitations'
      );
    END IF;
    SELECT EXISTS (
      SELECT 1
      FROM ludy_kernel.mail_suppression ms
      WHERE ms.org_id = v_org
        AND ms.to_hash = v_to_hash
        AND ms.scope = 'all'
        AND ms.lifted_at IS NULL
    )
    INTO v_suppressed;
    IF v_suppressed THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_EMAIL_SUPPRESSED',
        'httpStatus', 422,
        'message', 'Recipient email address is suppressed'
      );
    END IF;
  END IF;

  IF v_phone IS NOT NULL AND (pg_catalog.length(v_phone) < 6 OR pg_catalog.length(v_phone) > 32) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Phone number must be between 6 and 32 characters'
    );
  END IF;

  PERFORM 1
  FROM ludy_sign.signing_token t
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL
  ORDER BY t.id
  FOR UPDATE;

  PERFORM 1
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_org
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_sign.signing_token t
  SET revoked_at = v_now,
      revoked_by = v_user
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL;
  GET DIAGNOSTICS v_revoked_tokens = ROW_COUNT;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_org
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL;
  GET DIAGNOSTICS v_invalidated_otps = ROW_COUNT;

  v_next_status := CASE WHEN v_signer.status = 'viewed' THEN 'pending' ELSE v_signer.status END;
  v_next_version := v_env.version + 1;

  PERFORM pg_catalog.set_config('ludy.sign_correct_signer', v_signer.id::text, true);
  PERFORM pg_catalog.set_config('ludy.sign_correct_envelope', v_env.id::text, true);

  UPDATE ludy_sign.signer s
  SET name = v_name,
      email = v_email,
      phone = v_phone,
      delivery_mode = v_delivery_mode,
      require_email_otp = v_require_otp,
      status = v_next_status,
      viewed_at = NULL,
      otp_verified_at = NULL,
      token_last_reminded_at = NULL,
      updated_at = v_now
  WHERE s.org_id = v_org
    AND s.envelope_id = v_env.id
    AND s.id = v_signer.id;

  UPDATE ludy_sign.envelope e
  SET version = v_next_version,
      updated_at = v_now
  WHERE e.org_id = v_org
    AND e.id = v_env.id;

  PERFORM pg_catalog.set_config('ludy.sign_correct_signer', '', true);
  PERFORM pg_catalog.set_config('ludy.sign_correct_envelope', '', true);

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'envelopeId', v_env.id,
    'envelopeTitle', v_env.title,
    'envelopeExpiresAt', CASE WHEN v_env.expires_at IS NOT NULL
      THEN pg_catalog.to_char(v_env.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL END,
    'sourceSha256', v_env.source_sha256,
    'version', v_next_version,
    'signerId', v_signer.id,
    'signerRole', v_signer.signer_role,
    'roleLabel', v_signer.role_label,
    'signerStatus', v_next_status,
    'name', v_name,
    'email', v_email,
    'phone', v_phone,
    'deliveryMode', v_delivery_mode,
    'requireEmailOtp', v_require_otp,
    'previousName', v_signer.name,
    'previousEmail', v_signer.email,
    'previousPhone', v_signer.phone,
    'previousDeliveryMode', v_signer.delivery_mode,
    'previousRequireEmailOtp', v_signer.require_email_otp,
    'revokedTokens', v_revoked_tokens,
    'invalidatedOtps', v_invalidated_otps
  );
END $$;

-- ---------------------------------------------------------------------------
-- 8. ludy_sign.public_delegate: block delegation for fixed internal countersigners
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_delegate(
  p_token_sha256 text,
  p_delegate_name text,
  p_delegate_email text,
  p_reason text DEFAULT NULL,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL,
  p_message_id_domain text DEFAULT 'crove.invalid'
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
  v_delegate_name text := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_delegate_name, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_delegate_email text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_delegate_email, ''))), '');
  v_reason text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_reason, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_domain text := CASE WHEN p_message_id_domain IS NOT NULL AND pg_catalog.btrim(p_message_id_domain) ~ '^[A-Za-z0-9.-]{1,120}$'
    THEN pg_catalog.lower(pg_catalog.btrim(p_message_id_domain)) ELSE 'crove.invalid' END;
  v_to_hash text;
  v_suppressed boolean := false;
  v_sender_email text;
  v_sender_hash text;
  v_sender_suppressed boolean := false;
  v_prev_name text;
  v_prev_email text;
  v_next_count integer;
  v_cleared_attachments integer := 0;
  v_org_name text;
  v_doc_title text;
  v_role_label text;
  v_actor_label text;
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

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp.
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

  PERFORM 1
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.signer_id = v_lookup.signer_id
  ORDER BY tok.id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id;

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
     OR v_signer.status IN ('waiting', 'voided', 'expired')
     OR v_env.status IN ('draft', 'voided', 'expired')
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

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF NOT v_env.allow_delegation OR v_tok.in_person_host_user_id IS NOT NULL OR v_signer.user_id IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DELEGATION_DISABLED',
      'httpStatus', 403,
      'message', 'Signer delegation is disabled for this signer or envelope'
    );
  END IF;

  IF v_signer.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before delegating'
    );
  END IF;

  IF v_signer.delegation_count >= 2 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DELEGATION_LIMIT_REACHED',
      'httpStatus', 409,
      'message', 'Maximum delegation limit (2) reached for this recipient'
    );
  END IF;

  IF v_delegate_name IS NULL OR pg_catalog.length(v_delegate_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Delegate name must be between 1 and 200 characters'
    );
  END IF;

  IF v_delegate_email IS NULL OR NOT ludy_sign.is_single_mail_address(v_delegate_email) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Delegate email must be a valid single mailbox address'
    );
  END IF;

  IF v_signer.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(v_signer.email)) = v_delegate_email THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DELEGATE_SAME_EMAIL',
      'httpStatus', 422,
      'message', 'Delegate email must differ from the current recipient email'
    );
  END IF;

  IF v_reason IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Delegation reason is required'
    );
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_delegate_email);
  IF v_to_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_EMAIL_SUPPRESSED',
      'httpStatus', 422,
      'message', 'Delegate email address cannot receive invitations'
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_lookup.org_id
      AND ms.to_hash = v_to_hash
      AND ms.scope = 'all'
      AND ms.lifted_at IS NULL
  )
  INTO v_suppressed;

  IF v_suppressed THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_EMAIL_SUPPRESSED',
      'httpStatus', 422,
      'message', 'Delegate email address is suppressed'
    );
  END IF;

  PERFORM 1
  FROM ludy_sign.field f
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id
  ORDER BY f.id
  FOR UPDATE;

  PERFORM 1
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  -- Re-sample wall-clock timestamp immediately before consuming token (#4278).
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

  UPDATE ludy_sign.signing_token
  SET revoked_at = v_now
  WHERE org_id = v_lookup.org_id
    AND signer_id = v_signer.id
    AND id <> v_tok.id
    AND used_at IS NULL
    AND revoked_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL;

  UPDATE ludy_sign.field
  SET attachment_file_id = NULL,
      attachment_filename = NULL,
      attachment_content_type = NULL,
      attachment_size_bytes = NULL,
      attachment_sha256 = NULL,
      filled_at = NULL,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND envelope_id = v_env.id
    AND signer_id = v_signer.id
    AND field_type = 'attachment'
    AND (
      attachment_file_id IS NOT NULL
      OR attachment_filename IS NOT NULL
      OR attachment_content_type IS NOT NULL
      OR attachment_size_bytes IS NOT NULL
      OR attachment_sha256 IS NOT NULL
      OR filled_at IS NOT NULL
    );
  GET DIAGNOSTICS v_cleared_attachments = ROW_COUNT;

  v_prev_name := v_signer.name;
  v_prev_email := v_signer.email;
  v_next_count := v_signer.delegation_count + 1;
  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);

  UPDATE ludy_sign.signer
  SET name = v_delegate_name,
      email = v_delegate_email,
      delivery_mode = 'email',
      status = 'pending',
      viewed_at = NULL,
      otp_verified_at = NULL,
      token_last_reminded_at = NULL,
      delegated_from_name = v_prev_name,
      delegated_from_email = v_prev_email,
      delegation_reason = v_reason,
      delegation_count = v_next_count,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_signer.id;

  UPDATE ludy_sign.envelope
  SET version = v_env.version + 1,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_env.id;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_prev_email, v_prev_name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'signer_delegated',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'routingOrder', v_signer.routing_order,
      'fromName', v_prev_name,
      'fromMaskedEmail', ludy_sign.mask_email(v_prev_email),
      'delegateName', v_delegate_name,
      'delegateMaskedEmail', ludy_sign.mask_email(v_delegate_email),
      'delegationCount', v_next_count,
      'reasonProvided', true,
      'clearedAttachments', v_cleared_attachments
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  v_org_name := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tenant.name, '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
  v_doc_title := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_env.title, '[[:cntrl:]]+', ' ', 'g')), 300), ''), 'Tai lieu');
  v_role_label := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_signer.role_label, '[[:cntrl:]]+', ' ', 'g')), 120), ''), CASE WHEN v_signer.signer_role = 'approver' THEN 'Nguoi duyet' ELSE 'Nguoi ky' END);

  INSERT INTO ludy_kernel.mail_message (
    org_id, stream, source, source_id, template_key, to_address, to_hash,
    subject, payload, message_id_header, status, created_by
  )
  VALUES (
    v_lookup.org_id,
    'transactional',
    'sign.public.delegate',
    v_signer.id,
    'sign.invite',
    v_delegate_email,
    v_to_hash,
    pg_catalog.left((CASE WHEN v_signer.signer_role = 'approver' THEN 'Moi duyet: ' ELSE 'Moi ky: ' END) || v_doc_title, 300),
    pg_catalog.jsonb_build_object(
      'lang', 'vi',
      'orgName', v_org_name,
      'envelopeId', v_env.id::text,
      'signerId', v_signer.id::text,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'docTitle', v_doc_title,
      'roleLabel', v_role_label,
      'expiresAt', CASE WHEN v_env.expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_env.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END
    ),
    '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
    'queued',
    NULL
  );

  SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(u.email)), '')
  INTO v_sender_email
  FROM ludy_kernel.user_account u
  WHERE u.id = v_env.created_by;

  IF v_sender_email IS NOT NULL AND ludy_sign.is_single_mail_address(v_sender_email) THEN
    v_sender_hash := ludy_kernel.mail_address_hash(v_sender_email);
    IF v_sender_hash IS NOT NULL THEN
      SELECT EXISTS (
        SELECT 1
        FROM ludy_kernel.mail_suppression ms
        WHERE ms.org_id = v_lookup.org_id
          AND ms.to_hash = v_sender_hash
          AND ms.scope = 'all'
          AND ms.lifted_at IS NULL
      )
      INTO v_sender_suppressed;

      INSERT INTO ludy_kernel.mail_message (
        org_id, stream, source, source_id, template_key, to_address, to_hash,
        subject, payload, message_id_header, status, created_by
      )
      VALUES (
        v_lookup.org_id,
        'transactional',
        'sign.public.delegate',
        v_env.id,
        'sign.delegated',
        v_sender_email,
        v_sender_hash,
        pg_catalog.left('Uy quyen ky: ' || v_doc_title, 300),
        pg_catalog.jsonb_build_object(
          'lang', 'vi',
          'orgName', v_org_name,
          'envelopeId', v_env.id::text,
          'signerId', v_signer.id::text,
          'docTitle', v_doc_title,
          'roleLabel', v_role_label,
          'delegationCount', v_next_count
        ),
        '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
        CASE WHEN v_sender_suppressed THEN 'suppressed' ELSE 'queued' END,
        NULL
      );
    END IF;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'signerId', v_signer.id,
    'delegateName', v_delegate_name,
    'maskedDelegateEmail', ludy_sign.mask_email(v_delegate_email),
    'delegationCount', v_next_count,
    'delegatedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

-- ---------------------------------------------------------------------------
-- 9. ludy_sign.api_key_create_draft_from_template: enforce fixed_user_id binding
-- ---------------------------------------------------------------------------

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
    org_id, title, subject, message, status, routing_mode, allow_delegation,
    source_kind, source_id, source_file_id, source_storage_key, source_generation, source_sha256,
    inspect_status, inspect_error, page_count, page_dimensions_json, detected_tags_json,
    share_summary_with_signers, shared_summary_json, expires_at, sent_at, version,
    created_by, created_at, updated_at
  )
  VALUES (
    v_ak.org_id, v_title, v_subject, v_message, 'draft', v_tpl.routing_mode,
    COALESCE(p_allow_delegation, v_tpl.allow_delegation),
    'standalone', NULL, v_tpl.source_file_id, v_tpl.source_storage_key, v_tpl.source_generation, v_tpl.source_sha256,
    'passed', NULL, v_tpl.page_count, v_tpl.page_dimensions_json, v_tpl.detected_tags_json,
    (v_tpl.share_summary_with_signers AND v_tpl.shared_summary_json IS NOT NULL),
    CASE WHEN v_tpl.share_summary_with_signers THEN v_tpl.shared_summary_json ELSE NULL END,
    v_env_expires_at, NULL, 1, v_creator, v_now, v_now
  )
  RETURNING id INTO v_env_id;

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
        f.label, f.required, f.font_size_pt, f.options_json, f.condition_json, f.formula_json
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
        font_size_pt, options_json, condition_json, formula_json, value_text,
        created_at, updated_at
      )
      VALUES (
        v_ak.org_id, v_env_id, v_signer_id, v_field.field_key, v_field.field_type, v_field.page_number,
        v_field.x_norm, v_field.y_norm, v_field.w_norm, v_field.h_norm, v_field.label, v_field.required, false,
        v_field.font_size_pt, v_field.options_json, v_field.condition_json, v_field.formula_json, v_default_val,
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
-- 10. template_role_guard & personal_erase_unsealed_signers: erase fixed_user_id on email erasure
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.template_role_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_tpl_id uuid := COALESCE(OLD.template_id, NEW.template_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_tpl_status text;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND v_erase_owner IS NOT NULL
     AND v_cur_role = v_erase_owner
     AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     )
     AND NEW.fixed_user_id IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['fixed_user_id', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['fixed_user_id', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  SELECT t.status INTO v_tpl_status FROM ludy_sign.template t WHERE t.org_id = v_org AND t.id = v_tpl_id FOR SHARE;
  IF v_tpl_status IS NULL OR v_tpl_status NOT IN ('draft', 'active') THEN
    RAISE EXCEPTION 'SIGN_TEMPLATE_ARCHIVED' USING ERRCODE = '42501', DETAIL = 'template roles can only be modified while template is draft or active';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.org_id, NEW.id, NEW.template_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.template_id, OLD.created_at) THEN
      RAISE EXCEPTION 'SIGN_TEMPLATE_ROLE_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.personal_erase_unsealed_signers(
  p_kind text,
  p_value text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_email text;
  v_erase_email_hash text;
  v_digits text;
  v_local_phone text;
  v_intl_phone text;
  v_env_ids uuid[];
  v_signer_ids uuid[];
  v_preserve_signer_ids uuid[];
  v_delete_signer_ids uuid[];
  v_delegator_only_ids uuid[];
  v_target_comment_ids uuid[];
  v_touched_env_ids uuid[];
  v_pres_env_ids uuid[];
  v_delegator_env_ids uuid[];
  v_comment_env_ids uuid[];
  v_otps integer := 0;
  v_signers integer := 0;
  v_emails integer := 0;
  v_phones integer := 0;
  v_typed integer := 0;
  v_uas integer := 0;
  v_field_sigs integer := 0;
  v_del_names integer := 0;
  v_del_emails integer := 0;
  v_del_reasons integer := 0;
  v_pres_signers integer := 0;
  v_pres_emails integer := 0;
  v_pres_phones integer := 0;
  v_pres_typed integer := 0;
  v_pres_uas integer := 0;
  v_pres_del_names integer := 0;
  v_pres_del_emails integer := 0;
  v_pres_del_reasons integer := 0;
  v_del_only_names integer := 0;
  v_del_only_emails integer := 0;
  v_del_only_reasons integer := 0;
  v_erased_comments integer := 0;
  v_fixed_roles integer := 0;
  v_row_cnt integer := 0;
BEGIN
  IF v_org IS NULL
     OR ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR ludy_kernel.ctx_agent_id() IS NOT NULL
     OR ludy_kernel.ctx_user_id() IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
       WHERE m.org_id = v_org AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
     ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_kind = 'email' THEN
    v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_value, '')));
    IF v_email = '' THEN
      RETURN pg_catalog.jsonb_build_object(
        'signers', 0, 'emails', 0, 'phones', 0,
        'typedSignatures', 0, 'userAgents', 0, 'fieldSignatures', 0, 'otps', 0,
        'delegatedNames', 0, 'delegatedEmails', 0, 'delegationReasons', 0,
        'comments', 0, 'fixedRoles', 0
      );
    END IF;
    v_erase_email_hash := pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(v_org::text || '|' || v_email, 'UTF8')),
      'hex'
    );
  ELSIF p_kind = 'digits' THEN
    v_digits := pg_catalog.regexp_replace(COALESCE(p_value, ''), '[^0-9]', '', 'g');
    IF v_digits !~ '^[0-9]{8,20}$' THEN
      RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
    END IF;
    v_local_phone := CASE WHEN v_digits LIKE '84%' THEN '0' || pg_catalog.substr(v_digits, 3) ELSE v_digits END;
    v_intl_phone := CASE WHEN v_local_phone LIKE '0%' THEN '84' || pg_catalog.substr(v_local_phone, 2) ELSE v_local_phone END;
  ELSE
    RAISE EXCEPTION 'SIGN_INVALID_ERASE_PROBE' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', v_org::text, true);

  IF p_kind = 'email' THEN
    PERFORM 1
    FROM ludy_sign.template_role r
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      )
    ORDER BY r.id
    FOR UPDATE OF r;

    UPDATE ludy_sign.template_role r
    SET fixed_user_id = NULL,
        updated_at = pg_catalog.now()
    WHERE r.org_id = v_org
      AND r.fixed_user_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM ludy_kernel.user_account u
        WHERE u.id = r.fixed_user_id
          AND pg_catalog.lower(pg_catalog.btrim(COALESCE(u.email, ''))) = v_email
      );
    GET DIAGNOSTICS v_fixed_roles = ROW_COUNT;
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> field -> signing_otp -> envelope_comment.
  v_env_ids := ARRAY(
    SELECT e.id
    FROM ludy_sign.envelope e
    WHERE e.org_id = v_org
      AND e.status IN ('draft', 'voided', 'expired', 'declined')
      AND e.sealed_file_id IS NULL
      AND (
        EXISTS (
          SELECT 1
          FROM ludy_sign.signer s
          WHERE s.org_id = e.org_id
            AND s.envelope_id = e.id
            AND (
              (p_kind = 'email' AND (
                (s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
                OR (s.delegated_from_email IS NOT NULL AND pg_catalog.lower(s.delegated_from_email) = v_email)
              ))
              OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
            )
        )
        OR (
          p_kind = 'email'
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = e.org_id
              AND c.envelope_id = e.id
              AND c.author_type = 'signer'
              AND c.author_email_hash = v_erase_email_hash
          )
        )
      )
    ORDER BY e.id
    FOR UPDATE OF e
  );

  IF COALESCE(pg_catalog.array_length(v_env_ids, 1), 0) > 0 THEN
    PERFORM 1
    FROM ludy_sign.signer s
    WHERE s.org_id = v_org
      AND s.envelope_id = ANY (v_env_ids)
    ORDER BY s.id
    FOR UPDATE OF s;

    v_signer_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND (
          (p_kind = 'email' AND s.email IS NOT NULL AND pg_catalog.lower(s.email) = v_email)
          OR (p_kind = 'digits' AND s.phone IS NOT NULL AND pg_catalog.regexp_replace(s.phone, '[^0-9]', '', 'g') IN (v_local_phone, v_intl_phone))
        )
      ORDER BY s.id
    );

    v_delegator_only_ids := ARRAY(
      SELECT s.id
      FROM ludy_sign.signer s
      WHERE s.org_id = v_org
        AND s.envelope_id = ANY (v_env_ids)
        AND p_kind = 'email'
        AND s.delegated_from_email IS NOT NULL
        AND pg_catalog.lower(s.delegated_from_email) = v_email
        AND NOT (s.id = ANY (COALESCE(v_signer_ids, '{}'::uuid[])))
      ORDER BY s.id
    );

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      PERFORM 1 FROM ludy_sign.signing_token t WHERE t.org_id = v_org AND t.signer_id = ANY (v_signer_ids) ORDER BY t.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.field f WHERE f.org_id = v_org AND f.signer_id = ANY (v_signer_ids) ORDER BY f.id FOR UPDATE;
      PERFORM 1 FROM ludy_sign.signing_otp o WHERE o.org_id = v_org AND o.signer_id = ANY (v_signer_ids) ORDER BY o.id FOR UPDATE;
    END IF;

    PERFORM 1
    FROM ludy_sign.envelope_comment c
    WHERE c.org_id = v_org
      AND c.envelope_id = ANY (v_env_ids)
    ORDER BY c.id
    FOR UPDATE;

    IF COALESCE(pg_catalog.array_length(v_signer_ids, 1), 0) > 0 THEN
      v_preserve_signer_ids := ARRAY(
        SELECT s.id
        FROM ludy_sign.signer s
        WHERE s.org_id = v_org
          AND s.id = ANY (v_signer_ids)
          AND EXISTS (
            SELECT 1
            FROM ludy_sign.envelope_comment c
            WHERE c.org_id = s.org_id
              AND c.signer_id = s.id
              AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    s.org_id::text
                      || '|' || s.id::text
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                      || '|' || s.delegation_count::text,
                    'UTF8'
                  )
                ),
                'hex'
              )
          )
        ORDER BY s.id
      );

      v_delete_signer_ids := ARRAY(
        SELECT x
        FROM pg_catalog.unnest(v_signer_ids) AS x
        WHERE NOT (x = ANY (COALESCE(v_preserve_signer_ids, '{}'::uuid[])))
        ORDER BY x
      );

      DELETE FROM ludy_sign.signing_otp o
      WHERE o.org_id = v_org
        AND o.signer_id = ANY (v_signer_ids);
      GET DIAGNOSTICS v_otps = ROW_COUNT;

      DELETE FROM ludy_sign.signing_token t
      WHERE t.org_id = v_org
        AND t.signer_id = ANY (v_signer_ids);

      WITH removed_fields AS (
        DELETE FROM ludy_sign.field f
        WHERE f.org_id = v_org
          AND f.signer_id = ANY (v_signer_ids)
        RETURNING (f.signature_png_base64 IS NOT NULL) AS has_sig
      )
      SELECT COALESCE(pg_catalog.count(*) FILTER (WHERE has_sig), 0)::integer
      INTO v_field_sigs
      FROM removed_fields;

      IF COALESCE(pg_catalog.array_length(v_delete_signer_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids)
          AND c.parent_comment_id IS NOT NULL;
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.signer_id = ANY (v_delete_signer_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        WITH removed_signers AS (
          DELETE FROM ludy_sign.signer s
          WHERE s.org_id = v_org
            AND s.id = ANY (v_delete_signer_ids)
          RETURNING
            s.envelope_id,
            (s.email IS NOT NULL) AS has_email,
            (s.phone IS NOT NULL) AS has_phone,
            (s.signature_typed_text IS NOT NULL) AS has_typed,
            (s.signer_user_agent IS NOT NULL) AS has_ua,
            (s.delegated_from_name IS NOT NULL) AS has_del_name,
            (s.delegated_from_email IS NOT NULL) AS has_del_email,
            (s.delegation_reason IS NOT NULL) AS has_del_reason
        )
        SELECT
          pg_catalog.count(*)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE has_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM removed_signers r ORDER BY r.envelope_id)
        INTO v_signers, v_emails, v_phones, v_typed, v_uas, v_del_names, v_del_emails, v_del_reasons, v_touched_env_ids
        FROM removed_signers;
      END IF;

      IF COALESCE(pg_catalog.array_length(v_preserve_signer_ids, 1), 0) > 0 THEN
        v_target_comment_ids := ARRAY(
          SELECT c.id
          FROM ludy_sign.envelope_comment c
          JOIN ludy_sign.signer s
            ON s.org_id = c.org_id
           AND s.id = c.signer_id
          WHERE c.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
            AND c.parent_comment_id IS NULL
            AND (
              c.signer_identity_hash IS NOT DISTINCT FROM pg_catalog.encode(
                pg_catalog.sha256(
                  pg_catalog.convert_to(
                    s.org_id::text
                      || '|' || s.id::text
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                      || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                      || '|' || s.delegation_count::text,
                    'UTF8'
                  )
                ),
                'hex'
              )
              OR (p_kind = 'email' AND c.author_type = 'signer' AND c.author_email_hash = v_erase_email_hash)
            )
          ORDER BY c.id
        );

        IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;

          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids);
          GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
          v_erased_comments := v_erased_comments + v_row_cnt;
        END IF;

        WITH scrubbed_pres AS (
          UPDATE ludy_sign.signer s
          SET name = 'Erased signer',
              email = NULL,
              phone = NULL,
              delivery_mode = 'link',
              require_email_otp = false,
              token_last_reminded_at = NULL,
              pre_expiry_reminded_at = NULL,
              viewed_at = NULL,
              signed_at = NULL,
              declined_at = NULL,
              decline_reason = NULL,
              otp_verified_at = NULL,
              signature_kind = NULL,
              signature_typed_text = NULL,
              signer_user_agent = NULL,
              signer_ip_hash = NULL,
              consent_accepted_at = NULL,
              delegated_from_name = NULL,
              delegated_from_email = NULL,
              delegation_reason = NULL,
              updated_at = pg_catalog.now()
          FROM ludy_sign.signer prev
          WHERE prev.org_id = s.org_id
            AND prev.id = s.id
            AND s.org_id = v_org
            AND s.id = ANY (v_preserve_signer_ids)
          RETURNING
            s.envelope_id,
            (prev.name IS DISTINCT FROM 'Erased signer') AS had_name,
            (prev.email IS NOT NULL) AS had_email,
            (prev.phone IS NOT NULL) AS had_phone,
            (prev.signature_typed_text IS NOT NULL) AS had_typed,
            (prev.signer_user_agent IS NOT NULL) AS had_ua,
            (prev.delegated_from_name IS NOT NULL) AS had_del_name,
            (prev.delegated_from_email IS NOT NULL) AS had_del_email,
            (prev.delegation_reason IS NOT NULL) AS had_del_reason
        )
        SELECT
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_phone), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_typed), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_ua), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
          COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
          ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed_pres r ORDER BY r.envelope_id)
        INTO v_pres_signers, v_pres_emails, v_pres_phones, v_pres_typed, v_pres_uas, v_pres_del_names, v_pres_del_emails, v_pres_del_reasons, v_pres_env_ids
        FROM scrubbed_pres;
      END IF;
    END IF;

    IF COALESCE(pg_catalog.array_length(v_delegator_only_ids, 1), 0) > 0 THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        JOIN ludy_sign.signer s
          ON s.org_id = c.org_id
         AND s.id = c.signer_id
        WHERE c.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.signer_identity_hash IS DISTINCT FROM pg_catalog.encode(
            pg_catalog.sha256(
              pg_catalog.convert_to(
                s.org_id::text
                  || '|' || s.id::text
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.name, '')))
                  || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.email, '')))
                  || '|' || s.delegation_count::text,
                'UTF8'
              )
            ),
            'hex'
          )
          AND c.signer_identity_hash IN (
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|0',
                  'UTF8'
                )
              ),
              'hex'
            ),
            pg_catalog.encode(
              pg_catalog.sha256(
                pg_catalog.convert_to(
                  s.org_id::text
                    || '|' || s.id::text
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_name, '')))
                    || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(s.delegated_from_email, '')))
                    || '|1',
                  'UTF8'
                )
              ),
              'hex'
            )
          )
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.parent_comment_id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;

        DELETE FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.id = ANY (v_target_comment_ids);
        GET DIAGNOSTICS v_row_cnt = ROW_COUNT;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;

      WITH scrubbed AS (
        UPDATE ludy_sign.signer s
        SET delegated_from_name = NULL,
            delegated_from_email = NULL,
            delegation_reason = NULL,
            updated_at = pg_catalog.now()
        FROM ludy_sign.signer prev
        WHERE prev.org_id = s.org_id
          AND prev.id = s.id
          AND s.org_id = v_org
          AND s.id = ANY (v_delegator_only_ids)
        RETURNING
          s.envelope_id,
          (prev.delegated_from_name IS NOT NULL) AS had_del_name,
          (prev.delegated_from_email IS NOT NULL) AS had_del_email,
          (prev.delegation_reason IS NOT NULL) AS had_del_reason
      )
      SELECT
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_name), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_email), 0)::integer,
        COALESCE(pg_catalog.count(*) FILTER (WHERE had_del_reason), 0)::integer,
        ARRAY(SELECT DISTINCT r.envelope_id FROM scrubbed r ORDER BY r.envelope_id)
      INTO v_del_only_names, v_del_only_emails, v_del_only_reasons, v_delegator_env_ids
      FROM scrubbed;
    END IF;

    IF p_kind = 'email' THEN
      v_target_comment_ids := ARRAY(
        SELECT c.id
        FROM ludy_sign.envelope_comment c
        WHERE c.org_id = v_org
          AND c.envelope_id = ANY (v_env_ids)
          AND c.parent_comment_id IS NULL
          AND c.author_type = 'signer'
          AND c.author_email_hash = v_erase_email_hash
        ORDER BY c.id
      );

      IF COALESCE(pg_catalog.array_length(v_target_comment_ids, 1), 0) > 0 THEN
        WITH erased_replies AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.parent_comment_id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        erased_roots AS (
          DELETE FROM ludy_sign.envelope_comment c
          WHERE c.org_id = v_org
            AND c.id = ANY (v_target_comment_ids)
          RETURNING c.envelope_id
        ),
        all_erased AS (
          SELECT envelope_id FROM erased_replies
          UNION ALL
          SELECT envelope_id FROM erased_roots
        )
        SELECT
          pg_catalog.count(*)::integer,
          ARRAY(SELECT DISTINCT ae.envelope_id FROM all_erased ae ORDER BY ae.envelope_id)
        INTO v_row_cnt, v_comment_env_ids
        FROM all_erased;
        v_erased_comments := v_erased_comments + v_row_cnt;
      END IF;
    END IF;

    v_touched_env_ids := ARRAY(
      SELECT DISTINCT x
      FROM pg_catalog.unnest(
        COALESCE(v_touched_env_ids, '{}'::uuid[])
        || COALESCE(v_pres_env_ids, '{}'::uuid[])
        || COALESCE(v_delegator_env_ids, '{}'::uuid[])
        || COALESCE(v_comment_env_ids, '{}'::uuid[])
      ) AS x
      ORDER BY x
    );

    IF COALESCE(pg_catalog.array_length(v_touched_env_ids, 1), 0) > 0 THEN
      UPDATE ludy_sign.envelope e
      SET version = e.version + 1,
          updated_at = pg_catalog.now()
      WHERE e.org_id = v_org
        AND e.id = ANY (v_touched_env_ids)
        AND e.status IN ('draft', 'voided', 'expired', 'declined')
        AND e.sealed_file_id IS NULL;
    END IF;
  END IF;

  PERFORM pg_catalog.set_config('ludy.sign_personal_erase', '', true);

  RETURN pg_catalog.jsonb_build_object(
    'signers', v_signers + v_pres_signers,
    'emails', v_emails + v_pres_emails,
    'phones', v_phones + v_pres_phones,
    'typedSignatures', v_typed + v_pres_typed,
    'userAgents', v_uas + v_pres_uas,
    'fieldSignatures', v_field_sigs,
    'otps', v_otps,
    'delegatedNames', v_del_names + v_pres_del_names + v_del_only_names,
    'delegatedEmails', v_del_emails + v_pres_del_emails + v_del_only_emails,
    'delegationReasons', v_del_reasons + v_pres_del_reasons + v_del_only_reasons,
    'comments', v_erased_comments,
    'fixedRoles', v_fixed_roles
  );
END $$;

-- ---------------------------------------------------------------------------
-- 11. ludy_sign.mint_signing_token & mint_in_person_signing_token: guard fixed user_id
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.mint_signing_token(
  p_envelope_id uuid,
  p_signer_id uuid,
  p_token_sha256 text,
  p_expires_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_role text;
  v_env_status text;
  v_env_creator uuid;
  v_env_source_kind text;
  v_env_source_id uuid;
  v_env_ret_org boolean;
  v_env_ret_readers uuid[];
  v_signer_status text;
  v_signer_user_id uuid;
  v_token_id uuid;
BEGIN
  IF v_org IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'SIGN_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF v_actor NOT IN ('user', 'system') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN_ACTOR' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user' THEN
    IF v_user IS NULL THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    SELECT m.role INTO v_role
    FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin', 'member');
    IF NOT FOUND THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SIGN_INVALID_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= v_now THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT e.status, e.created_by, e.source_kind, e.source_id, e.retained_org_visible, e.retained_reader_ids
  INTO v_env_status, v_env_creator, v_env_source_kind, v_env_source_id, v_env_ret_org, v_env_ret_readers
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org AND e.id = p_envelope_id
  FOR SHARE;
  IF v_env_status IS NULL OR v_env_status NOT IN ('sent', 'in_progress') THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user'
     AND v_env_source_kind = 'hr_contract'
     AND v_user IS DISTINCT FROM v_env_creator
     AND v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user'
     AND v_env_source_kind = 'meeting_minutes'
     AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
       v_org, v_env_source_id, v_env_creator, v_env_status, v_env_ret_org, v_env_ret_readers
     ) THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_actor = 'user'
     AND v_env_source_kind = 'meeting_minutes'
     AND v_user IS DISTINCT FROM v_env_creator
     AND v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT s.status, s.user_id
  INTO v_signer_status, v_signer_user_id
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org AND s.id = p_signer_id AND s.envelope_id = p_envelope_id
  FOR UPDATE;
  IF v_signer_status IS NULL OR v_signer_status NOT IN ('pending', 'viewed') THEN
    RAISE EXCEPTION 'SIGNER_NOT_LIVE' USING ERRCODE = '42501';
  END IF;
  IF v_signer_user_id IS NOT NULL THEN
    IF v_actor = 'user' AND v_signer_user_id IS DISTINCT FROM v_user THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = v_org
        AND m.user_id = v_signer_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;

  UPDATE ludy_sign.signing_token t
  SET revoked_at = v_now,
      revoked_by = COALESCE(v_user, v_env_creator)
  WHERE t.org_id = v_org
    AND t.signer_id = p_signer_id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_org
    AND o.signer_id = p_signer_id
    AND o.invalidated_at IS NULL
    AND o.verified_at IS NULL;

  INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
  VALUES (v_org, p_envelope_id, p_signer_id, p_token_sha256, p_expires_at, COALESCE(v_user, v_env_creator))
  RETURNING id INTO v_token_id;

  RETURN v_token_id;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.mint_in_person_signing_token(
  p_envelope_id uuid,
  p_signer_id uuid,
  p_token_sha256 text,
  p_expires_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_role text;
  v_env_status text;
  v_env_creator uuid;
  v_env_source_kind text;
  v_env_source_id uuid;
  v_env_ret_org boolean;
  v_env_ret_readers uuid[];
  v_env_expires_at timestamptz;
  v_env_direct_link_id uuid;
  v_signer_status text;
  v_signer_role text;
  v_signer_user_id uuid;
  v_token_id uuid;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_role
  FROM ludy_kernel.tenant_member m
  WHERE m.org_id = v_org
    AND m.user_id = v_user
    AND m.role IN ('owner', 'admin', 'member');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SIGN_INVALID_TOKEN_HASH' USING ERRCODE = '22023';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= v_now OR p_expires_at > v_now + interval '2 hours' + interval '5 minutes' THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  SELECT e.status, e.created_by, e.source_kind, e.source_id, e.expires_at, e.retained_org_visible, e.retained_reader_ids, e.direct_link_id
  INTO v_env_status, v_env_creator, v_env_source_kind, v_env_source_id, v_env_expires_at, v_env_ret_org, v_env_ret_readers, v_env_direct_link_id
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org AND e.id = p_envelope_id
  FOR SHARE;
  IF v_env_status IS NULL OR v_env_status NOT IN ('sent', 'in_progress') THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_env_direct_link_id IS NOT NULL OR EXISTS (
    SELECT 1
    FROM ludy_sign.signing_event ge
    WHERE ge.org_id = v_org
      AND ge.envelope_id = p_envelope_id
      AND ge.seq = 1
      AND ge.actor_label = 'system:sign-direct-link'
  ) THEN
    RAISE EXCEPTION 'SIGN_IN_PERSON_NOT_SUPPORTED' USING ERRCODE = '42501';
  END IF;
  IF v_env_expires_at IS NOT NULL AND v_env_expires_at <= v_now THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_env_source_kind = 'hr_contract'
     AND v_user IS DISTINCT FROM v_env_creator
     AND v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_env_source_kind = 'meeting_minutes'
     AND NOT ludy_sign.can_access_meeting_minutes_envelope_row(
       v_org, v_env_source_id, v_env_creator, v_env_status, v_env_ret_org, v_env_ret_readers
     ) THEN
    RAISE EXCEPTION 'ENVELOPE_NOT_ACTIVE' USING ERRCODE = '42501';
  END IF;
  IF v_env_source_kind = 'meeting_minutes'
     AND v_user IS DISTINCT FROM v_env_creator
     AND v_role NOT IN ('owner', 'admin') THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  SELECT s.status, s.signer_role, s.user_id
  INTO v_signer_status, v_signer_role, v_signer_user_id
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org AND s.id = p_signer_id AND s.envelope_id = p_envelope_id
  FOR UPDATE;
  IF v_signer_status IS NULL OR v_signer_role = 'cc' OR v_signer_status NOT IN ('pending', 'viewed') THEN
    RAISE EXCEPTION 'SIGNER_NOT_LIVE' USING ERRCODE = '42501';
  END IF;
  IF v_signer_user_id IS NOT NULL THEN
    RAISE EXCEPTION 'SIGN_IN_PERSON_NOT_SUPPORTED' USING ERRCODE = '42501';
  END IF;

  UPDATE ludy_sign.signing_token t
  SET revoked_at = v_now,
      revoked_by = v_user
  WHERE t.org_id = v_org
    AND t.signer_id = p_signer_id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_org
    AND o.signer_id = p_signer_id
    AND o.invalidated_at IS NULL
    AND o.verified_at IS NULL;

  INSERT INTO ludy_sign.signing_token (
    org_id, envelope_id, signer_id, token_sha256, expires_at, in_person_host_user_id, created_by, created_at
  )
  VALUES (
    v_org, p_envelope_id, p_signer_id, p_token_sha256, p_expires_at, v_user, v_user, v_now
  )
  RETURNING id INTO v_token_id;

  RETURN v_token_id;
END $$;

-- ---------------------------------------------------------------------------
-- 12. Active non-disabled writer guards on signer.user_id & template_role.fixed_user_id
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.signer_active_writer_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.user_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.user_id IS DISTINCT FROM OLD.user_id) THEN
    IF NEW.signer_role = 'cc' OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = NEW.org_id
        AND m.user_id = NEW.user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS signer_active_writer_guard ON ludy_sign.signer;
CREATE TRIGGER signer_active_writer_guard
  BEFORE INSERT OR UPDATE OF user_id, signer_role ON ludy_sign.signer
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.signer_active_writer_guard();

CREATE OR REPLACE FUNCTION ludy_sign.template_role_active_writer_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.fixed_user_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.fixed_user_id IS DISTINCT FROM OLD.fixed_user_id) THEN
    IF NEW.signer_role = 'cc' OR NOT EXISTS (
      SELECT 1
      FROM ludy_kernel.tenant_member m
      JOIN ludy_kernel.user_account u
        ON u.id = m.user_id
       AND u.disabled_at IS NULL
      WHERE m.org_id = NEW.org_id
        AND m.user_id = NEW.fixed_user_id
        AND m.role IN ('owner', 'admin', 'member')
    ) THEN
      RAISE EXCEPTION 'SIGN_INVALID_SIGNER' USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS template_role_active_writer_guard ON ludy_sign.template_role;
CREATE TRIGGER template_role_active_writer_guard
  BEFORE INSERT OR UPDATE OF fixed_user_id, signer_role ON ludy_sign.template_role
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.template_role_active_writer_guard();

-- ---------------------------------------------------------------------------
-- 12b. Guard public_mail_token_issue & remaining token-based public_* definers
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_mail_token_issue(
  p_envelope_id uuid,
  p_signer_id uuid,
  p_message_id uuid,
  p_expires_at timestamptz,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_ipad bytea;
  v_opad bytea;
  v_env record;
  v_signer record;
  v_mail record;
  v_existing record;
  v_active record;
  v_prev_mail record;
  v_prev_msg text;
  v_prev_mac bytea;
  v_prev_raw text;
  v_prev_hash text;
  v_msg text;
  v_mac bytea;
  v_raw_token text;
  v_token_hash text;
  v_final_exp timestamptz;
  v_token_id uuid;
BEGIN
  IF v_org IS NULL
     OR v_actor IS DISTINCT FROM 'system'
     OR NOT pg_catalog.pg_has_role(SESSION_USER, 'ludy_worker', 'MEMBER')
     OR p_envelope_id IS NULL
     OR p_signer_id IS NULL
     OR p_message_id IS NULL
     OR p_now IS NULL
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'SIGN_SYSTEM_CONTEXT_REQUIRED' USING ERRCODE = '42501';
  END IF;
  IF p_expires_at <= p_now THEN
    RAISE EXCEPTION 'SIGN_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  -- Canonical lock order: envelope -> signer -> signing_token -> signing_otp.
  SELECT e.id, e.status, e.message, e.expires_at, e.created_by
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_org
    AND e.id = p_envelope_id
  FOR SHARE;

  IF NOT FOUND
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= p_now) THEN
    RETURN NULL;
  END IF;

  SELECT s.id, s.name, s.signer_role, s.status, s.delivery_mode, s.email, s.user_id
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_org
    AND s.envelope_id = v_env.id
    AND s.id = p_signer_id
  FOR UPDATE;

  IF NOT FOUND
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_org, v_signer.user_id)
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_signer.delivery_mode IS DISTINCT FROM 'email'
     OR v_signer.email IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.signing_token st
    WHERE st.org_id = v_org
      AND st.signer_id = v_signer.id
      AND st.in_person_host_user_id IS NOT NULL
      AND st.revoked_at IS NULL
      AND st.used_at IS NULL
      AND st.expires_at > p_now
  ) THEN
    RETURN NULL;
  END IF;

  SELECT m.id, m.source, m.to_address, m.created_at
  INTO v_mail
  FROM ludy_kernel.mail_message m
  WHERE m.org_id = v_org
    AND m.id = p_message_id;

  IF NOT FOUND
     OR v_mail.to_address IS NULL
     OR pg_catalog.lower(pg_catalog.btrim(v_mail.to_address)) <> pg_catalog.lower(pg_catalog.btrim(v_signer.email))
     OR EXISTS (
       SELECT 1
       FROM ludy_kernel.mail_message m2
       WHERE m2.org_id = v_org
         AND m2.source_id = v_signer.id
         AND m2.template_key = 'sign.invite'
         AND m2.source IN ('sign.signer.correct_recipient', 'sign.public.delegate')
         AND (m2.created_at, m2.id) > (v_mail.created_at, v_mail.id)
     ) THEN
    RETURN NULL;
  END IF;

  SELECT k.k_ipad, k.k_opad
  INTO v_ipad, v_opad
  FROM ludy_kernel.mail_hash_key k
  WHERE k.id = 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;

  IF v_mail.source = 'sign.envelope.pre_expiry_remind_sweep' THEN
    SELECT t.id, t.token_sha256, t.expires_at, t.last_viewed_at
    INTO v_active
    FROM ludy_sign.signing_token t
    WHERE t.org_id = v_org
      AND t.signer_id = v_signer.id
      AND t.revoked_at IS NULL
      AND t.used_at IS NULL
    FOR UPDATE;

    IF FOUND AND v_active.expires_at > p_now THEN
      FOR v_prev_mail IN
        SELECT m.id
        FROM ludy_kernel.mail_message m
        WHERE m.org_id = v_org
          AND m.source_id = v_signer.id
          AND m.template_key IN ('sign.invite', 'sign.remind')
          AND m.id <> p_message_id
        ORDER BY m.created_at DESC, m.id DESC
        LIMIT 10
      LOOP
        v_prev_msg := 'crove:sign:mail-token:v1:' || v_org::text || ':' || v_env.id::text || ':' || v_signer.id::text || ':' || v_prev_mail.id::text;
        v_prev_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_prev_msg, 'UTF8')));
        v_prev_raw := pg_catalog.rtrim(pg_catalog.translate(pg_catalog.encode(v_prev_mac, 'base64'), '+/', '-_'), '=');
        v_prev_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_prev_raw, 'UTF8')), 'hex');
        IF v_prev_hash = v_active.token_sha256 THEN
          RETURN pg_catalog.jsonb_build_object(
            'tokenId', v_active.id,
            'token', v_prev_raw,
            'signerName', v_signer.name,
            'message', v_env.message,
            'expiresAt', pg_catalog.to_char(v_active.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'minted', false
          );
        END IF;
      END LOOP;

      IF v_active.last_viewed_at IS NOT NULL AND v_active.last_viewed_at > p_now - interval '15 minutes' THEN
        RETURN NULL;
      END IF;
    END IF;
  END IF;

  v_msg := 'crove:sign:mail-token:v1:' || v_org::text || ':' || v_env.id::text || ':' || v_signer.id::text || ':' || p_message_id::text;
  v_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_msg, 'UTF8')));
  v_raw_token := pg_catalog.rtrim(pg_catalog.translate(pg_catalog.encode(v_mac, 'base64'), '+/', '-_'), '=');
  v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_raw_token, 'UTF8')), 'hex');

  SELECT t.id, t.expires_at, t.revoked_at, t.used_at
  INTO v_existing
  FROM ludy_sign.signing_token t
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.token_sha256 = v_token_hash
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.revoked_at IS NOT NULL OR v_existing.used_at IS NOT NULL OR v_existing.expires_at <= p_now THEN
      RETURN NULL;
    END IF;
    RETURN pg_catalog.jsonb_build_object(
      'tokenId', v_existing.id,
      'token', v_raw_token,
      'signerName', v_signer.name,
      'message', v_env.message,
      'expiresAt', pg_catalog.to_char(v_existing.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'minted', false
    );
  END IF;

  UPDATE ludy_sign.signing_token t
  SET revoked_at = p_now,
      revoked_by = v_env.created_by
  WHERE t.org_id = v_org
    AND t.signer_id = v_signer.id
    AND t.revoked_at IS NULL
    AND t.used_at IS NULL;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = p_now
  WHERE o.org_id = v_org
    AND o.signer_id = v_signer.id
    AND o.invalidated_at IS NULL
    AND o.verified_at IS NULL;

  v_final_exp := LEAST(
    CASE
      WHEN v_env.expires_at IS NOT NULL AND v_env.expires_at > p_now THEN v_env.expires_at
      ELSE p_expires_at
    END,
    p_now + interval '720 hours'
  );

  INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
  VALUES (v_org, v_env.id, v_signer.id, v_token_hash, v_final_exp, v_env.created_by)
  RETURNING id INTO v_token_id;

  RETURN pg_catalog.jsonb_build_object(
    'tokenId', v_token_id,
    'token', v_raw_token,
    'signerName', v_signer.name,
    'message', v_env.message,
    'expiresAt', pg_catalog.to_char(v_final_exp AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'minted', true
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_attachment_preflight(
  p_token_sha256 text,
  p_field_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_row record;
  v_otp_verified boolean := false;
  v_last_delegated_seq integer;
  v_recent_uploads integer := 0;
  v_hourly_uploads integer := 0;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.id AS token_id,
    tok.org_id,
    tok.envelope_id,
    tok.signer_id,
    tok.expires_at AS token_expires_at,
    tok.used_at AS token_used_at,
    tok.revoked_at AS token_revoked_at,
    e.status AS envelope_status,
    e.expires_at AS envelope_expires_at,
    s.signer_role,
    s.user_id AS signer_user_id,
    s.require_email_otp,
    s.status AS signer_status,
    t.status AS tenant_status
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id
   AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id
   AND s.id = tok.signer_id
   AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.token_revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_row.org_id, v_row.signer_user_id)
     OR v_row.signer_status IN ('waiting', 'voided', 'expired')
     OR v_row.envelope_status IN ('draft', 'voided', 'expired')
     OR (v_row.token_used_at IS NULL AND v_row.signer_status IN ('pending', 'viewed') AND v_row.envelope_expires_at IS NOT NULL AND v_row.envelope_expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_row.token_used_at IS NOT NULL OR v_row.signer_status IN ('signed', 'declined') OR v_row.envelope_status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'already_used',
      'orgId', v_row.org_id
    );
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NOT NULL;
  IF v_row.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'orgId', v_row.org_id,
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before uploading attachments'
    );
  END IF;

  IF p_field_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    WHERE f.org_id = v_row.org_id
      AND f.envelope_id = v_row.envelope_id
      AND f.signer_id = v_row.signer_id
      AND f.id = p_field_id
      AND f.field_type = 'attachment'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'orgId', v_row.org_id,
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 422,
      'message', 'Submitted field is not an attachment field assigned to this signer'
    );
  END IF;

  SELECT ev.seq
  INTO v_last_delegated_seq
  FROM ludy_sign.signing_event ev
  WHERE ev.org_id = v_row.org_id
    AND ev.envelope_id = v_row.envelope_id
    AND ev.signer_id = v_row.signer_id
    AND ev.event_type = 'signer_delegated'
  ORDER BY ev.seq DESC
  LIMIT 1;

  SELECT
    pg_catalog.count(*) FILTER (
      WHERE v_last_delegated_seq IS NULL OR ev.seq > v_last_delegated_seq
    )::integer,
    pg_catalog.count(*)::integer
  INTO v_recent_uploads, v_hourly_uploads
  FROM ludy_sign.signing_event ev
  WHERE ev.org_id = v_row.org_id
    AND ev.envelope_id = v_row.envelope_id
    AND ev.signer_id = v_row.signer_id
    AND ev.event_type = 'attachment_uploaded'
    AND ev.occurred_at > v_now - interval '1 hour';

  IF v_recent_uploads >= 20 OR v_hourly_uploads >= 60 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'orgId', v_row.org_id,
      'code', 'SIGN_ATTACHMENT_RATE_LIMITED',
      'httpStatus', 429,
      'message', 'Too many attachment uploads; wait before trying again'
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_row.org_id,
    'envelopeId', v_row.envelope_id,
    'signerId', v_row.signer_id,
    'fieldId', p_field_id
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_record_attachment(
  p_token_sha256 text,
  p_field_id uuid,
  p_filename text,
  p_content_type text,
  p_size_bytes integer,
  p_sha256 text,
  p_storage_key text,
  p_generation text,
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
  v_field record;
  v_existing_file record;
  v_file_id uuid;
  v_otp_verified boolean := false;
  v_last_delegated_seq integer;
  v_recent_uploads integer := 0;
  v_hourly_uploads integer := 0;
  v_clean_filename text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_filename, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 255);
  v_expected_key text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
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

  -- Canonical lock order: envelope -> signer -> signing_token -> field.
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

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_lookup.org_id, v_signer.user_id)
     OR v_signer.status IN ('waiting', 'voided', 'expired')
     OR v_env.status IN ('draft', 'voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before uploading attachments'
    );
  END IF;

  IF p_field_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 422,
      'message', 'Attachment fieldId is required'
    );
  END IF;

  SELECT f.*
  INTO v_field
  FROM ludy_sign.field f
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id
    AND f.id = p_field_id
  FOR UPDATE;

  IF NOT FOUND OR v_field.field_type <> 'attachment' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 422,
      'message', 'Submitted field is not an attachment field assigned to this signer'
    );
  END IF;

  v_expected_key := 'org/' || v_lookup.org_id::text || '/' || COALESCE(p_sha256, '');
  IF v_clean_filename IS NULL
     OR p_content_type IS NULL
     OR p_content_type NOT IN ('application/pdf', 'image/png', 'image/jpeg')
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
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Invalid attachment metadata'
    );
  END IF;

  SELECT ev.seq
  INTO v_last_delegated_seq
  FROM ludy_sign.signing_event ev
  WHERE ev.org_id = v_lookup.org_id
    AND ev.envelope_id = v_env.id
    AND ev.signer_id = v_signer.id
    AND ev.event_type = 'signer_delegated'
  ORDER BY ev.seq DESC
  LIMIT 1;

  SELECT
    pg_catalog.count(*) FILTER (
      WHERE v_last_delegated_seq IS NULL OR ev.seq > v_last_delegated_seq
    )::integer,
    pg_catalog.count(*)::integer
  INTO v_recent_uploads, v_hourly_uploads
  FROM ludy_sign.signing_event ev
  WHERE ev.org_id = v_lookup.org_id
    AND ev.envelope_id = v_env.id
    AND ev.signer_id = v_signer.id
    AND ev.event_type = 'attachment_uploaded'
    AND ev.occurred_at > v_now - interval '1 hour';

  IF v_recent_uploads >= 20 OR v_hourly_uploads >= 60 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_ATTACHMENT_RATE_LIMITED',
      'httpStatus', 429,
      'message', 'Too many attachment uploads; wait before trying again'
    );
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
    created_by,
    created_at
  )
  VALUES (
    v_lookup.org_id,
    p_sha256,
    p_storage_key,
    p_generation,
    v_clean_filename,
    p_content_type,
    p_size_bytes::bigint,
    'sign_attachment',
    NULL,
    v_now
  )
  ON CONFLICT (org_id, sha256) DO NOTHING
  RETURNING id INTO v_file_id;

  IF v_file_id IS NULL THEN
    SELECT fl.id, fl.source
    INTO v_existing_file
    FROM ludy_kernel.file fl
    WHERE fl.org_id = v_lookup.org_id
      AND fl.sha256 = p_sha256
    FOR UPDATE;

    IF NOT FOUND OR v_existing_file.source <> 'sign_attachment' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'FILE_SOURCE_CONFLICT',
        'httpStatus', 409,
        'message', 'File already exists under a different source in this organization'
      );
    END IF;
    v_file_id := v_existing_file.id;
  END IF;

  UPDATE ludy_sign.field
  SET attachment_file_id = v_file_id,
      attachment_filename = v_clean_filename,
      attachment_content_type = p_content_type,
      attachment_size_bytes = p_size_bytes,
      attachment_sha256 = p_sha256,
      filled_at = v_now,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_field.id;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  IF v_tok.in_person_host_user_id IS NOT NULL THEN
    PERFORM ludy_sign.public_append_event_with_host(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'attachment_uploaded',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'fieldId', v_field.id::text,
        'fileId', v_file_id::text,
        'filename', v_clean_filename,
        'contentType', p_content_type,
        'sizeBytes', p_size_bytes,
        'sha256', p_sha256,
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
      'attachment_uploaded',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'fieldId', v_field.id::text,
        'fileId', v_file_id::text,
        'filename', v_clean_filename,
        'contentType', p_content_type,
        'sizeBytes', p_size_bytes,
        'sha256', p_sha256
      ),
      v_ip_hash,
      v_ua,
      v_now
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'fieldId', v_field.id,
    'fileId', v_file_id,
    'filename', v_clean_filename,
    'contentType', p_content_type,
    'sizeBytes', p_size_bytes,
    'sha256', p_sha256,
    'uploadedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_deposit_qr_source(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_row record;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    tok.org_id,
    tok.id AS token_id,
    tok.revoked_at,
    tok.expires_at AS token_expires_at,
    tok.in_person_host_user_id,
    e.status AS envelope_status,
    e.source_kind,
    s.id AS signer_id,
    s.signer_role,
    s.user_id AS signer_user_id,
    s.status AS signer_status,
    s.require_email_otp,
    t.status AS tenant_status,
    ed.amount_mode,
    ed.amount,
    ed.snapshot_frozen_at,
    ed.snapshot_vietqr_file_id,
    ed.snapshot_vietqr_storage_key,
    ed.snapshot_vietqr_generation,
    ed.snapshot_vietqr_sha256
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id AND s.id = tok.signer_id AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  JOIN ludy_sign.envelope_deposit ed
    ON ed.org_id = tok.org_id AND ed.envelope_id = tok.envelope_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.in_person_host_user_id IS NOT NULL
     OR v_row.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_row.org_id, v_row.signer_user_id)
     OR v_row.signer_status IS DISTINCT FROM 'signed'
     OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed')
     OR v_row.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_row.amount_mode <> 'fixed'
     OR v_row.amount IS NULL
     OR v_row.snapshot_frozen_at IS NULL
     OR v_row.snapshot_vietqr_file_id IS NULL
     OR v_row.snapshot_vietqr_storage_key IS NULL
     OR v_row.snapshot_vietqr_generation IS NULL
     OR v_row.snapshot_vietqr_sha256 IS NULL
     OR ludy_sign.deposit_guard_file_error(
          v_row.org_id,
          v_row.snapshot_vietqr_file_id,
          v_row.snapshot_vietqr_storage_key,
          v_row.snapshot_vietqr_generation,
          v_row.snapshot_vietqr_sha256
        ) IS NOT NULL THEN
    RETURN NULL;
  END IF;

  IF v_row.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'otpRequired', true
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_row.org_id,
    'otpRequired', false,
    'storageKey', v_row.snapshot_vietqr_storage_key,
    'generation', v_row.snapshot_vietqr_generation,
    'sha256', v_row.snapshot_vietqr_sha256
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_deposit_notice_preflight(
  p_token_sha256 text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_row record;
  v_otp_required boolean := false;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT
    tok.org_id,
    tok.id AS token_id,
    tok.revoked_at,
    tok.expires_at AS token_expires_at,
    tok.in_person_host_user_id,
    e.status AS envelope_status,
    e.source_kind,
    s.id AS signer_id,
    s.signer_role,
    s.user_id AS signer_user_id,
    s.status AS signer_status,
    s.require_email_otp,
    t.status AS tenant_status,
    ed.envelope_id,
    ed.amount_mode,
    ed.amount,
    ed.snapshot_frozen_at,
    ed.signer_notice_at
  INTO v_row
  FROM ludy_sign.signing_token tok
  JOIN ludy_sign.envelope e
    ON e.org_id = tok.org_id AND e.id = tok.envelope_id
  JOIN ludy_sign.signer s
    ON s.org_id = tok.org_id AND s.id = tok.signer_id AND s.envelope_id = tok.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = tok.org_id
  JOIN ludy_sign.envelope_deposit ed
    ON ed.org_id = tok.org_id AND ed.envelope_id = tok.envelope_id
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND
     OR v_row.tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_row.org_id, 'sign')
     OR v_row.revoked_at IS NOT NULL
     OR v_row.token_expires_at <= v_now
     OR v_row.in_person_host_user_id IS NOT NULL
     OR v_row.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_row.org_id, v_row.signer_user_id)
     OR v_row.signer_status IS DISTINCT FROM 'signed'
     OR v_row.envelope_status NOT IN ('sent', 'in_progress', 'completed')
     OR v_row.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_row.snapshot_frozen_at IS NULL
     OR v_row.amount IS NULL
     OR (v_row.amount_mode = 'formula' AND v_row.envelope_status <> 'completed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  v_otp_required := (
    v_row.require_email_otp
    AND ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id) IS NULL
  );

  IF v_otp_required THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'orgId', v_row.org_id,
      'otpRequired', true
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_row.org_id,
    'otpRequired', false,
    'alreadyNoticed', (v_row.signer_notice_at IS NOT NULL),
    'deposit', CASE
      WHEN v_row.signer_notice_at IS NOT NULL
        THEN ludy_sign.deposit_public_summary_json(v_row.org_id, v_row.envelope_id)
      ELSE NULL
    END
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_record_deposit_notice(
  p_token_sha256 text,
  p_note text DEFAULT NULL,
  p_proof_filename text DEFAULT NULL,
  p_proof_content_type text DEFAULT NULL,
  p_proof_size_bytes integer DEFAULT NULL,
  p_proof_sha256 text DEFAULT NULL,
  p_proof_storage_key text DEFAULT NULL,
  p_proof_generation text DEFAULT NULL,
  p_ip_hash text DEFAULT NULL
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
  v_deposit_row record;
  v_otp_verified boolean := false;
  v_has_proof boolean := false;
  v_clean_note text;
  v_clean_filename text;
  v_proof_file_id uuid;
  v_existing_file record;
  v_ip_hash text;
  v_actor_label text;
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

  -- Canonical lock order: envelope -> signer -> signing_token -> envelope_deposit.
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
    AND s.id = v_lookup.signer_id
    AND s.envelope_id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  SELECT ed.*
  INTO v_deposit_row
  FROM ludy_sign.envelope_deposit ed
  WHERE ed.org_id = v_lookup.org_id
    AND ed.envelope_id = v_env.id
  FOR UPDATE;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_lookup.org_id, v_signer.user_id)
     OR v_signer.status IS DISTINCT FROM 'signed'
     OR v_env.status NOT IN ('sent', 'in_progress', 'completed')
     OR v_env.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_deposit_row.snapshot_frozen_at IS NULL
     OR v_deposit_row.amount IS NULL
     OR (v_deposit_row.amount_mode = 'formula' AND v_env.status <> 'completed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before reporting transfer'
    );
  END IF;

  IF v_deposit_row.signer_notice_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'orgId', v_lookup.org_id,
      'deposit', ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id)
    );
  END IF;

  IF p_note IS NOT NULL THEN
    v_clean_note := NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(p_note, '[[:cntrl:]]+', ' ', 'g')), 300), '');
  END IF;

  v_has_proof := p_proof_sha256 IS NOT NULL OR p_proof_storage_key IS NOT NULL OR p_proof_content_type IS NOT NULL OR p_proof_size_bytes IS NOT NULL;
  IF v_has_proof THEN
    IF p_proof_content_type IS DISTINCT FROM 'image/png' AND p_proof_content_type IS DISTINCT FROM 'image/jpeg' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'UNSUPPORTED_TYPE', 'httpStatus', 415, 'message', 'Deposit proof must be PNG or JPEG');
    END IF;
    IF p_proof_size_bytes IS NULL OR p_proof_size_bytes < 1 OR p_proof_size_bytes > 2097152 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOO_LARGE', 'httpStatus', 413, 'message', 'Deposit proof exceeds 2 MB');
    END IF;
    IF p_proof_sha256 IS NULL OR p_proof_sha256 !~ '^[0-9a-f]{64}$'
       OR p_proof_storage_key IS NULL OR pg_catalog.btrim(p_proof_storage_key) = ''
       OR p_proof_generation IS NULL OR pg_catalog.btrim(p_proof_generation) = '' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid deposit proof metadata');
    END IF;
    v_clean_filename := pg_catalog.left(
      COALESCE(
        NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_proof_filename, ''), '[[:cntrl:]/\\]+', '-', 'g')), ''),
        CASE WHEN p_proof_content_type = 'image/png' THEN 'deposit-proof.png' ELSE 'deposit-proof.jpg' END
      ),
      160
    );

    INSERT INTO ludy_kernel.file (
      org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at
    )
    VALUES (
      v_lookup.org_id,
      p_proof_sha256,
      p_proof_storage_key,
      p_proof_generation,
      v_clean_filename,
      p_proof_content_type,
      p_proof_size_bytes::bigint,
      'sign_attachment',
      NULL,
      v_now
    )
    ON CONFLICT (org_id, sha256) DO NOTHING
    RETURNING id INTO v_proof_file_id;

    IF v_proof_file_id IS NULL THEN
      SELECT fl.id, fl.source
      INTO v_existing_file
      FROM ludy_kernel.file fl
      WHERE fl.org_id = v_lookup.org_id
        AND fl.sha256 = p_proof_sha256
      FOR UPDATE;

      IF NOT FOUND
         OR v_existing_file.source <> 'sign_attachment'
         OR EXISTS (
           SELECT 1
           FROM ludy_sign.envelope ce
           WHERE ce.org_id = v_lookup.org_id
             AND ce.source_kind IN ('hr_contract', 'meeting_minutes')
             AND (
               ce.source_file_id = v_existing_file.id
               OR ce.sealed_file_id = v_existing_file.id
               OR ce.certificate_file_id = v_existing_file.id
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.ca_signing_request r
                 WHERE r.org_id = ce.org_id
                   AND r.envelope_id = ce.id
                   AND r.pades_file_id = v_existing_file.id
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.field fld
                 WHERE fld.org_id = ce.org_id
                   AND fld.envelope_id = ce.id
                   AND fld.attachment_file_id = v_existing_file.id
               )
               OR EXISTS (
                 SELECT 1 FROM ludy_sign.envelope_document doc
                 WHERE doc.org_id = ce.org_id
                   AND doc.envelope_id = ce.id
                   AND doc.file_id = v_existing_file.id
               )
             )
         ) THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'FILE_SOURCE_CONFLICT',
          'httpStatus', 409,
          'message', 'File already exists under a different source in this organization'
        );
      END IF;
      v_proof_file_id := v_existing_file.id;
    END IF;
  END IF;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', v_env.id::text, true);
  BEGIN
    UPDATE ludy_sign.envelope_deposit ed
    SET signer_notice_at = v_now,
        signer_notice_note = v_clean_note,
        signer_proof_file_id = v_proof_file_id,
        signer_proof_filename = v_clean_filename,
        signer_proof_sha256 = p_proof_sha256,
        signer_ip_hash = v_ip_hash,
        updated_at = v_now
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id;
  EXCEPTION WHEN OTHERS THEN
    PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', '', true);
    RAISE;
  END;
  PERFORM pg_catalog.set_config('ludy.sign_deposit_notice', '', true);

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'deposit_notice_recorded',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'memoToken', v_deposit_row.memo_token,
      'hasNote', (v_clean_note IS NOT NULL),
      'hasProof', (v_proof_file_id IS NOT NULL),
      'proofSha256', p_proof_sha256
    ),
    v_ip_hash,
    NULL,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'deposit', ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id)
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_decline(
  p_token_sha256 text,
  p_reason text DEFAULT NULL,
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
  v_reason text := pg_catalog.left(NULLIF(pg_catalog.btrim(COALESCE(p_reason, '')), ''), 1000);
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_revoked integer := 0;
  v_actor_label text;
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

  -- Canonical lock order: envelope -> signer (ORDER BY id) -> signing_token (ORDER BY id) -> signing_otp (ORDER BY id).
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

  PERFORM 1
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.envelope_id = v_lookup.envelope_id
  ORDER BY tok.id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_lookup.org_id, v_signer.user_id)
     OR v_signer.status IN ('waiting', 'voided', 'expired')
     OR v_env.status IN ('draft', 'voided', 'expired')
     OR (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed') AND v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status IN ('signed', 'declined') OR v_env.status NOT IN ('sent', 'in_progress') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  IF v_signer.require_email_otp
     AND ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before declining'
    );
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

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);

  UPDATE ludy_sign.signer
  SET status = 'declined',
      declined_at = v_now,
      decline_reason = v_reason,
      signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
      signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_signer.id;

  UPDATE ludy_sign.envelope
  SET status = 'declined',
      declined_at = v_now,
      version = v_env.version + 1,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_env.id;

  UPDATE ludy_sign.signing_token tok
  SET revoked_at = v_now
  WHERE tok.org_id = v_lookup.org_id
    AND tok.envelope_id = v_env.id
    AND tok.revoked_at IS NULL
    AND tok.used_at IS NULL;
  GET DIAGNOSTICS v_revoked = ROW_COUNT;

  PERFORM 1
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id IN (
      SELECT s2.id
      FROM ludy_sign.signer s2
      WHERE s2.org_id = v_lookup.org_id
        AND s2.envelope_id = v_env.id
    )
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id IN (
      SELECT s2.id
      FROM ludy_sign.signer s2
      WHERE s2.org_id = v_lookup.org_id
        AND s2.envelope_id = v_env.id
    )
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  IF v_tok.in_person_host_user_id IS NOT NULL THEN
    PERFORM ludy_sign.public_append_event_with_host(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'signer_declined',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'reasonProvided', v_reason IS NOT NULL,
        'revokedTokens', v_revoked,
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
      'signer_declined',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object(
        'reasonProvided', v_reason IS NOT NULL,
        'revokedTokens', v_revoked
      ),
      v_ip_hash,
      v_ua,
      v_now
    );
  END IF;

  PERFORM ludy_sign.webhook_enqueue_internal(
    v_lookup.org_id,
    v_env.id,
    'sign.envelope.declined',
    'declined',
    v_now,
    v_signer.id,
    v_signer.signer_role,
    NULL,
    NULL,
    NULL,
    NULL
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'signerId', v_signer.id,
    'signerStatus', 'declined',
    'envelopeStatus', 'declined',
    'declinedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.public_add_comment(
  p_token_sha256 text,
  p_doc_index integer DEFAULT 1,
  p_page_number integer DEFAULT 1,
  p_quote_excerpt text DEFAULT NULL,
  p_body text DEFAULT '',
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
  v_doc_id uuid := NULL;
  v_doc_count integer := 0;
  v_doc_pages integer := 1;
  v_doc_index integer := COALESCE(p_doc_index, 1);
  v_page_number integer := COALESCE(p_page_number, 1);
  v_clean_body text;
  v_clean_quote text;
  v_signer_count integer := 0;
  v_env_count integer := 0;
  v_signer_identity_hash text;
  v_author_email_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_author_label text;
  v_actor_label text;
  v_comment_id uuid;
  v_created_at timestamptz;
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

  -- Canonical lock order: envelope -> signer -> signing_token.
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

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR NOT ludy_sign.signer_token_writer_allowed(v_lookup.org_id, v_signer.user_id)
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now)
     OR v_env.source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_tok.used_at IS NOT NULL OR v_signer.status NOT IN ('pending', 'viewed') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'already_used');
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF NOT v_signer.require_email_otp OR NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_REQUIRED',
      'httpStatus', 403,
      'message', 'Email OTP verification is required before commenting'
    );
  END IF;

  v_clean_body := pg_catalog.btrim(
    pg_catalog.regexp_replace(
      pg_catalog.replace(pg_catalog.replace(COALESCE(p_body, ''), E'\r\n', E'\n'), E'\r', E'\n'),
      E'[\\x00-\\x09\\x0B-\\x1F\\x7F]+',
      ' ',
      'g'
    )
  );
  IF v_clean_body IS NULL OR pg_catalog.char_length(v_clean_body) < 1 OR pg_catalog.char_length(v_clean_body) > 1000 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Comment body must be 1 to 1000 characters'
    );
  END IF;

  IF p_quote_excerpt IS NOT NULL THEN
    v_clean_quote := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(p_quote_excerpt, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_clean_quote IS NOT NULL AND pg_catalog.char_length(v_clean_quote) > 500 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Quote excerpt must not exceed 500 characters'
      );
    END IF;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_doc_count
  FROM ludy_sign.envelope_document ed
  WHERE ed.org_id = v_lookup.org_id
    AND ed.envelope_id = v_env.id;

  IF v_doc_count > 0 THEN
    SELECT ed.id, COALESCE(ed.page_count, 1)
    INTO v_doc_id, v_doc_pages
    FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.doc_index = v_doc_index;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Invalid document index'
      );
    END IF;
  ELSE
    IF v_doc_index <> 1 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'Invalid document index'
      );
    END IF;
    v_doc_pages := COALESCE(v_env.page_count, 1);
  END IF;

  IF v_page_number < 1 OR v_page_number > v_doc_pages OR v_page_number > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Page number is out of range for this document'
    );
  END IF;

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

  SELECT
    pg_catalog.count(*) FILTER (WHERE c.signer_id = v_signer.id AND c.signer_identity_hash = v_signer_identity_hash)::integer,
    pg_catalog.count(*)::integer
  INTO v_signer_count, v_env_count
  FROM ludy_sign.envelope_comment c
  WHERE c.org_id = v_lookup.org_id
    AND c.envelope_id = v_env.id
    AND c.author_type = 'signer';

  IF v_signer_count >= 10 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_COMMENT_LIMIT_REACHED',
      'httpStatus', 429,
      'message', 'Maximum 10 clause questions per signer reached'
    );
  END IF;

  IF v_env_count >= 20 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_COMMENT_LIMIT_REACHED',
      'httpStatus', 429,
      'message', 'Maximum 20 clause questions per envelope reached'
    );
  END IF;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_author_email_hash := CASE
    WHEN NULLIF(pg_catalog.btrim(COALESCE(v_signer.email, '')), '') IS NOT NULL THEN
      pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(
            v_lookup.org_id::text || '|' || pg_catalog.lower(pg_catalog.btrim(v_signer.email)),
            'UTF8'
          )
        ),
        'hex'
      )
    ELSE NULL
  END;
  v_author_label := pg_catalog.left(
    COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer'),
    200
  );

  INSERT INTO ludy_sign.envelope_comment (
    org_id,
    envelope_id,
    signer_id,
    parent_comment_id,
    document_id,
    doc_index,
    page_number,
    quote_excerpt,
    author_type,
    author_user_id,
    author_label,
    body,
    tainted,
    status,
    signer_identity_hash,
    author_email_hash,
    ip_hash,
    user_agent,
    created_at,
    updated_at
  )
  VALUES (
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    NULL,
    v_doc_id,
    v_doc_index,
    v_page_number,
    v_clean_quote,
    'signer',
    NULL,
    v_author_label,
    v_clean_body,
    true,
    'open',
    v_signer_identity_hash,
    v_author_email_hash,
    v_ip_hash,
    v_ua,
    v_now,
    v_now
  )
  RETURNING id, created_at
  INTO v_comment_id, v_created_at;

  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'comment_added',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'commentId', v_comment_id,
      'docIndex', v_doc_index,
      'pageNumber', v_page_number
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_lookup.org_id,
    'comment', pg_catalog.jsonb_build_object(
      'id', v_comment_id,
      'parentCommentId', NULL,
      'documentId', v_doc_id,
      'docIndex', v_doc_index,
      'pageNumber', v_page_number,
      'quoteExcerpt', v_clean_quote,
      'authorType', 'signer',
      'authorLabel', v_author_label,
      'body', v_clean_body,
      'status', 'open',
      'tainted', true,
      'createdAt', pg_catalog.to_char(v_created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'resolvedAt', NULL
    )
  );
END $$;

-- ---------------------------------------------------------------------------
-- 13. Least-privilege routine grants
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION
  ludy_sign.template_direct_link_sync_on_template(),
  ludy_sign.template_direct_link_sync_on_role(),
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_enabled(uuid),
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_direct_pdf_source(text, text),
  ludy_sign.public_direct_request_otp(text, text, text),
  ludy_sign.public_direct_verify_otp(text, text, text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, text, text),
  ludy_sign.public_hub_start(text, uuid, text, text, text, text, jsonb, text, text),
  ludy_sign.public_hub_start(text, uuid, text, text, text, text, text, text),
  ludy_sign.public_token_resolve(text, boolean),
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_pdf_source(text, uuid),
  ludy_sign.public_pdf_source(text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.correct_signer_recipient(uuid, uuid, text, text, text, text, boolean, timestamptz),
  ludy_sign.public_delegate(text, text, text, text, text, text, text),
  ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text),
  ludy_sign.template_role_guard(),
  ludy_sign.personal_erase_unsealed_signers(text, text),
  ludy_sign.mint_signing_token(uuid, uuid, text, timestamptz),
  ludy_sign.mint_in_person_signing_token(uuid, uuid, text, timestamptz),
  ludy_sign.signer_active_writer_guard(),
  ludy_sign.template_role_active_writer_guard(),
  ludy_sign.signer_token_writer_allowed(uuid, uuid),
  ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone),
  ludy_sign.public_attachment_preflight(text, uuid),
  ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text),
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text),
  ludy_sign.public_decline(text, text, text, text),
  ludy_sign.public_add_comment(text, integer, integer, text, text, text, text)
FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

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
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION '
      || 'ludy_sign.template_direct_link_sync_on_template(), '
      || 'ludy_sign.template_direct_link_sync_on_role(), '
      || 'ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean), '
      || 'ludy_sign.template_direct_link_enabled(uuid), '
      || 'ludy_sign.public_hub_list(text), '
      || 'ludy_sign.public_direct_resolve(text, text), '
      || 'ludy_sign.public_direct_pdf_source(text, text), '
      || 'ludy_sign.public_direct_request_otp(text, text, text), '
      || 'ludy_sign.public_direct_verify_otp(text, text, text, text), '
      || 'ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text), '
      || 'ludy_sign.public_direct_start(text, text, text, text, text, text, text), '
      || 'ludy_sign.public_hub_start(text, uuid, text, text, text, text, jsonb, text, text), '
      || 'ludy_sign.public_hub_start(text, uuid, text, text, text, text, text, text), '
      || 'ludy_sign.public_token_resolve(text, boolean), '
      || 'ludy_sign.public_record_view(text, text, text), '
      || 'ludy_sign.public_pdf_source(text, uuid), '
      || 'ludy_sign.public_pdf_source(text), '
      || 'ludy_sign.public_submit_context(text), '
      || 'ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb), '
      || 'ludy_sign.correct_signer_recipient(uuid, uuid, text, text, text, text, boolean, timestamptz), '
      || 'ludy_sign.public_delegate(text, text, text, text, text, text, text), '
      || 'ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text), '
      || 'ludy_sign.template_role_guard(), '
      || 'ludy_sign.personal_erase_unsealed_signers(text, text), '
      || 'ludy_sign.mint_signing_token(uuid, uuid, text, timestamptz), '
      || 'ludy_sign.mint_in_person_signing_token(uuid, uuid, text, timestamptz), '
      || 'ludy_sign.signer_active_writer_guard(), '
      || 'ludy_sign.template_role_active_writer_guard(), '
      || 'ludy_sign.signer_token_writer_allowed(uuid, uuid), '
      || 'ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone), '
      || 'ludy_sign.public_attachment_preflight(text, uuid), '
      || 'ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text), '
      || 'ludy_sign.public_deposit_qr_source(text), '
      || 'ludy_sign.public_deposit_notice_preflight(text), '
      || 'ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text), '
      || 'ludy_sign.public_decline(text, text, text, text), '
      || 'ludy_sign.public_add_comment(text, integer, integer, text, text, text, text) '
      || 'FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.template_direct_link_set_v3(uuid, boolean, boolean, text, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_rotate_v3(uuid, text, boolean, integer, timestamptz, boolean, boolean),
  ludy_sign.template_direct_link_enabled(uuid),
  ludy_sign.correct_signer_recipient(uuid, uuid, text, text, text, text, boolean, timestamptz),
  ludy_sign.mint_signing_token(uuid, uuid, text, timestamptz),
  ludy_sign.mint_in_person_signing_token(uuid, uuid, text, timestamptz),
  ludy_sign.public_mail_token_issue(uuid, uuid, uuid, timestamp with time zone, timestamp with time zone)
TO ludy_tenant;

GRANT EXECUTE ON FUNCTION
  ludy_sign.signer_token_writer_allowed(uuid, uuid)
TO ludy_worker;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_hub_list(text),
  ludy_sign.public_direct_resolve(text, text),
  ludy_sign.public_direct_pdf_source(text, text),
  ludy_sign.public_direct_request_otp(text, text, text),
  ludy_sign.public_direct_verify_otp(text, text, text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, jsonb, text, text),
  ludy_sign.public_direct_start(text, text, text, text, text, text, text),
  ludy_sign.public_hub_start(text, uuid, text, text, text, text, jsonb, text, text),
  ludy_sign.public_hub_start(text, uuid, text, text, text, text, text, text),
  ludy_sign.public_token_resolve(text, boolean),
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_pdf_source(text, uuid),
  ludy_sign.public_pdf_source(text),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.public_delegate(text, text, text, text, text, text, text),
  ludy_sign.api_key_create_draft_from_template(text, uuid, text, text, text, timestamptz, boolean, jsonb, jsonb, text, text),
  ludy_sign.personal_erase_unsealed_signers(text, text),
  ludy_sign.public_attachment_preflight(text, uuid),
  ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text),
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text),
  ludy_sign.public_decline(text, text, text, text),
  ludy_sign.public_add_comment(text, integer, integer, text, text, text, text)
TO ludy_app;
