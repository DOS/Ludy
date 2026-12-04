-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #6327 (Email E5/E6 non-blocking review follow-ups from PR #6304):
-- 1. Respect hard_bounce/provider/manual/erasure suppressions across scopes on signup_form_submit and
--    signup_form_confirm while allowing subscribed contacts with liftable marketing complaint/unsubscribe_all
--    suppression to re-confirm via double opt-in.
-- 2. Supersede earlier unconsumed opt_in_token rows for (org_id, contact_point_id, topic_id) on new token issue,
--    confirmation, topic/global opt-out (including consent_event inserts and unsubscribe_apply).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_email.opt_in_token
  ADD COLUMN IF NOT EXISTS consent_event_id uuid;

ALTER TABLE ludy_email.opt_in_token
  ADD COLUMN IF NOT EXISTS mail_id uuid;

ALTER TABLE ludy_email.opt_in_token
  ADD COLUMN IF NOT EXISTS to_hash text;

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
           'doubleOptIn', f.double_opt_in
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
-- 1. Supersede earlier unconsumed opt_in_token rows whenever consent_event advances
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.consent_event_supersede_opt_in_tokens()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE ludy_email.opt_in_token
     SET consumed_at = pg_catalog.now()
   WHERE org_id = NEW.org_id
     AND contact_point_id = NEW.contact_point_id
     AND topic_id = NEW.topic_id
     AND consumed_at IS NULL;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_email.consent_event_supersede_opt_in_tokens()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS a_consent_event_supersede_opt_in_tokens ON ludy_email.consent_event;
CREATE TRIGGER a_consent_event_supersede_opt_in_tokens
  AFTER INSERT ON ludy_email.consent_event
  FOR EACH ROW
  EXECUTE FUNCTION ludy_email.consent_event_supersede_opt_in_tokens();

-- ---------------------------------------------------------------------------
-- 2. Hosted signup form submit: hard_bounce/manual/provider/erasure guard & token supersession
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
         t.name AS org_name, tp.name AS topic_name, tp.preference_text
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

  SELECT s.id, s.status INTO v_sub_id, v_existing_status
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

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_form.org_id,
    'formId', v_form.id,
    'doubleOptIn', false,
    'sendConfirmation', false
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. Double opt-in confirm: enforce hard_bounce/manual/provider/erasure block & supersede sibling tokens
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

  IF pg_catalog.cardinality(v_lift_sup_ids) > 0 THEN
    UPDATE ludy_kernel.mail_suppression
       SET lifted_at = v_now,
           lift_reason = 'double_opt_in'
     WHERE org_id = v_tok.org_id
       AND id = ANY (v_lift_sup_ids)
       AND lifted_at IS NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_tok.org_name,
    'topicName', v_tok.topic_name,
    'preferenceText', v_tok.preference_text
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.signup_form_confirm(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_confirm(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 4. Sealed opt_in_token_put: supersede earlier unconsumed tokens and guard against intervening opt_out
-- ---------------------------------------------------------------------------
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
  v_mail_id uuid := NULLIF(pg_catalog.current_setting('ludy_email.opt_in_mail_id', true), '')::uuid;
  v_cp_email text;
  v_cp_hash text;
  v_latest_event_id uuid;
  v_latest_action text;
  v_latest_basis text;
  v_latest_created_at timestamptz;
  v_superseded_by_suppression boolean := false;
  v_source text := 'double_opt_in';
  v_version text := 'v1';
  v_now timestamptz := pg_catalog.clock_timestamp();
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
  SELECT cp.value_norm
    INTO v_cp_email
    FROM ludy_kernel.contact_point cp
   WHERE cp.org_id = v_org AND cp.id = p_contact_point_id AND cp.erased_at IS NULL
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CONTACT_POINT_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_email.topic tp
    WHERE tp.org_id = v_org AND tp.id = p_topic_id AND tp.archived_at IS NULL
  ) THEN
    RAISE EXCEPTION 'TOPIC_NOT_FOUND' USING ERRCODE = 'P0002';
  END IF;

  IF v_cp_email IS NOT NULL THEN
    v_cp_hash := ludy_kernel.mail_address_hash(v_cp_email);
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || v_org::text || ':b' || ((('x' || pg_catalog.left(v_cp_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
  END IF;

  SELECT ce.id, ce.action, ce.basis, ce.source, COALESCE(NULLIF(pg_catalog.btrim(ce.evidence ->> 'consentTextVersion'), ''), 'v1'), ce.created_at
    INTO v_latest_event_id, v_latest_action, v_latest_basis, v_source, v_version, v_latest_created_at
    FROM ludy_email.consent_event ce
   WHERE ce.org_id = v_org AND ce.contact_point_id = p_contact_point_id AND ce.topic_id = p_topic_id
   ORDER BY ce.created_at DESC, ce.id DESC
   LIMIT 1;

  IF v_cp_hash IS NOT NULL THEN
    SELECT (
      EXISTS (
        SELECT 1
          FROM ludy_kernel.mail_suppression ms
         WHERE ms.org_id = v_org
           AND ms.to_hash = v_cp_hash
           AND (
             (
               ms.lifted_at IS NULL
               AND (
                 ms.scope = 'all'
                 OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
                 OR (v_latest_created_at IS NOT NULL AND ms.created_at >= v_latest_created_at)
               )
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.reason IN ('unsubscribe_all', 'complaint', 'hard_bounce', 'erasure')
               AND ms.created_at >= v_latest_created_at
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.last_unsubscribed_at IS NOT NULL
               AND ms.last_unsubscribed_at >= v_latest_created_at
             )
             OR (
               v_latest_created_at IS NOT NULL
               AND ms.last_blocked_at IS NOT NULL
               AND ms.last_blocked_at >= v_latest_created_at
             )
           )
      )
      OR (
        v_latest_created_at IS NOT NULL
        AND EXISTS (
          SELECT 1
            FROM ludy_kernel.mail_message mm
            JOIN ludy_kernel.mail_event me
              ON me.org_id = mm.org_id
             AND me.message_id = mm.id
           WHERE mm.org_id = v_org
             AND mm.to_hash = v_cp_hash
             AND me.kind IN ('complaint', 'bounce_hard')
             AND GREATEST(me.created_at, me.occurred_at) >= v_latest_created_at
        )
      )
    ) INTO v_superseded_by_suppression;
  END IF;

  IF v_latest_event_id IS NULL
     OR v_latest_action IS DISTINCT FROM 'opt_in'
     OR v_latest_basis IS DISTINCT FROM 'double_opt_in'
     OR v_superseded_by_suppression THEN
    RAISE EXCEPTION 'OPT_IN_SUPERSEDED' USING ERRCODE = 'P0001';
  END IF;

  v_source := ludy_email.normalize_consent_source(v_org, v_source);
  v_version := ludy_email.normalize_consent_text_version(v_org, v_version);
  v_now := pg_catalog.clock_timestamp();

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_org
     AND contact_point_id = p_contact_point_id
     AND topic_id = p_topic_id
     AND consumed_at IS NULL
     AND (v_mail_id IS NULL OR mail_id IS DISTINCT FROM v_mail_id)
     AND (v_latest_event_id IS NULL OR consent_event_id IS DISTINCT FROM v_latest_event_id);

  INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, consent_event_id, mail_id, to_hash, token_sha256, source, consent_text_version, expires_at, created_at)
  VALUES (
    v_org,
    p_contact_point_id,
    p_topic_id,
    v_latest_event_id,
    v_mail_id,
    v_cp_hash,
    p_token_sha256,
    v_source,
    v_version,
    p_expires_at,
    v_now
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 5. Unsubscribe apply: supersede unconsumed opt_in_token rows on topic/all opt-outs
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.unsubscribe_apply(
  p_org_id uuid,
  p_contact_point_id uuid,
  p_topic_id uuid,
  p_mail_id uuid,
  p_token_sha256 text,
  p_action text,
  p_opt_in_topic_ids uuid[],
  p_opt_out_topic_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_org_name text;
  v_topic_name text;
  v_email_norm text;
  v_mail_to_hash text;
  v_mail_payload jsonb;
  v_to_hash text;
  v_suppressed boolean := false;
  v_target_topic_id uuid;
  v_target_pref_text text;
  v_sub_id uuid;
  v_sub_status text;
  v_event_id uuid;
  v_opt_in_ids uuid[] := COALESCE(p_opt_in_topic_ids, ARRAY[]::uuid[]);
  v_opt_out_ids uuid[] := COALESCE(p_opt_out_topic_ids, ARRAY[]::uuid[]);
  v_checked_opt_in_ids uuid[] := ARRAY[]::uuid[];
  v_expected_prefs_version text;
  v_actual_prefs_version text;
  v_topics jsonb := '[]'::jsonb;
  v_audit_changed boolean := false;
  v_sup_inserted integer := 0;
  v_sup_ts timestamptz;
  v_command_id uuid;
BEGIN
  IF p_org_id IS NULL OR p_contact_point_id IS NULL OR p_topic_id IS NULL OR p_mail_id IS NULL
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$'
     OR p_action IS NULL OR p_action NOT IN ('one_click', 'unsubscribe_all', 'preferences', 'mailto') THEN
    RETURN NULL;
  END IF;

  IF p_action = 'preferences' THEN
    -- Acquire shared per-org topic lock before contact_point FOR UPDATE to preserve topic -> cp order
    -- against emailTopicUpdate/signup_form_submit without blocking concurrent preference saves.
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || p_org_id::text, 0)
    );
  END IF;

  SELECT t.name, cp.value_norm, tp.name, m.to_hash, m.payload
    INTO v_org_name, v_email_norm, v_topic_name, v_mail_to_hash, v_mail_payload
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.mail_message m
      ON m.org_id = t.org_id AND m.id = p_mail_id AND m.stream = 'marketing'
    JOIN ludy_kernel.contact_point cp
      ON cp.org_id = t.org_id AND cp.id = p_contact_point_id
     AND cp.kind = 'email' AND cp.erased_at IS NULL AND cp.value_norm IS NOT NULL
    JOIN ludy_email.topic tp
      ON tp.org_id = t.org_id AND tp.id = p_topic_id
   WHERE t.org_id = p_org_id
     AND t.status = 'active'
     AND ludy_kernel.org_app_on(t.org_id, 'email')
   FOR UPDATE OF cp;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_mail_payload IS NULL
     OR (v_mail_payload->>'contactPointId') IS DISTINCT FROM p_contact_point_id::text
     OR (v_mail_payload->>'topicId') IS DISTINCT FROM p_topic_id::text THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM ludy_email.unsubscribe_revocation r
     WHERE r.org_id = p_org_id
       AND (r.token_sha256 = p_token_sha256 OR (r.mail_id IS NOT NULL AND r.mail_id = p_mail_id))
  ) THEN
    RETURN NULL;
  END IF;

  v_to_hash := ludy_kernel.mail_address_hash(v_email_norm);
  IF v_to_hash IS DISTINCT FROM v_mail_to_hash THEN
    RETURN NULL;
  END IF;

  IF p_action IN ('one_click', 'mailto') THEN
    SELECT s.id, s.status INTO v_sub_id, v_sub_status
      FROM ludy_email.subscription s
     WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = p_topic_id
     FOR UPDATE;
    IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
      INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
      VALUES (
        p_org_id,
        p_contact_point_id,
        p_topic_id,
        'opt_out',
        'api',
        CASE WHEN p_action = 'mailto' THEN 'unsubscribe:mailto' ELSE 'unsubscribe:one_click' END,
        pg_catalog.jsonb_build_object('mailId', p_mail_id),
        v_now
      )
      RETURNING id INTO v_event_id;

      IF v_sub_id IS NULL THEN
        INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
        VALUES (p_org_id, p_contact_point_id, p_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
      ELSE
        UPDATE ludy_email.subscription
           SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
         WHERE org_id = p_org_id AND id = v_sub_id;
      END IF;
      v_audit_changed := true;
    END IF;

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = p_org_id
       AND contact_point_id = p_contact_point_id
       AND topic_id = p_topic_id
       AND consumed_at IS NULL;
  ELSIF p_action = 'unsubscribe_all' THEN
    -- Serialize shared-address unsubscribe_all before writing any consent_event/opt_in_token rows so
    -- two concurrent calls on sibling contact_points sharing value_norm cannot deadlock.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'ludy_kernel.mail_suppression:' || p_org_id::text || ':b' || ((('x' || pg_catalog.left(v_to_hash, 2))::bit(8)::int) & 31)::text,
        0
      )
    );
    FOR v_target_topic_id IN
      SELECT DISTINCT tp_id FROM (
        SELECT s.topic_id AS tp_id
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.status IS DISTINCT FROM 'unsubscribed'
        UNION ALL
        SELECT p_topic_id AS tp_id
      ) AS targets
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'unsubscribed' THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:all',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        v_audit_changed := true;
      END IF;
    END LOOP;

    UPDATE ludy_email.opt_in_token ot
       SET consumed_at = v_now
     WHERE ot.org_id = p_org_id
       AND ot.consumed_at IS NULL
       AND (
         ot.contact_point_id = p_contact_point_id
         OR ot.to_hash = v_to_hash
         OR (
           ot.to_hash IS NULL
           AND ot.expires_at > v_now
           AND EXISTS (
             SELECT 1
               FROM ludy_kernel.contact_point cp2
              WHERE cp2.org_id = ot.org_id
                AND cp2.id = ot.contact_point_id
                AND cp2.value_norm IS NOT NULL
                AND ludy_kernel.mail_address_hash(cp2.value_norm) = v_to_hash
           )
         )
       );

    v_sup_ts := pg_catalog.clock_timestamp();
    INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id, created_at, last_unsubscribed_at)
    VALUES (p_org_id, v_to_hash, 'marketing', 'unsubscribe_all', p_mail_id, v_sup_ts, v_sup_ts)
    ON CONFLICT (org_id, to_hash, scope) WHERE lifted_at IS NULL DO UPDATE
      SET last_unsubscribed_at = GREATEST(
        COALESCE(ludy_kernel.mail_suppression.last_unsubscribed_at, ludy_kernel.mail_suppression.created_at),
        EXCLUDED.last_unsubscribed_at
      );
    GET DIAGNOSTICS v_sup_inserted = ROW_COUNT;
    IF v_sup_inserted > 0 THEN
      v_audit_changed := true;
    END IF;
  ELSIF p_action = 'preferences' THEN
    v_expected_prefs_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_prefs_version', true), '');
    IF v_expected_prefs_version IS NOT NULL THEN
      SELECT pg_catalog.substr(
               pg_catalog.encode(
                 pg_catalog.sha256(
                   COALESCE(
                     (
                       SELECT pg_catalog.string_agg(
                                pg_catalog.convert_to(t_row.id::text, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.name, 'UTF8')
                                || '\x00'::bytea
                                || pg_catalog.convert_to(t_row.preference_text, 'UTF8')
                                || '\x0a'::bytea,
                                ''::bytea
                                ORDER BY t_row.id::text COLLATE "C"
                              )
                         FROM (
                           SELECT tp.id, tp.name, tp.preference_text
                             FROM ludy_email.topic tp
                            WHERE tp.org_id = p_org_id
                              AND tp.archived_at IS NULL
                            ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
                            LIMIT 200
                            FOR SHARE
                         ) AS t_row
                     ),
                     ''::bytea
                   )
                 ),
                 'hex'
               ),
               1,
               32
             )
        INTO v_actual_prefs_version;
      IF v_expected_prefs_version IS DISTINCT FROM v_actual_prefs_version THEN
        RAISE EXCEPTION 'PREFS_VERSION_CHANGED' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    FOR v_target_topic_id IN
      SELECT tp.id
        FROM ludy_email.topic tp
       WHERE tp.org_id = p_org_id
         AND tp.id = ANY (v_opt_out_ids)
       ORDER BY tp.id ASC
    LOOP
      SELECT s.id, s.status INTO v_sub_id, v_sub_status
        FROM ludy_email.subscription s
       WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
       FOR UPDATE;
      IF (v_sub_id IS NOT NULL AND v_sub_status IS DISTINCT FROM 'unsubscribed') OR (v_sub_id IS NULL AND v_target_topic_id = p_topic_id) THEN
        INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
        VALUES (
          p_org_id,
          p_contact_point_id,
          v_target_topic_id,
          'opt_out',
          'form',
          'unsubscribe:preferences',
          pg_catalog.jsonb_build_object('mailId', p_mail_id),
          v_now
        )
        RETURNING id INTO v_event_id;

        IF v_sub_id IS NULL THEN
          INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
          VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'unsubscribed', v_event_id, v_now, v_now);
        ELSE
          UPDATE ludy_email.subscription
             SET status = 'unsubscribed', latest_event_id = v_event_id, updated_at = v_now
           WHERE org_id = p_org_id AND id = v_sub_id;
        END IF;
        v_audit_changed := true;
      END IF;
    END LOOP;

    IF pg_catalog.cardinality(v_opt_out_ids) > 0 THEN
      UPDATE ludy_email.opt_in_token
         SET consumed_at = v_now
       WHERE org_id = p_org_id
         AND contact_point_id = p_contact_point_id
         AND topic_id = ANY (v_opt_out_ids)
         AND consumed_at IS NULL;
    END IF;

    -- Do not lift or bypass an active complaint, erasure, hard_bounce, manual, or unsubscribe_all suppression via preference toggles.
    IF NOT EXISTS (
      SELECT 1
        FROM ludy_kernel.mail_suppression ms
       WHERE ms.org_id = p_org_id
         AND ms.to_hash = v_to_hash
         AND ms.lifted_at IS NULL
    ) THEN
      FOR v_target_topic_id, v_target_pref_text IN
        SELECT tp.id, COALESCE(tp.preference_text, '')
          FROM ludy_email.topic tp
         WHERE tp.org_id = p_org_id
           AND tp.archived_at IS NULL
           AND tp.id = ANY (v_opt_in_ids)
           AND NOT (tp.id = ANY (v_opt_out_ids))
         ORDER BY tp.id ASC
      LOOP
        SELECT s.id, s.status INTO v_sub_id, v_sub_status
          FROM ludy_email.subscription s
         WHERE s.org_id = p_org_id AND s.contact_point_id = p_contact_point_id AND s.topic_id = v_target_topic_id
         FOR UPDATE;
        IF v_sub_id IS NULL OR v_sub_status IS DISTINCT FROM 'subscribed' THEN
          INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
          VALUES (
            p_org_id,
            p_contact_point_id,
            v_target_topic_id,
            'opt_in',
            'form',
            'unsubscribe:preferences',
            pg_catalog.jsonb_build_object(
              'mailId', p_mail_id,
              'preferenceTextSha256', pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_target_pref_text, 'UTF8')), 'hex')
            ),
            v_now
          )
          RETURNING id INTO v_event_id;

          IF v_sub_id IS NULL THEN
            INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
            VALUES (p_org_id, p_contact_point_id, v_target_topic_id, 'subscribed', v_event_id, v_now, v_now);
          ELSE
            UPDATE ludy_email.subscription
               SET status = 'subscribed', latest_event_id = v_event_id, updated_at = v_now
             WHERE org_id = p_org_id AND id = v_sub_id;
          END IF;
          v_audit_changed := true;
        END IF;

        v_checked_opt_in_ids := pg_catalog.array_append(v_checked_opt_in_ids, v_target_topic_id);
      END LOOP;
      IF pg_catalog.cardinality(v_checked_opt_in_ids) > 0 THEN
        UPDATE ludy_email.opt_in_token
           SET consumed_at = v_now
         WHERE org_id = p_org_id
           AND contact_point_id = p_contact_point_id
           AND topic_id = ANY (v_checked_opt_in_ids)
           AND consumed_at IS NULL;
      END IF;
    END IF;
  END IF;

  IF v_audit_changed THEN
    v_command_id := pg_catalog.gen_random_uuid();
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
      p_org_id,
      v_now,
      'system',
      NULL,
      'email.unsubscribe.apply',
      v_command_id,
      'ok',
      'email.subscription',
      p_contact_point_id,
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_mail_id::text || ':' || p_action || ':' || p_token_sha256, 'UTF8')), 'hex'),
      pg_catalog.jsonb_build_object('action', p_action, 'mailId', p_mail_id, 'topicId', p_topic_id)
    );
  END IF;

  v_suppressed := EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = p_org_id
       AND ms.to_hash = v_to_hash
       AND ms.lifted_at IS NULL
  );

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', row_data.id,
        'name', row_data.name,
        'preferenceText', row_data.preference_text,
        'subscribed', (row_data.status = 'subscribed' AND NOT v_suppressed)
      )
      ORDER BY row_data.is_default DESC, row_data.created_at ASC, row_data.id ASC
    ),
    '[]'::jsonb
  )
    INTO v_topics
    FROM (
      SELECT tp.id, tp.name, tp.preference_text, tp.is_default, tp.created_at, COALESCE(s.status, 'unsubscribed') AS status
        FROM ludy_email.topic tp
        LEFT JOIN ludy_email.subscription s
          ON s.org_id = tp.org_id
         AND s.contact_point_id = p_contact_point_id
         AND s.topic_id = tp.id
       WHERE tp.org_id = p_org_id
         AND tp.archived_at IS NULL
       ORDER BY tp.is_default DESC, tp.created_at ASC, tp.id ASC
       LIMIT 200
    ) AS row_data;

  RETURN pg_catalog.jsonb_build_object(
    'action', p_action,
    'orgName', v_org_name,
    'topicId', p_topic_id,
    'topicName', v_topic_name,
    'unsubscribedAll', v_suppressed,
    'canResubscribe', NOT v_suppressed,
    'topics', v_topics
  );
END $$;

REVOKE ALL ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[])
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.unsubscribe_apply(uuid, uuid, uuid, uuid, text, text, uuid[], uuid[]) TO ludy_app;
