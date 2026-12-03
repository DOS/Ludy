-- SPDX-License-Identifier: AGPL-3.0-only
-- ludy:concurrent-index
-- Build partial index over legacy unstructured ludy_email.consent_event rows outside a transaction (#6306),
-- using strictly built-in pg_catalog operators/functions so concurrent writes never block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS consent_event_legacy_unstructured_idx
  ON ludy_email.consent_event (org_id, contact_point_id)
  WHERE (
    source !~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
    OR pg_catalog.jsonb_typeof(evidence) <> 'object'
    OR (
      evidence - 'channel' - 'origin' - 'attestedOrigin' - 'attestedBasis' - 'declaredBasis'
               - 'consentTextVersion' - 'metaHash' - 'preferenceTextSha256' - 'tokenId' - 'mailId'
               - 'recordedBy' - 'importedBy' - 'consentedAt' - 'erasedAt' - 'legalConfirmed'
    ) <> '{}'::jsonb
    OR (
      evidence ? 'consentTextVersion'
      AND pg_catalog.coalesce(evidence ->> 'consentTextVersion', '') !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$'
    )
    OR (
      evidence ? 'channel'
      AND pg_catalog.coalesce(evidence ->> 'channel', '') !~ '^(?:web_form|csv_import|import_double_opt_in|manual|api|erasure|unsubscribe)$'
    )
  );
