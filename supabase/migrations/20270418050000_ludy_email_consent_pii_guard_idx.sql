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
      evidence ? 'channel'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'channel') <> 'string'
        OR COALESCE(evidence ->> 'channel', '') NOT IN (
          'web_form', 'csv_import', 'import_double_opt_in', 'manual', 'api', 'erasure', 'unsubscribe'
        )
      )
    )
    OR (
      evidence ? 'origin'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'origin') <> 'string'
        OR COALESCE(evidence ->> 'origin', '') NOT IN (
          'front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other'
        )
      )
    )
    OR (
      evidence ? 'attestedOrigin'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'attestedOrigin') <> 'string'
        OR COALESCE(evidence ->> 'attestedOrigin', '') NOT IN (
          'front_desk', 'trade_show', 'paper_form', 'phone_call', 'checkout', 'web_form', 'api', 'crm_sync', 'other'
        )
      )
    )
    OR (
      evidence ? 'attestedBasis'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'attestedBasis') <> 'string'
        OR COALESCE(evidence ->> 'attestedBasis', '') NOT IN ('form', 'in_person', 'api')
      )
    )
    OR (
      evidence ? 'declaredBasis'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'declaredBasis') <> 'string'
        OR COALESCE(evidence ->> 'declaredBasis', '') NOT IN ('form', 'in_person', 'api')
      )
    )
    OR (
      evidence ? 'consentTextVersion'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'consentTextVersion') <> 'string'
        OR NOT (
          (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^v[1-9][0-9]{0,5}' AND pg_catalog.length(COALESCE(evidence ->> 'consentTextVersion', '')) BETWEEN 2 AND 7 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 2), '0123456789') = '')
          OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^import-attestation-v[1-9][0-9]{0,3}' AND pg_catalog.length(COALESCE(evidence ->> 'consentTextVersion', '')) BETWEEN 21 AND 24 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 21), '0123456789') = '')
          OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^pos-v[1-9][0-9]{0,3}' AND pg_catalog.length(COALESCE(evidence ->> 'consentTextVersion', '')) BETWEEN 6 AND 9 AND pg_catalog.ltrim(pg_catalog.substr(COALESCE(evidence ->> 'consentTextVersion', ''), 6), '0123456789') = '')
          OR (COALESCE(evidence ->> 'consentTextVersion', '') ~ '^legacy-[0-9a-f]{16}' AND pg_catalog.length(COALESCE(evidence ->> 'consentTextVersion', '')) = 23)
        )
      )
    )
    OR (
      evidence ? 'metaHash'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'metaHash') <> 'string'
        OR NOT (COALESCE(evidence ->> 'metaHash', '') ~ '^[0-9a-f]{64}' AND pg_catalog.length(COALESCE(evidence ->> 'metaHash', '')) = 64)
      )
    )
    OR (
      evidence ? 'preferenceTextSha256'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'preferenceTextSha256') <> 'string'
        OR NOT (COALESCE(evidence ->> 'preferenceTextSha256', '') ~ '^[0-9a-f]{64}' AND pg_catalog.length(COALESCE(evidence ->> 'preferenceTextSha256', '')) = 64)
      )
    )
    OR (
      evidence ? 'tokenId'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'tokenId') <> 'string'
        OR NOT (COALESCE(evidence ->> 'tokenId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(evidence ->> 'tokenId', '')) = 36)
      )
    )
    OR (
      evidence ? 'mailId'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'mailId') <> 'string'
        OR NOT (COALESCE(evidence ->> 'mailId', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(evidence ->> 'mailId', '')) = 36)
      )
    )
    OR (
      evidence ? 'recordedBy'
      AND pg_catalog.jsonb_typeof(evidence -> 'recordedBy') <> 'null'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'recordedBy') <> 'string'
        OR NOT (COALESCE(evidence ->> 'recordedBy', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(evidence ->> 'recordedBy', '')) = 36)
      )
    )
    OR (
      evidence ? 'importedBy'
      AND pg_catalog.jsonb_typeof(evidence -> 'importedBy') <> 'null'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'importedBy') <> 'string'
        OR NOT (COALESCE(evidence ->> 'importedBy', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' AND pg_catalog.length(COALESCE(evidence ->> 'importedBy', '')) = 36)
      )
    )
    OR (
      evidence ? 'consentedAt'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'consentedAt') <> 'string'
        OR COALESCE(evidence ->> 'consentedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})'
        OR COALESCE(evidence ->> 'consentedAt', '') ~ '[^0-9TZ:.+-]'
        OR pg_catalog.regexp_replace(pg_catalog.substr(COALESCE(evidence ->> 'consentedAt', ''), 20), '[^Z+-]', '', 'g') NOT IN ('Z', '+', '-')
        OR (
          pg_catalog.right(COALESCE(evidence ->> 'consentedAt', ''), 1) <> 'Z'
          AND pg_catalog.right(COALESCE(evidence ->> 'consentedAt', ''), 6) !~ '^[+-][0-9]{2}:[0-9]{2}'
        )
      )
    )
    OR (
      evidence ? 'erasedAt'
      AND (
        pg_catalog.jsonb_typeof(evidence -> 'erasedAt') <> 'string'
        OR COALESCE(evidence ->> 'erasedAt', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})'
        OR COALESCE(evidence ->> 'erasedAt', '') ~ '[^0-9TZ:.+-]'
        OR pg_catalog.regexp_replace(pg_catalog.substr(COALESCE(evidence ->> 'erasedAt', ''), 20), '[^Z+-]', '', 'g') NOT IN ('Z', '+', '-')
        OR (
          pg_catalog.right(COALESCE(evidence ->> 'erasedAt', ''), 1) <> 'Z'
          AND pg_catalog.right(COALESCE(evidence ->> 'erasedAt', ''), 6) !~ '^[+-][0-9]{2}:[0-9]{2}'
        )
      )
    )
    OR (
      evidence ? 'legalConfirmed'
      AND (evidence -> 'legalConfirmed') <> 'true'::jsonb
    )
  );
