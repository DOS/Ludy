-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #8946: Embeddable website signup forms with origin-locked CSP, customization, optional phone/company fields, and HTTPS redirect URL.
-- Touches ludy_email.signup_form and its definers only (no ludy_kernel DDL or org_purge changes; signup_form is already purged with the org).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Columns, constraints, guard trigger, and column-level UPDATE grants
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_email.signup_form
  ADD COLUMN IF NOT EXISTS embed_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS embed_allowed_origins text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS button_label text,
  ADD COLUMN IF NOT EXISTS accent_preset text NOT NULL DEFAULT 'brand',
  ADD COLUMN IF NOT EXISTS collect_phone boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS collect_company boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS redirect_url text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'signup_form_accent_preset_ck'
       AND conrelid = 'ludy_email.signup_form'::regclass
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_accent_preset_ck
      CHECK (accent_preset IN ('brand', 'neutral', 'emerald', 'amber'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'signup_form_button_label_ck'
       AND conrelid = 'ludy_email.signup_form'::regclass
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_button_label_ck
      CHECK (button_label IS NULL OR pg_catalog.length(pg_catalog.btrim(button_label)) BETWEEN 1 AND 80);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'signup_form_redirect_url_ck'
       AND conrelid = 'ludy_email.signup_form'::regclass
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_redirect_url_ck
      CHECK (
        redirect_url IS NULL
        OR (
          pg_catalog.length(redirect_url) <= 500
          AND redirect_url ~ '^https://([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(:[0-9]{1,5})?(/[^[:space:][:cntrl:]]*)?$'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conname = 'signup_form_embed_origins_len_ck'
       AND conrelid = 'ludy_email.signup_form'::regclass
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_embed_origins_len_ck
      CHECK (
        pg_catalog.coalesce(pg_catalog.array_ndims(embed_allowed_origins), 1) = 1
        AND pg_catalog.coalesce(pg_catalog.array_length(embed_allowed_origins, 1), 0) <= 10
        AND pg_catalog.array_position(embed_allowed_origins, NULL) IS NULL
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION ludy_email.signup_form_embed_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_origin text;
  v_hostport text;
  v_port text;
  v_port_num int;
BEGIN
  IF NEW.embed_allowed_origins IS NOT NULL THEN
    FOREACH v_origin IN ARRAY NEW.embed_allowed_origins LOOP
      IF v_origin IS NULL
         OR pg_catalog.length(v_origin) > 255
         OR v_origin !~ '^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(:[0-9]{1,5})?$' THEN
        RAISE EXCEPTION 'INVALID_EMBED_ORIGIN' USING ERRCODE = '22023';
      END IF;
      v_hostport := pg_catalog.split_part(v_origin, '://', 2);
      IF pg_catalog.strpos(v_hostport, ':') > 0 THEN
        v_port := pg_catalog.split_part(v_hostport, ':', 2);
        IF v_port !~ '^[1-9][0-9]{0,4}$' THEN
          RAISE EXCEPTION 'INVALID_EMBED_ORIGIN' USING ERRCODE = '22023';
        END IF;
        v_port_num := v_port::int;
        IF v_port_num < 1 OR v_port_num > 65535 THEN
          RAISE EXCEPTION 'INVALID_EMBED_ORIGIN' USING ERRCODE = '22023';
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF NEW.redirect_url IS NOT NULL THEN
    v_hostport := pg_catalog.split_part(pg_catalog.split_part(NEW.redirect_url, '://', 2), '/', 1);
    IF pg_catalog.strpos(v_hostport, ':') > 0 THEN
      v_port := pg_catalog.split_part(v_hostport, ':', 2);
      IF v_port !~ '^[1-9][0-9]{0,4}$' THEN
        RAISE EXCEPTION 'INVALID_REDIRECT_URL' USING ERRCODE = '22023';
      END IF;
      v_port_num := v_port::int;
      IF v_port_num < 1 OR v_port_num > 65535 THEN
        RAISE EXCEPTION 'INVALID_REDIRECT_URL' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_embed_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS a_signup_form_embed_guard ON ludy_email.signup_form;
CREATE TRIGGER a_signup_form_embed_guard
  BEFORE INSERT OR UPDATE OF embed_allowed_origins, redirect_url ON ludy_email.signup_form
  FOR EACH ROW
  EXECUTE FUNCTION ludy_email.signup_form_embed_guard();

GRANT UPDATE (
  embed_enabled,
  embed_allowed_origins,
  button_label,
  accent_preset,
  collect_phone,
  collect_company,
  redirect_url
) ON ludy_email.signup_form TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. Public signup_form_view: expose embed settings & branding customization
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.signup_form_view(p_slug text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_out jsonb;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;
  SELECT pg_catalog.jsonb_build_object(
           'slug', f.slug,
           'title', f.title,
           'description', f.description,
           'orgName', t.name,
           'topicId', f.topic_id,
           'topicName', tp.name,
           'preferenceText', tp.preference_text,
           'consentText', f.consent_text,
           'consentTextVersion', f.consent_text_version,
           'doubleOptIn', f.double_opt_in,
           'embedEnabled', f.embed_enabled,
           'embedAllowedOrigins', f.embed_allowed_origins,
           'buttonLabel', f.button_label,
           'accentPreset', f.accent_preset,
           'collectPhone', f.collect_phone,
           'collectCompany', f.collect_company,
           'redirectUrl', f.redirect_url
         )
    INTO v_out
    FROM ludy_email.signup_form f
    JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
    JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
   WHERE f.slug = p_slug
     AND f.enabled
     AND ludy_kernel.org_app_on(t.org_id, 'email');
  RETURN v_out;
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_view(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_view(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. Public signup_form_submit: persist optional phone & company on opt-in
--    (restated whole from 20270524040000_ludy_email_welcome_and_chat_optout.sql)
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
  v_raw_phone text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_phone', true), '')), '');
  v_raw_company text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_company', true), '')), '');
  v_phone text := NULL;
  v_phone_norm text := NULL;
  v_company text := NULL;
  v_company_party_id uuid := NULL;
  v_hash text;
  v_suppressed boolean := false;
  v_liftable_marketing_suppressed boolean := false;
  v_party_id uuid;
  v_is_new_party boolean := false;
  v_party_kind text;
  v_party_phone text;
  v_party_company_id uuid;
  v_existing_company_id uuid := NULL;
  v_lock_id uuid;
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
         f.collect_phone, f.collect_company,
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

  IF v_form.collect_phone AND v_raw_phone IS NOT NULL THEN
    v_phone := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_phone, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_phone IS NOT NULL THEN
      IF pg_catalog.length(v_phone) NOT BETWEEN 6 AND 40
         OR v_phone !~ '^[+0-9() .-]+$'
         OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6 THEN
        RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
      END IF;
      v_phone_norm := pg_catalog.lower(pg_catalog.btrim(v_phone));
    END IF;
  END IF;

  IF v_form.collect_company AND v_raw_company IS NOT NULL THEN
    v_company := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_company, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_company IS NOT NULL AND v_company ~ '^[=+\-@]' THEN
      v_company := '''' || pg_catalog.left(v_company, 119);
    ELSIF v_company IS NOT NULL AND pg_catalog.length(v_company) > 120 THEN
      v_company := pg_catalog.left(v_company, 120);
    END IF;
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

  -- Lock party (ordered by id) -> contact_point -> mail_suppression bucket to match personalDataErase lock ordering
  -- on every branch (existing cp, existing party without email cp, or company link) with zero lock-order inversions.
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

  IF v_party_id IS NULL THEN
    SELECT p.id
      INTO v_party_id
      FROM ludy_kernel.party p
     WHERE p.org_id = v_form.org_id
       AND p.duplicate_of IS NULL
       AND p.erased_at IS NULL
       AND p.email IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT 1;
  END IF;

  IF v_company IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_email.signup_company:' || v_form.org_id::text || ':' || pg_catalog.lower(v_company), 0)
    );
    SELECT co.id
      INTO v_existing_company_id
      FROM ludy_kernel.party co
     WHERE co.org_id = v_form.org_id
       AND co.kind = 'organization'
       AND co.duplicate_of IS NULL
       AND co.erased_at IS NULL
       AND pg_catalog.lower(pg_catalog.btrim(co.name)) = pg_catalog.lower(v_company)
     ORDER BY co.created_at ASC, co.id ASC
     LIMIT 1;
  END IF;

  -- Lock any existing person and/or organization party rows in ascending id order before contact_point and mail_suppression.
  FOR v_lock_id IN
    SELECT DISTINCT x.id
      FROM pg_catalog.unnest(ARRAY[v_party_id, v_existing_company_id]::uuid[]) AS x(id)
     WHERE x.id IS NOT NULL
     ORDER BY x.id ASC
  LOOP
    IF v_lock_id = v_party_id THEN
      SELECT p.kind, p.phone, p.company_id
        INTO v_party_kind, v_party_phone, v_party_company_id
        FROM ludy_kernel.party p
       WHERE p.org_id = v_form.org_id
         AND p.id = v_lock_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL
         FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        v_cp_id := NULL;
        v_party_id := NULL;
      END IF;
    ELSE
      SELECT co.id
        INTO v_existing_company_id
        FROM ludy_kernel.party co
       WHERE co.org_id = v_form.org_id
         AND co.id = v_lock_id
         AND co.kind = 'organization'
         AND co.duplicate_of IS NULL
         AND co.erased_at IS NULL
         FOR SHARE;
      IF NOT FOUND THEN
        v_existing_company_id := NULL;
      END IF;
    END IF;
  END LOOP;

  IF v_cp_id IS NOT NULL THEN
    SELECT cp.id
      INTO v_cp_id
      FROM ludy_kernel.contact_point cp
     WHERE cp.org_id = v_form.org_id
       AND cp.id = v_cp_id
       AND cp.erased_at IS NULL
       FOR UPDATE;
    IF NOT FOUND THEN
      v_cp_id := NULL;
    END IF;
  END IF;

  -- Serialize suppression checks against concurrent kernel.mail.event.record writes using the shared
  -- 32-bucket advisory lock (party -> cp -> mail_suppression bucket) matching personalDataErase and unsubscribe_apply.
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
    IF v_party_id IS NULL THEN
      v_is_new_party := true;
      IF v_company IS NOT NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      v_party_id := ludy_kernel.uuid_v7();
      INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, company_id, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, v_party_id, 'person', COALESCE(v_name, 'Người đăng ký'), v_email, v_phone, v_company_party_id, 'external', v_now, v_now);
      v_party_kind := 'person';
      v_party_phone := v_phone;
      v_party_company_id := v_company_party_id;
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

  -- Persist phone contact_point for a brand-new party, or backfill missing phone/company on an existing party
  -- ONLY on confirmed single opt-in (never mutating an existing party before DOI confirmation, and never
  -- attaching a stranger's phone contact_point when the party already has a phone).
  IF v_is_new_party THEN
    IF v_phone_norm IS NOT NULL THEN
      INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
    END IF;
  ELSIF NOT v_form.double_opt_in THEN
    IF (v_phone IS NOT NULL AND v_party_phone IS NULL)
       OR (v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL) THEN
      IF v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      UPDATE ludy_kernel.party p
         SET phone = COALESCE(p.phone, v_phone),
             company_id = CASE WHEN p.kind = 'person' THEN COALESCE(p.company_id, v_company_party_id) ELSE p.company_id END,
             updated_at = v_now
       WHERE p.org_id = v_form.org_id
         AND p.id = v_party_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL;

      IF v_phone_norm IS NOT NULL AND v_party_phone IS NULL AND NOT EXISTS (
        SELECT 1
          FROM ludy_kernel.contact_point cp_phone
         WHERE cp_phone.org_id = v_form.org_id
           AND cp_phone.party_id = v_party_id
           AND cp_phone.kind = 'phone'
           AND cp_phone.value_norm = v_phone_norm
           AND cp_phone.erased_at IS NULL
      ) THEN
        INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
        VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
      END IF;
    END IF;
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

-- ---------------------------------------------------------------------------
-- 4. Public signup_form_confirm: also return form redirectUrl when active
--    (restated whole from 20270524040000_ludy_email_welcome_and_chat_optout.sql)
-- ---------------------------------------------------------------------------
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
  v_redirect_url text := NULL;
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

  IF v_source LIKE 'form_id:%' THEN
    SELECT f.redirect_url
      INTO v_redirect_url
      FROM ludy_email.signup_form f
     WHERE f.org_id = v_tok.org_id
       AND 'form_id:' || f.id::text = v_source
       AND f.enabled;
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
    'preferenceText', v_tok.preference_text,
    'redirectUrl', v_redirect_url
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_confirm(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_confirm(text) TO ludy_app;
