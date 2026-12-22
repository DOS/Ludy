-- SPDX-License-Identifier: AGPL-3.0-only
-- Atomic compare-and-swap update for CA connection 2FA OTP session persistence (#11552).
-- Ensures concurrent credential rotation or connection disablement cannot be overwritten
-- by an in-flight MISA 2FA OTP verification and never records a stale test state against
-- a rotated or disabled connection.

SET LOCAL lock_timeout = '2s';

CREATE OR REPLACE FUNCTION ludy_sign.ca_connection_update_session_cas(
  p_connection_id uuid,
  p_expected_key_id text,
  p_expected_secret_envelope text,
  p_new_key_id text,
  p_new_secret_envelope text,
  p_test_state text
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
  v_provider text;
  v_existing ludy_sign.ca_connection%ROWTYPE;
  v_row ludy_sign.ca_connection%ROWTYPE;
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

  IF p_connection_id IS NULL
     OR p_expected_key_id IS NULL
     OR pg_catalog.length(p_expected_key_id) = 0
     OR p_expected_secret_envelope IS NULL
     OR pg_catalog.length(p_expected_secret_envelope) = 0 THEN
    RAISE EXCEPTION 'CA_INVALID_INPUT' USING ERRCODE = '22023';
  END IF;

  IF p_test_state IS NULL OR p_test_state NOT IN (
    'works',
    'wrong_credentials',
    'api_not_enabled',
    'ip_not_allowed',
    'unreachable',
    'signing_needs_person',
    'usb_token_unsupported'
  ) THEN
    RAISE EXCEPTION 'CA_INVALID_TEST_STATE' USING ERRCODE = '22023';
  END IF;

  IF (p_new_key_id IS NULL) <> (p_new_secret_envelope IS NULL) THEN
    RAISE EXCEPTION 'CA_INVALID_SECRET_PAIR' USING ERRCODE = '22023';
  END IF;

  IF p_new_key_id IS NOT NULL THEN
    IF p_test_state <> 'works' THEN
      RAISE EXCEPTION 'CA_INVALID_SECRET_STATE' USING ERRCODE = '22023';
    END IF;
    IF pg_catalog.length(p_new_key_id) NOT BETWEEN 1 AND 128
       OR pg_catalog.length(p_new_secret_envelope) NOT BETWEEN 1 AND 16384
       OR p_new_key_id = 'disabled'
       OR p_new_secret_envelope = 'disabled' THEN
      RAISE EXCEPTION 'CA_INVALID_SECRET_VALUE' USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT c.provider INTO v_provider
  FROM ludy_sign.ca_connection c
  WHERE c.org_id = v_org AND c.id = p_connection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CA_CONNECTION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('sign.ca_connection:' || v_org::text || ':' || v_provider, 0)
  );

  SELECT * INTO v_existing
  FROM ludy_sign.ca_connection c
  WHERE c.org_id = v_org AND c.id = p_connection_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CA_CONNECTION_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_existing.status <> 'active' THEN
    RAISE EXCEPTION 'CA_CONNECTION_DISABLED' USING ERRCODE = '40001';
  END IF;

  IF v_existing.key_id IS DISTINCT FROM p_expected_key_id
     OR v_existing.secret_envelope IS DISTINCT FROM p_expected_secret_envelope THEN
    RAISE EXCEPTION 'CA_CONNECTION_SECRET_CONFLICT' USING ERRCODE = '40001';
  END IF;

  UPDATE ludy_sign.ca_connection
  SET key_id = COALESCE(p_new_key_id, key_id),
      secret_envelope = COALESCE(p_new_secret_envelope, secret_envelope),
      last_test_state = p_test_state,
      last_tested_at = v_now,
      updated_at = v_now
  WHERE org_id = v_org
    AND id = p_connection_id
    AND status = 'active'
    AND key_id = p_expected_key_id
    AND secret_envelope = p_expected_secret_envelope
  RETURNING * INTO v_row;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'CA_CONNECTION_SECRET_CONFLICT' USING ERRCODE = '40001';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_row.id,
    'provider', v_row.provider,
    'label', v_row.label,
    'certRef', v_row.cert_ref,
    'status', v_row.status,
    'lastTestState', v_row.last_test_state,
    'lastTestedAt', v_row.last_tested_at,
    'createdBy', v_row.created_by,
    'createdAt', v_row.created_at,
    'updatedAt', v_row.updated_at
  );
END $$;

REVOKE ALL ON FUNCTION ludy_sign.ca_connection_update_session_cas(uuid, text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_sign.ca_connection_update_session_cas(uuid, text, text, text, text, text)
  TO ludy_app, ludy_worker;
