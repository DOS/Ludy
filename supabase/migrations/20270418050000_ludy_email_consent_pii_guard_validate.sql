-- SPDX-License-Identifier: AGPL-3.0-only
-- Conditionally validate consent_event CHECK constraints in a separate transaction after opt_in_token backfill commits,
-- releasing opt_in_token row locks before scanning ludy_email.consent_event.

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

  IF (
    SELECT pg_catalog.count(*) = 2
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname IN ('consent_event_source_structured_ck', 'consent_event_evidence_structured_ck')
       AND convalidated
  ) THEN
    DROP INDEX IF EXISTS ludy_email.consent_event_legacy_unstructured_idx;
  END IF;
END $$;
