-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #6306 (Email E5 PDPL hardening):
-- 1. Move mutable operator notes off append-only ludy_email.consent_event onto ludy_email.subscription.operator_note
--    (PDPL-erasable via kernel.personal_data.erase).
-- 2. Restrict ludy_email.consent_event.source and evidence (plus opt_in_token.source and consent_text_version)
--    strictly to structured non-PII origin codes, enum channels, UUIDs, timestamps, and hashes.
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
      CHECK (operator_note IS NULL OR (pg_catalog.length(pg_catalog.btrim(operator_note)) BETWEEN 1 AND 500));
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
      'tokenId',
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
    IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ '^[A-Za-z0-9._-]{1,40}$' THEN
      RETURN false;
    END IF;
  END IF;

  IF p_evidence ? 'metaHash' THEN
    v := p_evidence -> 'metaHash';
    s := p_evidence ->> 'metaHash';
    IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ '^[0-9a-f]{64}$' THEN
      RETURN false;
    END IF;
  END IF;

  IF p_evidence ? 'tokenId' THEN
    v := p_evidence -> 'tokenId';
    s := p_evidence ->> 'tokenId';
    IF pg_catalog.jsonb_typeof(v) <> 'string' OR s !~ c_uuid THEN
      RETURN false;
    END IF;
  END IF;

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

-- ---------------------------------------------------------------------------
-- 3. Enforce structured non-PII constraints on consent_event, opt_in_token, signup_form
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
        source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form:[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?|unsubscribe:(?:one_click|preference|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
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
        source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form:[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?|unsubscribe:(?:one_click|preference|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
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
      CHECK (consent_text_version ~ '^[A-Za-z0-9._-]{1,40}$') NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.signup_form'::pg_catalog.regclass
       AND conname = 'signup_form_consent_text_version_ck'
  ) THEN
    ALTER TABLE ludy_email.signup_form
      ADD CONSTRAINT signup_form_consent_text_version_ck
      CHECK (consent_text_version ~ '^[A-Za-z0-9._-]{1,40}$') NOT VALID;
  END IF;
END $$;
