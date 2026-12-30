-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13954 (follow-up to #13922): expose non-secret countersigner receipt metadata
-- (hasCountersigner, countersignerRoleLabel) to /api/sign/view and /api/sign/submit AFTER
-- passcode and OTP gates pass, so cross-origin signers arriving from <orgSlug>.<base>/sign
-- do not depend on same-origin sessionStorage for their post-sign receipt.
-- Never returns countersigner name, email, phone, or user_id.

SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module reads ludy_kernel.tenant and calls ludy_kernel.org_app_on to enforce active-org and module-enabled gating on public countersigner receipt metadata (#13954).
CREATE OR REPLACE FUNCTION ludy_sign.public_countersigner_meta(p_token_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz;
  v_lookup record;
  v_env ludy_sign.envelope%ROWTYPE;
  v_signer ludy_sign.signer%ROWTYPE;
  v_tok ludy_sign.signing_token%ROWTYPE;
  v_tenant_status text;
  v_otp_verified boolean;
  v_external_count integer := 0;
  v_internal_count integer := 0;
  v_counter_role_label text := NULL;
  v_counter_status text := NULL;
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
    AND e.id = v_lookup.envelope_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT t.status
  INTO v_tenant_status
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant_status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.in_person_host_user_id IS NOT NULL
     OR v_signer.signer_role = 'cc'
     OR v_signer.user_id IS NOT NULL
     OR v_env.source_kind IN ('hr_contract', 'meeting_minutes')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR v_env.inspect_status IS DISTINCT FROM 'passed'
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  -- Enforce passcode and OTP gates identically to ludy_sign.public_record_view.
  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN NULL;
  END IF;

  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;
  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN NULL;
  END IF;

  IF NOT (
    (v_tok.used_at IS NULL AND v_signer.status IN ('pending', 'viewed'))
    OR (v_tok.used_at IS NOT NULL AND v_signer.status = 'signed')
  ) THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE s2.user_id IS NULL)::integer,
    pg_catalog.count(*) FILTER (WHERE s2.user_id IS NOT NULL)::integer,
    pg_catalog.max(s2.role_label) FILTER (WHERE s2.user_id IS NOT NULL),
    pg_catalog.max(s2.status) FILTER (WHERE s2.user_id IS NOT NULL)
  INTO v_external_count, v_internal_count, v_counter_role_label, v_counter_status
  FROM ludy_sign.signer s2
  WHERE s2.org_id = v_lookup.org_id
    AND s2.envelope_id = v_env.id
    AND s2.signer_role <> 'cc';

  IF v_external_count = 1
     AND v_internal_count = 1
     AND v_counter_status NOT IN ('signed', 'declined', 'voided', 'expired') THEN
    RETURN pg_catalog.jsonb_build_object(
      'hasCountersigner', true,
      'countersignerRoleLabel', NULLIF(pg_catalog.btrim(COALESCE(v_counter_role_label, '')), '')
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'hasCountersigner', false,
    'countersignerRoleLabel', NULL
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.public_countersigner_meta(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.public_countersigner_meta(text) TO ludy_app;
