-- SPDX-License-Identifier: AGPL-3.0-only
-- Tingee payment collection cross-app public resolvers for CRM quotes (#6822) and eSign deposits (Issue #9534, Slice 3).
-- Extends the two existing audited resolvers (ludy_crm.quote_link_view and internal ludy_sign.deposit_public_summary_json)
-- with minimal safe paymentCollection checkout fields (https://-only paymentUrl, exact amount match, active finance app gate,
-- never exposing internal IDs or secrets). Adds zero new ludy_app-executable SECURITY DEFINER functions.

-- migration-lint: cross-module #9534 extend ludy_crm.quote_link_view to attach safe paymentCollection from ludy_finance.payment_collection_intent
CREATE OR REPLACE FUNCTION ludy_crm.quote_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.quote_link;
  v_quote ludy_crm.quote;
  v_today date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_payment_collection jsonb := NULL;
BEGIN
  IF p_token IS NULL OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.quote_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm')) THEN
    RETURN NULL;
  END IF;
  -- Locked first (a send of a revision waits), so the status read here is the one the two updates below act on.
  SELECT q.* INTO v_quote FROM ludy_crm.quote q WHERE q.org_id = v_link.org_id AND q.id = v_link.quote_id FOR UPDATE;
  IF v_quote.id IS NULL OR v_quote.status NOT IN ('sent', 'accepted', 'declined') THEN
    RETURN NULL;
  END IF;
  -- The quote row first, then the link: the send of a revision locks them in that order too, so the two cannot deadlock.
  IF v_quote.first_viewed_at IS NULL THEN
    UPDATE ludy_crm.quote SET first_viewed_at = pg_catalog.now() WHERE org_id = v_quote.org_id AND id = v_quote.id AND status IN ('sent', 'accepted', 'declined');
  END IF;
  UPDATE ludy_crm.quote_link SET views = views + 1, first_viewed_at = coalesce(first_viewed_at, pg_catalog.now()) WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  IF v_quote.status IN ('sent', 'accepted') AND ludy_kernel.org_app_on(v_quote.org_id, 'finance') THEN
    SELECT pg_catalog.jsonb_build_object(
      'provider', i.provider,
      'status', i.status,
      'amount', pg_catalog.trim_scale(i.amount)::text,
      'currency', i.currency,
      'paymentUrl', CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
      'qrData', i.qr_data,
      'virtualAccountNumber', i.virtual_account_number,
      'bankCode', i.bank_code,
      'expiresAt', CASE WHEN i.expires_at IS NOT NULL
        THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN i.paid_at IS NOT NULL
        THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END
    )
    INTO v_payment_collection
    FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = v_quote.org_id
      AND i.reference_kind = 'quote'
      AND i.reference_id = v_quote.id::text
      AND i.amount = v_quote.total
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND (v_quote.status = 'accepted' OR v_quote.valid_until IS NULL OR v_quote.valid_until >= v_today)
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, i.created_at DESC
    LIMIT 1;
  END IF;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'number', v_quote.number,
      'revision', v_quote.revision,
      'status', v_quote.status,
      'expired', v_quote.status = 'sent' AND v_quote.valid_until < v_today,
      'validUntil', v_quote.valid_until,
      'sentAt', v_quote.sent_at,
      'notes', v_quote.remarks,
      'terms', v_quote.terms,
      'subtotal', v_quote.subtotal::text,
      'vatAmount', v_quote.vat_amount::text,
      'total', v_quote.total::text,
      -- The seller as it was when the quote was sent; a quote sent before the snapshot existed (no seller_name) shows the live letterhead.
      'seller', CASE WHEN v_quote.seller_name IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'name', v_quote.seller_name,
          'taxCode', v_quote.seller_tax_code,
          'address', v_quote.seller_address,
          'phone', v_quote.seller_phone,
          'email', v_quote.seller_email,
          'bankNote', v_quote.seller_bank_note)
        ELSE (
        SELECT pg_catalog.jsonb_build_object(
          'name', coalesce(e.name, t.name),
          'taxCode', e.tax_code,
          'address', t.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', s.bank_note)
        FROM ludy_kernel.tenant t
        LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = t.org_id AND e.id = v_quote.issuer_entity_id
        LEFT JOIN ludy_crm.quote_setting s ON s.org_id = t.org_id
        WHERE t.org_id = v_quote.org_id) END,
      -- Whether the quote's letterhead has a logo (the one frozen at the send, else the org's own); the image itself comes from quote_link_logo, by the same token.
      'hasLogo', EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = v_quote.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
          AND f.id = CASE WHEN v_quote.seller_logo_frozen THEN v_quote.seller_logo_file_id
                          ELSE (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_quote.org_id) END),
      'buyer', pg_catalog.jsonb_build_object('name', v_quote.buyer_name, 'taxCode', v_quote.buyer_tax_code, 'address', v_quote.buyer_address),
      'lines', coalesce((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'lineNo', l.line_no,
          'kind', l.kind,
          'description', l.description,
          'unit', l.unit,
          'quantity', l.quantity::text,
          'unitPrice', l.unit_price::text,
          'discountPercent', l.discount_percent::text,
          'vatRate', l.vat_rate,
          'amount', l.amount::text,
          'vatAmount', l.vat_amount::text) ORDER BY l.line_no)
        FROM ludy_crm.quote_line l
        WHERE l.org_id = v_quote.org_id AND l.quote_id = v_quote.id), '[]'::jsonb),
      'paymentCollection', v_payment_collection));
END $$;

-- migration-lint: cross-module #9534 restate REVOKE/GRANT on ludy_crm.quote_link_view
REVOKE ALL ON FUNCTION ludy_crm.quote_link_view(text) FROM PUBLIC;
-- migration-lint: cross-module #9534 grant execute on ludy_crm.quote_link_view to ludy_app only
GRANT EXECUTE ON FUNCTION ludy_crm.quote_link_view(text) TO ludy_app;

-- migration-lint: cross-module #9534 extend internal ludy_sign.deposit_public_summary_json to attach safe paymentCollection from ludy_finance.payment_collection_intent
CREATE OR REPLACE FUNCTION ludy_sign.deposit_public_summary_json(
  p_org_id uuid,
  p_envelope_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'amount', pg_catalog.trim_scale(ed.amount)::text,
    'currency', ed.currency,
    'memoToken', ed.memo_token,
    'dueDays', ed.due_days,
    'note', ed.note,
    'bankCode', ed.snapshot_bank_code,
    'bankName', ed.snapshot_bank_name,
    'accountNumber', ed.snapshot_account_number,
    'accountHolder', ed.snapshot_account_holder,
    'hasQrPng', (ed.amount_mode = 'fixed' AND ed.snapshot_vietqr_file_id IS NOT NULL),
    'emvcoPayload', ed.snapshot_emvco_payload,
    'signerNoticeAt', CASE
      WHEN ed.signer_notice_at IS NOT NULL
      THEN pg_catalog.to_char(ed.signer_notice_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ELSE NULL
    END,
    'signerNoticeNote', ed.signer_notice_note,
    'signerProofFilename', ed.signer_proof_filename,
    'signerProofSha256', ed.signer_proof_sha256,
    'paymentCollection', CASE
      WHEN ludy_kernel.org_app_on(p_org_id, 'finance') THEN (
        SELECT pg_catalog.jsonb_build_object(
          'provider', i.provider,
          'status', i.status,
          'amount', pg_catalog.trim_scale(i.amount)::text,
          'currency', i.currency,
          'paymentUrl', CASE WHEN i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
          'qrData', i.qr_data,
          'virtualAccountNumber', i.virtual_account_number,
          'bankCode', i.bank_code,
          'expiresAt', CASE WHEN i.expires_at IS NOT NULL
            THEN pg_catalog.to_char(i.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'paidAt', CASE WHEN i.paid_at IS NOT NULL
            THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        FROM ludy_finance.payment_collection_intent i
        WHERE i.org_id = p_org_id
          AND i.reference_kind = 'deposit'
          AND i.reference_id = ed.memo_token
          AND i.amount = ed.amount
          AND (
            i.status = 'paid'
            OR (i.status = 'pending' AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now()))
          )
        ORDER BY (i.status = 'paid') DESC, i.created_at DESC
        LIMIT 1
      )
      ELSE NULL
    END
  )
  FROM ludy_sign.envelope_deposit ed
  JOIN ludy_sign.envelope e
    ON e.org_id = ed.org_id AND e.id = ed.envelope_id
  WHERE ed.org_id = p_org_id
    AND ed.envelope_id = p_envelope_id
    AND ed.snapshot_frozen_at IS NOT NULL
    AND e.source_kind NOT IN ('hr_contract', 'meeting_minutes')
    AND ed.amount IS NOT NULL
    AND (ed.amount_mode = 'fixed' OR e.status = 'completed');
$$;

-- migration-lint: cross-module #9534 restate REVOKE ALL on internal ludy_sign.deposit_public_summary_json (not granted to ludy_app)
REVOKE ALL ON FUNCTION ludy_sign.deposit_public_summary_json(uuid, uuid) FROM PUBLIC;
