-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfill legacy signup_form / opt_in_token rows with opaque non-PII surrogates and sargable slug lookups,
-- and validate #6306 CHECK constraints in a separate transaction from 20270418020000 DDL.

UPDATE ludy_email.signup_form
   SET consent_text_version = 'legacy-' || pg_catalog.left(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 16)
 WHERE consent_text_version !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$';

UPDATE ludy_email.opt_in_token ot
   SET source = CASE
         WHEN ot2.source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
           THEN ot2.source
         WHEN f_slug.id IS NOT NULL
           THEN 'form_id:' || f_slug.id::text
         ELSE 'double_opt_in'
       END,
       consent_text_version = CASE
         WHEN ot2.consent_text_version ~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$'
           THEN ot2.consent_text_version
         WHEN COALESCE(f_id.consent_text_version, f_slug.consent_text_version) ~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$'
           THEN COALESCE(f_id.consent_text_version, f_slug.consent_text_version)
         ELSE 'legacy-' || pg_catalog.left(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 16)
       END
  FROM ludy_email.opt_in_token ot2
  LEFT JOIN ludy_email.signup_form f_slug
    ON f_slug.org_id = ot2.org_id
   AND f_slug.slug = CASE WHEN pg_catalog.left(ot2.source, 5) = 'form:' THEN pg_catalog.substring(ot2.source FROM 6) END
  LEFT JOIN ludy_email.signup_form f_id
    ON f_id.org_id = ot2.org_id
   AND f_id.id = CASE
         WHEN ot2.source ~ '^form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN pg_catalog.substring(ot2.source FROM 9)::uuid
       END
 WHERE ot.org_id = ot2.org_id
   AND ot.id = ot2.id
   AND (
     ot2.source !~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
     OR ot2.consent_text_version !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$'
   );

ALTER TABLE ludy_email.subscription
  VALIDATE CONSTRAINT subscription_operator_note_ck;

ALTER TABLE ludy_email.signup_form
  VALIDATE CONSTRAINT signup_form_consent_text_version_ck;

ALTER TABLE ludy_email.opt_in_token
  VALIDATE CONSTRAINT opt_in_token_source_structured_ck;

ALTER TABLE ludy_email.opt_in_token
  VALIDATE CONSTRAINT opt_in_token_consent_text_version_ck;

DO $$
DECLARE
  v_legacy_source_count bigint;
  v_legacy_evidence_count bigint;
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname = 'consent_event_source_structured_ck'
       AND NOT convalidated
  ) THEN
    SELECT pg_catalog.count(*) INTO v_legacy_source_count
      FROM ludy_email.consent_event
     WHERE source !~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$';
    IF v_legacy_source_count = 0 THEN
      ALTER TABLE ludy_email.consent_event VALIDATE CONSTRAINT consent_event_source_structured_ck;
    ELSE
      RAISE NOTICE 'ludy_email.consent_event has % legacy source row(s); keeping consent_event_source_structured_ck NOT VALID', v_legacy_source_count;
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname = 'consent_event_evidence_structured_ck'
       AND NOT convalidated
  ) THEN
    SELECT pg_catalog.count(*) INTO v_legacy_evidence_count
      FROM ludy_email.consent_event
     WHERE ludy_email.consent_event_evidence_ok(evidence) IS NOT TRUE;
    IF v_legacy_evidence_count = 0 THEN
      ALTER TABLE ludy_email.consent_event VALIDATE CONSTRAINT consent_event_evidence_structured_ck;
    ELSE
      RAISE NOTICE 'ludy_email.consent_event has % legacy evidence row(s); keeping consent_event_evidence_structured_ck NOT VALID', v_legacy_evidence_count;
    END IF;
  END IF;
END $$;
