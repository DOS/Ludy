-- SPDX-License-Identifier: AGPL-3.0-only
-- Tingee payment collection cross-app public resolvers for CRM quotes (#6822) and eSign deposits/installments (Issue #9534, Slice 3).
-- Both resolvers are read-only orgless SECURITY DEFINER functions that derive org_id strictly from the validated
-- capability token, enforce active tenant + module gates, intersect eSign references strictly with the token's own
-- envelope, enforce https://-only paymentUrl, and return ONLY minimal safe checkout fields (never internal IDs or secrets).

-- migration-lint: cross-module #9534 quote_link_payment_collection reads ludy_crm.quote_link/quote and ludy_finance.payment_collection_intent for public quote checkout
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_payment_collection(p_token text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_intent record;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;

  SELECT l.* INTO v_link
  FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');

  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM ludy_kernel.tenant t
    WHERE t.org_id = v_link.org_id
      AND t.status = 'active'
      AND ludy_kernel.org_app_on(t.org_id, 'crm')
      AND ludy_kernel.org_app_on(t.org_id, 'finance')
  ) THEN
    RETURN NULL;
  END IF;

  SELECT q.* INTO v_quote
  FROM ludy_crm.quote q
  WHERE q.org_id = v_link.org_id
    AND q.id = v_link.quote_id;

  IF v_quote.id IS NULL OR v_quote.status NOT IN ('sent', 'accepted') THEN
    RETURN NULL;
  END IF;

  SELECT
    i.provider,
    i.status,
    pg_catalog.trim_scale(i.amount)::text AS amount,
    i.currency,
    CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END AS payment_url,
    i.qr_data,
    i.virtual_account_number,
    i.bank_code,
    CASE WHEN i.expires_at IS NOT NULL
      THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL END AS expires_at,
    CASE WHEN i.paid_at IS NOT NULL
      THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL END AS paid_at
  INTO v_intent
  FROM ludy_finance.payment_collection_intent i
  WHERE i.org_id = v_quote.org_id
    AND i.reference_kind = 'quote'
    AND i.reference_id = v_quote.id::text
    AND (
      i.status = 'paid'
      OR (
        i.status = 'pending'
        AND i.amount = v_quote.total
        AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
        AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
      )
    )
  ORDER BY (i.status = 'paid') DESC, i.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'provider', v_intent.provider,
    'status', v_intent.status,
    'amount', v_intent.amount,
    'currency', v_intent.currency,
    'paymentUrl', v_intent.payment_url,
    'qrData', v_intent.qr_data,
    'virtualAccountNumber', v_intent.virtual_account_number,
    'bankCode', v_intent.bank_code,
    'expiresAt', v_intent.expires_at,
    'paidAt', v_intent.paid_at
  );
END $$;

-- migration-lint: cross-module #9534 revoke/grant on ludy_crm.quote_link_payment_collection
REVOKE ALL ON FUNCTION ludy_crm.quote_link_payment_collection(text) FROM PUBLIC;
-- migration-lint: cross-module #9534 grant execute on ludy_crm.quote_link_payment_collection to ludy_app only
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_payment_collection(text) TO ludy_app;

-- migration-lint: cross-module #9534 public_deposit_payment_collection reads ludy_sign token/envelope/deposit/installment and ludy_finance.payment_collection_intent
CREATE OR REPLACE FUNCTION ludy_sign.public_deposit_payment_collection(
  p_token_hash text,
  p_reference_ids text[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tok record;
  v_result jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN '{}'::jsonb;
  END IF;
  IF p_reference_ids IS NULL OR pg_catalog.array_length(p_reference_ids, 1) IS NULL THEN
    RETURN '{}'::jsonb;
  END IF;
  IF pg_catalog.array_length(p_reference_ids, 1) > 50 THEN
    RETURN '{}'::jsonb;
  END IF;

  SELECT
    st.org_id,
    e.id AS envelope_id,
    e.source_kind
  INTO v_tok
  FROM ludy_sign.signing_token st
  JOIN ludy_sign.envelope e
    ON e.org_id = st.org_id
   AND e.id = st.envelope_id
  JOIN ludy_kernel.tenant t
    ON t.org_id = st.org_id
  WHERE st.token_sha256 = p_token_hash
    AND st.revoked_at IS NULL
    AND (st.expires_at > pg_catalog.now() OR st.used_at IS NOT NULL)
    AND t.status = 'active'
    AND ludy_kernel.org_app_on(t.org_id, 'sign')
    AND ludy_kernel.org_app_on(t.org_id, 'finance')
    AND e.status IN ('sent', 'in_progress', 'completed')
    AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN '{}'::jsonb;
  END IF;

  -- Strict envelope ownership + exact amount + status intersection: only memo tokens belonging to
  -- THIS envelope with an exact matching amount (and pending status for pending installment intents) resolve.
  SELECT COALESCE(
    pg_catalog.jsonb_object_agg(
      picked.reference_id,
      pg_catalog.jsonb_build_object(
        'provider', picked.provider,
        'status', picked.status,
        'amount', picked.amount,
        'currency', picked.currency,
        'paymentUrl', picked.payment_url,
        'qrData', picked.qr_data,
        'virtualAccountNumber', picked.virtual_account_number,
        'bankCode', picked.bank_code,
        'expiresAt', picked.expires_at,
        'paidAt', picked.paid_at
      )
    ),
    '{}'::jsonb
  )
  INTO v_result
  FROM (
    WITH allowed_refs AS (
      SELECT
        ed.memo_token AS ref_id,
        ed.amount AS expected_amount,
        true AS allow_pending
      FROM ludy_sign.envelope_deposit ed
      WHERE ed.org_id = v_tok.org_id
        AND ed.envelope_id = v_tok.envelope_id
        AND ed.amount IS NOT NULL
        AND ed.memo_token = ANY(p_reference_ids)
      UNION ALL
      SELECT
        ei.memo_token AS ref_id,
        ei.amount AS expected_amount,
        (ei.status = 'pending') AS allow_pending
      FROM ludy_sign.envelope_installment ei
      WHERE ei.org_id = v_tok.org_id
        AND ei.envelope_id = v_tok.envelope_id
        AND ei.memo_token = ANY(p_reference_ids)
    )
    SELECT DISTINCT ON (i.reference_id)
      i.reference_id,
      i.provider,
      i.status,
      pg_catalog.trim_scale(i.amount)::text AS amount,
      i.currency,
      CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END AS payment_url,
      i.qr_data,
      i.virtual_account_number,
      i.bank_code,
      CASE WHEN i.expires_at IS NOT NULL
        THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END AS expires_at,
      CASE WHEN i.paid_at IS NOT NULL
        THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END AS paid_at
    FROM ludy_finance.payment_collection_intent i
    JOIN allowed_refs ar
      ON ar.ref_id = i.reference_id
     AND i.amount = ar.expected_amount
    WHERE i.org_id = v_tok.org_id
      AND i.reference_kind = 'deposit'
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND ar.allow_pending
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY i.reference_id, (i.status = 'paid') DESC, i.created_at DESC
  ) picked;

  RETURN v_result;
END $$;

-- migration-lint: cross-module #9534 revoke/grant on ludy_sign.public_deposit_payment_collection
REVOKE ALL ON FUNCTION ludy_sign.public_deposit_payment_collection(text, text[]) FROM PUBLIC;
-- migration-lint: cross-module #9534 grant execute on ludy_sign.public_deposit_payment_collection to ludy_app only
GRANT EXECUTE ON FUNCTION ludy_sign.public_deposit_payment_collection(text, text[]) TO ludy_app;
