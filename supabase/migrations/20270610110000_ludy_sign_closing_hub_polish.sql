-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 55C (Slice 196, #13136): Folded 1-link closing hub polish.
-- Adds:
--   1. ludy_sign.envelope_document.packet_role ('contract' | 'intro_deck' | 'appendix', default 'contract').
--   2. ludy_sign.envelope.seller_contact_json (explicit opt-in public seller contact allowlist; nullable).
--   3. ludy_sign.sanitize_seller_contact_json(jsonb) helper for fail-closed public allowlisting.
--   4. Restated ludy_sign.public_record_view(text, text, text) emitting packetRole/isReadOnly per doc
--      and sanitized sellerContact on non-confidential ready/already_completed views.
--   5. ludy_sign.public_quote_sign_bridge(uuid, uuid) and public_quote_sign_bridge_for_token(uuid, text)
--      returning ONLY safe envelope metadata plus optional non-token public hub path (ZERO bearer tokens).
-- Zero edits to ludy_crm.quote_link_view; idempotent; applied files stay untouched.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Columns and constraints on ludy_sign.envelope_document & ludy_sign.envelope
-- ---------------------------------------------------------------------------

ALTER TABLE ludy_sign.envelope_document
  ADD COLUMN IF NOT EXISTS packet_role text NOT NULL DEFAULT 'contract';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND r.relname = 'envelope_document'
      AND c.conname = 'envelope_document_packet_role_chk'
  ) THEN
    ALTER TABLE ludy_sign.envelope_document
      ADD CONSTRAINT envelope_document_packet_role_chk
      CHECK (packet_role IN ('contract', 'intro_deck', 'appendix'));
  END IF;
END $$;

ALTER TABLE ludy_sign.envelope
  ADD COLUMN IF NOT EXISTS seller_contact_json jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class r ON r.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = r.relnamespace
    WHERE n.nspname = 'ludy_sign'
      AND r.relname = 'envelope'
      AND c.conname = 'envelope_seller_contact_json_chk'
  ) THEN
    ALTER TABLE ludy_sign.envelope
      ADD CONSTRAINT envelope_seller_contact_json_chk
      CHECK (
        seller_contact_json IS NULL
        OR (
          pg_catalog.jsonb_typeof(seller_contact_json) = 'object'
          AND pg_catalog.octet_length(seller_contact_json::text) <= 2048
        )
      );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Strict allowlist sanitizer for public seller contact metadata
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.sanitize_seller_contact_json(p_raw jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_name text := NULL;
  v_role text := NULL;
  v_phone text := NULL;
  v_phone_digits text := NULL;
  v_raw_zalo text := NULL;
  v_zalo_url text := NULL;
  v_email text := NULL;
  v_out jsonb := '{}'::jsonb;
BEGIN
  IF p_raw IS NULL OR pg_catalog.jsonb_typeof(p_raw) <> 'object' THEN
    RETURN NULL;
  END IF;

  IF pg_catalog.jsonb_typeof(p_raw -> 'name') = 'string' THEN
    v_name := pg_catalog.left(NULLIF(pg_catalog.btrim(p_raw ->> 'name'), ''), 120);
    IF v_name IS NOT NULL AND v_name ~ '[[:cntrl:]]' THEN
      v_name := NULL;
    END IF;
  END IF;

  IF pg_catalog.jsonb_typeof(p_raw -> 'role') = 'string' THEN
    v_role := pg_catalog.left(NULLIF(pg_catalog.btrim(p_raw ->> 'role'), ''), 80);
    IF v_role IS NOT NULL AND v_role ~ '[[:cntrl:]]' THEN
      v_role := NULL;
    END IF;
  END IF;

  IF pg_catalog.jsonb_typeof(p_raw -> 'phone') = 'string' THEN
    v_phone := pg_catalog.left(NULLIF(pg_catalog.btrim(p_raw ->> 'phone'), ''), 32);
    IF v_phone IS NOT NULL THEN
      IF v_phone ~ '[[:cntrl:]]' OR v_phone !~ '^\+?[0-9 .()-]+$' THEN
        v_phone := NULL;
      ELSE
        v_phone_digits := pg_catalog.regexp_replace(v_phone, '[^0-9+]', '', 'g');
        IF v_phone_digits !~ '^\+?[0-9]{6,15}$' THEN
          v_phone := NULL;
          v_phone_digits := NULL;
        END IF;
      END IF;
    END IF;
  END IF;

  IF pg_catalog.jsonb_typeof(p_raw -> 'zaloUrl') = 'string' THEN
    v_raw_zalo := pg_catalog.left(NULLIF(pg_catalog.btrim(p_raw ->> 'zaloUrl'), ''), 120);
    IF v_raw_zalo IS NOT NULL AND v_raw_zalo !~ '[[:cntrl:]]' THEN
      IF v_raw_zalo ~ '^https://zalo\.me/[A-Za-z0-9._-]{3,64}$'
         AND pg_catalog.strpos(v_raw_zalo, '..') = 0 THEN
        v_zalo_url := v_raw_zalo;
      ELSIF v_raw_zalo ~ '^\+?[0-9 .()-]+$' THEN
        v_raw_zalo := pg_catalog.regexp_replace(v_raw_zalo, '[^0-9+]', '', 'g');
        v_raw_zalo := pg_catalog.regexp_replace(v_raw_zalo, '^\+84', '0');
        IF v_raw_zalo ~ '^0[35789][0-9]{8}$' THEN
          v_zalo_url := 'https://zalo.me/' || v_raw_zalo;
        END IF;
      END IF;
    END IF;
  ELSIF v_phone_digits IS NOT NULL THEN
    v_raw_zalo := pg_catalog.regexp_replace(v_phone_digits, '^\+84', '0');
    IF v_raw_zalo ~ '^0[35789][0-9]{8}$' THEN
      v_zalo_url := 'https://zalo.me/' || v_raw_zalo;
    END IF;
  END IF;

  IF pg_catalog.jsonb_typeof(p_raw -> 'email') = 'string' THEN
    v_email := pg_catalog.left(NULLIF(pg_catalog.btrim(p_raw ->> 'email'), ''), 254);
    IF v_email IS NOT NULL THEN
      IF v_email ~ '[[:cntrl:]]'
         OR v_email !~ '^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$'
         OR pg_catalog.strpos(v_email, '..') > 0 THEN
        v_email := NULL;
      END IF;
    END IF;
  END IF;

  IF v_role IS NULL AND v_phone IS NULL AND v_zalo_url IS NULL AND v_email IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_name IS NOT NULL THEN
    v_out := v_out || pg_catalog.jsonb_build_object('name', v_name);
  END IF;
  IF v_role IS NOT NULL THEN
    v_out := v_out || pg_catalog.jsonb_build_object('role', v_role);
  END IF;
  IF v_phone IS NOT NULL THEN
    v_out := v_out || pg_catalog.jsonb_build_object('phone', v_phone);
  END IF;
  IF v_zalo_url IS NOT NULL THEN
    v_out := v_out || pg_catalog.jsonb_build_object('zaloUrl', v_zalo_url);
  END IF;
  IF v_email IS NOT NULL THEN
    v_out := v_out || pg_catalog.jsonb_build_object('email', v_email);
  END IF;

  RETURN v_out;
END $$;

REVOKE ALL ON FUNCTION ludy_sign.sanitize_seller_contact_json(jsonb)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 3. Restate ludy_sign.public_record_view(text, text, text) verbatim from
--    20270602150000_ludy_sign_messaging_zns_sms.sql with packetRole/isReadOnly
--    and sanitized sellerContact on non-confidential views (#13136).
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module #13136 restate public_record_view preserving existing ludy_finance.payment_collection_intent lookup from 20270602150000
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
  v_seller_contact jsonb := NULL;
  v_msg_settings record;
  v_norm_phone text := NULL;
  v_sms_otp_available boolean := false;
  v_zns_otp_available boolean := false;
  v_masked_phone text := NULL;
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

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') AND v_env.seller_contact_json IS NOT NULL THEN
    v_seller_contact := ludy_sign.sanitize_seller_contact_json(v_env.seller_contact_json);
  END IF;

  IF v_signer.require_email_otp
     AND NOT v_otp_verified
     AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    v_norm_phone := ludy_sign.normalize_vn_mobile(v_signer.phone);
    IF v_norm_phone IS NOT NULL THEN
      SELECT ms.*
      INTO v_msg_settings
      FROM ludy_sign.messaging_settings ms
      WHERE ms.org_id = v_lookup.org_id;

      IF FOUND THEN
        v_zns_otp_available := (
          v_msg_settings.zns_enabled
          AND v_msg_settings.zns_channel_connection_id IS NOT NULL
          AND v_msg_settings.zns_otp_template_id IS NOT NULL
          AND v_msg_settings.zns_unit_cost_vnd > 0
          AND v_msg_settings.zns_monthly_cap_vnd > 0
          AND EXISTS (
            SELECT 1
            FROM ludy_kernel.channel_connection cc
            WHERE cc.org_id = v_lookup.org_id
              AND cc.id = v_msg_settings.zns_channel_connection_id
              AND cc.provider = 'zalo_oa'
              AND cc.status = 'active'
          )
        );
        v_sms_otp_available := (
          v_msg_settings.sms_enabled
          AND v_msg_settings.sms_webhook_url IS NOT NULL
          AND v_msg_settings.sms_credential_key_id IS NOT NULL
          AND v_msg_settings.sms_credential_ciphertext IS NOT NULL
          AND v_msg_settings.sms_monthly_cap > 0
        );
        IF v_zns_otp_available OR v_sms_otp_available THEN
          v_masked_phone := ludy_sign.mask_phone(v_norm_phone);
        END IF;
      END IF;
    END IF;
  END IF;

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
            ELSE NULL END,
          'paymentCollection', CASE
            WHEN ludy_kernel.org_app_on(v_lookup.org_id, 'finance') THEN (
              SELECT pg_catalog.jsonb_build_object(
                'provider', pc.provider,
                'status', pc.status,
                'amount', pg_catalog.trim_scale(pc.amount)::text,
                'currency', pc.currency,
                'paymentUrl', CASE WHEN pc.payment_url IS NOT NULL AND pc.payment_url LIKE 'https://%' THEN pc.payment_url ELSE NULL END,
                'qrData', pc.qr_data,
                'virtualAccountNumber', pc.virtual_account_number,
                'bankCode', pc.bank_code,
                'expiresAt', CASE WHEN pc.expires_at IS NOT NULL
                  THEN pg_catalog.to_char(pc.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END,
                'paidAt', CASE WHEN pc.paid_at IS NOT NULL
                  THEN pg_catalog.to_char(pc.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END
              )
              FROM ludy_finance.payment_collection_intent pc
              WHERE pc.org_id = v_lookup.org_id
                AND pc.reference_kind = 'deposit'
                AND pc.reference_id = i.memo_token
                AND pc.amount = i.amount
                AND (
                  pc.status = 'paid'
                  OR (
                    pc.status = 'pending'
                    AND i.status = 'pending'
                    AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
                  )
                )
              ORDER BY (pc.status = 'paid') DESC, pc.created_at DESC
              LIMIT 1
            )
            ELSE NULL
          END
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
        'maskedPhone', v_masked_phone,
        'smsOtpAvailable', v_sms_otp_available,
        'znsOtpAvailable', v_zns_otp_available,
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
        'maskedPhone', v_masked_phone,
        'smsOtpAvailable', v_sms_otp_available,
        'znsOtpAvailable', v_zns_otp_available,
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
      'installmentBank', v_installment_bank,
      'sellerContact', v_seller_contact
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
      'maskedPhone', v_masked_phone,
      'smsOtpAvailable', v_sms_otp_available,
      'znsOtpAvailable', v_zns_otp_available,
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
        'sourceSha256', d.source_sha256,
        'packetRole', d.packet_role,
        'isReadOnly', (d.packet_role = 'intro_deck')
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
        'sourceSha256', v_env.source_sha256,
        'packetRole', 'contract',
        'isReadOnly', false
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
    END,
    'sellerContact', v_seller_contact
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_record_view(text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_record_view(text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Strictly read-only public quote-to-sign bridge (ZERO bearer tokens)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION ludy_sign.public_quote_sign_bridge(
  p_org_id uuid,
  p_quote_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org_slug text;
  v_env record;
  v_direct_sign_path text := NULL;
BEGIN
  IF p_org_id IS NULL OR p_quote_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT t.slug
  INTO v_org_slug
  FROM ludy_kernel.tenant t
  WHERE t.org_id = p_org_id
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'sign');

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Strictly commercial crm_quote envelopes only (inherently excludes hr_contract and meeting_minutes).
  SELECT e.id, e.title, e.status, e.direct_link_id
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = p_org_id
    AND e.source_kind = 'crm_quote'
    AND e.source_id = p_quote_id
    AND e.status IN ('sent', 'in_progress', 'completed')
    AND (e.expires_at IS NULL OR e.expires_at > pg_catalog.now())
  ORDER BY (e.status IN ('sent', 'in_progress')) DESC, e.updated_at DESC, e.id DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Only emit a clickable path when an active, enabled, non-revoked, non-expired public hub link exists.
  -- NEVER emit a raw bearer signer token (/-/sign#<token>).
  IF v_env.direct_link_id IS NOT NULL
     AND v_org_slug IS NOT NULL
     AND v_org_slug ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
     AND EXISTS (
       SELECT 1
       FROM ludy_sign.template_direct_link tdl
       JOIN ludy_sign.template tpl
         ON tpl.org_id = tdl.org_id
        AND tpl.id = tdl.template_id
        AND tpl.archived_at IS NULL
        AND tpl.status = 'active'
        AND tpl.inspect_status = 'passed'
       WHERE tdl.org_id = p_org_id
         AND tdl.id = v_env.direct_link_id
         AND tdl.enabled = true
         AND tdl.revoked_at IS NULL
         AND tdl.listed_on_public_hub = true
         AND (tdl.expires_at IS NULL OR tdl.expires_at > pg_catalog.now())
         AND (tdl.max_uses IS NULL OR tdl.uses_count < tdl.max_uses)
     ) THEN
    v_direct_sign_path := '/-/sign/p/' || v_org_slug;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'envelopeTitle', pg_catalog.left(v_env.title, 300),
    'status', v_env.status,
    'directSignPath', v_direct_sign_path
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_quote_sign_bridge(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_quote_sign_bridge(uuid, uuid) TO ludy_app;

-- migration-lint: cross-module #13136 read ludy_crm.quote_link and ludy_crm.quote strictly to verify accepted quote status and resolve quote_id without modifying ludy_crm.quote_link_view
CREATE OR REPLACE FUNCTION ludy_sign.public_quote_sign_bridge_for_token(
  p_org_id uuid,
  p_quote_token text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_quote_id uuid;
  v_token_sha256 text;
BEGIN
  IF p_org_id IS NULL OR p_quote_token IS NULL OR p_quote_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  v_token_sha256 := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_quote_token, 'UTF8')), 'hex');

  SELECT l.quote_id
  INTO v_quote_id
  FROM ludy_crm.quote_link l
  JOIN ludy_crm.quote q
    ON q.org_id = l.org_id
   AND q.id = l.quote_id
  WHERE l.org_id = p_org_id
    AND l.token_sha256 = v_token_sha256
    AND l.revoked_at IS NULL
    AND l.expires_at > pg_catalog.now()
    AND q.status = 'accepted'
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN ludy_sign.public_quote_sign_bridge(p_org_id, v_quote_id);
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_quote_sign_bridge_for_token(uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_quote_sign_bridge_for_token(uuid, text) TO ludy_app;
