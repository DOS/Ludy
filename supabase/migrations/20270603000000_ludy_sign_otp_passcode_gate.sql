-- SPDX-License-Identifier: AGPL-3.0-only
-- Enforce signer passcode verification gate inside 2-arg ludy_sign.public_request_otp(text, text)
-- and ludy_sign.public_verify_otp(text, text, text, text) (#10561).

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.org_app_on, ludy_kernel.mail_address_hash, ludy_kernel.mail_suppression, and queues transactional OTP mail in ludy_kernel.mail_message (#10561).
CREATE OR REPLACE FUNCTION ludy_sign.public_request_otp(
  p_token_sha256 text,
  p_message_id_domain text DEFAULT 'ludy.invalid'
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_exp timestamptz := v_now + interval '10 minutes';
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_email text;
  v_to_hash text;
  v_suppressed boolean := false;
  v_recent integer := 0;
  v_otp_id uuid;
  v_domain text := CASE WHEN p_message_id_domain IS NOT NULL AND pg_catalog.btrim(p_message_id_domain) ~ '^[A-Za-z0-9.-]{1,120}$'
    THEN pg_catalog.lower(pg_catalog.btrim(p_message_id_domain)) ELSE 'ludy.invalid' END;
  v_org_name text;
  v_doc_title text;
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

  -- Canonical lock order: envelope -> signer -> signing_token -> signing_otp.
  SELECT e.id, e.title, e.status, e.expires_at
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR SHARE;

  SELECT s.id, s.signer_role, s.email, s.require_email_otp, s.status, s.passcode_hash, s.passcode_verified_at
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.id, tok.expires_at, tok.used_at, tok.revoked_at
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.used_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR (v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL)
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF NOT v_signer.require_email_otp OR v_signer.email IS NULL OR v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_OTP_NOT_REQUIRED',
      'httpStatus', 409,
      'message', 'Email OTP verification is not required or already completed'
    );
  END IF;

  v_email := pg_catalog.lower(pg_catalog.btrim(v_signer.email));
  v_to_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_to_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SIGN_EMAIL_SUPPRESSED',
      'httpStatus', 422,
      'message', 'Signer email address is invalid or suppressed'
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
      'message', 'Signer email address is suppressed'
    );
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_recent
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id = v_signer.id
    AND o.created_at > v_now - interval '1 hour';

  IF v_recent >= 3 THEN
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
    AND o.signer_id = v_signer.id
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL
  ORDER BY o.id
  FOR UPDATE;

  UPDATE ludy_sign.signing_otp o
  SET invalidated_at = v_now
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id = v_signer.id
    AND o.verified_at IS NULL
    AND o.invalidated_at IS NULL;

  INSERT INTO ludy_sign.signing_otp (
    org_id, signer_id, signing_token_id, email, otp_sha256, expires_at, attempts, created_at
  )
  VALUES (
    v_lookup.org_id, v_signer.id, v_tok.id, v_email, NULL, LEAST(v_tok.expires_at, v_exp), 0, v_now
  )
  RETURNING id INTO v_otp_id;

  v_org_name := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_tenant.name, '[[:cntrl:]]+', ' ', 'g')), 200), ''), 'Ludy');
  v_doc_title := COALESCE(NULLIF(pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(v_env.title, '[[:cntrl:]]+', ' ', 'g')), 300), ''), 'Tai lieu');

  INSERT INTO ludy_kernel.mail_message (
    org_id, stream, source, source_id, template_key, to_address, to_hash,
    subject, payload, message_id_header, status, created_by
  )
  VALUES (
    v_lookup.org_id,
    'transactional',
    'sign.public.request_otp',
    v_otp_id,
    'sign.otp',
    v_email,
    v_to_hash,
    pg_catalog.left('Ma xac thuc ky tai lieu: ' || v_doc_title, 300),
    pg_catalog.jsonb_build_object(
      'lang', 'vi',
      'orgName', v_org_name,
      'signerId', v_signer.id::text,
      'otpId', v_otp_id::text,
      'docTitle', v_doc_title,
      'expiresAt', pg_catalog.to_char(LEAST(v_tok.expires_at, v_exp) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    ),
    '<' || pg_catalog.gen_random_uuid()::text || '@' || v_domain || '>',
    'queued',
    NULL
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'sent', true,
    'expiresInMinutes', 10,
    'maskedEmail', ludy_sign.mask_email(v_email)
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_request_otp(text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_request_otp(text, text) TO ludy_app;

-- migration-lint: cross-module reads ludy_kernel.tenant and ludy_kernel.org_app_on to gate OTP verification on passcode (#10561).
CREATE OR REPLACE FUNCTION ludy_sign.public_verify_otp(
  p_token_sha256 text,
  p_code text,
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
  v_otp record;
  v_otp_verified boolean := false;
  v_cand_hash text;
  v_next integer;
  v_locked boolean;
  v_ip_hash text;
  v_actor_label text;
  v_delivery_channel text;
  v_otp_channel text := 'email';
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  IF p_code IS NULL OR p_code !~ '^[0-9]{6}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'validation_error',
      'message', 'OTP code must be 6 digits'
    );
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Canonical lock order: envelope (FOR UPDATE for public_append_event) -> signer -> signing_token -> signing_otp.
  SELECT e.id, e.status, e.expires_at, e.source_sha256
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.id, s.signer_role, s.email, s.name, s.require_email_otp, s.status, s.passcode_hash, s.passcode_verified_at
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.id, tok.expires_at, tok.used_at, tok.revoked_at
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.used_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR (v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL)
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF NOT v_signer.require_email_otp OR v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object('ok', true, 'locked', false, 'attemptsRemaining', 5);
  END IF;

  SELECT o.id, o.otp_sha256, o.expires_at, o.attempts, o.invalidated_at
  INTO v_otp
  FROM ludy_sign.signing_otp o
  WHERE o.org_id = v_lookup.org_id
    AND o.signer_id = v_signer.id
    AND o.signing_token_id = v_tok.id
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
      pg_catalog.convert_to('crove:sign:otp:v1:' || v_signer.id::text || ':' || v_otp.id::text || ':' || p_code, 'UTF8')
    ),
    'hex'
  );

  IF v_cand_hash = v_otp.otp_sha256 THEN
    UPDATE ludy_sign.signing_otp
    SET verified_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_otp.id;

    UPDATE ludy_sign.signer
    SET otp_verified_at = v_now,
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    SELECT d.channel
    INTO v_delivery_channel
    FROM ludy_sign.messaging_delivery d
    WHERE d.org_id = v_lookup.org_id
      AND d.otp_id = v_otp.id
    ORDER BY d.created_at DESC
    LIMIT 1;

    IF v_delivery_channel = 'zns' THEN
      v_otp_channel := 'zns';
    ELSIF v_delivery_channel = 'sms' THEN
      v_otp_channel := 'sms_byo_webhook';
    ELSE
      v_otp_channel := 'email';
    END IF;

    v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
    v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
    v_actor_label := pg_catalog.left(v_actor_label, 254);

    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'signer_otp_verified',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object('otpId', v_otp.id::text, 'attempts', v_otp.attempts, 'otpChannel', v_otp_channel),
      v_ip_hash,
      p_user_agent,
      v_now
    );

    RETURN pg_catalog.jsonb_build_object(
      'ok', true,
      'locked', false,
      'attemptsRemaining', GREATEST(0, 5 - v_otp.attempts)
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

REVOKE ALL ON FUNCTION ludy_sign.public_verify_otp(text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_verify_otp(text, text, text, text) TO ludy_app;
