-- SPDX-License-Identifier: AGPL-3.0-only
-- Backfill legacy signup_form / opt_in_token rows with org-scoped keyed opaque surrogates and sargable slug lookups,
-- and validate constraints on subscription, signup_form, and opt_in_token before scanning consent_event in 20270418050000.

UPDATE ludy_email.signup_form
   SET consent_text_version = ludy_email.normalize_consent_text_version(org_id, consent_text_version)
 WHERE consent_text_version !~ '^(?:v[1-9][0-9]{0,5}|import-attestation-v[1-9][0-9]{0,3}|pos-v[1-9][0-9]{0,3}|legacy-[0-9a-f]{16})$';

UPDATE ludy_email.opt_in_token ot
   SET source = CASE
         WHEN ot2.source ~ '^(?:backfill:party|erasure:pdpl|double_opt_in|api|in_person|manual|member(?::[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|import:(?:system|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|form_id:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|unsubscribe:(?:one_click|all|preferences|preference|mailto|list_header)|origin:(?:front_desk|trade_show|paper_form|phone_call|checkout|web_form|api|crm_sync|other))$'
           THEN ot2.source
         WHEN f_slug.id IS NOT NULL
           THEN 'form_id:' || f_slug.id::text
         ELSE 'double_opt_in'
       END,
       consent_text_version = ludy_email.normalize_consent_text_version(ot2.org_id, ot2.consent_text_version)
  FROM ludy_email.opt_in_token ot2
  LEFT JOIN ludy_email.signup_form f_slug
    ON f_slug.org_id = ot2.org_id
   AND f_slug.slug = CASE WHEN pg_catalog.left(ot2.source, 5) = 'form:' THEN pg_catalog.substr(ot2.source, 6) END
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

-- Drop the temporary trigger last in this file so ACCESS EXCLUSIVE on signup_form does not span opt_in_token validation.
DROP TRIGGER IF EXISTS a_signup_form_legacy_version_norm ON ludy_email.signup_form;
