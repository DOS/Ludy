-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #6306 (Email E5 PDPL hardening):
-- 1. Move mutable operator notes off append-only ludy_email.consent_event onto ludy_email.subscription.operator_note
--    (PDPL-erasable via kernel.personal_data.erase).
-- 2. Restrict ludy_email.consent_event.source and evidence (plus opt_in_token.source and consent_text_version)
--    strictly to system-issued / structured non-PII origin codes, enum channels, UUIDs, timestamps, and hashes.
-- 3. Add NOT VALID non-PII structured CHECK constraints in a short DDL transaction (legacy row backfill and
--    VALIDATE CONSTRAINT run in 20270418060000/20270418070000 without holding ACCESS EXCLUSIVE locks during table scans).
-- 4. Update signup_form_submit + opt_in_token_put to emit/resolve distinct form_id:<id> (never colliding with legacy form:<slug>).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Mutable PDPL-erasable operator_note on ludy_email.subscription
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.subscription
  ADD COLUMN IF NOT EXISTS operator_note text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.subscription'::pg_catalog.regclass
       AND conname = 'subscription_operator_note_ck'
  ) THEN
    ALTER TABLE ludy_email.subscription
      ADD CONSTRAINT subscription_operator_note_ck
      CHECK (operator_note IS NULL OR (pg_catalog.length(pg_catalog.btrim(operator_note)) BETWEEN 1 AND 500))
      NOT VALID;
  END IF;
END $$;

GRANT UPDATE (operator_note) ON ludy_email.subscription TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Structured non-PII evidence validator for ludy_email.consent_event
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.consent_event_evidence_ok(p_evidence jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  k text;
  v jsonb;
  s text;
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_iso constant text := '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$';
  c_ver constant text := '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$';
BEGIN
  IF p_evidence IS NULL OR pg_catalog.jsonb_typeof(p_evidence) <> 'object' THEN
    RETURN false;
  END IF;

  FOR k IN SELECT pg_catalog.jsonb_object_keys(p_evidence) LOOP
    IF k NOT IN (
      'channel',
      'origin',
      'attestedOrigin',
      'attestedBasis',
      'declaredBasis',
      'consentTextVersion',
      'metaHash',
      'preferenceTextSha256',
      'tokenId',
      'mailId',
      'recordedBy',
      'importedBy',
      'consentedAt',
      'erasedAt',
      'legalConfirmed'
    ) THEN
      RETURN false;
    END IF;
  END LOOP;

  IF p_evidence ? 'channel' THEN
    v := p_evidence -> 'channel';
    s := p_evidence ->> 'channel';
    IF pg_catalog.jsonb_typeof(v) <> 'string'
       OR s NOT IN ('web_form', 'csv_import', 'import_double_opt_in', 'manual', 'api', 'erasure', 'unsubscribe') THEN
      RETURN false;
    END IF;
  END IF;

  FOREACH k IN ARRAY ARRAY['origin', 'attestedOrigin'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'string'
         OR s NOT IN ('front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other') THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['attestedBasis', 'declaredBasis'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'string' OR s NOT IN ('form', 'in_person', 'api') THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  IF p_evidence ? 'consentTextVersion' THEN
    v := p_evidence -> 'consentTextVersion';
    s := p_evidence ->> 'consentTextVersion';
    IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ c_ver THEN
      RETURN false;
    END IF;
  END IF;

  FOREACH k IN ARRAY ARRAY['metaHash', 'preferenceTextSha256'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ '^[0-9a-f]{64}$' THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['tokenId', 'mailId'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ c_uuid THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['recordedBy', 'importedBy'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'null' AND (pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ c_uuid) THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  FOREACH k IN ARRAY ARRAY['consentedAt', 'erasedAt'] LOOP
    IF p_evidence ? k THEN
      v := p_evidence -> k;
      s := p_evidence ->> k;
      IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ c_iso THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  IF p_evidence ? 'legalConfirmed' THEN
    v := p_evidence -> 'legalConfirmed';
    IF pg_catalog.jsonb_typeof(v) <> 'boolean' OR v <> 'true'::jsonb THEN
      RETURN false;
    END IF;
  END IF;

  RETURN true;
END $$;

REVOKE ALL ON FUNCTION ludy_email.consent_event_evidence_ok(jsonb)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.consent_event_evidence_ok(jsonb)
  TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 3. Enforce non-PII constraints on new writes immediately (NOT VALID; validated in 20270418060000/20270418070000)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname = 'consent_event_source_structured_ck'
  ) THEN
    ALTER TABLE ludy_email.consent_event
      ADD CONSTRAINT consent_event_source_structured_ck
      CHECK (
        source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname = 'consent_event_evidence_structured_ck'
  ) THEN
    ALTER TABLE ludy_email.consent_event
      ADD CONSTRAINT consent_event_evidence_structured_ck
      CHECK (ludy_email.consent_event_evidence_ok(evidence) IS TRUE) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.opt_in_token'::pg_catalog.regclass
       AND conname = 'opt_in_token_source_structured_ck'
  ) THEN
    ALTER TABLE ludy_email.opt_in_token
      ADD CONSTRAINT opt_in_token_source_structured_ck
      CHECK (
        source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
      ) NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.opt_in_token'::pg_catalog.regclass
       AND conname = 'opt_in_token_consent_text_version_ck'
  ) THEN
    ALTER TABLE ludy_email.opt_in_token
      ADD CONSTRAINT opt_in_token_consent_text_version_ck
      CHECK (consent_text_version ~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$')
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.signup_form'::pg_catalog.regclass
       AND conname = 'signup_form_consent_text_version_ck'
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_consent_text_version_ck
      CHECK (consent_text_version ~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$')
      NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Normalize helpers and update signup_form_submit, signup_form_confirm, opt_in_token_put
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.normalize_consent_text_version(
  p_org_id uuid,
  p_version text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ver text := COALESCE(NULLIF(pg_catalog.btrim(p_version), ''), 'v1');
  c_ver constant text := '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$';
BEGIN
  IF v_ver ~ c_ver THEN
    RETURN v_ver;
  END IF;
  RETURN 'legacy-' || pg_catalog.left(
    ludy_kernel.mail_address_hash(
      'consent-ver:' || p_org_id::text || ':' || pg_catalog.encode(pg_catalog.convert_to(v_ver, 'UTF8'), 'hex')
    ),
    16
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.normalize_consent_text_version(uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.normalize_consent_text_version(uuid, text)
  TO ludy_tenant;

-- Keep non-version updates on un-backfilled legacy signup_form rows (e.g. disabling a form before
-- 20270418060000 runs) valid against signup_form_consent_text_version_ck. Dropped after backfill.
CREATE OR REPLACE FUNCTION ludy_email.signup_form_legacy_version_norm()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_ver constant text := '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$';
BEGIN
  IF NEW.consent_text_version IS NOT DISTINCT FROM OLD.consent_text_version
     AND (NEW.consent_text_version IS NULL OR NEW.consent_text_version !~ c_ver) THEN
    NEW.consent_text_version := ludy_email.normalize_consent_text_version(NEW.org_id, NEW.consent_text_version);
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_legacy_version_norm()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS a_signup_form_legacy_version_norm ON ludy_email.signup_form;
CREATE TRIGGER a_signup_form_legacy_version_norm
  BEFORE UPDATE ON ludy_email.signup_form
  FOR EACH ROW
  EXECUTE FUNCTION ludy_email.signup_form_legacy_version_norm();

CREATE OR REPLACE FUNCTION ludy_email.normalize_consent_source(
  p_org_id uuid,
  p_source text
)
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_src text := COALESCE(p_source, 'double_opt_in');
  v_mapped text;
  c_source constant text := '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$';
BEGIN
  IF v_src ~ c_source THEN
    RETURN v_src;
  END IF;
  IF pg_catalog.left(v_src, 5) = 'form:' THEN
    SELECT 'form_id:' || f.id::text
      INTO v_mapped
      FROM ludy_email.signup_form f
     WHERE f.org_id = p_org_id
       AND f.slug = pg_catalog.substr(v_src, 6);
  END IF;
  RETURN COALESCE(v_mapped, 'double_opt_in');
END $$;

REVOKE ALL ON FUNCTION ludy_email.normalize_consent_source(uuid, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.normalize_consent_source(uuid, text)
  TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.signup_form_submit(
  p_slug text,
  p_email text,
  p_name text,
  p_token_sha256 text,
  p_meta_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_form record;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_name text := NULLIF(pg_catalog.btrim(COALESCE(p_name, '')), '');
  v_hash text;
  v_suppressed boolean := false;
  v_party_id uuid;
  v_cp_id uuid;
  v_existing_status text;
  v_event_id uuid;
  v_sub_id uuid;
  v_token_id uuid;
  v_msg_id uuid;
  v_msg_hdr text;
  v_expires_at timestamptz;
  v_source text;
  v_version text;
  v_evidence jsonb;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT f.org_id, f.id, f.slug, f.title, f.topic_id, f.consent_text_version, f.double_opt_in,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text
    INTO v_form
    FROM ludy_email.signup_form f
    JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
    JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
   WHERE f.slug = p_slug
     AND f.enabled
     AND ludy_kernel.org_app_on(t.org_id, 'email');
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF v_name IS NOT NULL THEN
    v_name := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_name, '[[:cntrl:]]+', ' ', 'g')), '');
  END IF;
  IF v_name IS NOT NULL AND v_name ~ '^[=+\-@]' THEN
    v_name := '''' || pg_catalog.left(v_name, 199);
  ELSIF v_name IS NOT NULL AND pg_catalog.length(v_name) > 200 THEN
    v_name := pg_catalog.left(v_name, 200);
  END IF;
  IF p_token_sha256 IS NOT NULL AND p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF p_meta_hash IS NOT NULL AND p_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.concat('ludy_email.signup_email:', v_form.org_id::text, ':', v_email), 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_email.signup_form:' OPERATOR(pg_catalog.||) v_form.id::text, 0));
  v_source := 'form_id:' || v_form.id::text;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_form.org_id
       AND ce.source IN (v_source, 'form:' || v_form.slug)
       AND ce.created_at > v_now - interval '1 hour'
  ) >= 120 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND (ms.scope = 'all' OR (ms.scope = 'marketing' AND ms.reason = 'erasure'))
  ) INTO v_suppressed;

  IF v_suppressed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  IF NOT v_form.double_opt_in AND EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', false,
      'sendConfirmation', false
    );
  END IF;

  SELECT cp.id, cp.party_id
    INTO v_cp_id, v_party_id
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
   WHERE cp.org_id = v_form.org_id
     AND cp.kind = 'email'
     AND cp.value_norm = v_email
     AND cp.erased_at IS NULL
     AND p.duplicate_of IS NULL
   ORDER BY cp.created_at ASC, cp.id ASC
   LIMIT 1;

  IF v_cp_id IS NULL THEN
    SELECT p.id INTO v_party_id
      FROM ludy_kernel.party p
     WHERE p.org_id = v_form.org_id
       AND p.duplicate_of IS NULL
       AND p.email IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT 1;

    IF v_party_id IS NULL THEN
      v_party_id := ludy_kernel.uuid_v7();
      INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, v_party_id, 'person', COALESCE(v_name, 'Người đăng ký'), v_email, 'external', v_now, v_now);
    END IF;

    v_cp_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_party_id, 'email', v_email, 'external', v_now, v_now);
  END IF;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.opt_in_token ot
     WHERE ot.org_id = v_form.org_id
       AND ot.contact_point_id = v_cp_id
       AND ot.topic_id = v_form.topic_id
       AND ot.created_at > v_now - interval '1 hour'
  ) >= 5 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT s.id, s.status INTO v_sub_id, v_existing_status
    FROM ludy_email.subscription s
   WHERE s.org_id = v_form.org_id
     AND s.contact_point_id = v_cp_id
     AND s.topic_id = v_form.topic_id
   FOR UPDATE;

  IF v_existing_status = 'subscribed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  v_version := ludy_email.normalize_consent_text_version(v_form.org_id, v_form.consent_text_version);
  v_evidence := pg_catalog.jsonb_build_object('consentTextVersion', v_version);
  IF p_meta_hash IS NOT NULL THEN
    v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', p_meta_hash);
  END IF;

  IF v_form.double_opt_in THEN
    IF p_token_sha256 IS NULL THEN
      RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
    END IF;

    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'double_opt_in', v_source, v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'pending', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at;

    v_expires_at := v_now + interval '24 hours';
    v_token_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.opt_in_token (org_id, id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
    VALUES (v_form.org_id, v_token_id, v_cp_id, v_form.topic_id, p_token_sha256, v_source, v_version, v_expires_at, v_now);

    v_msg_id := ludy_kernel.uuid_v7();
    v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
    INSERT INTO ludy_kernel.mail_message (
      org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at
    ) VALUES (
      v_form.org_id, v_msg_id, 'transactional', 'email.signup.confirm', v_token_id, 'email.signup_direct_confirm',
      v_email, v_hash, 'Xác nhận đăng ký nhận email từ ' || v_form.org_name,
      pg_catalog.jsonb_build_object(
        'contactPointId', v_cp_id,
        'topicId', v_form.topic_id,
        'orgName', v_form.org_name,
        'topicName', v_form.topic_name,
        'preferenceText', v_form.preference_text,
        'formTitle', v_form.title,
        'source', v_source,
        'consentTextVersion', v_version
      ),
      v_msg_hdr, 'sending', v_now, v_now
    );

    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', true,
      'sendConfirmation', true,
      'messageId', v_msg_id,
      'messageIdHeader', v_msg_hdr,
      'orgName', v_form.org_name,
      'formTitle', v_form.title,
      'topicName', v_form.topic_name,
      'preferenceText', v_form.preference_text,
      'expiresAt', v_expires_at
    );
  END IF;

  INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'form', v_source, v_evidence, v_now)
  RETURNING id INTO v_event_id;

  INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'subscribed', v_event_id, v_now, v_now)
  ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
    SET status = EXCLUDED.status,
        latest_event_id = EXCLUDED.latest_event_id,
        updated_at = EXCLUDED.updated_at;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_form.org_id,
    'formId', v_form.id,
    'doubleOptIn', false,
    'sendConfirmation', false
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_email.signup_form_confirm(p_token_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tok record;
  v_hash text;
  v_source text;
  v_version text;
  v_event_id uuid;
  v_sub_id uuid;
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT ot.org_id, ot.id, ot.contact_point_id, ot.topic_id, ot.source, ot.consent_text_version,
         ot.expires_at, ot.consumed_at, cp.value_norm, cp.erased_at,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text, tp.archived_at
    INTO v_tok
    FROM ludy_email.opt_in_token ot
    JOIN ludy_kernel.contact_point cp ON cp.org_id = ot.org_id AND cp.id = ot.contact_point_id
    JOIN ludy_email.topic tp ON tp.org_id = ot.org_id AND tp.id = ot.topic_id
    JOIN ludy_kernel.tenant t ON t.org_id = ot.org_id AND t.status = 'active'
   WHERE ot.token_sha256 = p_token_sha256
     AND ludy_kernel.org_app_on(t.org_id, 'email')
   FOR UPDATE OF ot;

  IF NOT FOUND
     OR v_tok.consumed_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_tok.erased_at IS NOT NULL
     OR v_tok.value_norm IS NULL
     OR v_tok.archived_at IS NOT NULL THEN
    RETURN NULL;
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_tok.value_norm);
  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_tok.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
       AND ms.reason = 'erasure'
  ) THEN
    RETURN NULL;
  END IF;

  v_source := ludy_email.normalize_consent_source(v_tok.org_id, v_tok.source);
  v_version := ludy_email.normalize_consent_text_version(v_tok.org_id, v_tok.consent_text_version);

  UPDATE ludy_email.opt_in_token
     SET source = v_source,
         consent_text_version = v_version,
         consumed_at = v_now
   WHERE org_id = v_tok.org_id AND id = v_tok.id;

  UPDATE ludy_kernel.contact_point
     SET verified_at = COALESCE(verified_at, v_now),
         updated_at = v_now
   WHERE org_id = v_tok.org_id AND id = v_tok.contact_point_id;

  INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
  VALUES (
    v_tok.org_id,
    v_tok.contact_point_id,
    v_tok.topic_id,
    'confirm',
    'double_opt_in',
    v_source,
    pg_catalog.jsonb_build_object('consentTextVersion', v_version, 'tokenId', v_tok.id),
    v_now
  )
  RETURNING id INTO v_event_id;

  SELECT s.id INTO v_sub_id
    FROM ludy_email.subscription s
   WHERE s.org_id = v_tok.org_id
     AND s.contact_point_id = v_tok.contact_point_id
     AND s.topic_id = v_tok.topic_id
   FOR UPDATE;

  IF v_sub_id IS NULL THEN
    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_tok.org_id, v_tok.contact_point_id, v_tok.topic_id, 'subscribed', v_event_id, v_now, v_now);
  ELSE
    UPDATE ludy_email.subscription
       SET status = 'subscribed', latest_event_id = v_event_id, updated_at = v_now
     WHERE org_id = v_tok.org_id AND id = v_sub_id;
  END IF;

  UPDATE ludy_kernel.mail_suppression
     SET lifted_at = v_now,
         lift_reason = 'double_opt_in'
   WHERE org_id = v_tok.org_id
     AND to_hash = v_hash
     AND scope = 'marketing'
     AND lifted_at IS NULL
     AND reason IN ('unsubscribe_all', 'complaint');

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_tok.org_name,
    'topicName', v_tok.topic_name,
    'preferenceText', v_tok.preference_text
  );
END $$;

CREATE OR REPLACE FUNCTION ludy_email.opt_in_token_put(
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_token_sha256 text,
  p_expires_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_source text := 'double_opt_in';
  v_version text := 'v1';
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;
  IF v_actor_type IS DISTINCT FROM 'system' AND NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND v_actor_type = 'user' AND m.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'OPT_IN_TOKEN_FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.contact_point cp
    WHERE cp.org_id = v_org AND cp.id = p_contact_point_id AND cp.erased_at IS NULL
  ) THEN
    RAISE EXCEPTION 'CONTACT_POINT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_email.topic tp
    WHERE tp.org_id = v_org AND tp.id = p_topic_id AND tp.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'TOPIC_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  SELECT ce.source, COALESCE(NULLIF(pg_catalog.btrim(ce.evidence ->> 'consentTextVersion'), ''), 'v1')
    INTO v_source, v_version
    FROM ludy_email.consent_event ce
   WHERE ce.org_id = v_org AND ce.contact_point_id = p_contact_point_id AND ce.topic_id = p_topic_id
   ORDER BY ce.created_at DESC, ce.id DESC
   LIMIT 1;

  v_source := ludy_email.normalize_consent_source(v_org, v_source);
  v_version := ludy_email.normalize_consent_text_version(v_org, v_version);

  INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at)
  VALUES (v_org, p_contact_point_id, p_topic_id, p_token_sha256, v_source, v_version, p_expires_at);
END $$;
