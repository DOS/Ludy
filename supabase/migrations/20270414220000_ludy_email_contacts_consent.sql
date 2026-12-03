-- SPDX-License-Identifier: AGPL-3.0-only
-- Ludy Email E5 (issue #542, plan docs/plan/email.md sections 3.6 and 3.12, ADR-0034, ADR-0053):
-- Topics, append-only consent_event ledger, derived subscriptions, hosted signup forms (/-/f/<form>),
-- and MACHINERY opt_in_token (SHA-256 hashes only).
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_email.topic
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.topic (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  name text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(name)) BETWEEN 1 AND 120),
  preference_text text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(preference_text)) BETWEEN 1 AND 500),
  is_default boolean NOT NULL DEFAULT false,
  archived_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS topic_org_active_name_uq
  ON ludy_email.topic (org_id, pg_catalog.lower(pg_catalog.btrim(name)))
  WHERE archived_at IS NULL;

SELECT ludy_kernel.apply_tenant_rls('ludy_email.topic');
REVOKE UPDATE ON ludy_email.topic FROM ludy_tenant;
GRANT UPDATE (name, preference_text, is_default, archived_at, updated_at) ON ludy_email.topic TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 2. ludy_email.consent_event (APPEND_ONLY)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.consent_event (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  contact_point_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('opt_in', 'confirm', 'opt_out')),
  basis text NOT NULL CHECK (basis IN ('double_opt_in', 'form', 'import_attested', 'in_person', 'api', 'erasure')),
  -- Bounded identifier for origin (e.g. 'form:<slug>', 'import:<memberId>', 'member:<userId>', 'erasure:pdpl'). Never an email or name.
  source text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(source)) BETWEEN 1 AND 200),
  -- Legal text version shown and (for hosted forms) SHA-256 hash of request metadata. Never raw PII/IP.
  evidence jsonb NOT NULL CHECK (pg_catalog.jsonb_typeof(evidence) = 'object'),
  occurred_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT consent_event_contact_point_fk FOREIGN KEY (org_id, contact_point_id) REFERENCES ludy_kernel.contact_point (org_id, id),
  CONSTRAINT consent_event_topic_fk FOREIGN KEY (org_id, topic_id) REFERENCES ludy_email.topic (org_id, id)
);

CREATE INDEX IF NOT EXISTS consent_event_contact_topic_idx
  ON ludy_email.consent_event (org_id, contact_point_id, topic_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS consent_event_topic_idx
  ON ludy_email.consent_event (org_id, topic_id);
CREATE INDEX IF NOT EXISTS consent_event_source_created_idx
  ON ludy_email.consent_event (org_id, source, created_at DESC);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.consent_event', true);
SELECT ludy_kernel.make_append_only('ludy_email.consent_event');
CREATE OR REPLACE FUNCTION ludy_email.consent_event_append_only()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE'
     AND NULLIF(pg_catalog.current_setting('ludy.org_purge', true), '') = OLD.org_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'APPEND_ONLY: table ludy_email.consent_event is append-only' USING ERRCODE = '42501';
END $$;
REVOKE ALL ON FUNCTION ludy_email.consent_event_append_only() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS append_only_row ON ludy_email.consent_event;
CREATE TRIGGER append_only_row BEFORE UPDATE OR DELETE ON ludy_email.consent_event
  FOR EACH ROW EXECUTE FUNCTION ludy_email.consent_event_append_only();

-- ---------------------------------------------------------------------------
-- 3. ludy_email.subscription (derived from latest consent_event)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.subscription (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  contact_point_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'subscribed', 'unsubscribed')),
  latest_event_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT subscription_contact_topic_uq UNIQUE (org_id, contact_point_id, topic_id),
  CONSTRAINT subscription_contact_point_fk FOREIGN KEY (org_id, contact_point_id) REFERENCES ludy_kernel.contact_point (org_id, id),
  CONSTRAINT subscription_topic_fk FOREIGN KEY (org_id, topic_id) REFERENCES ludy_email.topic (org_id, id),
  CONSTRAINT subscription_latest_event_fk FOREIGN KEY (org_id, latest_event_id) REFERENCES ludy_email.consent_event (org_id, id)
);

CREATE INDEX IF NOT EXISTS subscription_topic_idx ON ludy_email.subscription (org_id, topic_id, status);
CREATE INDEX IF NOT EXISTS subscription_latest_event_idx ON ludy_email.subscription (org_id, latest_event_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.subscription');
REVOKE UPDATE ON ludy_email.subscription FROM ludy_tenant;
GRANT UPDATE (status, latest_event_id, updated_at) ON ludy_email.subscription TO ludy_tenant;

-- Enforces the core E5 invariant: a subscription cannot exist without a consent_event for the same (org_id, contact_point_id, topic_id),
-- every status change must reference a new latest_event_id, and status must match the event's action and basis.
CREATE OR REPLACE FUNCTION ludy_email.subscription_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_latest_id uuid;
  v_action text;
  v_basis text;
  v_expected text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.org_id IS DISTINCT FROM OLD.org_id
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.contact_point_id IS DISTINCT FROM OLD.contact_point_id
       OR NEW.topic_id IS DISTINCT FROM OLD.topic_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'SUBSCRIPTION_IMMUTABLE' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.latest_event_id IS NOT DISTINCT FROM OLD.latest_event_id THEN
      RAISE EXCEPTION 'SUBSCRIPTION_EVENT_REQUIRED' USING ERRCODE = '23514';
    END IF;
  END IF;

  SELECT ce.id, ce.action, ce.basis INTO v_latest_id, v_action, v_basis
    FROM ludy_email.consent_event ce
   WHERE ce.org_id = NEW.org_id
     AND ce.contact_point_id = NEW.contact_point_id
     AND ce.topic_id = NEW.topic_id
   ORDER BY ce.occurred_at DESC, ce.id DESC
   LIMIT 1;
  IF NOT FOUND OR v_latest_id IS DISTINCT FROM NEW.latest_event_id THEN
    RAISE EXCEPTION 'SUBSCRIPTION_EVENT_REQUIRED' USING ERRCODE = '23514';
  END IF;

  v_expected := CASE
    WHEN v_action = 'opt_out' THEN 'unsubscribed'
    WHEN v_action = 'confirm' THEN 'subscribed'
    WHEN v_action = 'opt_in' AND v_basis = 'double_opt_in' THEN 'pending'
    WHEN v_action = 'opt_in' THEN 'subscribed'
    ELSE NULL
  END;

  IF NEW.status IS DISTINCT FROM v_expected THEN
    RAISE EXCEPTION 'SUBSCRIPTION_STATUS_MISMATCH' USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_email.subscription_guard() FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DROP TRIGGER IF EXISTS b_subscription_guard ON ludy_email.subscription;
-- AFTER INSERT OR UPDATE so PostgreSQL evaluates RLS WITH CHECK (42501) before subscription_guard runs.
CREATE TRIGGER b_subscription_guard AFTER INSERT OR UPDATE ON ludy_email.subscription
  FOR EACH ROW EXECUTE FUNCTION ludy_email.subscription_guard();
ALTER TABLE ludy_email.subscription ENABLE ALWAYS TRIGGER b_subscription_guard;

-- ---------------------------------------------------------------------------
-- 4. ludy_email.signup_form
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.signup_form (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$'),
  title text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(title)) BETWEEN 1 AND 120),
  description text CHECK (description IS NULL OR pg_catalog.length(description) <= 500),
  topic_id uuid NOT NULL,
  consent_text text NOT NULL CHECK (pg_catalog.length(pg_catalog.btrim(consent_text)) BETWEEN 1 AND 1000),
  consent_text_version text NOT NULL DEFAULT 'v1' CHECK (pg_catalog.length(pg_catalog.btrim(consent_text_version)) BETWEEN 1 AND 40),
  double_opt_in boolean NOT NULL DEFAULT true,
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT signup_form_topic_fk FOREIGN KEY (org_id, topic_id) REFERENCES ludy_email.topic (org_id, id)
);

-- Slugs are looked up orgless on /-/f/:form, so they are unique across the deployment.
CREATE UNIQUE INDEX IF NOT EXISTS signup_form_slug_uq ON ludy_email.signup_form (slug);
CREATE INDEX IF NOT EXISTS signup_form_topic_idx ON ludy_email.signup_form (org_id, topic_id);

SELECT ludy_kernel.apply_tenant_rls('ludy_email.signup_form');
REVOKE UPDATE ON ludy_email.signup_form FROM ludy_tenant;
GRANT UPDATE (title, description, topic_id, consent_text, consent_text_version, double_opt_in, enabled, updated_at)
  ON ludy_email.signup_form TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 5. ludy_email.opt_in_token (MACHINERY: definer-only, SHA-256 hash only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ludy_email.opt_in_token (
  org_id uuid NOT NULL REFERENCES ludy_kernel.tenant (org_id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT ludy_kernel.uuid_v7(),
  contact_point_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  source text NOT NULL DEFAULT 'double_opt_in' CHECK (pg_catalog.length(pg_catalog.btrim(source)) BETWEEN 1 AND 200),
  consent_text_version text NOT NULL DEFAULT 'v1' CHECK (pg_catalog.length(pg_catalog.btrim(consent_text_version)) BETWEEN 1 AND 40),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT opt_in_token_sha256_uq UNIQUE (token_sha256),
  CONSTRAINT opt_in_token_contact_point_fk FOREIGN KEY (org_id, contact_point_id) REFERENCES ludy_kernel.contact_point (org_id, id) ON DELETE CASCADE,
  CONSTRAINT opt_in_token_topic_fk FOREIGN KEY (org_id, topic_id) REFERENCES ludy_email.topic (org_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS opt_in_token_contact_point_idx ON ludy_email.opt_in_token (org_id, contact_point_id);
CREATE INDEX IF NOT EXISTS opt_in_token_topic_idx ON ludy_email.opt_in_token (org_id, topic_id);

ALTER TABLE ludy_email.opt_in_token ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ludy_email.opt_in_token FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
SELECT ludy_kernel.agent_write_guard_install('ludy_email.opt_in_token');

-- ---------------------------------------------------------------------------
-- 6. Public page org gate & signup / confirm definers (ADR-0053)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_email.public_page_org(p_kind text, p_key text)
RETURNS uuid
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid;
BEGIN
  IF p_key IS NULL OR pg_catalog.length(p_key) > 128 THEN
    RETURN NULL;
  END IF;
  IF p_kind = 'signup_form' THEN
    IF p_key !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
      RETURN NULL;
    END IF;
    SELECT f.org_id INTO v_org
      FROM ludy_email.signup_form f
      JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
     WHERE f.slug = p_key
       AND f.enabled
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  ELSIF p_kind = 'signup_confirm' THEN
    IF p_key !~ '^[0-9a-f]{64}$' THEN
      RETURN NULL;
    END IF;
    SELECT ot.org_id INTO v_org
      FROM ludy_email.opt_in_token ot
      JOIN ludy_kernel.contact_point cp ON cp.org_id = ot.org_id AND cp.id = ot.contact_point_id AND cp.erased_at IS NULL
      JOIN ludy_email.topic tp ON tp.org_id = ot.org_id AND tp.id = ot.topic_id AND tp.archived_at IS NULL
      JOIN ludy_kernel.tenant t ON t.org_id = ot.org_id AND t.status = 'active'
     WHERE ot.token_sha256 = p_key
       AND ot.consumed_at IS NULL
       AND ot.expires_at > pg_catalog.now()
       AND ludy_kernel.org_app_on(t.org_id, 'email');
    RETURN v_org;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_email.public_page_org(text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.public_page_org(text, text) TO ludy_app;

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
REVOKE ALL ON FUNCTION ludy_email.signup_form_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_view(text) TO ludy_app;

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

  -- Serialize per org + normalized email first, then per form, so two forms sharing a topic cannot race on contact_point or subscription (23505) and hourly anti-spam caps hold cleanly.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.concat('ludy_email.signup_email:', v_form.org_id::text, ':', v_email), 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_email.signup_form:' OPERATOR(pg_catalog.||) v_form.id::text, 0));
  v_source := 'form:' || v_form.slug;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_form.org_id
       AND ce.source = v_source
       AND ce.created_at > v_now - interval '1 hour'
  ) >= 120 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  -- Check hard bounce ('all') or PDPL erasure ('erasure' on 'marketing'): never send or subscribe; return uniform opaque answer.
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

  -- Single opt-in forms cannot override complaint/unsubscribe_all suppressions without double opt-in confirmation.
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

  -- Find existing active email contact_point in this org (never overwriting another party's email).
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

  -- Already subscribed: do not downgrade to pending or re-send confirmation spam; answer uniformly.
  IF v_existing_status = 'subscribed' THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  v_evidence := pg_catalog.jsonb_build_object('consentTextVersion', v_form.consent_text_version);
  IF p_meta_hash IS NOT NULL THEN
    v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', p_meta_hash);
  END IF;

  IF v_form.double_opt_in THEN
    IF p_token_sha256 IS NULL THEN
      RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
    END IF;

    v_event_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
    VALUES (v_form.org_id, v_event_id, v_cp_id, v_form.topic_id, 'opt_in', 'double_opt_in', v_source, v_evidence, v_now, v_now);

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'pending', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at;

    v_expires_at := v_now + interval '24 hours';
    v_token_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.opt_in_token (org_id, id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at, created_at)
    VALUES (v_form.org_id, v_token_id, v_cp_id, v_form.topic_id, p_token_sha256, v_source, v_form.consent_text_version, v_expires_at, v_now);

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
        'consentTextVersion', v_form.consent_text_version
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

  v_event_id := ludy_kernel.uuid_v7();
  INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
  VALUES (v_form.org_id, v_event_id, v_cp_id, v_form.topic_id, 'opt_in', 'form', v_source, v_evidence, v_now, v_now);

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
REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) TO ludy_app;

CREATE OR REPLACE FUNCTION ludy_email.signup_form_confirm(p_token_sha256 text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tok record;
  v_hash text;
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

  -- Check PDPL erasure suppression: never re-subscribe an erased contact hash.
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

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_tok.org_id AND id = v_tok.id;

  UPDATE ludy_kernel.contact_point
     SET verified_at = COALESCE(verified_at, v_now),
         updated_at = v_now
   WHERE org_id = v_tok.org_id AND id = v_tok.contact_point_id;

  v_event_id := ludy_kernel.uuid_v7();
  INSERT INTO ludy_email.consent_event (org_id, id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at, created_at)
  VALUES (
    v_tok.org_id,
    v_event_id,
    v_tok.contact_point_id,
    v_tok.topic_id,
    'confirm',
    'double_opt_in',
    v_tok.source,
    pg_catalog.jsonb_build_object('consentTextVersion', v_tok.consent_text_version, 'tokenId', v_tok.id),
    v_now,
    v_now
  );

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

  -- Recipient's own double opt-in confirmation lifts prior marketing complaint or unsubscribe_all suppression (Email plan 3.3).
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
REVOKE ALL ON FUNCTION ludy_email.signup_form_confirm(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_confirm(text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 7. Sealed-context definers for opt_in_token storage and PDPL erasure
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
   ORDER BY ce.occurred_at DESC, ce.id DESC
   LIMIT 1;
  v_source := COALESCE(v_source, 'double_opt_in');
  v_version := COALESCE(v_version, 'v1');

  INSERT INTO ludy_email.opt_in_token (org_id, contact_point_id, topic_id, token_sha256, source, consent_text_version, expires_at)
  VALUES (v_org, p_contact_point_id, p_topic_id, p_token_sha256, v_source, v_version, p_expires_at);
END $$;
REVOKE ALL ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.opt_in_token_put(uuid, uuid, text, timestamptz) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_email.personal_data_erase_opt_in_tokens(p_contact_point_ids uuid[])
RETURNS integer
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_actor_type text := ludy_kernel.ctx_actor_type();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_deleted integer := 0;
BEGIN
  IF v_org IS NULL OR v_actor_type IS DISTINCT FROM 'user' THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.tenant_member m
    WHERE m.org_id = v_org AND m.user_id = v_user AND m.role = 'owner'
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN' USING ERRCODE = '42501';
  END IF;
  IF p_contact_point_ids IS NULL OR pg_catalog.cardinality(p_contact_point_ids) = 0 THEN
    RETURN 0;
  END IF;
  DELETE FROM ludy_email.opt_in_token ot
   WHERE ot.org_id = v_org
     AND ot.contact_point_id = ANY (p_contact_point_ids);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END $$;
REVOKE ALL ON FUNCTION ludy_email.personal_data_erase_opt_in_tokens(uuid[]) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_email.personal_data_erase_opt_in_tokens(uuid[]) TO ludy_tenant;
