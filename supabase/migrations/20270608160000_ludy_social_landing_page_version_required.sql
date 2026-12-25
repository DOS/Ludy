-- SPDX-License-Identifier: AGPL-3.0-only
-- #12310: a landing page submission without pageUpdatedAt skipped the staleness check and was
-- stored against the latest page version. The version is now required. Body otherwise unchanged
-- from 20270608020000_ludy_crm_referral_rewards.sql (preserving promo code validation,
-- restricted_party_id blocking, and referralCode forwarding); CREATE OR REPLACE keeps the owner and grants.

CREATE OR REPLACE FUNCTION ludy_social.landing_page_submit(p_slug text, p_payload jsonb)
RETURNS uuid LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_name text;
  v_email text;
  v_phone text;
  v_company text;
  v_note text;
  v_consent text;
  v_email_consent boolean;
  v_email_consent_text text;
  v_email_consent_version text;
  v_stored_consent_version text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_referral_code text;
  v_promo_code text;
  v_promo_code_id uuid := NULL;
  v_bucket text;
  v_id uuid;
  v_consented_at timestamptz;
  v_body bytea;
  v_req_name boolean;
  v_req_email boolean;
  v_req_phone boolean;
  v_req_company boolean;
  v_req_note boolean;
  v_at_pos int;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
  WHERE p.slug = p_slug
    AND p.status = 'published';
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  -- Bind submission to the exact page ID and config timestamp rendered to the visitor so slug
  -- reassignment across orgs or mid-session config edits cannot route PII or consent elsewhere.
  v_expected_page_id := pg_catalog.btrim(coalesce(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(coalesce(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at = '' OR NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
     <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;

  v_name := pg_catalog.btrim(coalesce(p_payload ->> 'name', ''));
  v_email := pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(coalesce(p_payload ->> 'phone', ''));
  v_company := pg_catalog.btrim(coalesce(p_payload ->> 'company', ''));
  v_note := pg_catalog.btrim(coalesce(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(coalesce(p_payload ->> 'consentVersion', ''));
  v_email_consent := (pg_catalog.lower(coalesce(p_payload ->> 'emailMarketingConsent', '')) = 'true')
    AND v_page.email_sequence_id IS NOT NULL
    AND ludy_kernel.org_app_on(v_page.org_id, 'email')
    AND v_email <> '';
  v_utm_source := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(coalesce(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(coalesce(p_payload ->> 'referrerHost', ''))), '');
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(coalesce(p_payload ->> 'referralCode', ''))), '');

  -- Keep UTM/referrer/referral attribution strictly non-PII and non-enumerating: drop malformed tokens silently.
  IF v_utm_source IS NOT NULL AND (pg_catalog.length(v_utm_source) > 80 OR v_utm_source !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_source ~ '[0-9]{7,}') THEN
    v_utm_source := NULL;
  END IF;
  IF v_utm_medium IS NOT NULL AND (pg_catalog.length(v_utm_medium) > 80 OR v_utm_medium !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_medium ~ '[0-9]{7,}') THEN
    v_utm_medium := NULL;
  END IF;
  IF v_utm_campaign IS NOT NULL AND (pg_catalog.length(v_utm_campaign) > 80 OR v_utm_campaign !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_campaign ~ '[0-9]{7,}') THEN
    v_utm_campaign := NULL;
  END IF;
  IF v_utm_content IS NOT NULL AND (pg_catalog.length(v_utm_content) > 80 OR v_utm_content !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_content ~ '[0-9]{7,}') THEN
    v_utm_content := NULL;
  END IF;
  IF v_utm_term IS NOT NULL AND (pg_catalog.length(v_utm_term) > 80 OR v_utm_term !~ '^[A-Za-z0-9._:/+-]+$' OR v_utm_term ~ '[0-9]{7,}') THEN
    v_utm_term := NULL;
  END IF;
  IF v_referrer_host IS NOT NULL AND (pg_catalog.length(v_referrer_host) > 253 OR v_referrer_host !~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$') THEN
    v_referrer_host := NULL;
  END IF;
  IF v_referral_code IS NOT NULL AND v_referral_code !~ '^[A-Z0-9_-]{4,32}$' THEN
    v_referral_code := NULL;
  END IF;

  v_req_name := coalesce(v_page.form_fields ->> 'name', 'required') = 'required';
  v_req_email := coalesce(v_page.form_fields ->> 'email', 'optional') = 'required';
  v_req_phone := coalesce(v_page.form_fields ->> 'phone', 'required') = 'required';
  v_req_company := coalesce(v_page.form_fields ->> 'company', 'hidden') = 'required';
  v_req_note := coalesce(v_page.form_fields ->> 'note', 'optional') = 'required';
  v_at_pos := pg_catalog.strpos(v_email, '@');

  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_name) > 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_company) > 160
     OR pg_catalog.length(v_note) > 2000
     OR (v_req_name AND v_name = '')
     OR (v_req_email AND v_email = '')
     OR (v_req_phone AND v_phone = '')
     OR (v_req_company AND v_company = '')
     OR (v_req_note AND v_note = '')
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid landing page submission' USING ERRCODE = '22023';
  END IF;

  -- Server-side promo validation when enabled on this page (#12387, #12507): uniform opaque P0002 error on
  -- any non-existent, cross-org, party-restricted reward voucher, paused, archived, unstarted, expired, or exhausted code.
  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(coalesce(p_payload ->> 'promoCode', ''))), '');
    IF v_promo_code IS NOT NULL THEN
      IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' OR NOT ludy_kernel.org_app_on(v_page.org_id, 'crm') THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
      SELECT pc.id INTO v_promo_code_id
      FROM ludy_crm.promo_code pc
      WHERE pc.org_id = v_page.org_id
        AND pc.code = v_promo_code
        AND pc.status = 'active'
        AND pc.restricted_party_id IS NULL
        AND (pc.starts_at IS NULL OR pc.starts_at <= pg_catalog.now())
        AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
        AND (
          pc.max_total_uses IS NULL
          OR (
            pc.redemption_count - (
              SELECT pg_catalog.count(*)::int
              FROM ludy_crm.promo_redemption pr
              JOIN ludy_crm.quote q
                ON q.org_id = pr.org_id AND q.id = pr.quote_id
              WHERE pr.org_id = pc.org_id
                AND pr.promo_code_id = pc.id
                AND pr.target_kind = 'quote'
                AND pr.status = 'applied'
                AND q.status = 'sent'
                AND q.valid_until < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            )
          ) < pc.max_total_uses
        )
      LIMIT 1;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;
  END IF;

  -- Serialize per landing page so the hourly cap holds under concurrent requests.
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > pg_catalog.now() - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  v_email_consent_text := COALESCE(
    NULLIF(pg_catalog.btrim(v_page.email_consent_label), ''),
    'Tôi đồng ý nhận email tin tức và ưu đãi tiếp theo (có thể hủy đăng ký bất kỳ lúc nào).'
  );
  IF v_email_consent THEN
    v_email_consent_version := 'lp-email-v1:' OPERATOR(pg_catalog.||) pg_catalog.substr(
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_email_consent_text, 'UTF8')), 'hex'),
      1,
      16
    );
    v_stored_consent_version := pg_catalog.left(v_consent OPERATOR(pg_catalog.||) '|' OPERATOR(pg_catalog.||) v_email_consent_version, 64);
  ELSE
    v_email_consent_version := NULL;
    v_stored_consent_version := v_consent;
  END IF;

  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, email_sequence_id, promo_code_id, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, CASE WHEN v_email_consent THEN v_page.email_sequence_id ELSE NULL END, v_promo_code_id, 'queued', v_stored_consent_version, v_email_consent,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id, consented_at INTO v_id, v_consented_at;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'submissionId', v_id,
      'orgId', v_page.org_id,
      'pageId', v_page.id,
      'slug', v_page.slug,
      'pageTitle', v_page.title,
      'pipelineId', v_page.pipeline_id,
      'stageId', v_page.stage_id,
      'sourceTag', v_page.source_tag,
      'emailSequenceId', v_page.email_sequence_id,
      'promoCodeId', v_promo_code_id,
      'promoCode', v_promo_code,
      'referralCode', v_referral_code,
      'name', NULLIF(v_name, ''),
      'email', NULLIF(v_email, ''),
      'phone', NULLIF(v_phone, ''),
      'company', NULLIF(v_company, ''),
      'note', NULLIF(v_note, ''),
      'consentVersion', v_stored_consent_version,
      'emailConsentTextVersion', v_email_consent_version,
      'consentedAt', pg_catalog.to_char(v_consented_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      'emailMarketingConsent', v_email_consent,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page', v_bucket, v_body);

  RETURN v_id;
END $$;
