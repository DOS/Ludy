-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy HR (#11944, Stage 41 S41-1): Self-onboarding schema extensions, Global/VN adaptive
-- public preboarding view, and per-invite staging subject_key isolation on public submit:
-- 1) Add idempotent columns on `ludy_hr.preboarding_invite` (`emergency_contact`, `bank_name`,
--    `bank_routing_code`, `invite_kind`, `requested_fields`, `staging_subject_ref`) with
--    matching `ludy_tenant` column UPDATE grants and zero new tables or RLS changes.
-- 2) Update `ludy_hr.public_preboarding_view(text)` (same signature, `ludy_app`-only EXECUTE)
--    to return org `localizationPack`, `baseCurrency`, `inviteKind`, `requestedFields`,
--    strictly non-PII boolean `existingFieldFlags`, and employee `jobTitle` fallback.
-- 3) Update `ludy_hr.public_preboarding_submit(text, jsonb)` (same signature, `ludy_app`-only
--    EXECUTE) to seal PII under a dedicated staging `subject_key` (`preboarding_invite:<id>`)
--    whenever `employee_id IS NOT NULL`, persist `emergency_contact`, `bank_name`, and
--    `bank_routing_code`, and accept both VN (`2026-pdpl-v1`) and Global (`2026-global-privacy-v1`)
--    privacy notices without mutating `ludy_hr.payroll_employee`.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- 1. Additive columns and column grants on ludy_hr.preboarding_invite
-- ============================================================================
ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS emergency_contact text NULL
    CONSTRAINT preboarding_invite_emergency_contact_chk
    CHECK (
      emergency_contact IS NULL
      OR pg_catalog.length(pg_catalog.btrim(emergency_contact)) BETWEEN 3 AND 200
    );

ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS bank_name text NULL
    CONSTRAINT preboarding_invite_bank_name_chk
    CHECK (
      bank_name IS NULL
      OR pg_catalog.length(pg_catalog.btrim(bank_name)) BETWEEN 1 AND 120
    );

ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS bank_routing_code text NULL
    CONSTRAINT preboarding_invite_bank_routing_code_chk
    CHECK (
      bank_routing_code IS NULL
      OR pg_catalog.length(pg_catalog.btrim(bank_routing_code)) BETWEEN 2 AND 40
    );

ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS invite_kind text NOT NULL DEFAULT 'candidate'
    CONSTRAINT preboarding_invite_kind_chk
    CHECK (invite_kind IN ('candidate', 'employee_self_onboarding'));

UPDATE ludy_hr.preboarding_invite
   SET invite_kind = 'employee_self_onboarding'
 WHERE employee_id IS NOT NULL
   AND employee_id <> id
   AND candidate_id IS NULL
   AND invite_kind = 'candidate';

ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS requested_fields jsonb NULL
    CONSTRAINT preboarding_invite_requested_fields_chk
    CHECK (
      requested_fields IS NULL
      OR pg_catalog.jsonb_typeof(requested_fields) = 'array'
    );

ALTER TABLE ludy_hr.preboarding_invite
  ADD COLUMN IF NOT EXISTS staging_subject_ref text NULL
    CONSTRAINT preboarding_invite_staging_subject_ref_chk
    CHECK (
      staging_subject_ref IS NULL
      OR staging_subject_ref ~ '^preboarding_invite:[0-9a-f-]{36}$'
    );

GRANT UPDATE (
  emergency_contact,
  bank_name,
  bank_routing_code,
  requested_fields,
  staging_subject_ref
) ON TABLE ludy_hr.preboarding_invite TO ludy_tenant;

-- ============================================================================
-- 2. ludy_hr.public_preboarding_view(text)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.public_preboarding_view(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_rec record;
BEGIN
  IF v_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT
    pi.org_id,
    pi.id AS invite_id,
    pi.employee_id,
    t.name AS org_name,
    t.localization_pack,
    t.base_currency,
    le.name AS legal_entity_name,
    pi.invite_kind,
    pi.requested_fields,
    COALESCE(jo_offer.job_title, jo_open.title, e.job_title) AS job_title,
    pi.welcome_note,
    pi.expected_start_date,
    COALESCE(pi.display_name, c.display_name, e.display_name) AS display_name,
    (e.id IS NOT NULL AND e.birth_date IS NOT NULL) AS has_birth_date,
    (e.id IS NOT NULL AND NULLIF(pg_catalog.btrim(COALESCE(e.phone, '')), '') IS NOT NULL) AS has_phone,
    (e.id IS NOT NULL AND NULLIF(pg_catalog.btrim(COALESCE(e.address, '')), '') IS NOT NULL) AS has_address,
    (e.id IS NOT NULL AND NULLIF(pg_catalog.btrim(COALESCE(e.emergency_contact, '')), '') IS NOT NULL) AS has_emergency_contact,
    (e.id IS NOT NULL AND e.national_id_sealed IS NOT NULL) AS has_national_id,
    (e.id IS NOT NULL AND e.tax_code_sealed IS NOT NULL) AS has_tax_code,
    (e.id IS NOT NULL AND e.insurance_number_sealed IS NOT NULL) AS has_insurance_number,
    (
      e.id IS NOT NULL
      AND e.bank_account_sealed IS NOT NULL
      AND (
        COALESCE(t.localization_pack, 'vn') = 'global'
        OR NULLIF(pg_catalog.btrim(COALESCE(e.bank_code, '')), '') IS NOT NULL
      )
    ) AS has_bank_payout,
    pi.status,
    pi.expires_at
    INTO v_rec
    FROM ludy_hr.preboarding_invite pi
    JOIN ludy_kernel.tenant t ON t.org_id = pi.org_id
    JOIN ludy_kernel.legal_entity le ON le.org_id = pi.org_id AND le.id = pi.legal_entity_id
    LEFT JOIN ludy_hr.candidate c
      ON c.org_id = pi.org_id
     AND c.legal_entity_id = pi.legal_entity_id
     AND c.id = pi.candidate_id
    LEFT JOIN ludy_hr.job_offer jo_offer
      ON jo_offer.org_id = pi.org_id
     AND jo_offer.id = pi.job_offer_id
    LEFT JOIN ludy_hr.job_opening jo_open
      ON jo_open.org_id = pi.org_id
     AND jo_open.legal_entity_id = pi.legal_entity_id
     AND jo_open.id = COALESCE(jo_offer.opening_id, c.opening_id)
    LEFT JOIN ludy_hr.payroll_employee e
      ON e.org_id = pi.org_id
     AND e.legal_entity_id = pi.legal_entity_id
     AND e.id = pi.employee_id
   WHERE pi.token_hash = v_hash
     AND pi.status = 'pending'
     AND pi.expires_at > v_now
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr')
     AND (pi.candidate_id IS NULL OR (c.id IS NOT NULL AND c.erased_at IS NULL))
     AND (pi.employee_id IS NULL OR (e.id IS NOT NULL AND e.erased_at IS NULL AND e.status = 'active'));

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_rec.org_id,
    'inviteId', v_rec.invite_id,
    'employeeId', v_rec.employee_id,
    'orgName', v_rec.org_name,
    'legalEntityName', v_rec.legal_entity_name,
    'localizationPack', v_rec.localization_pack,
    'baseCurrency', v_rec.base_currency,
    'inviteKind', v_rec.invite_kind,
    'requestedFields', v_rec.requested_fields,
    'jobTitle', v_rec.job_title,
    'welcomeNote', v_rec.welcome_note,
    'expectedStartDate', CASE WHEN v_rec.expected_start_date IS NULL THEN NULL ELSE pg_catalog.to_char(v_rec.expected_start_date, 'YYYY-MM-DD') END,
    'displayName', v_rec.display_name,
    'existingFieldFlags', pg_catalog.jsonb_build_object(
      'hasBirthDate', v_rec.has_birth_date,
      'hasPhone', v_rec.has_phone,
      'hasAddress', v_rec.has_address,
      'hasEmergencyContact', v_rec.has_emergency_contact,
      'hasNationalId', v_rec.has_national_id,
      'hasTaxCode', v_rec.has_tax_code,
      'hasInsuranceNumber', v_rec.has_insurance_number,
      'hasBankPayout', v_rec.has_bank_payout
    ),
    'status', v_rec.status,
    'expiresAt', pg_catalog.to_char(v_rec.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_preboarding_view(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_preboarding_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_preboarding_view(text) TO ludy_app;

-- ============================================================================
-- 3. ludy_hr.public_preboarding_submit(text, jsonb)
-- ============================================================================
CREATE OR REPLACE FUNCTION ludy_hr.public_preboarding_submit(p_token_hash text, p_payload jsonb)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_hash text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_token_hash, '')));
  v_invite record;
  v_command_id uuid := ludy_kernel.uuid_v7();
  v_consent boolean;
  v_notice_version text;
  v_display_name text;
  v_email text;
  v_phone text;
  v_address text;
  v_emergency_contact text;
  v_birth_date date;
  v_bank_code text;
  v_bank_name text;
  v_bank_routing_code text;
  v_national_id_sealed text;
  v_tax_code_sealed text;
  v_insurance_number_sealed text;
  v_bank_account_sealed text;
  v_dependents jsonb;
  v_subject_id uuid;
  v_subject_key_id text;
  v_subject_wrapped bytea;
  v_subject_ref text;
  v_staging_subject_ref text := NULL;
  v_existing_subject_id uuid;
  v_has_sealed boolean;
BEGIN
  IF v_hash !~ '^[0-9a-f]{64}$'
     OR p_payload IS NULL
     OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  SELECT pi.*, COALESCE(t.localization_pack, 'vn') AS org_localization_pack
    INTO v_invite
    FROM ludy_hr.preboarding_invite pi
    JOIN ludy_kernel.tenant t ON t.org_id = pi.org_id
   WHERE pi.token_hash = v_hash
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'hr')
   FOR UPDATE OF pi;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_invite.status IN ('submitted', 'approved') THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_PREBOARDING_ALREADY_SUBMITTED',
      'httpStatus', 409,
      'message', 'This onboarding form has already been submitted'
    );
  END IF;

  IF v_invite.status <> 'pending' OR v_invite.expires_at <= v_now THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_invite.candidate_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM ludy_hr.candidate c
     WHERE c.org_id = v_invite.org_id
       AND c.legal_entity_id = v_invite.legal_entity_id
       AND c.id = v_invite.candidate_id
       AND c.erased_at IS NULL
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  IF v_invite.employee_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM ludy_hr.payroll_employee e
     WHERE e.org_id = v_invite.org_id
       AND e.legal_entity_id = v_invite.legal_entity_id
       AND e.id = v_invite.employee_id
       AND e.erased_at IS NULL
       AND e.status = 'active'
  ) THEN
    RETURN pg_catalog.jsonb_build_object('status', 'not_found');
  END IF;

  v_consent := CASE
    WHEN pg_catalog.jsonb_typeof(p_payload -> 'pdplConsentAccepted') = 'boolean'
    THEN (p_payload ->> 'pdplConsentAccepted')::boolean
    ELSE false
  END;
  v_notice_version := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'pdplNoticeVersion', '')), '');
  IF v_consent IS NOT TRUE
     OR v_notice_version IS NULL
     OR (
       v_invite.org_localization_pack = 'global'
       AND v_notice_version NOT IN ('2026-global-privacy-v1', '2026-pdpl-v1')
     )
     OR (
       v_invite.org_localization_pack <> 'global'
       AND v_notice_version <> '2026-pdpl-v1'
     ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'HR_PDPL_CONSENT_REQUIRED',
      'httpStatus', 422,
      'message', 'Privacy consent acceptance and a supported notice version are required before submitting'
    );
  END IF;

  v_display_name := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'displayName', '')), '');
  IF v_display_name IS NULL OR pg_catalog.length(v_display_name) > 200 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'Valid displayName is required'
    );
  END IF;

  v_email := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')), '');
  v_phone := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'phone', '')), '');
  v_address := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'address', '')), '');
  v_emergency_contact := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'emergencyContact', '')), '');
  v_bank_code := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'bankCode', '')), '');
  v_bank_name := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'bankName', '')), '');
  v_bank_routing_code := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'bankRoutingCode', '')), '');

  IF v_emergency_contact IS NOT NULL AND (pg_catalog.length(v_emergency_contact) < 3 OR pg_catalog.length(v_emergency_contact) > 200) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'emergencyContact must be between 3 and 200 characters'
    );
  END IF;

  IF v_bank_name IS NOT NULL AND pg_catalog.length(v_bank_name) > 120 THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'bankName must be at most 120 characters'
    );
  END IF;

  IF v_bank_routing_code IS NOT NULL AND (pg_catalog.length(v_bank_routing_code) < 2 OR pg_catalog.length(v_bank_routing_code) > 40) THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'bankRoutingCode must be between 2 and 40 characters'
    );
  END IF;

  IF v_bank_code IS NOT NULL AND v_bank_code !~ '^[A-Za-z0-9._-]{2,20}$' THEN
    RETURN pg_catalog.jsonb_build_object(
      'status', 'error',
      'code', 'VALIDATION',
      'httpStatus', 422,
      'message', 'bankCode format is invalid'
    );
  END IF;

  IF NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'birthDate', '')), '') IS NOT NULL THEN
    BEGIN
      v_birth_date := (p_payload ->> 'birthDate')::date;
    EXCEPTION WHEN others THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'VALIDATION',
        'httpStatus', 422,
        'message', 'birthDate must be a valid YYYY-MM-DD date'
      );
    END;
  ELSE
    v_birth_date := NULL;
  END IF;

  v_national_id_sealed := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'nationalIdSealed', '')), '');
  v_tax_code_sealed := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'taxCodeSealed', '')), '');
  v_insurance_number_sealed := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'insuranceNumberSealed', '')), '');
  v_bank_account_sealed := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'bankAccountSealed', '')), '');

  IF (p_payload ? 'dependents') AND pg_catalog.jsonb_typeof(p_payload -> 'dependents') = 'array' THEN
    v_dependents := p_payload -> 'dependents';
  ELSE
    v_dependents := NULL;
  END IF;

  v_has_sealed := (
    v_national_id_sealed IS NOT NULL
    OR v_tax_code_sealed IS NOT NULL
    OR v_insurance_number_sealed IS NOT NULL
    OR v_bank_account_sealed IS NOT NULL
  );

  IF v_has_sealed THEN
    IF NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'subjectId', '')), '') IS NULL
       OR NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'subjectKeyId', '')), '') IS NULL
       OR NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'subjectWrappedKeyB64', '')), '') IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'BROKER_NOT_CONFIGURED',
        'httpStatus', 503,
        'message', 'Sensitive data sealing broker is not configured'
      );
    END IF;

    v_subject_id := (p_payload ->> 'subjectId')::uuid;
    v_subject_key_id := pg_catalog.btrim(p_payload ->> 'subjectKeyId');
    v_subject_wrapped := pg_catalog.decode(p_payload ->> 'subjectWrappedKeyB64', 'base64');

    -- Isolate self-onboarding invites linked to an existing employee under a dedicated per-invite
    -- staging subject_key so partial-fill employees never hit HR_PREBOARDING_SUBJECT_KEY_CONFLICT.
    -- Legacy candidate invites (employee_id IS NULL) preserve the direct employee:<invite.id> path.
    IF v_invite.employee_id IS NOT NULL THEN
      v_subject_ref := 'preboarding_invite:' || v_invite.id::text;
      v_staging_subject_ref := v_subject_ref;
    ELSE
      v_subject_ref := 'employee:' || v_invite.id::text;
      v_staging_subject_ref := NULL;
    END IF;

    INSERT INTO ludy_kernel.subject_key (org_id, id, ref, key_id, wrapped_key)
    VALUES (v_invite.org_id, v_subject_id, v_subject_ref, v_subject_key_id, v_subject_wrapped)
    ON CONFLICT (org_id, ref) DO NOTHING
    RETURNING id INTO v_existing_subject_id;

    IF v_existing_subject_id IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'status', 'error',
        'code', 'HR_PREBOARDING_SUBJECT_KEY_CONFLICT',
        'httpStatus', 409,
        'message', 'A subject key already exists for this onboarding invite'
      );
    END IF;
  END IF;

  UPDATE ludy_hr.preboarding_invite pi
     SET status = 'submitted',
         display_name = v_display_name,
         email = COALESCE(v_email, pi.email),
         phone = COALESCE(v_phone, pi.phone),
         address = v_address,
         emergency_contact = v_emergency_contact,
         birth_date = v_birth_date,
         bank_code = v_bank_code,
         bank_name = v_bank_name,
         bank_routing_code = v_bank_routing_code,
         national_id_sealed = v_national_id_sealed,
         tax_code_sealed = v_tax_code_sealed,
         insurance_number_sealed = v_insurance_number_sealed,
         bank_account_sealed = v_bank_account_sealed,
         staging_subject_ref = v_staging_subject_ref,
         dependents_json = v_dependents,
         pdpl_consent_at = v_now,
         pdpl_notice_version = v_notice_version,
         submitted_at = v_now,
         updated_at = v_now
   WHERE pi.org_id = v_invite.org_id
     AND pi.id = v_invite.id;

  INSERT INTO ludy_kernel.audit_event (
    org_id,
    occurred_at,
    actor_type,
    actor_id,
    command,
    command_id,
    outcome,
    target_type,
    target_id,
    input_sha256,
    detail
  ) VALUES (
    v_invite.org_id,
    v_now,
    'system',
    NULL,
    'hr.preboarding.public_submit',
    v_command_id,
    'ok',
    'hr.preboarding_invite',
    v_invite.id,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_invite.id::text || ':' || v_command_id::text, 'UTF8')), 'hex'),
    pg_catalog.jsonb_build_object(
      'inviteId', v_invite.id,
      'legalEntityId', v_invite.legal_entity_id,
      'inviteKind', v_invite.invite_kind,
      'pdplNoticeVersion', v_notice_version,
      'hasEmergencyContact', v_emergency_contact IS NOT NULL,
      'hasBankName', v_bank_name IS NOT NULL,
      'hasBankRoutingCode', v_bank_routing_code IS NOT NULL,
      'hasNationalId', v_national_id_sealed IS NOT NULL,
      'hasTaxCode', v_tax_code_sealed IS NOT NULL,
      'hasInsuranceNumber', v_insurance_number_sealed IS NOT NULL,
      'hasBankAccount', v_bank_account_sealed IS NOT NULL,
      'usesStagingSubjectKey', v_staging_subject_ref IS NOT NULL,
      'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'status', 'ok',
    'orgId', v_invite.org_id,
    'inviteId', v_invite.id,
    'submittedAt', pg_catalog.to_char(v_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  );
END $$;

REVOKE ALL ON FUNCTION ludy_hr.public_preboarding_submit(text, jsonb)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_hr.public_preboarding_submit(text, jsonb) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_hr.public_preboarding_submit(text, jsonb) TO ludy_app;

-- ============================================================================
-- 4. ludy_kernel.subject_key_shred(text[])
-- ============================================================================
-- Preserves owner-only shredding for all permanent subject keys (employee, member, supplier, contractor, contact)
-- while allowing HR admins (owner/admin) to shred ephemeral preboarding_invite:<uuid> staging keys atomically on
-- preboarding approve, reject, or revoke so zero orphan staging keys remain (#11944).
-- migration-lint: cross-module Stage 41 allows HR admin to shred ephemeral preboarding_invite:<uuid> staging keys while preserving owner-only shredding for all permanent subjects (#11944)
CREATE OR REPLACE FUNCTION ludy_kernel.subject_key_shred(p_refs text[])
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_role text;
  v_n integer;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'SUBJECT_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  SELECT m.role
    INTO v_role
    FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org
     AND m.user_id = ludy_kernel.ctx_user_id();
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'SUBJECT_KEY_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF v_role <> 'owner' THEN
    IF v_role <> 'admin'
       OR p_refs IS NULL
       OR pg_catalog.cardinality(p_refs) = 0
       OR EXISTS (
         SELECT 1
           FROM pg_catalog.unnest(p_refs) AS r
          WHERE r IS NULL
             OR r !~ '^preboarding_invite:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       ) THEN
      RAISE EXCEPTION 'SUBJECT_KEY_FORBIDDEN' USING ERRCODE = '42501';
    END IF;
  END IF;
  DELETE FROM ludy_kernel.subject_key k WHERE k.org_id = v_org AND k.ref = ANY (p_refs);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;

-- migration-lint: cross-module Stage 41 restated subject_key_shred EXECUTE matrix: revoke from PUBLIC and runtime roles (#11944)
REVOKE ALL ON FUNCTION ludy_kernel.subject_key_shred(text[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE ((rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user)
       OR rolname IN ('supabase_etl_admin', 'supabase_read_only_user')
  LOOP
    -- migration-lint: cross-module Stage 41 restated subject_key_shred EXECUTE matrix: revoke from non-app roles (#11944)
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_kernel.subject_key_shred(text[]) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module Stage 41 restated subject_key_shred EXECUTE matrix: grant to ludy_app only (#11944)
GRANT EXECUTE ON FUNCTION ludy_kernel.subject_key_shred(text[]) TO ludy_app;
