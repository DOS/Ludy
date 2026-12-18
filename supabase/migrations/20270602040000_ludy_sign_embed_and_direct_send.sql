-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 34B (Slice 100, #9930, Refs #3318): Embedded Signing SDK (iframe/CSP) & opt-in sign:send REST API (Gap A7).
--
-- 1. Reuses ludy_sign.brand_settings with opt-in columns (default off):
--    - embed_enabled boolean NOT NULL DEFAULT false
--    - embed_allowed_origins text[] NOT NULL DEFAULT ARRAY[]::text[] (max 10 strict HTTPS origins, no wildcards/paths/queries)
--    - api_direct_send_enabled boolean NOT NULL DEFAULT false
-- 2. Extends ludy_sign.api_key scopes CHECK constraint to allow 'sign:send' and gates api_key_insert so 'sign:send'
--    can only be minted when brand_settings.api_direct_send_enabled = true.
-- 3. Adds ludy_sign.api_key_send_envelope(text,uuid,text,text,text) (SECURITY DEFINER, ludy_app only) for
--    POST /api/v1/sign/envelopes/:id/send, enforcing sign:send scope, api_direct_send_enabled = true,
--    org_app_on('sign'), strict exclusion of hr_contract & meeting_minutes (opaque not_found), inspection/approval/signer
--    checks, atomic draft -> sent transition, HMAC-derived SHA-256 signing tokens, transactional mail outbox enqueue for
--    email delivery signers, and hash-chained signing_event logging.
-- 4. Adds ludy_sign.public_embed_frame_ancestors(text) (STABLE SECURITY DEFINER, ludy_app only) for /-/sign?embed=1&org=<slug>.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Opt-in embed and direct-send columns on ludy_sign.brand_settings
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_sign.brand_settings
  ADD COLUMN IF NOT EXISTS embed_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS embed_allowed_origins text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS api_direct_send_enabled boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'brand_settings_embed_origins_len_ck'
      AND conrelid = 'ludy_sign.brand_settings'::regclass
  ) THEN
    ALTER TABLE ludy_sign.brand_settings
      ADD CONSTRAINT brand_settings_embed_origins_len_ck
      CHECK (
        COALESCE(pg_catalog.array_ndims(embed_allowed_origins), 1) = 1
        AND COALESCE(pg_catalog.array_length(embed_allowed_origins, 1), 0) <= 10
        AND pg_catalog.array_position(embed_allowed_origins, NULL::text) IS NULL
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_sign.brand_settings_embed_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_origin text;
  v_port_text text;
  v_port integer;
BEGIN
  IF NEW.embed_allowed_origins IS NULL THEN
    RAISE EXCEPTION 'SIGN_INVALID_EMBED_ORIGIN' USING ERRCODE = '23514';
  END IF;
  IF COALESCE(pg_catalog.array_ndims(NEW.embed_allowed_origins), 1) <> 1
     OR COALESCE(pg_catalog.array_length(NEW.embed_allowed_origins, 1), 0) > 10 THEN
    RAISE EXCEPTION 'SIGN_TOO_MANY_EMBED_ORIGINS' USING ERRCODE = '23514';
  END IF;

  FOREACH v_origin IN ARRAY NEW.embed_allowed_origins LOOP
    IF v_origin IS NULL
       OR pg_catalog.length(v_origin) > 255
       OR v_origin !~ '^https://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$' THEN
      RAISE EXCEPTION 'SIGN_INVALID_EMBED_ORIGIN' USING ERRCODE = '23514';
    END IF;
    v_port_text := (pg_catalog.regexp_match(v_origin, ':([0-9]{1,5})$'))[1];
    IF v_port_text IS NOT NULL THEN
      IF pg_catalog.left(v_port_text, 1) = '0' THEN
        RAISE EXCEPTION 'SIGN_INVALID_EMBED_ORIGIN' USING ERRCODE = '23514';
      END IF;
      v_port := v_port_text::integer;
      IF v_port < 1 OR v_port > 65535 THEN
        RAISE EXCEPTION 'SIGN_INVALID_EMBED_ORIGIN' USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS a_brand_settings_embed_guard ON ludy_sign.brand_settings;
CREATE TRIGGER a_brand_settings_embed_guard
  BEFORE INSERT OR UPDATE OF embed_allowed_origins ON ludy_sign.brand_settings
  FOR EACH ROW
  EXECUTE FUNCTION ludy_sign.brand_settings_embed_guard();

-- ---------------------------------------------------------------------------
-- 2. Extend ludy_sign.api_key scopes CHECK constraint to include 'sign:send'
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_con record;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'ludy_sign.api_key'::regclass
      AND c.contype = 'c'
      AND pg_catalog.pg_get_constraintdef(c.oid) LIKE '%scopes%'
  LOOP
    EXECUTE pg_catalog.format('ALTER TABLE ludy_sign.api_key DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;

  ALTER TABLE ludy_sign.api_key
    ADD CONSTRAINT api_key_scopes_check
    CHECK (
      pg_catalog.cardinality(scopes) >= 1
      AND scopes <@ ARRAY['sign:read', 'sign:draft', 'sign:send']::text[]
    );
END $$;

-- ---------------------------------------------------------------------------
-- 3. Update ludy_sign.api_key_insert to gate 'sign:send' on api_direct_send_enabled
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant_member and ludy_kernel.org_app_on to enforce owner/admin RBAC and app gate (#9930).
CREATE OR REPLACE FUNCTION ludy_sign.api_key_insert(
  p_id uuid,
  p_name text,
  p_key_prefix text,
  p_key_sha256 text,
  p_scopes text[],
  p_expires_at timestamptz DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_now timestamptz := pg_catalog.now();
  v_name text := pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_name, ''), '[[:cntrl:]]+', ' ', 'g'));
  v_scopes text[];
  v_active_count integer := 0;
  v_direct_send_enabled boolean := false;
  v_row ludy_sign.api_key%ROWTYPE;
BEGIN
  IF v_org IS NULL OR v_actor IS DISTINCT FROM 'user' OR ludy_kernel.ctx_agent_id() IS NOT NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT ludy_kernel.org_app_on(v_org, 'sign') THEN
    RAISE EXCEPTION 'SIGN_APP_DISABLED' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF pg_catalog.length(v_name) < 1 OR pg_catalog.length(v_name) > 120 THEN
    RAISE EXCEPTION 'SIGN_API_KEY_INVALID_NAME' USING ERRCODE = '22023';
  END IF;
  IF p_key_prefix IS NULL OR p_key_prefix !~ '^ludy_sk_[A-Za-z0-9_-]{8,16}$' THEN
    RAISE EXCEPTION 'SIGN_API_KEY_INVALID_PREFIX' USING ERRCODE = '22023';
  END IF;
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'SIGN_API_KEY_INVALID_HASH' USING ERRCODE = '22023';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT s
    FROM pg_catalog.unnest(COALESCE(p_scopes, ARRAY[]::text[])) AS u(s)
    WHERE s IN ('sign:read', 'sign:draft', 'sign:send')
    ORDER BY s ASC
  )
  INTO v_scopes;

  IF pg_catalog.cardinality(v_scopes) < 1
     OR NOT (COALESCE(p_scopes, ARRAY[]::text[]) <@ ARRAY['sign:read', 'sign:draft', 'sign:send']::text[]) THEN
    RAISE EXCEPTION 'SIGN_API_KEY_INVALID_SCOPES' USING ERRCODE = '22023';
  END IF;

  IF 'sign:send' = ANY (v_scopes) THEN
    SELECT COALESCE(b.api_direct_send_enabled, false)
    INTO v_direct_send_enabled
    FROM ludy_sign.brand_settings b
    WHERE b.org_id = v_org;

    IF NOT COALESCE(v_direct_send_enabled, false) THEN
      RAISE EXCEPTION 'SIGN_API_DIRECT_SEND_DISABLED' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_expires_at IS NOT NULL AND p_expires_at <= v_now THEN
    RAISE EXCEPTION 'SIGN_API_KEY_INVALID_EXPIRY' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sign.api_key:' || v_org::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.api_key k
    WHERE k.org_id = v_org
      AND k.revoked_at IS NULL
      AND pg_catalog.lower(k.name) = pg_catalog.lower(v_name)
  ) THEN
    RAISE EXCEPTION 'SIGN_API_KEY_DUPLICATE_NAME' USING ERRCODE = '23505';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_active_count
  FROM ludy_sign.api_key k
  WHERE k.org_id = v_org
    AND k.revoked_at IS NULL
    AND (k.expires_at IS NULL OR k.expires_at > v_now);

  IF v_active_count >= 50 THEN
    RAISE EXCEPTION 'SIGN_API_KEY_LIMIT_REACHED' USING ERRCODE = '22023';
  END IF;

  INSERT INTO ludy_sign.api_key (
    org_id,
    id,
    name,
    key_prefix,
    key_sha256,
    scopes,
    created_by,
    expires_at,
    created_at,
    updated_at
  )
  VALUES (
    v_org,
    COALESCE(p_id, ludy_kernel.uuid_v7()),
    v_name,
    p_key_prefix,
    p_key_sha256,
    v_scopes,
    v_user,
    p_expires_at,
    v_now,
    v_now
  )
  RETURNING * INTO v_row;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'name', v_row.name,
    'keyPrefix', v_row.key_prefix,
    'scopes', pg_catalog.to_jsonb(v_row.scopes),
    'createdBy', v_row.created_by,
    'expiresAt', v_row.expires_at,
    'revokedAt', v_row.revoked_at,
    'lastUsedAt', v_row.last_used_at,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

-- ---------------------------------------------------------------------------
-- 4. Orgless SECURITY DEFINER: ludy_sign.api_key_send_envelope
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.org_app_on, ludy_kernel.mail_hash_key, ludy_kernel.mail_suppression and inserts transactional invite rows into ludy_kernel.mail_message (#9930).
CREATE OR REPLACE FUNCTION ludy_sign.api_key_send_envelope(
  p_key_sha256 text,
  p_envelope_id uuid,
  p_app_url text,
  p_ip_hash text,
  p_user_agent text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_brand record;
  v_env record;
  v_ipad bytea;
  v_opad bytea;
  v_signer record;
  v_min_order integer;
  v_active_count integer := 0;
  v_due_ids uuid[] := ARRAY[]::uuid[];
  v_signers_json jsonb := '[]'::jsonb;
  v_token_expires_at timestamptz;
  v_default_expiry timestamptz := v_now + interval '30 days';
  v_clean_app_url text := pg_catalog.rtrim(pg_catalog.btrim(COALESCE(p_app_url, '')), '/');
  v_embed_ready boolean := false;
  v_nonce text;
  v_msg text;
  v_mac bytea;
  v_raw_token text;
  v_token_hash text;
  v_signing_url text;
  v_embed_url text;
  v_to_email text;
  v_to_hash text;
  v_suppressed boolean;
  v_doc_count integer := 0;
  v_doc1_page_count integer := NULL;
  v_total_pages integer := 0;
  v_total_bytes bigint := 0;
  v_threshold_enabled boolean := false;
  v_doc_title text;
  v_domain text := 'mail.ludy.vn';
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
    t.name AS org_name,
    t.status AS tenant_status,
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

  IF NOT ('sign:send' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT
    b.api_direct_send_enabled,
    b.embed_enabled,
    b.embed_allowed_origins
  INTO v_brand
  FROM ludy_sign.brand_settings b
  WHERE b.org_id = v_ak.org_id;

  IF NOT FOUND OR NOT COALESCE(v_brand.api_direct_send_enabled, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'forbidden',
      'code', 'SIGN_API_DIRECT_SEND_DISABLED',
      'message', 'Direct send via API is disabled for this organization'
    );
  END IF;

  v_embed_ready := COALESCE(v_brand.embed_enabled, false)
    AND COALESCE(pg_catalog.array_length(v_brand.embed_allowed_origins, 1), 0) > 0;

  IF v_ak.last_used_at IS NULL OR v_ak.last_used_at < v_now - interval '30 seconds' THEN
    UPDATE ludy_sign.api_key
    SET last_used_at = v_now,
        updated_at = v_now
    WHERE org_id = v_ak.org_id AND id = v_ak.key_id;
  END IF;

  IF p_envelope_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'envelope_not_found');
  END IF;

  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_ak.org_id
    AND e.id = p_envelope_id
  FOR UPDATE;

  IF NOT FOUND OR v_env.source_kind IN ('hr_contract', 'meeting_minutes') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'envelope_not_found');
  END IF;

  IF v_env.status <> 'draft' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_ENVELOPE_NOT_DRAFT',
      'httpStatus', 409,
      'message', 'Only draft envelopes can be sent'
    );
  END IF;

  IF v_env.inspect_status <> 'passed' OR v_env.page_count IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DOCUMENT_NOT_INSPECTED',
      'httpStatus', 409,
      'message', 'Document must pass PDF inspection before sending'
    );
  END IF;

  IF v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_ENVELOPE_EXPIRED',
      'httpStatus', 409,
      'message', 'Envelope expiry timestamp is already in the past'
    );
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    COALESCE(pg_catalog.sum(ed.page_count), 0)::integer,
    COALESCE(pg_catalog.sum(f.size_bytes), 0)::bigint
  INTO v_doc_count, v_total_pages, v_total_bytes
  FROM ludy_sign.envelope_document ed
  JOIN ludy_kernel.file f
    ON f.org_id = ed.org_id
   AND f.id = ed.file_id
  WHERE ed.org_id = v_ak.org_id
    AND ed.envelope_id = v_env.id;

  IF v_doc_count > 5 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_PACKET_DOC_LIMIT',
      'httpStatus', 422,
      'message', 'A signing packet can contain at most 5 documents'
    );
  END IF;

  IF v_doc_count > 0 THEN
    SELECT ed.page_count
    INTO v_doc1_page_count
    FROM ludy_sign.envelope_document ed
    WHERE ed.org_id = v_ak.org_id
      AND ed.envelope_id = v_env.id
    ORDER BY ed.doc_index ASC, ed.id ASC
    LIMIT 1;

    IF EXISTS (
      SELECT 1
      FROM ludy_sign.envelope_document ed
      WHERE ed.org_id = v_ak.org_id
        AND ed.envelope_id = v_env.id
        AND (ed.inspect_status <> 'passed' OR ed.page_count IS NULL)
    ) THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_DOCUMENT_NOT_INSPECTED',
        'httpStatus', 409,
        'message', 'All packet documents must pass PDF inspection before sending'
      );
    END IF;
    IF v_total_pages > 200 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_PACKET_PAGE_LIMIT',
        'httpStatus', 422,
        'message', 'Total pages across packet documents exceed 200'
      );
    END IF;
    IF v_total_bytes > 26214400 THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'SIGN_PACKET_SIZE_LIMIT',
        'httpStatus', 422,
        'message', 'Total PDF size across packet documents exceeds 25 MiB'
      );
    END IF;
  END IF;

  IF v_env.approval_status IN ('pending', 'changes_requested')
     OR (
       v_env.approval_status = 'none'
       AND EXISTS (
         SELECT 1
         FROM ludy_sign.envelope_approval_step st
         WHERE st.org_id = v_ak.org_id
           AND st.envelope_id = v_env.id
           AND st.round = 0
           AND st.status = 'configured'
       )
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_APPROVAL_NOT_APPROVED',
      'httpStatus', 409,
      'message', 'Envelope must finish internal approval before sending'
    );
  END IF;

  -- Pre-approved envelopes require canonical UI send to verify live approval_content_hash against post-approval edits.
  IF v_env.approval_status = 'approved' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_APPROVAL_STALE',
      'httpStatus', 409,
      'message', 'Pre-approved envelopes must be sent from the Ludy UI to verify the approved content hash'
    );
  END IF;

  -- Fail closed on org approval threshold policy so high-value contracts cannot bypass owner/admin approval via REST API.
  SELECT COALESCE(rs.approval_threshold_enabled, false) AND rs.approval_threshold_vnd IS NOT NULL
  INTO v_threshold_enabled
  FROM ludy_sign.reminder_settings rs
  WHERE rs.org_id = v_ak.org_id
  ORDER BY rs.created_at ASC, rs.id ASC
  LIMIT 1;

  IF COALESCE(v_threshold_enabled, false) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_APPROVAL_THRESHOLD_REQUIRED',
      'httpStatus', 409,
      'message', 'Organization approval threshold policy is enabled; send this envelope from the Ludy UI'
    );
  END IF;

  -- Envelopes with deposit / payment collection must freeze their bank snapshot via canonical UI send.
  IF EXISTS (
    SELECT 1
    FROM ludy_sign.envelope_deposit edep
    WHERE edep.org_id = v_ak.org_id
      AND edep.envelope_id = v_env.id
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DEPOSIT_REQUIRES_UI_SEND',
      'httpStatus', 409,
      'message', 'Envelopes with deposit or payment collection must be sent from the Ludy UI'
    );
  END IF;

  -- Lock all signers in deterministic order.
  PERFORM 1
  FROM ludy_sign.signer s
  WHERE s.org_id = v_ak.org_id
    AND s.envelope_id = v_env.id
  ORDER BY s.id ASC
  FOR UPDATE;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.min(s.routing_order)
  INTO v_active_count, v_min_order
  FROM ludy_sign.signer s
  WHERE s.org_id = v_ak.org_id
    AND s.envelope_id = v_env.id
    AND s.signer_role <> 'cc';

  IF v_active_count < 1 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_NO_SIGNERS',
      'httpStatus', 409,
      'message', 'Envelope requires at least one signer or approver before sending'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.signer s
    WHERE s.org_id = v_ak.org_id
      AND s.envelope_id = v_env.id
      AND s.signer_role = 'signer'
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_sign.field f
        WHERE f.org_id = v_ak.org_id
          AND f.envelope_id = v_env.id
          AND f.signer_id = s.id
          AND f.field_type IN ('signature', 'stamp')
      )
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_SIGNATURE_FIELD_REQUIRED',
      'httpStatus', 409,
      'message', 'Every signer requires at least one signature or stamp field before sending'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    LEFT JOIN ludy_sign.envelope_document ed
      ON ed.org_id = f.org_id
     AND ed.envelope_id = f.envelope_id
     AND ed.id = f.document_id
    WHERE f.org_id = v_ak.org_id
      AND f.envelope_id = v_env.id
      AND f.document_id IS NOT NULL
      AND (v_doc_count = 0 OR ed.id IS NULL)
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_DOCUMENT_NOT_FOUND',
      'httpStatus', 404,
      'message', 'A field references an unknown packet document'
    );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    LEFT JOIN ludy_sign.envelope_document ed
      ON ed.org_id = f.org_id
     AND ed.envelope_id = f.envelope_id
     AND ed.id = f.document_id
    WHERE f.org_id = v_ak.org_id
      AND f.envelope_id = v_env.id
      AND f.page_number > CASE
        WHEN v_doc_count > 0 THEN COALESCE(ed.page_count, v_doc1_page_count)
        ELSE v_env.page_count
      END
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_FIELD_OUT_OF_BOUNDS',
      'httpStatus', 409,
      'message', 'A field references a page beyond the document page count'
    );
  END IF;

  -- Envelopes with conditional or formula field logic require canonical UI send to run validateSignFieldLogicGraph.
  IF EXISTS (
    SELECT 1
    FROM ludy_sign.field f
    WHERE f.org_id = v_ak.org_id
      AND f.envelope_id = v_env.id
      AND (
        f.field_key IS NOT NULL
        OR f.field_type = 'formula'
        OR f.condition_json IS NOT NULL
        OR f.formula_json IS NOT NULL
      )
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_INVALID_FIELD',
      'httpStatus', 409,
      'message', 'Envelopes with conditional or formula fields must be sent from the Ludy UI'
    );
  END IF;

  SELECT k.k_ipad, k.k_opad
  INTO v_ipad, v_opad
  FROM ludy_kernel.mail_hash_key k
  WHERE k.id = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'MAIL_HASH_KEY_MISSING' USING ERRCODE = '55000';
  END IF;

  UPDATE ludy_sign.envelope
  SET status = 'sent',
      sent_at = v_now,
      version = version + 1,
      updated_at = v_now,
      scheduled_send_at = NULL,
      scheduled_by = NULL,
      scheduled_content_hash = NULL
  WHERE org_id = v_ak.org_id
    AND id = v_env.id;

  IF v_env.expires_at IS NOT NULL AND v_env.expires_at < v_default_expiry THEN
    v_token_expires_at := v_env.expires_at;
  ELSE
    v_token_expires_at := v_default_expiry;
  END IF;

  v_doc_title := COALESCE(
    NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_env.title, ''), '[[:cntrl:]]+', ' ', 'g')), 200), ''),
    'Tai lieu ky ket'
  );

  FOR v_signer IN
    SELECT
      s.id,
      s.name,
      s.role_label,
      s.delivery_mode,
      s.email,
      s.user_id,
      s.routing_order,
      s.signer_role
    FROM ludy_sign.signer s
    WHERE s.org_id = v_ak.org_id
      AND s.envelope_id = v_env.id
      AND s.signer_role <> 'cc'
      AND (v_env.routing_mode = 'parallel' OR s.routing_order = v_min_order)
    ORDER BY s.routing_order ASC, s.created_at ASC, s.id ASC
  LOOP
    UPDATE ludy_sign.signer
    SET status = 'pending',
        updated_at = v_now
    WHERE org_id = v_ak.org_id
      AND id = v_signer.id;

    v_due_ids := pg_catalog.array_append(v_due_ids, v_signer.id);
    v_signing_url := NULL;
    v_embed_url := NULL;

    -- Match canonical sendDraftEnvelope:
    -- 1. Email delivery signers receive a queued transactional invite (mail worker mints the active token on delivery).
    -- 2. Link delivery external signers receive a one-time HMAC-derived signingUrl (and embedUrl when embed is enabled).
    IF v_signer.delivery_mode = 'email'
       AND v_signer.email IS NOT NULL
       AND ludy_sign.signer_token_writer_allowed(v_ak.org_id, v_signer.user_id) THEN
      v_to_email := pg_catalog.lower(pg_catalog.btrim(v_signer.email));
      v_to_hash := ludy_kernel.mail_address_hash(v_to_email);
      IF v_to_hash IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1
          FROM ludy_kernel.mail_suppression ms
          WHERE ms.org_id = v_ak.org_id
            AND ms.to_hash = v_to_hash
            AND ms.scope = 'all'
            AND ms.lifted_at IS NULL
        )
        INTO v_suppressed;

        INSERT INTO ludy_kernel.mail_message (
          org_id,
          stream,
          source,
          source_id,
          template_key,
          to_address,
          to_hash,
          subject,
          payload,
          message_id_header,
          status,
          created_by
        )
        VALUES (
          v_ak.org_id,
          'transactional',
          'sign.envelope.send',
          v_signer.id,
          'sign.invite',
          v_to_email,
          v_to_hash,
          pg_catalog.left(
            CASE WHEN v_signer.signer_role = 'approver' THEN 'Moi duyet: ' ELSE 'Moi ky: ' END || v_doc_title,
            300
          ),
          pg_catalog.jsonb_build_object(
            'lang', 'vi',
            'orgName', v_ak.org_name,
            'envelopeId', v_env.id::text,
            'signerId', v_signer.id::text,
            'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
            'docTitle', v_doc_title,
            'roleLabel', COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_signer.role_label, '[[:cntrl:]]+', ' ', 'g')), 120), ''), 'Nguoi ky'),
            'expiresAt', CASE WHEN v_env.expires_at IS NOT NULL
              THEN pg_catalog.to_char(v_env.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          ),
          '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
          CASE WHEN v_suppressed THEN 'suppressed' ELSE 'queued' END,
          NULL
        );
      END IF;
    ELSIF v_signer.user_id IS NULL THEN
      v_nonce := pg_catalog.gen_random_uuid()::text || ':' || pg_catalog.gen_random_uuid()::text;
      v_msg := 'ludy:sign:api-send-token:v1:' || v_ak.org_id::text || ':' || v_env.id::text || ':' || v_signer.id::text || ':' || v_nonce;
      v_mac := pg_catalog.sha256(v_opad OPERATOR(pg_catalog.||) pg_catalog.sha256(v_ipad OPERATOR(pg_catalog.||) pg_catalog.convert_to(v_msg, 'UTF8')));
      v_raw_token := pg_catalog.rtrim(pg_catalog.translate(pg_catalog.encode(v_mac, 'base64'), '+/', '-_'), '=');
      v_token_hash := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_raw_token, 'UTF8')), 'hex');

      INSERT INTO ludy_sign.signing_token (
        org_id,
        envelope_id,
        signer_id,
        token_sha256,
        expires_at,
        created_by,
        created_at
      )
      VALUES (
        v_ak.org_id,
        v_env.id,
        v_signer.id,
        v_token_hash,
        v_token_expires_at,
        v_ak.created_by,
        v_now
      );

      IF v_clean_app_url <> '' THEN
        v_signing_url := v_clean_app_url || '/-/sign#' || v_raw_token;
        IF v_embed_ready THEN
          v_embed_url := v_clean_app_url || '/-/sign?embed=1&org=' || v_ak.org_slug || '#' || v_raw_token;
        END IF;
      END IF;
    END IF;

    v_signers_json := v_signers_json || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'signerId', v_signer.id,
        'name', v_signer.name,
        'roleLabel', v_signer.role_label,
        'deliveryMode', v_signer.delivery_mode,
        'signingUrl', v_signing_url,
        'embedUrl', v_embed_url
      )
    );
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_ak.org_id, p_ip_hash);

  PERFORM ludy_sign.public_append_event(
    v_ak.org_id,
    v_env.id,
    NULL,
    'envelope_sent',
    'system',
    'api_key:' || v_ak.key_prefix,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object(
      'via', 'api_v1_send',
      'apiKeyId', v_ak.key_id::text,
      'routingMode', v_env.routing_mode,
      'activeSignerIds', pg_catalog.to_jsonb(v_due_ids)
    ),
    v_ip_hash,
    v_ua,
    v_now
  );

  PERFORM ludy_sign.webhook_enqueue_internal(
    v_ak.org_id,
    v_env.id,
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

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'envelopeId', v_env.id,
    'envelopeStatus', 'sent',
    'signers', v_signers_json
  );
END $$;

-- ---------------------------------------------------------------------------
-- 5. Orgless STABLE SECURITY DEFINER: ludy_sign.public_embed_frame_ancestors
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant and ludy_kernel.org_app_on to resolve org embed CSP frame-ancestors (#9930).
CREATE OR REPLACE FUNCTION ludy_sign.public_embed_frame_ancestors(
  p_org_slug text
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_slug text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_org_slug, '')));
  v_tenant record;
  v_brand record;
  v_origins text[];
BEGIN
  IF v_slug !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT t.org_id, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.slug = v_slug;

  IF NOT FOUND
     OR v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_tenant.org_id, 'sign') THEN
    RETURN NULL;
  END IF;

  SELECT b.embed_enabled, b.embed_allowed_origins
  INTO v_brand
  FROM ludy_sign.brand_settings b
  WHERE b.org_id = v_tenant.org_id;

  IF NOT FOUND OR NOT COALESCE(v_brand.embed_enabled, false) THEN
    RETURN NULL;
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT o
    FROM pg_catalog.unnest(COALESCE(v_brand.embed_allowed_origins, ARRAY[]::text[])) AS u(o)
    WHERE o IS NOT NULL
      AND pg_catalog.length(o) <= 255
      AND o ~ '^https://([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?::[0-9]{1,5})?$'
    ORDER BY o ASC
  )
  INTO v_origins;

  IF COALESCE(pg_catalog.array_length(v_origins, 1), 0) = 0 THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tenant.org_id,
    'origins', pg_catalog.to_jsonb(v_origins)
  );
END $$;

-- ---------------------------------------------------------------------------
-- 6. Grants (strictly ludy_app only for definers; revoke from PUBLIC & all roles)
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_sign.brand_settings_embed_guard(),
  ludy_sign.api_key_insert(uuid, text, text, text, text[], timestamptz),
  ludy_sign.api_key_send_envelope(text, uuid, text, text, text),
  ludy_sign.public_embed_frame_ancestors(text)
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
      'REVOKE ALL ON FUNCTION ludy_sign.brand_settings_embed_guard(), ludy_sign.api_key_insert(uuid, text, text, text, text[], timestamptz), ludy_sign.api_key_send_envelope(text, uuid, text, text, text), ludy_sign.public_embed_frame_ancestors(text) FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.api_key_insert(uuid, text, text, text, text[], timestamptz),
  ludy_sign.api_key_send_envelope(text, uuid, text, text, text),
  ludy_sign.public_embed_frame_ancestors(text)
TO ludy_app;
