-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #10369 (External Email API v1 Slice 2 + Email MCP read tools):
-- 1. Orgless SECURITY DEFINER procedures (ludy_app only) for /api/v1/email/* email:contacts endpoints:
--    - ludy_email.api_v1_contact_upsert: CRM party + normalized email contact_point upsert
--    - ludy_email.api_v1_subscription_record: attested api opt-in, double opt-in (queues confirmation mail),
--      or opt-out, strictly enforcing suppression refusal (never overriding PDPL erasure or spam complaint)
--    - ludy_email.api_v1_audience_members_mutate: static (kind = 'list') audience add/remove
--    - ludy_email.api_v1_sequence_enroll: approved active sequence enrollment for subscribed non-suppressed contacts
-- 2. Sealed-context SECURITY DEFINER reader (ludy_tenant only) for Email MCP read tool ludy_email_api_messages:
--    - ludy_email.mcp_api_v1_messages: returns aggregated counts and zero-PII status rows strictly for
--      source = 'email.api_v1' rows in the sealed MCP company grant's org (excludes HR, eSign, Finance, campaigns).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.api_v1_contact_upsert
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_contact_upsert(
  p_key_sha256 text,
  p_email text,
  p_name text,
  p_party_kind text,
  p_phone text,
  p_idempotency_key text,
  p_request_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_name text := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_name, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_phone text := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_phone, ''), '[[:cntrl:]]+', ' ', 'g')), '');
  v_phone_norm text := NULL;
  v_party_kind text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_party_kind, ''))), '');
  v_cp_id uuid := NULL;
  v_party_id uuid := NULL;
  v_party_created boolean := false;
  v_cp_created boolean := false;
  v_final_name text;
  v_final_kind text;
  v_final_phone text;
  v_party_email text;
  v_party_source_trust text;
  v_next_name text;
  v_next_phone text;
  v_next_email text;
  v_replay_party_id uuid;
  v_replay_cp_id uuid;
  v_replay_email text;
  v_audit_hash text;
  v_idem_response jsonb;
  v_response jsonb;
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
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  IF v_party_kind IS NOT NULL AND v_party_kind NOT IN ('person', 'organization') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'partyKind must be person or organization');
  END IF;

  IF v_name IS NOT NULL THEN
    IF v_name ~ '^[=+\-@]' THEN
      v_name := '''' || pg_catalog.left(v_name, 199);
    ELSIF pg_catalog.length(v_name) > 200 THEN
      v_name := pg_catalog.left(v_name, 200);
    END IF;
  END IF;

  IF v_phone IS NOT NULL THEN
    IF pg_catalog.length(v_phone) NOT BETWEEN 6 AND 40
       OR v_phone !~ '^[+0-9() .-]+$'
       OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid phone number');
    END IF;
    v_phone_norm := pg_catalog.lower(pg_catalog.btrim(v_phone));
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':contacts.upsert';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      v_replay_party_id := NULLIF(v_existing.response ->> 'partyId', '')::uuid;
      v_replay_cp_id := NULLIF(v_existing.response ->> 'contactPointId', '')::uuid;
      SELECT p.name, p.kind, p.phone
      INTO v_final_name, v_final_kind, v_final_phone
      FROM ludy_kernel.party p
      WHERE p.org_id = v_ak.org_id
        AND p.id = v_replay_party_id
        AND p.erased_at IS NULL;

      SELECT cp.value_norm
      INTO v_replay_email
      FROM ludy_kernel.contact_point cp
      WHERE cp.org_id = v_ak.org_id
        AND cp.id = v_replay_cp_id
        AND cp.erased_at IS NULL;

      RETURN pg_catalog.jsonb_build_object(
        'status', 'ok',
        'replayed', true,
        'response', pg_catalog.jsonb_build_object(
          'partyId', v_replay_party_id,
          'contactPointId', v_replay_cp_id,
          'email', v_replay_email,
          'name', v_final_name,
          'partyKind', v_final_kind,
          'phone', v_final_phone,
          'created', COALESCE((v_existing.response ->> 'created')::boolean, false),
          'contactPointCreated', COALESCE((v_existing.response ->> 'contactPointCreated')::boolean, false)
        )
      );
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_email.api_contact:' || v_ak.org_id::text || ':' || v_email, 0)
  );

  -- Match canonical lock ordering: party -> contact_point.
  SELECT cp.id, cp.party_id
  INTO v_cp_id, v_party_id
  FROM ludy_kernel.contact_point cp
  JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
  WHERE cp.org_id = v_ak.org_id
    AND cp.kind = 'email'
    AND cp.value_norm = v_email
    AND cp.erased_at IS NULL
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  ORDER BY cp.created_at ASC, cp.id ASC
  LIMIT 1;

  IF v_party_id IS NULL THEN
    SELECT p.id
    INTO v_party_id
    FROM ludy_kernel.party p
    WHERE p.org_id = v_ak.org_id
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  IF v_party_id IS NOT NULL THEN
    SELECT p.name, p.kind, p.phone, p.email, p.source_trust
    INTO v_final_name, v_final_kind, v_final_phone, v_party_email, v_party_source_trust
    FROM ludy_kernel.party p
    WHERE p.org_id = v_ak.org_id
      AND p.id = v_party_id
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    FOR NO KEY UPDATE;

    IF NOT FOUND THEN
      v_party_id := NULL;
      v_cp_id := NULL;
    END IF;
  END IF;

  IF v_cp_id IS NOT NULL THEN
    SELECT cp.id
    INTO v_cp_id
    FROM ludy_kernel.contact_point cp
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = v_cp_id
      AND cp.erased_at IS NULL
    FOR UPDATE;

    IF NOT FOUND THEN
      v_cp_id := NULL;
    END IF;
  END IF;

  IF v_party_id IS NULL THEN
    v_party_created := true;
    v_party_id := ludy_kernel.uuid_v7();
    v_final_kind := COALESCE(v_party_kind, 'person');
    v_final_name := COALESCE(v_name, pg_catalog.left(pg_catalog.split_part(v_email, '@', 1), 200));
    IF v_final_name ~ '^[=+\-@]' THEN
      v_final_name := '''' || pg_catalog.left(v_final_name, 199);
    END IF;
    v_final_phone := v_phone;

    INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, source_trust, created_at, updated_at)
    VALUES (v_ak.org_id, v_party_id, v_final_kind, v_final_name, v_email, v_final_phone, 'external', v_now, v_now);
  ELSE
    -- External API keys may update external-trust parties freely, but only fill NULL fields on trusted parties.
    v_next_name := CASE WHEN v_party_source_trust = 'external' THEN COALESCE(v_name, v_final_name) ELSE COALESCE(v_final_name, v_name) END;
    v_next_phone := CASE WHEN v_party_source_trust = 'external' THEN COALESCE(v_phone, v_final_phone) ELSE COALESCE(v_final_phone, v_phone) END;
    v_next_email := COALESCE(v_party_email, v_email);

    IF v_next_name IS DISTINCT FROM v_final_name
       OR v_next_phone IS DISTINCT FROM v_final_phone
       OR v_next_email IS DISTINCT FROM v_party_email THEN
      UPDATE ludy_kernel.party p
      SET name = v_next_name,
          phone = v_next_phone,
          email = v_next_email,
          phone_trust = CASE WHEN v_next_phone IS DISTINCT FROM p.phone THEN NULL ELSE p.phone_trust END,
          phone_source_conversation_id = CASE WHEN v_next_phone IS DISTINCT FROM p.phone THEN NULL ELSE p.phone_source_conversation_id END,
          email_trust = CASE WHEN v_next_email IS DISTINCT FROM p.email THEN NULL ELSE p.email_trust END,
          email_source_conversation_id = CASE WHEN v_next_email IS DISTINCT FROM p.email THEN NULL ELSE p.email_source_conversation_id END,
          version = p.version + 1,
          updated_at = v_now
      WHERE p.org_id = v_ak.org_id
        AND p.id = v_party_id
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
      RETURNING p.name, p.kind, p.phone INTO v_final_name, v_final_kind, v_final_phone;
    END IF;
  END IF;

  IF v_cp_id IS NULL THEN
    v_cp_created := true;
    v_cp_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
    VALUES (v_ak.org_id, v_cp_id, v_party_id, 'email', v_email, 'external', v_now, v_now);
  END IF;

  IF v_phone_norm IS NOT NULL AND v_final_phone IS NOT DISTINCT FROM v_phone AND NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.contact_point cp_phone
    WHERE cp_phone.org_id = v_ak.org_id
      AND cp_phone.party_id = v_party_id
      AND cp_phone.kind = 'phone'
      AND cp_phone.value_norm = v_phone_norm
      AND cp_phone.erased_at IS NULL
  ) THEN
    INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
    VALUES (v_ak.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_cp_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.contacts.upsert',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_cp_id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'partyId', v_party_id,
      'contactPointId', v_cp_id,
      'created', v_party_created,
      'contactPointCreated', v_cp_created
    )
  );

  v_idem_response := pg_catalog.jsonb_build_object(
    'partyId', v_party_id,
    'contactPointId', v_cp_id,
    'created', v_party_created,
    'contactPointCreated', v_cp_created
  );

  v_response := pg_catalog.jsonb_build_object(
    'partyId', v_party_id,
    'contactPointId', v_cp_id,
    'email', v_email,
    'name', v_final_name,
    'partyKind', v_final_kind,
    'phone', v_final_phone,
    'created', v_party_created,
    'contactPointCreated', v_cp_created
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.contacts.upsert', p_request_hash, v_idem_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_contact_upsert(text, text, text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_contact_upsert(text, text, text, text, text, text, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_contact_upsert(text, text, text, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.api_v1_subscription_record
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_subscription_record(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_hash text,
  p_contact_point_id uuid,
  p_email text,
  p_topic_id uuid,
  p_action text,
  p_basis text,
  p_evidence jsonb,
  p_consent_text_version text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_action text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_action, '')));
  v_basis text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_basis, '')));
  v_topic record;
  v_cp_id uuid;
  v_party_id uuid;
  v_email text;
  v_hash text;
  v_sup_reason text := NULL;
  v_version text;
  v_evidence jsonb;
  v_attested_origin text;
  v_consented_at text;
  v_meta_hash text;
  v_event_id uuid;
  v_sub_id uuid;
  v_sub_status text;
  v_cur_sub record;
  v_doi_recent integer := 0;
  v_token_recent integer := 0;
  v_today date := (pg_catalog.now() AT TIME ZONE 'UTC')::date;
  v_daily_cap integer := 1000;
  v_sent_today integer := 0;
  v_msg_id uuid := NULL;
  v_msg_hdr text;
  v_clean_org text;
  v_clean_topic text;
  v_clean_pref text;
  v_audit_hash text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.name AS org_name,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF v_action NOT IN ('opt_in', 'opt_out') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'action must be opt_in or opt_out');
  END IF;

  IF v_action = 'opt_in' AND v_basis NOT IN ('api', 'double_opt_in') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'opt_in basis must be api or double_opt_in');
  END IF;

  IF v_action = 'opt_out' THEN
    v_basis := 'api';
  END IF;

  IF p_contact_point_id IS NULL AND NULLIF(pg_catalog.btrim(COALESCE(p_email, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Either contactPointId or email is required');
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':subscriptions';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      v_replay_party_id := NULLIF(v_existing.response ->> 'partyId', '')::uuid;
      v_replay_cp_id := NULLIF(v_existing.response ->> 'contactPointId', '')::uuid;
      SELECT p.name, p.kind, p.phone
      INTO v_final_name, v_final_kind, v_final_phone
      FROM ludy_kernel.party p
      WHERE p.org_id = v_ak.org_id
        AND p.id = v_replay_party_id
        AND p.erased_at IS NULL;

      SELECT cp.value_norm
      INTO v_replay_email
      FROM ludy_kernel.contact_point cp
      WHERE cp.org_id = v_ak.org_id
        AND cp.id = v_replay_cp_id
        AND cp.erased_at IS NULL;

      RETURN pg_catalog.jsonb_build_object(
        'status', 'ok',
        'replayed', true,
        'response', pg_catalog.jsonb_build_object(
          'partyId', v_replay_party_id,
          'contactPointId', v_replay_cp_id,
          'email', v_replay_email,
          'name', v_final_name,
          'partyKind', v_final_kind,
          'phone', v_final_phone,
          'created', COALESCE((v_existing.response ->> 'created')::boolean, false),
          'contactPointCreated', COALESCE((v_existing.response ->> 'contactPointCreated')::boolean, false)
        )
      );
    END IF;
  END IF;

  -- Match shared topic -> party -> contact_point -> mail_suppression bucket lock order.
  PERFORM pg_catalog.pg_advisory_xact_lock_shared(
    pg_catalog.hashtextextended('ludy_email.topic:' || v_ak.org_id::text, 0)
  );

  IF p_topic_id IS NOT NULL THEN
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.id = p_topic_id
    FOR SHARE;
  ELSE
    SELECT tp.id, tp.name, tp.preference_text, tp.archived_at
    INTO v_topic
    FROM ludy_email.topic tp
    WHERE tp.org_id = v_ak.org_id
      AND tp.is_default = true
      AND tp.archived_at IS NULL
    ORDER BY tp.created_at ASC, tp.id ASC
    LIMIT 1
    FOR SHARE;
  END IF;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_NOT_FOUND', 'httpStatus', 404, 'message', 'Email topic not found');
  END IF;

  IF v_action = 'opt_in' AND v_topic.archived_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'TOPIC_ARCHIVED', 'httpStatus', 409, 'message', 'Email topic is archived');
  END IF;

  IF p_contact_point_id IS NOT NULL THEN
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = p_contact_point_id
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;
  ELSE
    v_email := pg_catalog.lower(pg_catalog.btrim(p_email));
    IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
    END IF;
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.kind = 'email'
      AND cp.value_norm = v_email
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    ORDER BY cp.created_at ASC, cp.id ASC
    LIMIT 1;
  END IF;

  IF v_cp_id IS NULL OR v_party_id IS NULL OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_ak.org_id
    AND p.id = v_party_id
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  SELECT cp.value_norm
  INTO v_email
  FROM ludy_kernel.contact_point cp
  WHERE cp.org_id = v_ak.org_id
    AND cp.id = v_cp_id
    AND cp.kind = 'email'
    AND cp.erased_at IS NULL
  FOR UPDATE;

  IF NOT FOUND OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_ak.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  v_version := ludy_email.normalize_consent_text_version(
    v_ak.org_id,
    COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_consent_text_version, '')), ''), 'v1')
  );
  v_meta_hash := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'metaHash', '')), '');
  IF v_meta_hash IS NOT NULL AND v_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid evidence metaHash');
  END IF;

  IF v_action = 'opt_in' THEN
    -- Strict assertNotSuppressedForOptIn priority: erasure -> complaint -> scope='all' -> any other active suppression.
    SELECT ms.reason
    INTO v_sup_reason
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = v_ak.org_id
      AND ms.to_hash = v_hash
      AND ms.lifted_at IS NULL
    ORDER BY
      CASE
        WHEN ms.reason = 'erasure' THEN 1
        WHEN ms.reason = 'complaint' THEN 2
        WHEN ms.scope = 'all' THEN 3
        ELSE 4
      END ASC
    LIMIT 1;

    IF v_sup_reason = 'erasure' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_ERASED_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address was erased under PDPL and cannot be opted in'
      );
    ELSIF v_sup_reason = 'complaint' THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'MAIL_COMPLAINT_REQUIRES_DOI',
        'httpStatus', 409,
        'message', 'This email address reported spam and cannot be opted in via API'
      );
    ELSIF v_sup_reason IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'CONTACT_SUPPRESSED',
        'httpStatus', 409,
        'message', 'This email address is currently suppressed (' || v_sup_reason || ')'
      );
    END IF;

    IF v_basis = 'api' THEN
      v_attested_origin := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'attestedOrigin', '')), '');
      v_consented_at := NULLIF(pg_catalog.btrim(COALESCE(p_evidence ->> 'consentedAt', '')), '');
      IF p_evidence IS NULL
         OR pg_catalog.jsonb_typeof(p_evidence) <> 'object'
         OR (p_evidence -> 'legalConfirmed') IS DISTINCT FROM 'true'::jsonb
         OR v_attested_origin IS NULL
         OR v_attested_origin NOT IN ('front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other') THEN
        RETURN pg_catalog.jsonb_build_object(
          'status', 'error',
          'code', 'CONSENT_ATTESTATION_REQUIRED',
          'httpStatus', 422,
          'message', 'basis=api opt_in requires structured attestation evidence (attestedOrigin and legalConfirmed=true)'
        );
      END IF;
      IF v_consented_at IS NOT NULL AND v_consented_at !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$' THEN
        RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid consentedAt ISO-8601 timestamp');
      END IF;

      v_evidence := pg_catalog.jsonb_build_object(
        'channel', 'api',
        'attestedOrigin', v_attested_origin,
        'attestedBasis', 'api',
        'consentTextVersion', v_version,
        'legalConfirmed', true
      );
      IF v_consented_at IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('consentedAt', v_consented_at);
      END IF;
      IF v_meta_hash IS NOT NULL THEN
        v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
      END IF;
      v_sub_status := 'subscribed';
    ELSE
      SELECT s.id, s.status, s.latest_event_id
      INTO v_cur_sub
      FROM ludy_email.subscription s
      WHERE s.org_id = v_ak.org_id
        AND s.contact_point_id = v_cp_id
        AND s.topic_id = v_topic.id
      FOR UPDATE;

      IF FOUND AND v_cur_sub.status = 'subscribed' THEN
        v_sub_id := v_cur_sub.id;
        v_event_id := v_cur_sub.latest_event_id;
        v_sub_status := 'subscribed';
      ELSE
        -- basis = 'double_opt_in': rate-limit DOI confirmation emails to 5/hour per (org, contact_point, topic).
        SELECT pg_catalog.count(*)::integer
        INTO v_doi_recent
        FROM ludy_email.consent_event ce
        WHERE ce.org_id = v_ak.org_id
          AND ce.contact_point_id = v_cp_id
          AND ce.topic_id = v_topic.id
          AND ce.action = 'opt_in'
          AND ce.basis = 'double_opt_in'
          AND ce.created_at > v_now - interval '1 hour';

        SELECT pg_catalog.count(*)::integer
        INTO v_token_recent
        FROM ludy_email.opt_in_token ot
        WHERE ot.org_id = v_ak.org_id
          AND ot.contact_point_id = v_cp_id
          AND ot.topic_id = v_topic.id
          AND ot.created_at > v_now - interval '1 hour';

        IF GREATEST(v_doi_recent, v_token_recent) >= 5 THEN
          RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'RATE_LIMITED', 'httpStatus', 429, 'message', 'Too many double opt-in confirmation requests for this contact and topic');
        END IF;

        -- Count double opt-in confirmation mails against the org's atomic UTC-day API send cap.
        SELECT COALESCE(ms.api_daily_send_cap, 1000)
        INTO v_daily_cap
        FROM ludy_email.marketing_setting ms
        WHERE ms.org_id = v_ak.org_id;
        v_daily_cap := COALESCE(v_daily_cap, 1000);

        INSERT INTO ludy_email.api_daily_usage (org_id, day, sent_count, updated_at)
        VALUES (v_ak.org_id, v_today, 0, v_now)
        ON CONFLICT (org_id, day) DO NOTHING;

        UPDATE ludy_email.api_daily_usage u
        SET sent_count = u.sent_count + 1,
            updated_at = v_now
        WHERE u.org_id = v_ak.org_id
          AND u.day = v_today
          AND u.sent_count < v_daily_cap
        RETURNING u.sent_count INTO v_sent_today;

        IF NOT FOUND THEN
          RETURN pg_catalog.jsonb_build_object(
            'status', 'error',
            'code', 'DAILY_CAP_EXCEEDED',
            'httpStatus', 429,
            'message', 'Organization daily email API send cap (' || v_daily_cap::text || ') reached'
          );
        END IF;

        v_evidence := pg_catalog.jsonb_build_object(
          'channel', 'api',
          'consentTextVersion', v_version
        );
        IF v_meta_hash IS NOT NULL THEN
          v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
        END IF;
        v_sub_status := 'pending';
      END IF;
    END IF;

    IF v_sub_id IS NULL THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_in', v_basis, 'api', v_evidence, v_now)
      RETURNING id INTO v_event_id;

      INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
      VALUES (v_ak.org_id, v_cp_id, v_topic.id, v_sub_status, v_event_id, v_now, v_now)
      ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
        SET status = EXCLUDED.status,
            latest_event_id = EXCLUDED.latest_event_id,
            updated_at = EXCLUDED.updated_at
      RETURNING id INTO v_sub_id;

      IF v_basis = 'double_opt_in' THEN
        v_clean_org := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_ak.org_name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Ludy'), 200);
        v_clean_topic := pg_catalog.left(COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.name, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 'Email'), 120);
        v_clean_pref := pg_catalog.left(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_topic.preference_text, ''), '[[:cntrl:]]+', ' ', 'g')), 500);
        v_msg_id := ludy_kernel.uuid_v7();
        v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
        INSERT INTO ludy_kernel.mail_message (
          org_id, id, stream, source, source_id, template_key, template_version,
          to_address, to_hash, subject, payload, message_id_header, status, created_by, created_at, updated_at
        )
        VALUES (
          v_ak.org_id,
          v_msg_id,
          'transactional',
          'email.api_v1.doi',
          v_event_id,
          'email.signup_confirm',
          1,
          v_email,
          v_hash,
          '[' || v_clean_org || '] Xác nhận đăng ký nhận email: ' || v_clean_topic,
          pg_catalog.jsonb_build_object(
            'contactPointId', v_cp_id,
            'topicId', v_topic.id,
            'orgName', v_clean_org,
            'topicName', v_clean_topic,
            'preferenceText', v_clean_pref,
            'source', 'api',
            'consentTextVersion', v_version
          ),
          v_msg_hdr,
          'queued',
          NULL,
          v_now,
          v_now
        );
      END IF;
    END IF;
  ELSE
    -- opt_out
    v_evidence := pg_catalog.jsonb_build_object(
      'channel', 'api',
      'consentTextVersion', v_version
    );
    IF v_meta_hash IS NOT NULL THEN
      v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', v_meta_hash);
    END IF;
    v_sub_status := 'unsubscribed';

    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'opt_out', 'api', 'api', v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_ak.org_id, v_cp_id, v_topic.id, 'unsubscribed', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at
    RETURNING id INTO v_sub_id;

    UPDATE ludy_email.opt_in_token
    SET consumed_at = v_now
    WHERE org_id = v_ak.org_id
      AND contact_point_id = v_cp_id
      AND topic_id = v_topic.id
      AND consumed_at IS NULL;
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_event_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.subscriptions.record',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_sub_id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'contactPointId', v_cp_id,
      'topicId', v_topic.id,
      'action', v_action,
      'basis', v_basis,
      'status', v_sub_status,
      'eventId', v_event_id,
      'confirmationQueued', v_msg_id IS NOT NULL
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'subscriptionId', v_sub_id,
    'contactPointId', v_cp_id,
    'topicId', v_topic.id,
    'action', v_action,
    'basis', v_basis,
    'status', v_sub_status,
    'eventId', v_event_id,
    'confirmationQueued', v_msg_id IS NOT NULL,
    'confirmationMessageId', v_msg_id
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.subscriptions.record', p_request_hash, v_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_subscription_record(text, text, text, uuid, text, uuid, text, text, jsonb, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. ludy_email.api_v1_audience_members_mutate
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_audience_members_mutate(
  p_key_sha256 text,
  p_audience_id uuid,
  p_op text,
  p_contact_point_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_op text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_op, '')));
  v_ids uuid[];
  v_party_ids uuid[];
  v_requested integer := 0;
  v_valid_count integer := 0;
  v_changed integer := 0;
  v_total integer := 0;
  v_aud record;
  v_added_by uuid;
  v_audit_hash text;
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
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_audience_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'AUDIENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Audience not found');
  END IF;

  IF v_op NOT IN ('add', 'remove') THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Operation must be add or remove');
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT x ORDER BY x)
  INTO v_ids
  FROM pg_catalog.unnest(COALESCE(p_contact_point_ids, ARRAY[]::uuid[])) AS x
  WHERE x IS NOT NULL;

  v_requested := COALESCE(pg_catalog.cardinality(v_ids), 0);
  IF v_requested < 1 OR v_requested > 100 THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'contactPointIds must contain between 1 and 100 UUIDs');
  END IF;

  SELECT a.id, a.kind, a.archived_at
  INTO v_aud
  FROM ludy_email.audience a
  WHERE a.org_id = v_ak.org_id
    AND a.id = p_audience_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'AUDIENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Audience not found');
  END IF;

  IF v_aud.archived_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'AUDIENCE_ARCHIVED', 'httpStatus', 409, 'message', 'Audience is archived');
  END IF;

  IF v_aud.kind <> 'list' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'AUDIENCE_LIST_REQUIRED', 'httpStatus', 422, 'message', 'Only static list audiences support direct member add/remove');
  END IF;

  IF v_op = 'add' THEN
    -- Lock target party -> contact_point rows in canonical ID order to prevent TOCTOU races with PDPL erasure.
    SELECT pg_catalog.array_agg(DISTINCT cp.party_id ORDER BY cp.party_id)
    INTO v_party_ids
    FROM ludy_kernel.contact_point cp
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = ANY (v_ids)
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL;

    IF v_party_ids IS NOT NULL THEN
      PERFORM p.id
      FROM ludy_kernel.party p
      WHERE p.org_id = v_ak.org_id
        AND p.id = ANY (v_party_ids)
      ORDER BY p.id
      FOR SHARE;
    END IF;

    PERFORM cp.id
    FROM ludy_kernel.contact_point cp
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = ANY (v_ids)
    ORDER BY cp.id
    FOR SHARE;

    SELECT pg_catalog.count(*)::integer
    INTO v_valid_count
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = ANY (v_ids)
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;

    IF v_valid_count <> v_requested THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'One or more email contact points were not found in this organization');
    END IF;

    v_added_by := COALESCE(v_ak.created_by, v_ak.key_id);
    WITH inserted AS (
      INSERT INTO ludy_email.audience_member (org_id, audience_id, contact_point_id, added_by, created_at)
      SELECT v_ak.org_id, p_audience_id, x, v_added_by, v_now
      FROM pg_catalog.unnest(v_ids) AS x
      ON CONFLICT (org_id, audience_id, contact_point_id) DO NOTHING
      RETURNING 1
    )
    SELECT pg_catalog.count(*)::integer INTO v_changed FROM inserted;
  ELSE
    WITH deleted AS (
      DELETE FROM ludy_email.audience_member m
      WHERE m.org_id = v_ak.org_id
        AND m.audience_id = p_audience_id
        AND m.contact_point_id = ANY (v_ids)
      RETURNING 1
    )
    SELECT pg_catalog.count(*)::integer INTO v_changed FROM deleted;
  END IF;

  IF v_changed > 0 THEN
    UPDATE ludy_email.audience a
    SET updated_at = v_now
    WHERE a.org_id = v_ak.org_id
      AND a.id = p_audience_id;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_total
  FROM ludy_email.audience_member m
  WHERE m.org_id = v_ak.org_id
    AND m.audience_id = p_audience_id;

  v_audit_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || p_audience_id::text || ':' || v_op || ':' || v_requested::text, 'UTF8')),
    'hex'
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.audiences.members.' || v_op,
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    p_audience_id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'audienceId', p_audience_id,
      'op', v_op,
      'requested', v_requested,
      'changed', v_changed,
      'totalMembers', v_total
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'response', pg_catalog.jsonb_build_object(
      'audienceId', p_audience_id,
      'op', v_op,
      'requested', v_requested,
      'changed', v_changed,
      'totalMembers', v_total
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_audience_members_mutate(text, uuid, text, uuid[]) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_audience_members_mutate(text, uuid, text, uuid[]) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_audience_members_mutate(text, uuid, text, uuid[]) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. ludy_email.api_v1_sequence_enroll
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.api_v1_sequence_enroll(
  p_key_sha256 text,
  p_idempotency_key text,
  p_request_hash text,
  p_sequence_id uuid,
  p_contact_point_id uuid,
  p_email text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_ctx_org uuid := ludy_kernel.ctx_org_id();
  v_ak record;
  v_idem_key text := NULLIF(pg_catalog.btrim(COALESCE(p_idempotency_key, '')), '');
  v_idem_actor text;
  v_existing record;
  v_seq record;
  v_first_delay_hours integer;
  v_cp_id uuid;
  v_party_id uuid;
  v_email text;
  v_hash text;
  v_sup_reason text := NULL;
  v_sub_status text := NULL;
  v_enr record;
  v_already_enrolled boolean := false;
  v_found_enr boolean := false;
  v_attempt integer := 0;
  v_next_send_at timestamptz;
  v_audit_hash text;
  v_response jsonb;
BEGIN
  IF p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT
    ak.org_id,
    ak.id AS key_id,
    ak.key_prefix,
    ak.scopes,
    t.status AS tenant_status,
    ludy_kernel.org_app_on(ak.org_id, 'email') AS app_on
  INTO v_ak
  FROM ludy_kernel.api_key ak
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

  IF NOT ('email:contacts' = ANY (v_ak.scopes)) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'forbidden');
  END IF;

  IF p_sequence_id IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Sequence not found');
  END IF;

  IF p_contact_point_id IS NULL AND NULLIF(pg_catalog.btrim(COALESCE(p_email, '')), '') IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Either contactPointId or email is required');
  END IF;

  IF v_idem_key IS NOT NULL THEN
    IF pg_catalog.length(v_idem_key) > 128 THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'IDEMPOTENCY_KEY_INVALID', 'httpStatus', 400, 'message', 'Idempotency-Key header must be 1 to 128 characters');
    END IF;
    IF p_request_hash IS NULL OR p_request_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'VALIDATION', 'httpStatus', 422, 'message', 'Invalid request digest');
    END IF;

    v_idem_actor := 'api_key:' || v_ak.key_id::text || ':sequences.enroll';
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('email.api_v1.idem:' || v_ak.org_id::text || ':' || v_idem_actor || ':' || v_idem_key, 0)
    );

    SELECT ik.request_sha256, ik.response
    INTO v_existing
    FROM ludy_kernel.idempotency_key ik
    WHERE ik.org_id = v_ak.org_id
      AND ik.actor_key = v_idem_actor
      AND ik.key = v_idem_key;

    IF FOUND THEN
      IF v_existing.request_sha256 IS DISTINCT FROM p_request_hash THEN
        RETURN pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      END IF;
      v_replay_party_id := NULLIF(v_existing.response ->> 'partyId', '')::uuid;
      v_replay_cp_id := NULLIF(v_existing.response ->> 'contactPointId', '')::uuid;
      SELECT p.name, p.kind, p.phone
      INTO v_final_name, v_final_kind, v_final_phone
      FROM ludy_kernel.party p
      WHERE p.org_id = v_ak.org_id
        AND p.id = v_replay_party_id
        AND p.erased_at IS NULL;

      SELECT cp.value_norm
      INTO v_replay_email
      FROM ludy_kernel.contact_point cp
      WHERE cp.org_id = v_ak.org_id
        AND cp.id = v_replay_cp_id
        AND cp.erased_at IS NULL;

      RETURN pg_catalog.jsonb_build_object(
        'status', 'ok',
        'replayed', true,
        'response', pg_catalog.jsonb_build_object(
          'partyId', v_replay_party_id,
          'contactPointId', v_replay_cp_id,
          'email', v_replay_email,
          'name', v_final_name,
          'partyKind', v_final_kind,
          'phone', v_final_phone,
          'created', COALESCE((v_existing.response ->> 'created')::boolean, false),
          'contactPointCreated', COALESCE((v_existing.response ->> 'contactPointCreated')::boolean, false)
        )
      );
    END IF;
  END IF;

  SELECT s.id, s.topic_id, s.status, s.approved_content_hash, s.approved_by, s.approved_at
  INTO v_seq
  FROM ludy_email.sequence s
  WHERE s.org_id = v_ak.org_id
    AND s.id = p_sequence_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_FOUND', 'httpStatus', 404, 'message', 'Sequence not found');
  END IF;

  IF v_seq.approved_content_hash IS NULL OR v_seq.approved_by IS NULL OR v_seq.approved_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_APPROVED', 'httpStatus', 409, 'message', 'Sequence must be human-approved before contacts can be enrolled');
  END IF;

  IF v_seq.status <> 'active' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_NOT_ACTIVE', 'httpStatus', 409, 'message', 'Sequence must be active before contacts can be enrolled');
  END IF;

  SELECT ss.delay_hours
  INTO v_first_delay_hours
  FROM ludy_email.sequence_step ss
  WHERE ss.org_id = v_ak.org_id
    AND ss.sequence_id = v_seq.id
  ORDER BY ss.step_order ASC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'SEQUENCE_HAS_NO_STEPS', 'httpStatus', 422, 'message', 'Sequence has no steps configured');
  END IF;

  IF p_contact_point_id IS NOT NULL THEN
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.id = p_contact_point_id
      AND cp.kind = 'email'
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL;
  ELSE
    v_email := pg_catalog.lower(pg_catalog.btrim(p_email));
    IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
      RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
    END IF;
    SELECT cp.id, cp.party_id, cp.value_norm
    INTO v_cp_id, v_party_id, v_email
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = v_ak.org_id
      AND cp.kind = 'email'
      AND cp.value_norm = v_email
      AND cp.erased_at IS NULL
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
    ORDER BY cp.created_at ASC, cp.id ASC
    LIMIT 1;
  END IF;

  IF v_cp_id IS NULL OR v_party_id IS NULL OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  PERFORM 1
  FROM ludy_kernel.party p
  WHERE p.org_id = v_ak.org_id
    AND p.id = v_party_id
    AND p.duplicate_of IS NULL
    AND p.erased_at IS NULL
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  SELECT cp.value_norm
  INTO v_email
  FROM ludy_kernel.contact_point cp
  WHERE cp.org_id = v_ak.org_id
    AND cp.id = v_cp_id
    AND cp.kind = 'email'
    AND cp.erased_at IS NULL
  FOR SHARE;

  IF NOT FOUND OR v_email IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_NOT_FOUND', 'httpStatus', 404, 'message', 'Email contact not found');
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);
  IF v_hash IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'INVALID_EMAIL', 'httpStatus', 422, 'message', 'Invalid email address');
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_ak.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  SELECT ms.reason
  INTO v_sup_reason
  FROM ludy_kernel.mail_suppression ms
  WHERE ms.org_id = v_ak.org_id
    AND ms.to_hash = v_hash
    AND ms.lifted_at IS NULL
  ORDER BY
    CASE
      WHEN ms.reason = 'erasure' THEN 1
      WHEN ms.reason = 'complaint' THEN 2
      WHEN ms.scope = 'all' THEN 3
      ELSE 4
    END ASC
  LIMIT 1;

  IF v_sup_reason = 'erasure' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_ERASED_SUPPRESSED', 'httpStatus', 409, 'message', 'This email address was erased under PDPL and cannot be enrolled');
  ELSIF v_sup_reason = 'complaint' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'MAIL_COMPLAINT_REQUIRES_DOI', 'httpStatus', 409, 'message', 'This email address reported spam and cannot be enrolled');
  ELSIF v_sup_reason IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('status', 'error', 'code', 'CONTACT_SUPPRESSED', 'httpStatus', 409, 'message', 'This email address is suppressed (' || v_sup_reason || ')');
  END IF;

  SELECT s.status
  INTO v_sub_status
  FROM ludy_email.subscription s
  WHERE s.org_id = v_ak.org_id
    AND s.contact_point_id = v_cp_id
    AND s.topic_id = v_seq.topic_id
  FOR SHARE;

  IF v_sub_status IS DISTINCT FROM 'subscribed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'CONTACT_NOT_SUBSCRIBED',
      'httpStatus', 409,
      'message', 'Contact must have an active subscribed status for the sequence topic before enrollment'
    );
  END IF;

  v_next_send_at := v_now + pg_catalog.make_interval(hours => v_first_delay_hours);

  FOR v_attempt IN 1..2 LOOP
    INSERT INTO ludy_email.sequence_enrollment (
      org_id, sequence_id, contact_point_id, status, current_step, next_send_at, enrolled_at, completed_at, stopped_at, updated_at
    )
    VALUES (
      v_ak.org_id, v_seq.id, v_cp_id, 'active', 0, v_next_send_at, v_now, NULL, NULL, v_now
    )
    ON CONFLICT (org_id, sequence_id, contact_point_id) WHERE status = 'active' DO NOTHING
    RETURNING id, status, current_step, next_send_at, enrolled_at INTO v_enr;

    IF FOUND THEN
      v_already_enrolled := false;
      v_found_enr := true;
      EXIT;
    END IF;

    SELECT e.id, e.status, e.current_step, e.next_send_at, e.enrolled_at
    INTO v_enr
    FROM ludy_email.sequence_enrollment e
    WHERE e.org_id = v_ak.org_id
      AND e.sequence_id = v_seq.id
      AND e.contact_point_id = v_cp_id
      AND e.status = 'active'
    LIMIT 1
    FOR SHARE;

    IF FOUND THEN
      v_already_enrolled := true;
      v_found_enr := true;
      EXIT;
    END IF;
  END LOOP;

  IF NOT v_found_enr THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'SEQUENCE_ENROLLMENT_CONFLICT',
      'httpStatus', 409,
      'message', 'Concurrent sequence enrollment update; please retry'
    );
  END IF;

  v_audit_hash := COALESCE(
    CASE WHEN p_request_hash IS NOT NULL AND p_request_hash ~ '^[0-9a-f]{64}$' THEN p_request_hash ELSE NULL END,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_ak.key_id::text || ':' || v_seq.id::text || ':' || v_cp_id::text, 'UTF8')), 'hex')
  );

  INSERT INTO ludy_kernel.audit_event (
    org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail
  )
  VALUES (
    v_ak.org_id,
    v_now,
    'system',
    NULL,
    'email.api_v1.sequences.enroll',
    ludy_kernel.uuid_v7(),
    'ok',
    NULL,
    v_enr.id,
    v_audit_hash,
    pg_catalog.jsonb_build_object(
      'apiKeyId', v_ak.key_id,
      'keyPrefix', v_ak.key_prefix,
      'sequenceId', v_seq.id,
      'contactPointId', v_cp_id,
      'enrollmentId', v_enr.id,
      'alreadyEnrolled', v_already_enrolled
    )
  );

  v_response := pg_catalog.jsonb_build_object(
    'enrollmentId', v_enr.id,
    'sequenceId', v_seq.id,
    'contactPointId', v_cp_id,
    'status', v_enr.status,
    'currentStep', v_enr.current_step,
    'nextSendAt', CASE WHEN v_enr.next_send_at IS NOT NULL THEN pg_catalog.to_char(v_enr.next_send_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
    'enrolledAt', pg_catalog.to_char(v_enr.enrolled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'alreadyEnrolled', v_already_enrolled
  );

  IF v_idem_key IS NOT NULL THEN
    INSERT INTO ludy_kernel.idempotency_key (org_id, actor_key, key, command, request_sha256, response, created_at)
    VALUES (v_ak.org_id, v_idem_actor, v_idem_key, 'email.api_v1.sequences.enroll', p_request_hash, v_response, v_now)
    ON CONFLICT (org_id, actor_key, key) DO NOTHING;
  END IF;

  RETURN pg_catalog.jsonb_build_object('status', 'ok', 'replayed', false, 'response', v_response);
END $$;

REVOKE ALL ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.api_v1_sequence_enroll(text, text, text, uuid, uuid, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 5. ludy_email.mcp_api_v1_messages (sealed company MCP read definer, ludy_tenant)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module partial index on ludy_kernel.mail_message for ludy_email.mcp_api_v1_messages 30-day counts
CREATE INDEX IF NOT EXISTS mail_message_api_v1_created_idx
  ON ludy_kernel.mail_message (org_id, created_at DESC, id DESC)
  WHERE source = 'email.api_v1';

CREATE OR REPLACE FUNCTION ludy_email.mcp_api_v1_messages(
  p_limit integer DEFAULT 20,
  p_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ctx jsonb := ludy_kernel.ctx_verified();
  v_org uuid;
  v_grant uuid;
  v_grantor uuid;
  v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50);
  v_status text := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_status, ''))), '');
  v_window_start timestamptz := pg_catalog.clock_timestamp() - interval '30 days';
  v_counts jsonb;
  v_messages jsonb;
  v_empty constant jsonb := pg_catalog.jsonb_build_object(
    'counts', pg_catalog.jsonb_build_object(
      'total', 0,
      'queued', 0,
      'sending', 0,
      'sent', 0,
      'delivered', 0,
      'bounced', 0,
      'complained', 0,
      'failed', 0,
      'suppressed', 0,
      'ambiguous', 0
    ),
    'messages', '[]'::jsonb
  );
BEGIN
  IF v_ctx IS NULL
     OR v_ctx ->> 'actor' IS DISTINCT FROM 'agent'
     OR v_ctx ->> 'kind' IS DISTINCT FROM 'mcp_company'
     OR v_ctx ->> 'org' IS NULL
     OR v_ctx ->> 'agent' IS NULL
     OR v_ctx ->> 'grantor' IS NULL THEN
    RETURN v_empty;
  END IF;

  v_org := (v_ctx ->> 'org')::uuid;
  v_grant := (v_ctx ->> 'agent')::uuid;
  v_grantor := (v_ctx ->> 'grantor')::uuid;

  IF NOT ludy_kernel.org_app_on(v_org, 'email') THEN
    RETURN v_empty;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = t.org_id
     AND m.user_id = v_grantor
     AND m.role IN ('owner', 'admin')
    JOIN ludy_kernel.agent_grant g
      ON g.org_id = t.org_id
     AND g.id = v_grant
     AND g.user_id = v_grantor
     AND g.kind = 'company'
     AND g.member_id IS NULL
     AND g.revoked_at IS NULL
     AND g.expires_at > pg_catalog.clock_timestamp()
     AND ('ludy.read' = ANY (g.scopes))
    WHERE t.org_id = v_org
      AND t.status = 'active'
  ) THEN
    RETURN v_empty;
  END IF;

  IF v_status IS NOT NULL AND v_status NOT IN ('queued', 'sending', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'ambiguous') THEN
    RETURN v_empty;
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'total', pg_catalog.count(*)::integer,
    'queued', pg_catalog.count(*) FILTER (WHERE mm.status = 'queued')::integer,
    'sending', pg_catalog.count(*) FILTER (WHERE mm.status = 'sending')::integer,
    'sent', pg_catalog.count(*) FILTER (WHERE mm.status = 'sent')::integer,
    'delivered', pg_catalog.count(*) FILTER (WHERE mm.status = 'delivered')::integer,
    'bounced', pg_catalog.count(*) FILTER (WHERE mm.status = 'bounced')::integer,
    'complained', pg_catalog.count(*) FILTER (WHERE mm.status = 'complained')::integer,
    'failed', pg_catalog.count(*) FILTER (WHERE mm.status = 'failed')::integer,
    'suppressed', pg_catalog.count(*) FILTER (WHERE mm.status = 'suppressed')::integer,
    'ambiguous', pg_catalog.count(*) FILTER (WHERE mm.status = 'ambiguous')::integer
  )
  INTO v_counts
  FROM ludy_kernel.mail_message mm
  WHERE mm.org_id = v_org
    AND mm.source = 'email.api_v1'
    AND mm.created_at >= v_window_start;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', sub.id,
        'status', sub.status,
        'templateKey', sub.template_key,
        'errorCode', sub.error_code,
        'createdAt', pg_catalog.to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'sentAt', CASE WHEN sub.sent_at IS NOT NULL THEN pg_catalog.to_char(sub.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') ELSE NULL END,
        'updatedAt', pg_catalog.to_char(sub.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      ORDER BY sub.created_at DESC, sub.id DESC
    ),
    '[]'::jsonb
  )
  INTO v_messages
  FROM (
    SELECT mm.id, mm.status, mm.template_key, mm.error_code, mm.created_at, mm.sent_at, mm.updated_at
    FROM ludy_kernel.mail_message mm
    WHERE mm.org_id = v_org
      AND mm.source = 'email.api_v1'
      AND (v_status IS NULL OR mm.status = v_status)
    ORDER BY mm.created_at DESC, mm.id DESC
    LIMIT v_limit
  ) sub;

  RETURN pg_catalog.jsonb_build_object(
    'counts', v_counts,
    'messages', v_messages
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.mcp_api_v1_messages(integer, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON FUNCTION ludy_email.mcp_api_v1_messages(integer, text) FROM %I',
      v_role
    );
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_email.mcp_api_v1_messages(integer, text) TO ludy_tenant;
