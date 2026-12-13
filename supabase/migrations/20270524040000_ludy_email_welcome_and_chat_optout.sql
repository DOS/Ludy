-- SPDX-License-Identifier: AGPL-3.0-only
-- Per-topic optional welcome email template, exactly-once welcome tracking, chat opt-out/invite consent evidence,
-- and narrow chat opt-out suppression definer (#8187, email plan sections 1 & 3.6).
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Optional welcome_template_id on ludy_email.topic and welcome_sent_at on ludy_email.subscription
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.topic
  ADD COLUMN IF NOT EXISTS welcome_template_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.topic'::pg_catalog.regclass
       AND conname = 'topic_welcome_template_fk'
  ) THEN
    ALTER TABLE ludy_email.topic
      ADD CONSTRAINT topic_welcome_template_fk
      FOREIGN KEY (org_id, welcome_template_id)
      REFERENCES ludy_email.template (org_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS topic_welcome_template_idx
  ON ludy_email.topic (org_id, welcome_template_id);

GRANT UPDATE (welcome_template_id) ON ludy_email.topic TO ludy_tenant;

ALTER TABLE ludy_email.subscription
  ADD COLUMN IF NOT EXISTS welcome_sent_at timestamptz;

GRANT UPDATE (welcome_sent_at) ON ludy_email.subscription TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Extend structured consent evidence & source guards with chat:opt_out / chat:invite and messageId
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
      'messageId',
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
       OR s NOT IN ('web_form', 'csv_import', 'import_double_opt_in', 'manual', 'api', 'erasure', 'unsubscribe', 'chat') THEN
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

  FOREACH k IN ARRAY ARRAY['tokenId', 'mailId', 'messageId'] LOOP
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
  c_source constant text := '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chat:(?:opt_out|invite)|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$';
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

DO $$
DECLARE
  v_legacy_ce bigint;
  v_legacy_ot bigint;
  c_source constant text := '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chat:(?:opt_out|invite)|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$';
BEGIN
  ALTER TABLE ludy_email.consent_event
    DROP CONSTRAINT IF EXISTS consent_event_source_structured_ck;
  ALTER TABLE ludy_email.consent_event
    ADD CONSTRAINT consent_event_source_structured_ck
    CHECK (source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chat:(?:opt_out|invite)|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$')
    NOT VALID;

  SELECT pg_catalog.count(*) INTO v_legacy_ce
    FROM ludy_email.consent_event
   WHERE source !~ c_source;
  IF v_legacy_ce = 0 THEN
    ALTER TABLE ludy_email.consent_event
      VALIDATE CONSTRAINT consent_event_source_structured_ck;
  END IF;

  ALTER TABLE ludy_email.opt_in_token
    DROP CONSTRAINT IF EXISTS opt_in_token_source_structured_ck;
  ALTER TABLE ludy_email.opt_in_token
    ADD CONSTRAINT opt_in_token_source_structured_ck
    CHECK (source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|chat:(?:opt_out|invite)|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$')
    NOT VALID;

  SELECT pg_catalog.count(*) INTO v_legacy_ot
    FROM ludy_email.opt_in_token
   WHERE source !~ c_source;
  IF v_legacy_ot = 0 THEN
    ALTER TABLE ludy_email.opt_in_token
      VALIDATE CONSTRAINT opt_in_token_source_structured_ck;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Update signup_form_submit and signup_form_confirm to report welcome eligibility
--    (restated whole from 20270421050000_ludy_email_consent_followups.sql)
-- ---------------------------------------------------------------------------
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
  v_liftable_marketing_suppressed boolean := false;
  v_party_id uuid;
  v_cp_id uuid;
  v_existing_status text;
  v_welcome_sent_at timestamptz;
  v_welcome_eligible boolean := false;
  v_event_id uuid;
  v_sub_id uuid;
  v_token_id uuid;
  v_msg_id uuid;
  v_msg_hdr text;
  v_expires_at timestamptz;
  v_source text;
  v_version text;
  v_expected_form_version text;
  v_actual_form_version text;
  v_evidence jsonb;
  v_now timestamptz := pg_catalog.now();
  v_token_ts timestamptz;
  v_slug_org_id uuid;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT f.org_id INTO v_slug_org_id
    FROM ludy_email.signup_form f
   WHERE f.slug = p_slug;
  IF v_slug_org_id IS NOT NULL THEN
    -- Match the shared topic -> contact_point lock order used by unsubscribe_apply(preferences) and emailTopicUpdate.
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || v_slug_org_id::text, 0)
    );
  END IF;

  SELECT f.org_id, f.id, f.slug, f.title, f.description, f.topic_id, f.consent_text, f.consent_text_version, f.double_opt_in,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text, tp.welcome_template_id
    INTO v_form
    FROM ludy_email.signup_form f
    JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
    JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
   WHERE f.slug = p_slug
     AND f.enabled
     AND ludy_kernel.org_app_on(t.org_id, 'email')
     FOR SHARE OF f, tp;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_form_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_form_version', true), '');
  IF v_expected_form_version IS NOT NULL THEN
    v_actual_form_version := pg_catalog.left(
      pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(v_form.org_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.slug, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.title, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(COALESCE(v_form.description, ''), 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_id::text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.preference_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text_version, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(CASE WHEN v_form.double_opt_in THEN '1' ELSE '0' END, 'UTF8')
        ),
        'hex'
      ),
      32
    );
    IF v_actual_form_version IS DISTINCT FROM v_expected_form_version THEN
      RAISE EXCEPTION 'SIGNUP_FORM_VERSION_CHANGED' USING ERRCODE = 'P0001';
    END IF;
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
   LIMIT 1
   FOR UPDATE OF cp;

  -- Serialize suppression checks against concurrent kernel.mail.event.record writes using the shared
  -- 32-bucket advisory lock (cp -> mail_suppression bucket) matching signup_form_confirm and unsubscribe_apply.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_form.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  -- Never queue confirmation mail or subscribe when scope = 'all' or non-self-liftable suppression
  -- (hard_bounce, erasure, provider, manual) is active in either scope.
  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND (
         ms.scope = 'all'
         OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
       )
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

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
       AND ms.reason IN ('complaint', 'unsubscribe_all')
  ) INTO v_liftable_marketing_suppressed;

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

  SELECT s.id, s.status, s.welcome_sent_at INTO v_sub_id, v_existing_status, v_welcome_sent_at
    FROM ludy_email.subscription s
   WHERE s.org_id = v_form.org_id
     AND s.contact_point_id = v_cp_id
     AND s.topic_id = v_form.topic_id
   FOR UPDATE;

  -- Skip confirmation spam when already subscribed unless a liftable marketing suppression
  -- (complaint / unsubscribe_all) requires recipient double opt-in confirmation to lift.
  IF v_existing_status = 'subscribed' AND NOT (v_form.double_opt_in AND v_liftable_marketing_suppressed) THEN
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

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = v_form.org_id
       AND contact_point_id = v_cp_id
       AND topic_id = v_form.topic_id
       AND consumed_at IS NULL;

    v_token_ts := pg_catalog.clock_timestamp();
    v_expires_at := v_token_ts + interval '24 hours';
    v_token_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.opt_in_token (org_id, id, contact_point_id, topic_id, consent_event_id, to_hash, token_sha256, source, consent_text_version, expires_at, created_at)
    VALUES (v_form.org_id, v_token_id, v_cp_id, v_form.topic_id, v_event_id, v_hash, p_token_sha256, v_source, v_version, v_expires_at, v_token_ts);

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

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_form.org_id
     AND contact_point_id = v_cp_id
     AND topic_id = v_form.topic_id
     AND consumed_at IS NULL;

  v_welcome_eligible := v_form.welcome_template_id IS NOT NULL AND v_welcome_sent_at IS NULL;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_form.org_id,
    'formId', v_form.id,
    'doubleOptIn', false,
    'sendConfirmation', false,
    'contactPointId', v_cp_id,
    'topicId', v_form.topic_id,
    'welcomeEligible', v_welcome_eligible
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_email.signup_form_confirm(p_token_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tok_org_id uuid;
  v_tok_cp_id uuid;
  v_cp_email text;
  v_tok record;
  v_hash text;
  v_source text;
  v_version text;
  v_event_id uuid;
  v_sub_id uuid;
  v_prev_status text;
  v_welcome_sent_at timestamptz;
  v_welcome_eligible boolean := false;
  v_origin_event_id uuid;
  v_origin_at timestamptz;
  v_lift_sup_ids uuid[];
  v_now timestamptz := pg_catalog.now();
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT ot.org_id, ot.contact_point_id
    INTO v_tok_org_id, v_tok_cp_id
    FROM ludy_email.opt_in_token ot
   WHERE ot.token_sha256 = p_token_sha256;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Lock contact_point, then acquire address advisory lock before locking opt_in_token
  -- so lock ordering matches unsubscribe_apply and signup_form_submit cleanly.
  SELECT cp.value_norm
    INTO v_cp_email
    FROM ludy_kernel.contact_point cp
   WHERE cp.org_id = v_tok_org_id
     AND cp.id = v_tok_cp_id
     FOR UPDATE;

  IF v_cp_email IS NOT NULL THEN
    v_hash := ludy_kernel.mail_address_hash(v_cp_email);
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || v_tok_org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
  END IF;

  SELECT ot.org_id, ot.id, ot.contact_point_id, ot.topic_id, ot.consent_event_id, ot.mail_id, ot.source, ot.consent_text_version,
         ot.expires_at, ot.consumed_at, ot.created_at, cp.value_norm, cp.erased_at,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text, tp.archived_at, tp.welcome_template_id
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

  IF v_tok.consent_event_id IS NOT NULL THEN
    v_origin_event_id := v_tok.consent_event_id;
    SELECT ce.created_at
      INTO v_origin_at
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_tok.org_id
       AND ce.id = v_origin_event_id;
  ELSIF EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_message mm
     WHERE mm.org_id = v_tok.org_id
       AND mm.source = 'email.signup.confirm'
       AND mm.source_id = v_tok.id
  ) THEN
    SELECT ce.id, ce.created_at
      INTO v_origin_event_id, v_origin_at
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_tok.org_id
       AND ce.contact_point_id = v_tok.contact_point_id
       AND ce.topic_id = v_tok.topic_id
       AND ce.action = 'opt_in'
       AND ce.basis = 'double_opt_in'
       AND ce.occurred_at = v_tok.created_at
     ORDER BY (ce.source = v_tok.source) DESC, ce.created_at DESC, ce.id DESC
     LIMIT 1;
    IF v_origin_at IS NULL THEN
      SELECT ce.id, ce.created_at
        INTO v_origin_event_id, v_origin_at
        FROM ludy_email.consent_event ce
       WHERE ce.org_id = v_tok.org_id
         AND ce.contact_point_id = v_tok.contact_point_id
         AND ce.topic_id = v_tok.topic_id
         AND ce.action = 'opt_in'
         AND ce.basis = 'double_opt_in'
         AND ce.created_at <= v_tok.created_at
       ORDER BY (ce.source = v_tok.source) DESC, ce.created_at DESC, ce.id DESC
       LIMIT 1;
    END IF;
  ELSIF v_tok.source LIKE 'import:%' THEN
    SELECT CASE
             WHEN pg_catalog.count(*) = 1 AND pg_catalog.bool_and(sub.is_live AND sub.is_import)
               THEN (pg_catalog.array_agg(sub.id))[1]
             ELSE NULL::uuid
           END
      INTO v_origin_event_id
      FROM (
        SELECT ce.id,
               (ce.source LIKE 'import:%') AS is_import,
               NOT EXISTS (
                 SELECT 1
                   FROM ludy_email.consent_event stop_ce
                  WHERE stop_ce.org_id = v_tok.org_id
                    AND stop_ce.contact_point_id = v_tok.contact_point_id
                    AND stop_ce.topic_id = v_tok.topic_id
                    AND stop_ce.created_at <= v_tok.created_at
                    AND (
                      stop_ce.action IN ('opt_out', 'confirm')
                      OR (stop_ce.action = 'opt_in' AND stop_ce.basis <> 'double_opt_in')
                    )
                    AND (stop_ce.created_at, stop_ce.id) > (ce.created_at, ce.id)
               ) AS is_live
          FROM ludy_email.consent_event ce
         WHERE ce.org_id = v_tok.org_id
           AND ce.contact_point_id = v_tok.contact_point_id
           AND ce.topic_id = v_tok.topic_id
           AND ce.action = 'opt_in'
           AND ce.basis = 'double_opt_in'
           AND ce.created_at <= v_tok.created_at
      ) AS sub;
    IF v_origin_event_id IS NULL THEN
      RETURN NULL;
    END IF;
    SELECT ce.created_at
      INTO v_origin_at
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_tok.org_id
       AND ce.id = v_origin_event_id;
  ELSE
    RETURN NULL;
  END IF;
  v_origin_at := COALESCE(v_origin_at, v_tok.created_at);

  IF EXISTS (
    SELECT 1
      FROM ludy_email.opt_in_token ot2
     WHERE ot2.org_id = v_tok.org_id
       AND ot2.contact_point_id = v_tok.contact_point_id
       AND ot2.topic_id = v_tok.topic_id
       AND ot2.consumed_at IS NULL
       AND (ot2.created_at, ot2.id) > (v_tok.created_at, v_tok.id)
       AND (v_tok.mail_id IS NULL OR ot2.mail_id IS DISTINCT FROM v_tok.mail_id)
       AND (v_origin_event_id IS NULL OR ot2.consent_event_id IS DISTINCT FROM v_origin_event_id)
  ) THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_tok.org_id
       AND ce.contact_point_id = v_tok.contact_point_id
       AND ce.topic_id = v_tok.topic_id
       AND (
         (
           v_origin_event_id IS NOT NULL
           AND ce.id IS DISTINCT FROM v_origin_event_id
           AND (ce.created_at, ce.id) > (v_origin_at, v_origin_event_id)
         )
         OR (
           v_origin_event_id IS NULL
           AND ce.created_at > v_origin_at
           AND (
             ce.action IN ('opt_out', 'confirm')
             OR (ce.action = 'opt_in' AND ce.basis <> 'double_opt_in')
           )
         )
       )
  ) THEN
    RETURN NULL;
  END IF;

  IF (
    SELECT ce.action
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_tok.org_id
       AND ce.contact_point_id = v_tok.contact_point_id
       AND ce.topic_id = v_tok.topic_id
     ORDER BY ce.created_at DESC, ce.id DESC
     LIMIT 1
  ) = 'opt_out' THEN
    RETURN NULL;
  END IF;

  v_hash := COALESCE(v_hash, ludy_kernel.mail_address_hash(v_tok.value_norm));
  IF EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_tok.org_id
       AND ms.to_hash = v_hash
       AND (
         (
           ms.lifted_at IS NULL
           AND (
             ms.scope = 'all'
             OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
             OR ms.created_at >= v_origin_at
           )
         )
         OR (
           ms.reason IN ('unsubscribe_all', 'complaint', 'hard_bounce', 'erasure')
           AND ms.created_at >= v_origin_at
         )
         OR (
           ms.last_unsubscribed_at IS NOT NULL
           AND ms.last_unsubscribed_at >= v_origin_at
         )
         OR (
           ms.last_blocked_at IS NOT NULL
           AND ms.last_blocked_at >= v_origin_at
         )
       )
  )
  OR EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_message mm
      JOIN ludy_kernel.mail_event me
        ON me.org_id = mm.org_id
       AND me.message_id = mm.id
     WHERE mm.org_id = v_tok.org_id
       AND mm.to_hash = v_hash
       AND me.kind IN ('complaint', 'bounce_hard')
       AND GREATEST(me.created_at, me.occurred_at) >= v_origin_at
  ) THEN
    RETURN NULL;
  END IF;

  -- Lock only the specific eligible marketing suppressions checked before v_origin_at so a concurrent
  -- complaint cannot be lifted under READ COMMITTED.
  SELECT COALESCE(pg_catalog.array_agg(ms.id), ARRAY[]::uuid[])
    INTO v_lift_sup_ids
    FROM (
      SELECT ms.id
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = v_tok.org_id
         AND ms.to_hash = v_hash
         AND ms.lifted_at IS NULL
         AND ms.scope = 'marketing'
         AND ms.reason IN ('unsubscribe_all', 'complaint')
         AND ms.created_at < v_origin_at
       ORDER BY ms.id
       FOR UPDATE
    ) ms;

  v_source := ludy_email.normalize_consent_source(v_tok.org_id, v_tok.source);
  v_version := ludy_email.normalize_consent_text_version(v_tok.org_id, v_tok.consent_text_version);

  UPDATE ludy_email.opt_in_token
     SET source = v_source,
         consent_text_version = v_version,
         consumed_at = v_now
   WHERE org_id = v_tok.org_id AND id = v_tok.id;

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_tok.org_id
     AND contact_point_id = v_tok.contact_point_id
     AND topic_id = v_tok.topic_id
     AND id <> v_tok.id
     AND consumed_at IS NULL;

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

  SELECT s.id, s.status, s.welcome_sent_at INTO v_sub_id, v_prev_status, v_welcome_sent_at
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

  IF pg_catalog.cardinality(v_lift_sup_ids) > 0 THEN
    UPDATE ludy_kernel.mail_suppression
       SET lifted_at = v_now,
           lift_reason = 'double_opt_in'
     WHERE org_id = v_tok.org_id
       AND id = ANY (v_lift_sup_ids)
       AND lifted_at IS NULL;
  END IF;

  v_welcome_eligible :=
    v_tok.welcome_template_id IS NOT NULL
    AND v_welcome_sent_at IS NULL
    AND COALESCE(v_prev_status, '') <> 'subscribed';

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_tok.org_id,
    'contactPointId', v_tok.contact_point_id,
    'topicId', v_tok.topic_id,
    'welcomeEligible', v_welcome_eligible,
    'orgName', v_tok.org_name,
    'topicName', v_tok.topic_name,
    'preferenceText', v_tok.preference_text
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_confirm(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_confirm(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Narrow sealed-context definer for chat opt-out marketing suppression (#8187)
--    Validates caller (owner/admin/member user OR sealed mcp_engage_write), party in sealed org,
--    and inbound contact message when provided (mandatory under mcp_engage_write), then records
--    marketing/unsubscribe_all suppression rows and supersedes pending double opt-in tokens.
--    Returns only an integer count; never reads or returns emails, hashes, or suppression rows.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.chat_opt_out_suppress(
  p_party_id uuid,
  p_message_id uuid DEFAULT NULL
)
RETURNS integer
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_is_mcp boolean := ludy_kernel.ctx_mcp_engage_write();
  v_party_email text;
  v_hashes text[];
  v_cp_ids uuid[];
  v_hash text;
  v_bucket int;
  v_now timestamptz := pg_catalog.now();
  v_count integer := 0;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  IF NOT (
    v_is_mcp
    OR (
      v_actor_type = 'user'
      AND v_user IS NOT NULL
      AND EXISTS (
        SELECT 1
          FROM ludy_kernel.tenant_member m
         WHERE m.org_id = v_org
           AND m.user_id = v_user
           AND m.role IN ('owner', 'admin', 'member')
      )
    )
  ) THEN
    RAISE EXCEPTION 'CHAT_OPT_OUT_FORBIDDEN' USING ERRCODE = '42501';
  END IF;

  IF p_party_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  IF v_is_mcp AND p_message_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  SELECT NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p.email, ''))), '')
    INTO v_party_email
    FROM ludy_kernel.party p
   WHERE p.org_id = v_org
     AND p.id = p_party_id
     AND p.duplicate_of IS NULL
     AND p.erased_at IS NULL
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PARTY_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF p_message_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.conversation_message m
        JOIN ludy_kernel.conversation c
          ON c.org_id = m.org_id
         AND c.id = m.conversation_id
       WHERE m.org_id = v_org
         AND m.id = p_message_id
         AND m.direction = 'in'
         AND m.author_kind = 'contact'
         AND m.platform_removed_at IS NULL
         AND c.party_id = p_party_id
    ) THEN
      RAISE EXCEPTION 'MESSAGE_NOT_FOUND' USING ERRCODE = 'P0002';
    END IF;
  END IF;

  -- Lock contact points in deterministic order and collect distinct normalized email hashes.
  SELECT COALESCE(pg_catalog.array_agg(cp.id ORDER BY cp.id), ARRAY[]::uuid[]),
         COALESCE(pg_catalog.array_agg(DISTINCT ludy_kernel.mail_address_hash(cp.value_norm)), ARRAY[]::text[])
    INTO v_cp_ids, v_hashes
    FROM (
      SELECT cp.id, cp.value_norm
        FROM ludy_kernel.contact_point cp
       WHERE cp.org_id = v_org
         AND cp.party_id = p_party_id
         AND cp.kind = 'email'
         AND cp.erased_at IS NULL
         AND cp.value_norm IS NOT NULL
       ORDER BY cp.id
       FOR UPDATE
    ) cp;

  IF v_party_email IS NOT NULL AND v_party_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    v_hash := ludy_kernel.mail_address_hash(v_party_email);
    IF NOT (v_hash = ANY (v_hashes)) THEN
      v_hashes := pg_catalog.array_append(v_hashes, v_hash);
    END IF;
  END IF;

  -- Acquire 32-bucket mail_suppression advisory locks in ascending bucket order.
  IF pg_catalog.cardinality(v_hashes) > 0 THEN
    FOR v_bucket IN
      SELECT DISTINCT ((('x' || pg_catalog.left(h, 2))::bit(8)::int) & 31) AS b
        FROM pg_catalog.unnest(v_hashes) AS h
       ORDER BY b
    LOOP
      PERFORM pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended('ludy_kernel.mail_suppression:' || v_org::text || ':b' || v_bucket::text, 0)
      );
    END LOOP;

    FOREACH v_hash IN ARRAY v_hashes LOOP
      INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, last_unsubscribed_at)
      VALUES (v_org, v_hash, 'marketing', 'unsubscribe_all', v_now)
      ON CONFLICT (org_id, to_hash, scope) WHERE lifted_at IS NULL DO UPDATE
        SET last_unsubscribed_at = GREATEST(
              COALESCE(ludy_kernel.mail_suppression.last_unsubscribed_at, ludy_kernel.mail_suppression.created_at),
              EXCLUDED.last_unsubscribed_at
            );
      v_count := v_count + 1;
    END LOOP;
  END IF;

  IF pg_catalog.cardinality(v_cp_ids) > 0 THEN
    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = v_org
       AND contact_point_id = ANY (v_cp_ids)
       AND consumed_at IS NULL;
  END IF;

  RETURN v_count;
END $$;

REVOKE ALL ON FUNCTION ludy_email.chat_opt_out_suppress(uuid, uuid)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.chat_opt_out_suppress(uuid, uuid)
  TO ludy_tenant;
