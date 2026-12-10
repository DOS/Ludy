-- SPDX-License-Identifier: AGPL-3.0-only
-- eSign Wave 4B / Package J (Slice 28, #7839, Refs #3318, #3319, #7829):
-- Zalo-first signer passcode / access PIN with brute-force lockout, audit logging,
-- hardened signer_guard(), and fail-closed passcode gating across public sign definers.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Signer passcode columns on ludy_sign.signer
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_sign.signer
  ADD COLUMN IF NOT EXISTS passcode_hash text
    CHECK (passcode_hash IS NULL OR passcode_hash ~ '^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS passcode_hint text
    CHECK (passcode_hint IS NULL OR pg_catalog.length(passcode_hint) BETWEEN 1 AND 120),
  ADD COLUMN IF NOT EXISTS passcode_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS passcode_attempts integer NOT NULL DEFAULT 0
    CHECK (passcode_attempts >= 0),
  ADD COLUMN IF NOT EXISTS passcode_locked_until timestamptz;

-- ---------------------------------------------------------------------------
-- 2. Harden ludy_sign.signer_guard() for passcode columns
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant_member to preserve signer guard checks (#7839).
CREATE OR REPLACE FUNCTION ludy_sign.signer_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_actor text := ludy_kernel.ctx_actor_type();
  v_env_id uuid := COALESCE(OLD.envelope_id, NEW.envelope_id);
  v_org uuid := COALESCE(OLD.org_id, NEW.org_id);
  v_env_status text;
  v_env_approval_status text;
  v_env_sealed_file_id uuid;
  v_env_created_by uuid;
  v_env_expires_at timestamptz;
  v_erase_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.personal_erase_unsealed_signers(text,text)'::pg_catalog.regprocedure);
  v_correct_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.correct_signer_recipient(uuid,uuid,text,text,text,text,boolean,timestamptz)'::pg_catalog.regprocedure);
  v_cleanup_owner oid := (SELECT p.proowner FROM pg_catalog.pg_proc p WHERE p.oid = 'ludy_sign.cleanup_meeting_minutes_envelopes(uuid,uuid,boolean,uuid[])'::pg_catalog.regprocedure);
  v_cur_role oid := (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = CURRENT_USER);
BEGIN
  IF v_actor IS NULL OR v_actor = 'system' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.org_id IS DISTINCT FROM ludy_kernel.ctx_org_id() THEN
    RETURN NEW;
  END IF;
  SELECT e.status, e.approval_status, e.sealed_file_id, e.created_by, e.expires_at
  INTO v_env_status, v_env_approval_status, v_env_sealed_file_id, v_env_created_by, v_env_expires_at
  FROM ludy_sign.envelope e WHERE e.org_id = v_org AND e.id = v_env_id FOR SHARE;
  IF TG_OP = 'DELETE' THEN
    IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
       AND v_env_sealed_file_id IS NULL
       AND v_erase_owner IS NOT NULL
       AND v_cur_role = v_erase_owner
       AND pg_catalog.current_setting('ludy.sign_personal_erase', true) = OLD.org_id::text
       AND v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_org_id() = OLD.org_id
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id AND m.user_id = ludy_kernel.ctx_user_id() AND m.role = 'owner'
       ) THEN
      RETURN OLD;
    END IF;
    IF v_env_status IS DISTINCT FROM 'completed'
       AND v_env_sealed_file_id IS NULL
       AND v_cleanup_owner IS NOT NULL
       AND v_cur_role = v_cleanup_owner
       AND pg_catalog.current_setting('ludy.sign_meeting_cleanup', true) = OLD.org_id::text THEN
      RETURN OLD;
    END IF;
    IF v_env_status = 'draft' THEN
      IF v_env_approval_status IN ('pending', 'approved') THEN
        RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be removed while internal approval is pending or approved';
      END IF;
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_env_status IS DISTINCT FROM 'draft' THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers can only be added or removed while envelope is draft';
    END IF;
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be added while internal approval is pending or approved';
    END IF;
    IF NEW.status <> 'waiting' THEN
      RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501', DETAIL = 'new signers on a draft envelope must start in waiting status';
    END IF;
    IF NEW.token_last_reminded_at IS NOT NULL OR NEW.pre_expiry_reminded_at IS NOT NULL
       OR NEW.auto_reminder_count <> 0 OR NEW.last_auto_reminded_at IS NOT NULL
       OR NEW.viewed_at IS NOT NULL OR NEW.signed_at IS NOT NULL
       OR NEW.declined_at IS NOT NULL OR NEW.decline_reason IS NOT NULL OR NEW.otp_verified_at IS NOT NULL
       OR NEW.signature_kind IS NOT NULL OR NEW.signature_typed_text IS NOT NULL
       OR NEW.signer_user_agent IS NOT NULL OR NEW.signer_ip_hash IS NOT NULL
       OR NEW.consent_accepted_at IS NOT NULL
       OR NEW.delegated_from_name IS NOT NULL OR NEW.delegated_from_email IS NOT NULL
       OR NEW.delegation_reason IS NOT NULL OR NEW.delegation_count <> 0
       OR NEW.passcode_verified_at IS NOT NULL OR NEW.passcode_attempts <> 0
       OR NEW.passcode_locked_until IS NOT NULL THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE by tenant user
  IF (pg_catalog.to_jsonb(OLD) - ARRAY['updated_at']) IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['updated_at']) THEN
    RETURN NEW;
  END IF;
  IF (NEW.org_id, NEW.id, NEW.envelope_id, NEW.created_at) IS DISTINCT FROM (OLD.org_id, OLD.id, OLD.envelope_id, OLD.created_at) THEN
    RAISE EXCEPTION 'SIGNER_IMMUTABLE' USING ERRCODE = '42501';
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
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
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('draft', 'voided', 'expired', 'declined')
     AND v_env_sealed_file_id IS NULL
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
     AND NEW.name = 'Erased signer'
     AND NEW.email IS NULL
     AND NEW.phone IS NULL
     AND NEW.delivery_mode = 'link'
     AND NEW.require_email_otp = false
     AND NEW.token_last_reminded_at IS NULL
     AND NEW.pre_expiry_reminded_at IS NULL
     AND NEW.viewed_at IS NULL
     AND NEW.signed_at IS NULL
     AND NEW.declined_at IS NULL
     AND NEW.decline_reason IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.signature_kind IS NULL
     AND NEW.signature_typed_text IS NULL
     AND NEW.signer_user_agent IS NULL
     AND NEW.signer_ip_hash IS NULL
     AND NEW.consent_accepted_at IS NULL
     AND NEW.delegated_from_name IS NULL
     AND NEW.delegated_from_email IS NULL
     AND NEW.delegation_reason IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY[
       'name', 'email', 'phone', 'delivery_mode', 'require_email_otp',
       'token_last_reminded_at', 'pre_expiry_reminded_at', 'viewed_at', 'signed_at',
       'declined_at', 'decline_reason', 'otp_verified_at',
       'signature_kind', 'signature_typed_text', 'signer_user_agent', 'signer_ip_hash', 'consent_accepted_at',
       'delegated_from_name', 'delegated_from_email', 'delegation_reason', 'updated_at'
     ]) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress')
     AND v_correct_owner IS NOT NULL
     AND v_cur_role = v_correct_owner
     AND pg_catalog.current_setting('ludy.sign_correct_signer', true) = OLD.id::text
     AND v_actor = 'user'
     AND ludy_kernel.ctx_agent_id() IS NULL
     AND ludy_kernel.ctx_org_id() = OLD.org_id
     AND OLD.status IN ('waiting', 'pending', 'viewed')
     AND NEW.status = (CASE WHEN OLD.status = 'viewed' THEN 'pending' ELSE OLD.status END)
     AND NEW.viewed_at IS NULL
     AND NEW.otp_verified_at IS NULL
     AND NEW.token_last_reminded_at IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['name', 'email', 'phone', 'delivery_mode', 'require_email_otp', 'status', 'viewed_at', 'otp_verified_at', 'token_last_reminded_at', 'updated_at']) THEN
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress')
     AND (v_env_expires_at IS NULL OR v_env_expires_at > pg_catalog.now())
     AND OLD.status IN ('waiting', 'pending', 'viewed')
     AND OLD.pre_expiry_reminded_at IS NOT NULL
     AND NEW.pre_expiry_reminded_at IS NULL
     AND (pg_catalog.to_jsonb(OLD) - ARRAY['pre_expiry_reminded_at', 'updated_at'])
         IS NOT DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['pre_expiry_reminded_at', 'updated_at']) THEN
    IF v_actor = 'user'
       AND ludy_kernel.ctx_agent_id() IS NULL
       AND ludy_kernel.ctx_user_id() IS NOT NULL
       AND EXISTS (
         SELECT 1 FROM ludy_kernel.tenant_member m
         WHERE m.org_id = OLD.org_id
           AND m.user_id = ludy_kernel.ctx_user_id()
           AND m.role IN ('owner', 'admin', 'member')
           AND (m.role IN ('owner', 'admin') OR m.user_id = v_env_created_by)
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'SIGN_FORBIDDEN' USING ERRCODE = '42501', DETAIL = 'only the envelope creator, owner, or admin can reset pre-expiry reminder state';
  END IF;
  IF (NEW.pre_expiry_reminded_at, NEW.auto_reminder_count, NEW.last_auto_reminded_at,
      NEW.viewed_at, NEW.signed_at, NEW.declined_at, NEW.decline_reason, NEW.otp_verified_at,
      NEW.signature_kind, NEW.signature_typed_text, NEW.signer_user_agent, NEW.signer_ip_hash, NEW.consent_accepted_at,
      NEW.delegated_from_name, NEW.delegated_from_email, NEW.delegation_reason, NEW.delegation_count,
      NEW.passcode_verified_at, NEW.passcode_attempts, NEW.passcode_locked_until)
     IS DISTINCT FROM (OLD.pre_expiry_reminded_at, OLD.auto_reminder_count, OLD.last_auto_reminded_at,
      OLD.viewed_at, OLD.signed_at, OLD.declined_at, OLD.decline_reason, OLD.otp_verified_at,
      OLD.signature_kind, OLD.signature_typed_text, OLD.signer_user_agent, OLD.signer_ip_hash, OLD.consent_accepted_at,
      OLD.delegated_from_name, OLD.delegated_from_email, OLD.delegation_reason, OLD.delegation_count,
      OLD.passcode_verified_at, OLD.passcode_attempts, OLD.passcode_locked_until) THEN
    RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'signing evidence and delegation provenance columns are system-managed';
  END IF;
  IF v_env_status = 'draft' THEN
    IF v_env_approval_status IN ('pending', 'approved') THEN
      RAISE EXCEPTION 'ENVELOPE_APPROVAL_LOCKED' USING ERRCODE = '42501', DETAIL = 'signers cannot be updated while internal approval is pending or approved';
    END IF;
    IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at THEN
      RAISE EXCEPTION 'SIGNER_SYSTEM_ONLY' USING ERRCODE = '42501', DETAIL = 'reminder timestamp cannot be set while envelope is draft';
    END IF;
    IF (NEW.routing_order, NEW.role_label, NEW.name, NEW.email, NEW.phone, NEW.delivery_mode, NEW.require_email_otp, NEW.passcode_hash, NEW.passcode_hint, NEW.status)
       IS DISTINCT FROM (OLD.routing_order, OLD.role_label, OLD.name, OLD.email, OLD.phone, OLD.delivery_mode, OLD.require_email_otp, OLD.passcode_hash, OLD.passcode_hint, OLD.status) THEN
      IF NEW.status <> 'waiting' THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF v_env_status IN ('sent', 'in_progress', 'voided') THEN
    IF (pg_catalog.to_jsonb(OLD) - ARRAY['status', 'token_last_reminded_at', 'updated_at'])
       IS DISTINCT FROM (pg_catalog.to_jsonb(NEW) - ARRAY['status', 'token_last_reminded_at', 'updated_at']) THEN
      RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signer identity and delivery cannot change after send';
    END IF;
    IF v_env_status = 'voided' THEN
      IF NEW.token_last_reminded_at IS DISTINCT FROM OLD.token_last_reminded_at
         OR NOT (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided') THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF NOT ((OLD.status = 'waiting' AND NEW.status = 'pending')
              OR (OLD.status IN ('waiting', 'pending', 'viewed') AND NEW.status = 'voided')) THEN
        RAISE EXCEPTION 'SIGNER_INVALID_TRANSITION' USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'ENVELOPE_FROZEN' USING ERRCODE = '42501', DETAIL = 'signers are frozen after envelope leaves active state';
END $$;

-- ---------------------------------------------------------------------------
-- 3. Public signer passcode verification definer (graduated from PENDING_CHECKED)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to enforce tenant/app gate on public passcode verification (#7839).
CREATE OR REPLACE FUNCTION ludy_sign.public_verify_passcode(
  p_token_sha256 text,
  p_derived_key_hex text,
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
  v_expected_hex text;
  v_attempts integer;
  v_next integer;
  v_locked boolean;
  v_locked_until timestamptz;
  v_parts text[];
  v_cand_bytes bytea;
  v_expected_bytes bytea;
  v_diff integer := 0;
  v_i integer;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_valid_state boolean := false;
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

  -- Canonical lock order: envelope -> signer -> signing_token.
  SELECT e.id, e.source_sha256, e.status, e.expires_at, e.direct_link_id, e.inspect_status, e.source_kind
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT
    s.id, s.signer_role, s.name, s.email, s.user_id, s.status,
    s.passcode_hash, s.passcode_verified_at, s.passcode_attempts, s.passcode_locked_until
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.id, tok.expires_at, tok.used_at, tok.revoked_at, tok.in_person_host_user_id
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

  v_valid_state := (
    (
      v_tok.used_at IS NULL
      AND v_signer.status IN ('pending', 'viewed')
      AND v_env.status IN ('sent', 'in_progress')
      AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now)
    )
    OR (
      v_env.direct_link_id IS NOT NULL
      AND v_env.status = 'draft'
      AND v_signer.status = 'waiting'
      AND v_signer.user_id IS NULL
      AND v_tok.used_at IS NULL
      AND v_tok.in_person_host_user_id IS NULL
      AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now)
    )
    OR (
      v_tok.used_at IS NOT NULL
      AND v_signer.status = 'signed'
      AND v_tok.in_person_host_user_id IS NULL
      AND v_env.status IN ('sent', 'in_progress', 'completed')
      AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    )
  );

  IF NOT v_valid_state THEN
    RETURN NULL;
  END IF;

  IF v_signer.passcode_hash IS NULL OR v_signer.passcode_verified_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'verified', true,
      'locked', false,
      'lockedUntil', NULL,
      'remainingAttempts', 5
    );
  END IF;

  IF p_derived_key_hex IS NULL OR p_derived_key_hex !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'validation_error', 'message', 'Invalid passcode verification payload');
  END IF;

  IF v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN
    RETURN pg_catalog.jsonb_build_object(
      'verified', false,
      'locked', true,
      'lockedUntil', v_signer.passcode_locked_until,
      'remainingAttempts', 0
    );
  END IF;

  IF v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until <= v_now THEN
    v_attempts := 0;
  ELSE
    v_attempts := COALESCE(v_signer.passcode_attempts, 0);
  END IF;

  v_expected_hex := pg_catalog.split_part(v_signer.passcode_hash, '$', 6);
  IF v_signer.passcode_hash !~ '^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$'
     OR v_expected_hex !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'verified', false,
      'locked', false,
      'lockedUntil', NULL,
      'remainingAttempts', GREATEST(0, 5 - v_attempts)
    );
  END IF;

  v_cand_bytes := pg_catalog.decode(p_derived_key_hex, 'hex');
  v_expected_bytes := pg_catalog.decode(v_expected_hex, 'hex');

  v_diff := 0;
  FOR v_i IN 0..31 LOOP
    v_diff := v_diff | (pg_catalog.get_byte(v_cand_bytes, v_i) # pg_catalog.get_byte(v_expected_bytes, v_i));
  END LOOP;

  v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
  v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
  v_actor_label := pg_catalog.left(v_actor_label, 254);

  IF v_diff = 0 THEN
    UPDATE ludy_sign.signer
    SET passcode_verified_at = v_now,
        passcode_attempts = 0,
        passcode_locked_until = NULL,
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    PERFORM ludy_sign.public_append_event(
      v_lookup.org_id,
      v_env.id,
      v_signer.id,
      'signer_passcode_verified',
      'signer',
      v_actor_label,
      v_env.source_sha256,
      pg_catalog.jsonb_build_object('attempts', v_attempts),
      v_ip_hash,
      v_ua,
      v_now
    );

    RETURN pg_catalog.jsonb_build_object(
      'verified', true,
      'locked', false,
      'lockedUntil', NULL,
      'remainingAttempts', 5
    );
  END IF;

  v_next := v_attempts + 1;
  v_locked := v_next >= 5;
  v_locked_until := CASE WHEN v_locked THEN v_now + interval '15 minutes' ELSE NULL END;

  UPDATE ludy_sign.signer
  SET passcode_attempts = v_next,
      passcode_locked_until = v_locked_until,
      updated_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_signer.id;

  PERFORM ludy_sign.public_append_event(
    v_lookup.org_id,
    v_env.id,
    v_signer.id,
    'signer_passcode_failed',
    'signer',
    v_actor_label,
    v_env.source_sha256,
    pg_catalog.jsonb_build_object('attempts', v_next, 'locked', v_locked),
    v_ip_hash,
    v_ua,
    v_now
  );

  RETURN pg_catalog.jsonb_build_object(
    'verified', false,
    'locked', v_locked,
    'lockedUntil', v_locked_until,
    'remainingAttempts', GREATEST(0, 5 - v_next)
  );
END $$;

-- ---------------------------------------------------------------------------
-- 4. Fail-closed passcode gating across existing public sign definers
-- ---------------------------------------------------------------------------

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate token resolution on passcode (#7839).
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
    s.passcode_hash,
    s.passcode_hint,
    s.passcode_verified_at,
    s.passcode_locked_until,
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

  IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'orgName', v_row.org_name,
      'branding', ludy_sign.org_branding_json(v_row.org_id),
      'tokenId', v_row.token_id,
      'envelopeId', v_row.envelope_id,
      'signerId', v_row.signer_id,
      'tokenUsed', v_row.token_used_at IS NOT NULL OR v_row.signer_status IN ('signed', 'declined'),
      'tokenExpiresAt', v_row.token_expires_at,
      'inPerson', v_row.in_person_host_user_id IS NOT NULL,
      'envelopeStatus', v_row.envelope_status,
      'signerStatus', v_row.signer_status,
      'signerRole', v_row.signer_role,
      'passcodeRequired', true,
      'passcodeSalt', CASE WHEN v_row.passcode_hash IS NOT NULL THEN pg_catalog.split_part(v_row.passcode_hash, '$', 5) ELSE NULL END,
      'passcodeHint', v_row.passcode_hint,
      'passcodeLockedUntil', CASE WHEN v_row.passcode_locked_until IS NOT NULL AND v_row.passcode_locked_until > v_now THEN v_row.passcode_locked_until ELSE NULL END,
      'title', v_row.title
    );
  END IF;

  v_otp_verified_at := ludy_sign.public_otp_verified_at_for_token(v_row.org_id, v_row.signer_id, v_row.token_id);

  RETURN pg_catalog.jsonb_build_object(
    'passcodeRequired', false,
    'passcodeHint', v_row.passcode_hint,
    'passcodeLockedUntil', NULL,
    'orgId', v_row.org_id,
    'orgName', v_row.org_name,
    'branding', ludy_sign.org_branding_json(v_row.org_id),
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate ceremony view on passcode (#7839).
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
    IF v_deposit IS NULL AND pg_catalog.jsonb_array_length(v_installments) = 0 THEN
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
    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate PDF source on passcode (#7839).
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
    s.passcode_hash,
    s.passcode_verified_at,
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
    IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object('orgId', v_row.org_id, 'otpRequired', false, 'passcodeRequired', true);
    END IF;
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

  IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'otpRequired', false,
      'passcodeRequired', true
    );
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate submit context on passcode (#7839).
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate signing submit on passcode (#7839).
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate signing decline on passcode (#7839).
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

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before declining'
    );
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate signing delegate on passcode (#7839).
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

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before delegating'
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
      passcode_verified_at = NULL,
      passcode_attempts = 0,
      passcode_locked_until = NULL,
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate public comments on passcode (#7839).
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

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before commenting'
    );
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate attachment preflight on passcode (#7839).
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
    s.passcode_hash,
    s.passcode_verified_at,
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

  IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'orgId', v_row.org_id,
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before uploading attachments'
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate attachment recording on passcode (#7839).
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

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before uploading attachments'
    );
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate deposit QR on passcode (#7839).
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
    s.passcode_hash,
    s.passcode_verified_at,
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

  IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_row.org_id,
      'otpRequired', false,
      'passcodeRequired', true
    );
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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate deposit notice preflight on passcode (#7839).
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
    s.passcode_hash,
    s.passcode_verified_at,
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

  IF v_row.passcode_hash IS NOT NULL AND v_row.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'ok',
      'orgId', v_row.org_id,
      'otpRequired', false,
      'passcodeRequired', true
    );
  END IF;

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

-- migration-lint: cross-module reads ludy_kernel.tenant, ludy_kernel.tenant_member, ludy_kernel.user_account, and ludy_kernel.org_app_on to gate deposit notice recording on passcode (#7839).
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

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'PASSCODE_REQUIRED',
      'httpStatus', 403,
      'message', 'Passcode verification is required before reporting transfer'
    );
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

-- ---------------------------------------------------------------------------
-- 5. Least-privilege grants
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION
  ludy_sign.signer_guard(),
  ludy_sign.public_verify_passcode(text, text, text, text),
  ludy_sign.public_token_resolve(text, boolean),
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_pdf_source(text, uuid),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.public_decline(text, text, text, text),
  ludy_sign.public_delegate(text, text, text, text, text, text, text),
  ludy_sign.public_add_comment(text, integer, integer, text, text, text, text),
  ludy_sign.public_attachment_preflight(text, uuid),
  ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text),
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text)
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
         ludy_sign.signer_guard(),
         ludy_sign.public_verify_passcode(text, text, text, text),
         ludy_sign.public_token_resolve(text, boolean),
         ludy_sign.public_record_view(text, text, text),
         ludy_sign.public_pdf_source(text, uuid),
         ludy_sign.public_submit_context(text),
         ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
         ludy_sign.public_decline(text, text, text, text),
         ludy_sign.public_delegate(text, text, text, text, text, text, text),
         ludy_sign.public_add_comment(text, integer, integer, text, text, text, text),
         ludy_sign.public_attachment_preflight(text, uuid),
         ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text),
         ludy_sign.public_deposit_qr_source(text),
         ludy_sign.public_deposit_notice_preflight(text),
         ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text)
       FROM %I',
      r.rolname
    );
  END LOOP;
END $$;

GRANT EXECUTE ON FUNCTION
  ludy_sign.public_verify_passcode(text, text, text, text),
  ludy_sign.public_token_resolve(text, boolean),
  ludy_sign.public_record_view(text, text, text),
  ludy_sign.public_pdf_source(text, uuid),
  ludy_sign.public_submit_context(text),
  ludy_sign.public_submit_evaluated(text, boolean, text, text, jsonb, text, text, text, jsonb),
  ludy_sign.public_decline(text, text, text, text),
  ludy_sign.public_delegate(text, text, text, text, text, text, text),
  ludy_sign.public_add_comment(text, integer, integer, text, text, text, text),
  ludy_sign.public_attachment_preflight(text, uuid),
  ludy_sign.public_record_attachment(text, uuid, text, text, integer, text, text, text, text, text),
  ludy_sign.public_deposit_qr_source(text),
  ludy_sign.public_deposit_notice_preflight(text),
  ludy_sign.public_record_deposit_notice(text, text, text, text, integer, text, text, text, text)
TO ludy_app;
