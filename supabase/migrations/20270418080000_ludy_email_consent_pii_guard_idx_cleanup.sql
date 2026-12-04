-- SPDX-License-Identifier: AGPL-3.0-only
-- Drop the legacy consent_event partial index in its own short transaction once both structured CHECK
-- constraints are VALID, bounding the table lock with a short lock_timeout so busy databases do not queue writes.

DO $$
BEGIN
  IF (
    SELECT pg_catalog.count(*) = 2
      FROM pg_catalog.pg_constraint
     WHERE conrelid = 'ludy_email.consent_event'::pg_catalog.regclass
       AND conname IN ('consent_event_source_structured_ck', 'consent_event_evidence_structured_ck')
       AND convalidated
  ) THEN
    BEGIN
      PERFORM pg_catalog.set_config('lock_timeout', '2s', true);
      DROP INDEX IF EXISTS ludy_email.consent_event_legacy_unstructured_idx;
    EXCEPTION WHEN lock_not_available THEN
      RAISE NOTICE 'ludy_email.consent_event is busy; keeping consent_event_legacy_unstructured_idx for later cleanup';
    END;
  END IF;
END $$;
