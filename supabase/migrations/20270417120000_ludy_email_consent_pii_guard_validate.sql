-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfill legacy signup_form / opt_in_token rows and validate #6306 CHECK constraints in a separate transaction
-- from 20270417110000 DDL, avoiding ACCESS EXCLUSIVE locks during table updates and scans.

UPDATE ludy_email.signup_form
   SET consent_text_version = 'legacy-sha256-' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(consent_text_version, 'UTF8')), 'hex'), 16)
 WHERE consent_text_version !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-sha256-[0-9a-f]{16})$';

UPDATE ludy_email.opt_in_token ot
   SET source = CASE
         WHEN ot.source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
           THEN ot.source
         ELSE COALESCE(
           (
             SELECT 'form_id:' || f.id::text
               FROM ludy_email.signup_form f
              WHERE f.org_id = ot.org_id
                AND ('form:' || f.slug) = ot.source
              ORDER BY f.created_at DESC, f.id DESC
              LIMIT 1
           ),
           'double_opt_in'
         )
       END,
       consent_text_version = CASE
         WHEN ot.consent_text_version ~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-sha256-[0-9a-f]{16})$'
           THEN ot.consent_text_version
         ELSE 'legacy-sha256-' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(ot.consent_text_version, 'UTF8')), 'hex'), 16)
       END
 WHERE ot.source !~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
    OR ot.consent_text_version !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-sha256-[0-9a-f]{16})$';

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
