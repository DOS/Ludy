-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Build partial index over legacy unstructured ludy_email.consent_event rows outside a transaction (#6306),
-- using strictly built-in pg_catalog operators/functions so concurrent writes never block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS consent_event_legacy_unstructured_idx
  ON ludy_email.consent_event (org_id, contact_point_id)
  WHERE (
    (
      source NOT IN (
        'backfill:party', 'erasure:pdpl', 'double_opt_in', 'api', 'in_person', 'manual', 'member', 'import:system',
        'unsubscribe:one_click', 'unsubscribe:all', 'unsubscribe:preferences', 'unsubscribe:preference',
        'unsubscribe:mailto', 'unsubscribe:list_header',
        'origin:front_desk', 'origin:trade_show', 'origin:paper_form', 'origin:phone_call', 'origin:checkout',
        'origin:web_form', 'origin:api', 'origin:crm_sync', 'origin:other'
      )
      AND NOT (source ~ '^member:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(source) = 43)
      AND NOT (source ~ '^import:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(source) = 43)
      AND NOT (source ~ '^form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(source) = 44)
    )
    OR pg_catalog.jsonb_typeof(evidence) <> 'object'
    OR (
      evidence - 'channel' - 'origin' - 'attestedOrigin' - 'attestedBasis' - 'declaredBasis'
               - 'consentTextVersion' - 'metaHash' - 'preferenceTextSha256' - 'tokenId' - 'mailId'
               - 'recordedBy' - 'importedBy' - 'consentedAt' - 'erasedAt' - 'legalConfirmed'
    ) <> '{}'::jsonb
    OR (
      evidence ? 'consentTextVersion'
      AND NOT (
        (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^v[1-9][0-9]{0,5}' AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 2), '0123456789') = '')
        OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^import-attestation-v[1-9][0-9]{0,3}' AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 21), '0123456789') = '')
        OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^pos-v[1-9][0-9]{0,3}' AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 6), '0123456789') = '')
        OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^legacy-[0-9a-f]{16}' AND pg_catalog.length(COALESCE(evidence ->> 'consentTextVersion', '')) = 23)
      )
    )
    OR (
      evidence ? 'channel'
      AND COALESCE(evidence ->> 'channel', '') NOT IN (
        'web_form', 'csv_import', 'import_double_opt_in', 'manual', 'api', 'erasure', 'unsubscribe'
      )
    )
  );
