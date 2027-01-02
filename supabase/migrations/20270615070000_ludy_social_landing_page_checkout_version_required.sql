-- SPDX-License-Identifier: AGPL-3.0-only
-- #12852: require pageUpdatedAt in ludy_social.landing_page_checkout (22023 when missing/invalid, before promo lookup).
-- Restates ludy_social.landing_page_checkout verbatim from 20270610170000_ludy_ads_conversions_api.sql
-- with the optional v_expected_updated_at guard tightened to match ludy_social.landing_page_submit (#12310).
-- migration-lint: cross-module #12852 restate ludy_social.landing_page_checkout carrying forward 20270610170000 verbatim and requiring pageUpdatedAt before promo-code lookup
CREATE OR REPLACE FUNCTION ludy_social.landing_page_checkout(p_slug text, p_payload jsonb, p_token_sha256 text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_page ludy_social.landing_page;
  v_now timestamptz := pg_catalog.now();
  v_today date := (v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_expected_page_id text;
  v_expected_updated_at text;
  v_buyer_name text;
  v_email text;
  v_phone text;
  v_phone_k text;
  v_shipping_address text;
  v_note text;
  v_consent text;
  v_utm_source text;
  v_utm_medium text;
  v_utm_campaign text;
  v_utm_content text;
  v_utm_term text;
  v_referrer_host text;
  v_referral_code text;
  v_affiliate_code text;
  v_click_id text;
  v_click_id_kind text;
  v_affiliate_partner_id uuid := NULL;
  v_affiliate_code_applied text := NULL;
  v_at_pos integer;
  v_items jsonb;
  v_item jsonb;
  v_item_id_text text;
  v_item_id uuid;
  v_qty_text text;
  v_qty integer;
  v_seen_ids uuid[] := ARRAY[]::uuid[];
  v_cat ludy_social.landing_page_catalog_item;
  v_effective_price numeric(20, 4);
  v_currency text := NULL;
  v_minor_units integer := 0;
  v_rate numeric(6, 2);
  v_line_amount_raw numeric;
  v_line_vat_raw numeric;
  v_subtotal_raw numeric := 0;
  v_vat_raw numeric := 0;
  v_line_amount numeric(20, 4);
  v_line_vat numeric(20, 4);
  v_subtotal numeric(20, 4) := 0;
  v_vat_amount numeric(20, 4) := 0;
  v_resolved_lines jsonb := '[]'::jsonb;
  v_line_no smallint := 0;
  v_promo_code text;
  v_promo ludy_crm.promo_code;
  v_promo_code_id uuid := NULL;
  v_promo_code_applied text := NULL;
  v_promo_discount numeric(20, 4) := 0;
  v_expired_quote_holds integer := 0;
  v_party_uses integer := 0;
  v_gc_code text;
  v_gc ludy_crm.gift_card;
  v_gc_id uuid := NULL;
  v_gc_code_applied text := NULL;
  v_gc_applied numeric(20, 4) := 0;
  v_gc_new_balance numeric(20, 4) := 0;
  v_total numeric(20, 4) := 0;
  v_amount_due numeric(20, 4) := 0;
  v_bucket text;
  v_entity_id uuid;
  v_party_id uuid;
  v_party_ids uuid[];
  v_order_id uuid := ludy_kernel.uuid_v7();
  v_alloc record;
  v_year text;
  v_order_number text;
  v_payment_code text := NULL;
  v_alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_seed bytea;
  v_cand text;
  v_attempt integer;
  v_i integer;
  v_submission_id uuid;
  v_body bytea;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9][a-z0-9-]{1,58}[a-z0-9]$' THEN
    RETURN NULL;
  END IF;
  IF p_payload IS NULL OR pg_catalog.jsonb_typeof(p_payload) <> 'object'
     OR p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  SELECT p.* INTO v_page
  FROM ludy_social.landing_page p
  JOIN ludy_kernel.tenant t
    ON t.org_id = p.org_id
   AND t.status = 'active'
   AND ludy_kernel.org_app_on(t.org_id, 'social')
   AND ludy_kernel.org_app_on(t.org_id, 'crm')
  WHERE p.slug = p_slug
    AND p.status = 'published'
    AND p.catalog_enabled
  FOR SHARE OF p;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_page_id := pg_catalog.btrim(COALESCE(p_payload ->> 'pageId', ''));
  v_expected_updated_at := pg_catalog.btrim(COALESCE(p_payload ->> 'pageUpdatedAt', ''));
  IF v_expected_page_id = '' OR v_expected_page_id <> v_page.id::text THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;
  IF v_expected_updated_at = '' OR NOT pg_catalog.pg_input_is_valid(v_expected_updated_at, 'timestamptz') THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.date_trunc('milliseconds', v_expected_updated_at::timestamptz)
     <> pg_catalog.date_trunc('milliseconds', v_page.updated_at) THEN
    RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
  END IF;

  v_buyer_name := pg_catalog.btrim(COALESCE(p_payload ->> 'buyerName', COALESCE(p_payload ->> 'name', '')));
  v_email := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'email', '')));
  v_phone := pg_catalog.btrim(COALESCE(p_payload ->> 'phone', ''));
  v_shipping_address := pg_catalog.btrim(COALESCE(p_payload ->> 'shippingAddress', ''));
  v_note := pg_catalog.btrim(COALESCE(p_payload ->> 'note', ''));
  v_consent := pg_catalog.btrim(COALESCE(p_payload ->> 'consentVersion', ''));
  v_utm_source := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmSource', '')), '');
  v_utm_medium := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmMedium', '')), '');
  v_utm_campaign := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmCampaign', '')), '');
  v_utm_content := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmContent', '')), '');
  v_utm_term := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'utmTerm', '')), '');
  v_referrer_host := NULLIF(pg_catalog.lower(pg_catalog.btrim(COALESCE(p_payload ->> 'referrerHost', ''))), '');
  v_referral_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'referralCode', ''))), '');
  v_affiliate_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'affiliateCode', COALESCE(p_payload ->> 'ctv', '')))), '');
  v_click_id := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'clickId', '')), '');
  v_click_id_kind := NULLIF(pg_catalog.btrim(COALESCE(p_payload ->> 'clickIdKind', '')), '');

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
  IF v_affiliate_code IS NOT NULL AND v_affiliate_code !~ '^[A-Z0-9_-]{3,32}$' THEN
    v_affiliate_code := NULL;
  END IF;
  IF v_click_id IS NULL OR v_click_id_kind IS NULL
     OR pg_catalog.char_length(v_click_id) > 256
     OR v_click_id !~ '^[A-Za-z0-9._:/-]+$'
     OR v_click_id_kind NOT IN ('fbclid', 'gclid', 'ttclid') THEN
    v_click_id := NULL;
    v_click_id_kind := NULL;
  END IF;

  v_at_pos := pg_catalog.strpos(v_email, '@');
  IF pg_catalog.length(v_consent) NOT BETWEEN 1 AND 64
     OR pg_catalog.length(v_buyer_name) NOT BETWEEN 1 AND 120
     OR pg_catalog.length(v_email) > 254
     OR pg_catalog.length(v_phone) > 30
     OR pg_catalog.length(v_shipping_address) > 400
     OR pg_catalog.length(v_note) > 500
     OR (v_phone <> '' AND (v_phone !~ '^\+?[0-9 ().-]{3,30}$' OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6))
     OR (v_email <> '' AND (v_email ~ '\s' OR v_at_pos <= 1 OR pg_catalog.strpos(pg_catalog.substr(v_email, v_at_pos + 1), '.') <= 1))
     OR (v_phone = '' AND v_email = '') THEN
    RAISE EXCEPTION 'invalid checkout submission' USING ERRCODE = '22023';
  END IF;

  v_items := p_payload -> 'items';
  IF v_items IS NULL OR pg_catalog.jsonb_typeof(v_items) <> 'array'
     OR pg_catalog.jsonb_array_length(v_items) < 1
     OR pg_catalog.jsonb_array_length(v_items) > 12 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id_text := pg_catalog.lower(pg_catalog.btrim(COALESCE(v_item ->> 'itemId', '')));
    v_qty_text := pg_catalog.btrim(COALESCE(v_item ->> 'quantity', ''));
    IF v_item_id_text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       OR v_qty_text !~ '^[1-9][0-9]{0,2}$' THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;
    v_item_id := v_item_id_text::uuid;
    IF v_item_id = ANY(v_seen_ids) THEN
      RAISE EXCEPTION 'duplicate catalog item' USING ERRCODE = '22023';
    END IF;
    v_seen_ids := pg_catalog.array_append(v_seen_ids, v_item_id);
  END LOOP;

  PERFORM 1
  FROM ludy_social.landing_page_catalog_item ci
  WHERE ci.org_id = v_page.org_id
    AND ci.page_id = v_page.id
    AND ci.id = ANY(v_seen_ids)
  ORDER BY ci.id ASC
  FOR UPDATE;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(v_items) AS t(value) LOOP
    v_item_id := pg_catalog.lower(pg_catalog.btrim(v_item ->> 'itemId'))::uuid;
    v_qty := pg_catalog.btrim(v_item ->> 'quantity')::integer;

    SELECT ci.* INTO v_cat
    FROM ludy_social.landing_page_catalog_item ci
    WHERE ci.org_id = v_page.org_id
      AND ci.page_id = v_page.id
      AND ci.id = v_item_id
      AND ci.active;
    IF NOT FOUND OR v_qty < 1 OR v_qty > v_cat.max_qty THEN
      RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
    END IF;

    IF v_cat.out_of_stock OR (v_cat.quantity_cap IS NOT NULL AND v_cat.quantity_sold + v_qty > v_cat.quantity_cap) THEN
      RAISE EXCEPTION 'catalog_item_out_of_stock' USING ERRCODE = 'P0004';
    END IF;

    UPDATE ludy_social.landing_page_catalog_item
    SET quantity_sold = quantity_sold + v_qty,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_cat.id;

    IF v_currency IS NULL THEN
      v_currency := v_cat.currency;
      SELECT COALESCE(c.minor_units, 0) INTO v_minor_units
      FROM ludy_kernel.currency c
      WHERE c.code = v_currency;
      IF NOT FOUND THEN
        v_minor_units := CASE WHEN v_currency = 'VND' THEN 0 ELSE 2 END;
      END IF;
    ELSIF v_currency <> v_cat.currency THEN
      RAISE EXCEPTION 'mixed catalog currency' USING ERRCODE = '22023';
    END IF;

    v_effective_price := CASE
      WHEN v_cat.flash_price_amount IS NOT NULL AND v_now >= v_cat.flash_starts_at AND v_now <= v_cat.flash_ends_at
        THEN v_cat.flash_price_amount
      ELSE v_cat.unit_price
    END;

    IF NULLIF(pg_catalog.btrim(COALESCE(v_item ->> 'expectedUnitPrice', '')), '') IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(pg_catalog.btrim(v_item ->> 'expectedUnitPrice'), 'numeric') THEN
        RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
      END IF;
      IF pg_catalog.btrim(v_item ->> 'expectedUnitPrice')::numeric <> v_effective_price THEN
        RAISE EXCEPTION 'landing_page_stale' USING ERRCODE = 'P0001';
      END IF;
    END IF;

    v_rate := CASE v_cat.vat_rate
      WHEN '5%' THEN 5
      WHEN '8%' THEN 8
      WHEN '10%' THEN 10
      ELSE 0
    END;
    v_line_amount_raw := pg_catalog.round(v_effective_price * v_qty, v_minor_units);
    v_line_vat_raw := pg_catalog.round((v_line_amount_raw * v_rate) / 100, v_minor_units);
    v_subtotal_raw := v_subtotal_raw + v_line_amount_raw;
    v_vat_raw := v_vat_raw + v_line_vat_raw;
    IF v_line_amount_raw > 999999999999999 OR v_subtotal_raw + v_vat_raw > 999999999999999 THEN
      RAISE EXCEPTION 'order amount overflow' USING ERRCODE = '22023';
    END IF;
    v_line_amount := v_line_amount_raw::numeric(20, 4);
    v_line_vat := v_line_vat_raw::numeric(20, 4);
    v_subtotal := v_subtotal_raw::numeric(20, 4);
    v_vat_amount := v_vat_raw::numeric(20, 4);
    v_line_no := v_line_no + 1;
    v_resolved_lines := v_resolved_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineNo', v_line_no,
        'description', v_cat.display_title,
        'unit', v_cat.unit,
        'quantity', v_qty,
        'unitPrice', v_effective_price,
        'vatRate', v_cat.vat_rate,
        'amount', v_line_amount,
        'vatAmount', v_line_vat,
        'stockItemId', CASE WHEN v_cat.source_kind = 'stock_item' THEN v_cat.source_id ELSE NULL END,
        'catalogItemId', v_cat.id
      )
    );
  END LOOP;

  IF v_subtotal <= 0 THEN
    RAISE EXCEPTION 'invalid catalog items' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_social.landing_page_submission:' OPERATOR(pg_catalog.||) v_page.id::text, 0)
  );
  IF (
    SELECT pg_catalog.count(*)
    FROM ludy_social.landing_page_submission s
    WHERE s.org_id = v_page.org_id
      AND s.page_id = v_page.id
      AND s.created_at > v_now - interval '1 hour'
  ) >= 60 THEN
    RAISE EXCEPTION 'landing page submission limit reached' USING ERRCODE = '54000';
  END IF;

  v_bucket := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_page.org_id::text, 'UTF8')), 'hex');
  IF (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' AND p.bucket_key = v_bucket LIMIT 1001) s) >= 1000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending p WHERE p.provider = 'landing_page_checkout' LIMIT 10001) s) >= 10000
     OR (SELECT pg_catalog.count(*) FROM (SELECT 1 FROM ludy_kernel.conversation_inbound_pending LIMIT 50001) s) >= 50000 THEN
    RAISE EXCEPTION 'landing page backlog full' USING ERRCODE = '54000';
  END IF;

  SELECT le.id INTO v_entity_id
  FROM ludy_kernel.legal_entity le
  WHERE le.org_id = v_page.org_id
  ORDER BY le.is_default DESC, le.created_at ASC, le.id ASC
  LIMIT 1;
  IF v_entity_id IS NULL THEN
    RAISE EXCEPTION 'ORG_DEFAULT_ENTITY_MISSING' USING ERRCODE = '55000';
  END IF;

  v_party_id := NULL;
  IF v_phone <> '' THEN
    v_phone_k := ludy_kernel.phone_key(v_phone);
    IF v_phone_k IS NOT NULL THEN
      SELECT canonical.id INTO v_party_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party canonical
        ON canonical.org_id = p.org_id
       AND canonical.id = COALESCE(p.duplicate_of, p.id)
      WHERE p.org_id = v_page.org_id
        AND p.phone IS NOT NULL
        AND ludy_kernel.phone_key(p.phone) = v_phone_k
        AND p.erased_at IS NULL
        AND canonical.erased_at IS NULL
      ORDER BY p.created_at ASC, p.id ASC
      LIMIT 1;
    END IF;
  END IF;
  IF v_party_id IS NULL AND v_email <> '' THEN
    SELECT canonical.id INTO v_party_id
    FROM ludy_kernel.party p
    JOIN ludy_kernel.party canonical
      ON canonical.org_id = p.org_id
     AND canonical.id = COALESCE(p.duplicate_of, p.id)
    WHERE p.org_id = v_page.org_id
      AND p.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
      AND p.erased_at IS NULL
      AND canonical.erased_at IS NULL
    ORDER BY p.created_at ASC, p.id ASC
    LIMIT 1;
  END IF;

  IF v_party_id IS NULL THEN
    INSERT INTO ludy_kernel.party (
      org_id, kind, name, phone, phone_trust, email, email_trust, address, source_trust, actor_origin, tainted
    )
    VALUES (
      v_page.org_id,
      'person',
      v_buyer_name,
      NULLIF(v_phone, ''),
      CASE WHEN v_phone <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_email, ''),
      CASE WHEN v_email <> '' THEN 'unverified' ELSE NULL END,
      NULLIF(v_shipping_address, ''),
      'external',
      'ui',
      true
    )
    RETURNING id INTO v_party_id;
  END IF;

  v_promo_code := NULL;
  IF v_page.allow_promo_code THEN
    v_promo_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'promoCode', ''))), '');
  END IF;
  IF v_promo_code IS NOT NULL THEN
    IF v_promo_code !~ '^[A-Z0-9_-]{3,32}$' THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;
    SELECT pc.* INTO v_promo
    FROM ludy_crm.promo_code pc
    WHERE pc.org_id = v_page.org_id
      AND pc.code = v_promo_code
    FOR UPDATE;
    IF NOT FOUND
       OR v_promo.status <> 'active'
       OR v_promo.restricted_party_id IS NOT NULL
       OR (v_promo.starts_at IS NOT NULL AND v_promo.starts_at > v_now)
       OR (v_promo.expires_at IS NOT NULL AND v_promo.expires_at <= v_now)
       OR (v_promo.currency IS NOT NULL AND v_promo.currency <> v_currency)
       OR (v_promo.min_order_amount IS NOT NULL AND v_subtotal < v_promo.min_order_amount) THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    IF v_promo.max_total_uses IS NOT NULL THEN
      SELECT pg_catalog.count(*)::int INTO v_expired_quote_holds
      FROM ludy_crm.promo_redemption pr
      JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.target_kind = 'quote'
        AND pr.status = 'applied'
        AND q.status = 'sent'
        AND q.valid_until < v_today;
      IF (v_promo.redemption_count - v_expired_quote_holds) >= v_promo.max_total_uses THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.max_uses_per_party IS NOT NULL THEN
      SELECT COALESCE(pg_catalog.array_agg(p.id), ARRAY[v_party_id]::uuid[]) INTO v_party_ids
      FROM ludy_kernel.party p
      WHERE p.org_id = v_page.org_id
        AND (p.id = v_party_id OR p.duplicate_of = v_party_id);
      SELECT pg_catalog.count(*)::int INTO v_party_uses
      FROM ludy_crm.promo_redemption pr
      LEFT JOIN ludy_crm.quote q
        ON q.org_id = pr.org_id AND q.id = pr.quote_id
      WHERE pr.org_id = v_promo.org_id
        AND pr.promo_code_id = v_promo.id
        AND pr.party_id = ANY(v_party_ids)
        AND pr.status = 'applied'
        AND NOT (pr.target_kind = 'quote' AND q.status = 'sent' AND q.valid_until < v_today);
      IF v_party_uses >= v_promo.max_uses_per_party THEN
        RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
      END IF;
    END IF;

    IF v_promo.discount_kind = 'percent' THEN
      v_promo_discount := pg_catalog.round((v_subtotal * v_promo.discount_value) / 100, v_minor_units);
    ELSE
      v_promo_discount := pg_catalog.round(v_promo.discount_value, v_minor_units);
    END IF;
    IF v_promo.max_discount_amount IS NOT NULL THEN
      v_promo_discount := LEAST(v_promo_discount, pg_catalog.round(v_promo.max_discount_amount, v_minor_units));
    END IF;
    v_promo_discount := LEAST(v_promo_discount, v_subtotal);
    v_total := v_subtotal + v_vat_amount - v_promo_discount;
    IF v_promo_discount <= 0 OR v_total <= 0 THEN
      RAISE EXCEPTION 'promo_code_invalid' USING ERRCODE = 'P0002';
    END IF;

    v_promo_code_id := v_promo.id;
    v_promo_code_applied := v_promo.code;
  ELSE
    v_total := v_subtotal + v_vat_amount;
  END IF;

  v_gc_code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(p_payload ->> 'giftCardCode', ''))), '');
  IF v_gc_code IS NOT NULL THEN
    IF v_gc_code !~ '^[A-Z0-9_-]{14,32}$' THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    SELECT g.* INTO v_gc
    FROM ludy_crm.gift_card g
    WHERE g.org_id = v_page.org_id
      AND g.code_norm = v_gc_code
      AND g.kind = 'gift_card'
      AND g.erased_at IS NULL
      AND g.status = 'active'
      AND g.balance_amount > 0
      AND g.currency = v_currency
      AND (g.expires_at IS NULL OR g.expires_at > v_now)
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_applied := LEAST(v_gc.balance_amount, v_total);
    IF v_gc_applied <= 0 THEN
      RAISE EXCEPTION 'gift_card_invalid' USING ERRCODE = 'P0003';
    END IF;
    v_gc_new_balance := v_gc.balance_amount - v_gc_applied;
    v_gc_id := v_gc.id;
    v_gc_code_applied := v_gc.code_norm;
    v_amount_due := v_total - v_gc_applied;

    UPDATE ludy_crm.gift_card
    SET balance_amount = v_gc_new_balance,
        status = CASE WHEN v_gc_new_balance = 0 THEN 'depleted' ELSE 'active' END,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_gc.id;
  ELSE
    v_amount_due := v_total;
  END IF;

  SELECT a.period_key, a.number INTO v_alloc
  FROM ludy_kernel.number_allocate(v_page.org_id, v_entity_id, 'crm.sales_order', v_today, 'crm.sales_order', v_order_id) a;
  v_year := CASE WHEN v_alloc.period_key ~ '^[0-9]{4}' THEN pg_catalog.substr(v_alloc.period_key, 1, 4) ELSE pg_catalog.to_char(v_today, 'YYYY') END;
  v_order_number := 'DH-' OPERATOR(pg_catalog.||) v_year OPERATOR(pg_catalog.||) '-' OPERATOR(pg_catalog.||)
    CASE
      WHEN pg_catalog.length(v_alloc.number::text) >= 4 THEN v_alloc.number::text
      ELSE pg_catalog.lpad(v_alloc.number::text, 4, '0')
    END;

  IF v_currency = 'VND' THEN
    FOR v_attempt IN 1..8 LOOP
      v_seed := pg_catalog.sha256(
        pg_catalog.convert_to(v_order_id::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) v_attempt::text OPERATOR(pg_catalog.||) ':' OPERATOR(pg_catalog.||) pg_catalog.gen_random_uuid()::text, 'UTF8')
      );
      v_cand := 'LDYDH';
      FOR v_i IN 0..7 LOOP
        v_cand := v_cand OPERATOR(pg_catalog.||) pg_catalog.substr(v_alphabet, (pg_catalog.get_byte(v_seed, v_i) % 32) + 1, 1);
      END LOOP;
      IF NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order o
        WHERE o.org_id = v_page.org_id AND o.payment_code = v_cand
      ) THEN
        v_payment_code := v_cand;
        EXIT;
      END IF;
    END LOOP;
    IF v_payment_code IS NULL THEN
      RAISE EXCEPTION 'ORDER_PAYMENT_CODE_EXHAUSTED' USING ERRCODE = '53000';
    END IF;
  END IF;

  IF v_affiliate_code IS NOT NULL THEN
    SELECT ap.id, ap.code_norm
    INTO v_affiliate_partner_id, v_affiliate_code_applied
    FROM ludy_crm.affiliate_partner ap
    JOIN ludy_kernel.party ap_p0
      ON ap_p0.org_id = ap.org_id AND ap_p0.id = ap.party_id
    JOIN ludy_kernel.party ap_p
      ON ap_p.org_id = ap_p0.org_id AND ap_p.id = COALESCE(ap_p0.duplicate_of, ap_p0.id)
    WHERE ap.org_id = v_page.org_id
      AND ap.code_norm = v_affiliate_code
      AND ap.status = 'active'
      AND ap.erased_at IS NULL
      AND ap_p.erased_at IS NULL
      AND ap_p.id <> v_party_id
      AND ap_p0.id <> v_party_id
      AND NOT (
        v_email <> ''
        AND (
          (ap_p.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p.email)) = v_email)
          OR (ap_p0.email IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(ap_p0.email)) = v_email)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm = v_email
          )
        )
      )
      AND NOT (
        v_phone_k IS NOT NULL
        AND (
          (ap_p.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p.phone) = v_phone_k)
          OR (ap_p0.phone IS NOT NULL AND ludy_kernel.phone_key(ap_p0.phone) = v_phone_k)
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ap.org_id
              AND cp.party_id IN (ap_p0.id, ap_p.id)
              AND cp.kind = 'phone'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND ludy_kernel.phone_key(cp.value_norm) = v_phone_k
          )
        )
      )
    LIMIT 1;
  END IF;

  INSERT INTO ludy_crm.sales_order (
    org_id, id, quote_id, deal_id, party_id, issuer_entity_id,
    number, order_date, status, currency,
    buyer_name, buyer_tax_code, buyer_address, buyer_email,
    subtotal, vat_amount, promo_code_id, promo_code, promo_discount_amount, gift_card_id, gift_card_code, gift_card_applied_amount, total,
    affiliate_partner_id, affiliate_code,
    payment_code, payment_status,
    accepted_via, conversation_id, source_channel, landing_page_id,
    created_by
  )
  VALUES (
    v_page.org_id, v_order_id, NULL, NULL, v_party_id, v_entity_id,
    v_order_number, v_today, 'pending_confirmation', v_currency,
    v_buyer_name, NULL, NULLIF(v_shipping_address, ''), NULLIF(v_email, ''),
    v_subtotal, v_vat_amount, v_promo_code_id, v_promo_code_applied, v_promo_discount, v_gc_id, v_gc_code_applied, v_gc_applied, v_total,
    v_affiliate_partner_id, v_affiliate_code_applied,
    v_payment_code, 'unpaid',
    NULL, NULL, 'landing_page', v_page.id,
    v_page.created_by
  );

  INSERT INTO ludy_crm.sales_order_line (
    org_id, order_id, line_no, kind, description, unit,
    quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
  )
  SELECT
    v_page.org_id,
    v_order_id,
    (l ->> 'lineNo')::smallint,
    'item',
    l ->> 'description',
    NULLIF(l ->> 'unit', ''),
    (l ->> 'quantity')::numeric(20, 6),
    (l ->> 'unitPrice')::numeric(24, 8),
    0,
    CASE WHEN (l ->> 'vatRate') = 'exempt' THEN 'KCT' ELSE (l ->> 'vatRate') END,
    (l ->> 'amount')::numeric(20, 4),
    (l ->> 'vatAmount')::numeric(20, 4),
    CASE WHEN NULLIF(l ->> 'stockItemId', '') IS NOT NULL THEN (l ->> 'stockItemId')::uuid ELSE NULL END,
    CASE WHEN NULLIF(l ->> 'catalogItemId', '') IS NOT NULL THEN (l ->> 'catalogItemId')::uuid ELSE NULL END
  FROM pg_catalog.jsonb_array_elements(v_resolved_lines) AS l;

  IF v_note <> '' THEN
    INSERT INTO ludy_crm.sales_order_line (
      org_id, order_id, line_no, kind, description, unit,
      quantity, unit_price, discount_percent, vat_rate, amount, vat_amount, stock_item_id, catalog_item_id
    )
    VALUES (
      v_page.org_id,
      v_order_id,
      (v_line_no + 1)::smallint,
      'text',
      pg_catalog.left(v_note, 500),
      NULL,
      NULL,
      NULL,
      0,
      NULL,
      0,
      0,
      NULL,
      NULL
    );
  END IF;

  IF v_promo_code_id IS NOT NULL THEN
    UPDATE ludy_crm.promo_code
    SET redemption_count = redemption_count + 1,
        updated_at = v_now
    WHERE org_id = v_page.org_id
      AND id = v_promo_code_id;

    INSERT INTO ludy_crm.promo_redemption (
      org_id, promo_code_id, target_kind, quote_id, sales_order_id, party_id,
      currency, order_subtotal, discount_amount, status, applied_by
    )
    VALUES (
      v_page.org_id, v_promo_code_id, 'sales_order', NULL, v_order_id, v_party_id,
      v_currency, v_subtotal, v_promo_discount, 'applied', v_page.created_by
    );
  END IF;

  IF v_gc_id IS NOT NULL AND v_gc_applied > 0 THEN
    INSERT INTO ludy_crm.gift_card_ledger (
      org_id, gift_card_id, entry_kind, delta_amount, balance_after, currency,
      quote_id, sales_order_id, party_id, note, actor_user_id, occurred_at
    )
    VALUES (
      v_page.org_id, v_gc_id, 'redeem', -v_gc_applied, v_gc_new_balance, v_currency,
      NULL, v_order_id, v_party_id, 'landing_page_checkout', NULL, v_now
    );
  END IF;

  INSERT INTO ludy_crm.sales_order_link (
    org_id, order_id, token_sha256, expires_at, created_by
  )
  VALUES (
    v_page.org_id, v_order_id, p_token_sha256, v_now + interval '30 days', v_page.created_by
  );

  INSERT INTO ludy_social.landing_page_submission (
    org_id, page_id, party_id, sales_order_id, promo_code_id,
    submission_kind, status, consent_version, email_marketing_consent,
    utm_source, utm_medium, utm_campaign, utm_content, utm_term, referrer_host
  )
  VALUES (
    v_page.org_id, v_page.id, v_party_id, v_order_id, v_promo_code_id,
    'order', 'queued', v_consent, false,
    v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_utm_term, v_referrer_host
  )
  RETURNING id INTO v_submission_id;

  v_body := pg_catalog.convert_to(
    pg_catalog.jsonb_build_object(
      'orgId', v_page.org_id,
      'submissionId', v_submission_id,
      'pageId', v_page.id,
      'pageSlug', v_page.slug,
      'orderId', v_order_id,
      'partyId', v_party_id,
      'placedOn', v_today::text,
      'amount', pg_catalog.trim_scale(v_total)::text,
      'currency', v_currency,
      'utmSource', v_utm_source,
      'utmMedium', v_utm_medium,
      'utmCampaign', v_utm_campaign,
      'utmContent', v_utm_content,
      'utmTerm', v_utm_term,
      'referrerHost', v_referrer_host,
      'referralCode', v_referral_code,
      'clickId', v_click_id,
      'clickIdKind', v_click_id_kind
    )::text,
    'UTF8'
  );

  INSERT INTO ludy_kernel.conversation_inbound_pending (provider, bucket_key, body)
  VALUES ('landing_page_checkout', v_bucket, v_body);
  PERFORM pg_catalog.pg_notify('ludy_outbox', '');

  RETURN pg_catalog.jsonb_build_object(
    'orderId', v_order_id,
    'orderNumber', v_order_number,
    'submissionId', v_submission_id,
    'status', 'pending_confirmation',
    'currency', v_currency,
    'subtotal', pg_catalog.trim_scale(v_subtotal)::text,
    'vatAmount', pg_catalog.trim_scale(v_vat_amount)::text,
    'promoCode', v_promo_code_applied,
    'promoDiscountAmount', pg_catalog.trim_scale(v_promo_discount)::text,
    'giftCardCode', v_gc_code_applied,
    'giftCardAppliedAmount', pg_catalog.trim_scale(v_gc_applied)::text,
    'total', pg_catalog.trim_scale(v_total)::text,
    'amountDue', pg_catalog.trim_scale(v_amount_due)::text,
    'paymentCode', v_payment_code
  );
END $$;

-- migration-lint: cross-module #12852 restated ludy_social.landing_page_checkout EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM PUBLIC;
DO $$
DECLARE
  v_role name;
BEGIN
  FOR v_role IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12852 restated ludy_social.landing_page_checkout EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) FROM %I', v_role);
  END LOOP;
END $$;
-- migration-lint: cross-module #12852 restated ludy_social.landing_page_checkout EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_social.landing_page_checkout(text, jsonb, text) TO ludy_app;
