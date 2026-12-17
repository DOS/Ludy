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

-- migration-lint: cross-module #9534 extend ludy_sign.public_record_view installments projection with safe paymentCollection from ludy_finance.payment_collection_intent
CREATE OR REPLACE FUNCTION ludy_sign.public_record_view(
  p_token_sha256 text,
  p_ip_hash text DEFAULT NULL,
  p_user_agent text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());
  v_lookup record;
  v_env record;
  v_signer record;
  v_tok record;
  v_tenant record;
  v_otp_verified boolean := false;
  v_in_person boolean := false;
  v_comments_enabled boolean := false;
  v_is_sealed boolean := false;
  v_has_sealed_pdf boolean := false;
  v_has_certificate boolean := false;
  v_signer_identity_hash text;
  v_ip_hash text;
  v_ua text := pg_catalog.left(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p_user_agent, ''), '[[:cntrl:]]+', ' ', 'g')), ''), 500);
  v_actor_label text;
  v_fields jsonb := '[]'::jsonb;
  v_documents jsonb := '[]'::jsonb;
  v_comments jsonb := '[]'::jsonb;
  v_signers_progress jsonb := '[]'::jsonb;
  v_deposit jsonb;
  v_deposit_preview jsonb := NULL;
  v_dep_values jsonb := '{}'::jsonb;
  v_installments jsonb := '[]'::jsonb;
  v_installment_bank jsonb := NULL;
BEGIN
  IF p_token_sha256 IS NULL OR p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RETURN NULL;
  END IF;

  SELECT tok.id AS token_id, tok.org_id, tok.envelope_id, tok.signer_id
  INTO v_lookup
  FROM ludy_sign.signing_token tok
  WHERE tok.token_sha256 = p_token_sha256;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT e.*
  INTO v_env
  FROM ludy_sign.envelope e
  WHERE e.org_id = v_lookup.org_id
    AND e.id = v_lookup.envelope_id
  FOR UPDATE;

  SELECT s.*
  INTO v_signer
  FROM ludy_sign.signer s
  WHERE s.org_id = v_lookup.org_id
    AND s.envelope_id = v_lookup.envelope_id
    AND s.id = v_lookup.signer_id
  FOR UPDATE;

  SELECT tok.*
  INTO v_tok
  FROM ludy_sign.signing_token tok
  WHERE tok.org_id = v_lookup.org_id
    AND tok.id = v_lookup.token_id
  FOR UPDATE;

  SELECT t.name, t.status
  INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_lookup.org_id;

  v_now := pg_catalog.date_trunc('milliseconds', pg_catalog.clock_timestamp());

  IF v_tenant.status IS DISTINCT FROM 'active'
     OR NOT ludy_kernel.org_app_on(v_lookup.org_id, 'sign')
     OR v_tok.revoked_at IS NOT NULL
     OR v_tok.expires_at <= v_now
     OR v_signer.signer_role = 'cc'
     OR (
       v_signer.user_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM ludy_kernel.tenant_member m
         JOIN ludy_kernel.user_account u ON u.id = m.user_id
         WHERE m.org_id = v_lookup.org_id
           AND m.user_id = v_signer.user_id
           AND m.role IN ('owner', 'admin', 'member')
           AND u.disabled_at IS NULL
       )
     ) THEN
    RETURN NULL;
  END IF;

  v_in_person := v_tok.in_person_host_user_id IS NOT NULL;
  v_otp_verified := ludy_sign.public_otp_verified_at_for_token(v_lookup.org_id, v_signer.id, v_tok.id) IS NOT NULL;

  IF v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'seq', i.seq,
          'label', i.label,
          'amount', pg_catalog.trunc(i.amount)::text,
          'currency', i.currency,
          'percent', CASE WHEN i.percent IS NOT NULL THEN pg_catalog.trim_scale(i.percent)::text ELSE NULL END,
          'dueDate', CASE WHEN i.due_date IS NOT NULL THEN pg_catalog.to_char(i.due_date, 'YYYY-MM-DD') ELSE NULL END,
          'dueTrigger', i.due_trigger,
          'paymentCode', i.memo_token,
          'status', i.status,
          'paidAt', CASE WHEN i.paid_at IS NOT NULL
            THEN pg_catalog.to_char(i.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END,
          'paymentCollection', CASE
            WHEN ludy_kernel.org_app_on(v_lookup.org_id, 'finance') THEN (
              SELECT pg_catalog.jsonb_build_object(
                'provider', pc.provider,
                'status', pc.status,
                'amount', pg_catalog.trim_scale(pc.amount)::text,
                'currency', pc.currency,
                'paymentUrl', CASE WHEN pc.payment_url IS NOT NULL AND pc.payment_url LIKE 'https://%' THEN pc.payment_url ELSE NULL END,
                'qrData', pc.qr_data,
                'virtualAccountNumber', pc.virtual_account_number,
                'bankCode', pc.bank_code,
                'expiresAt', CASE WHEN pc.expires_at IS NOT NULL
                  THEN pg_catalog.to_char(pc.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END,
                'paidAt', CASE WHEN pc.paid_at IS NOT NULL
                  THEN pg_catalog.to_char(pc.paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
                  ELSE NULL END
              )
              FROM ludy_finance.payment_collection_intent pc
              WHERE pc.org_id = v_lookup.org_id
                AND pc.reference_kind = 'deposit'
                AND pc.reference_id = i.memo_token
                AND pc.amount = i.amount
                AND (
                  pc.status = 'paid'
                  OR (
                    pc.status = 'pending'
                    AND i.status = 'pending'
                    AND (pc.expires_at IS NULL OR pc.expires_at > pg_catalog.now())
                  )
                )
              ORDER BY (pc.status = 'paid') DESC, pc.created_at DESC
              LIMIT 1
            )
            ELSE NULL
          END
        )
        ORDER BY i.seq ASC, i.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_installments
    FROM ludy_sign.envelope_installment i
    WHERE i.org_id = v_lookup.org_id
      AND i.envelope_id = v_env.id;

    IF pg_catalog.jsonb_array_length(v_installments) > 0 THEN
      SELECT pg_catalog.jsonb_build_object(
        'bankCode', dp.bank_code,
        'bankName', dp.bank_name,
        'accountNumber', dp.account_number,
        'accountHolder', dp.account_holder
      )
      INTO v_installment_bank
      FROM ludy_sign.deposit_profile dp
      WHERE dp.org_id = v_lookup.org_id
        AND dp.is_default = true
      LIMIT 1;
    END IF;
  END IF;

  -- Direct-link .docx merge handshake before document inspection passes.
  IF v_env.direct_link_id IS NOT NULL
     AND v_env.status = 'draft'
     AND v_signer.status = 'waiting'
     AND v_signer.user_id IS NULL
     AND v_tok.used_at IS NULL
     AND NOT v_in_person
     AND (v_env.expires_at IS NULL OR v_env.expires_at > v_now) THEN
    IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'passcode_required',
        'passcodeRequired', true,
        'orgName', v_tenant.name,
        'title', v_env.title,
        'passcodeHint', v_signer.passcode_hint,
        'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
        'inPerson', false
      );
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;
    IF v_env.inspect_status = 'pending' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'preparing',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
    IF v_env.inspect_status = 'failed' THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'prepare_failed',
        'orgName', v_tenant.name,
        'title', v_env.title
      );
    END IF;
  END IF;

  IF v_tok.used_at IS NOT NULL
     AND v_signer.status = 'signed'
     AND NOT v_in_person
     AND v_env.status IN ('sent', 'in_progress', 'completed')
     AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    v_deposit := ludy_sign.deposit_public_summary_json(v_lookup.org_id, v_env.id);
    v_is_sealed := (v_env.status = 'completed' AND v_env.seal_status IS NOT DISTINCT FROM 'sealed');
    IF v_deposit IS NULL
       AND pg_catalog.jsonb_array_length(v_installments) = 0
       AND NOT v_is_sealed THEN
      RETURN NULL;
    END IF;
    IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'passcode_required',
        'passcodeRequired', true,
        'orgName', v_tenant.name,
        'title', v_env.title,
        'passcodeHint', v_signer.passcode_hint,
        'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
        'inPerson', false
      );
    END IF;
    IF v_signer.require_email_otp AND NOT v_otp_verified THEN
      RETURN pg_catalog.jsonb_build_object(
        'state', 'otp_required',
        'orgName', v_tenant.name,
        'title', v_env.title,
        'maskedEmail', ludy_sign.mask_email(v_signer.email),
        'inPerson', false
      );
    END IF;

    v_has_sealed_pdf := (
      v_is_sealed
      AND v_env.sealed_storage_key IS NOT NULL
      AND v_env.sealed_generation IS NOT NULL
      AND v_env.sealed_sha256 IS NOT NULL
    );
    v_has_certificate := (
      v_is_sealed
      AND v_env.certificate_storage_key IS NOT NULL
      AND v_env.certificate_generation IS NOT NULL
      AND v_env.certificate_sha256 IS NOT NULL
    );

    -- Safe signer completion progress (display name, role, status, timestamp only; no emails/phones).
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'name', s2.name,
          'roleLabel', s2.role_label,
          'signerRole', CASE WHEN s2.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
          'routingOrder', s2.routing_order,
          'status', s2.status,
          'signedAt', CASE WHEN s2.signed_at IS NOT NULL
            THEN pg_catalog.to_char(s2.signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY s2.routing_order ASC, s2.created_at ASC, s2.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_signers_progress
    FROM ludy_sign.signer s2
    WHERE s2.org_id = v_lookup.org_id
      AND s2.envelope_id = v_env.id
      AND s2.signer_role <> 'cc';

    RETURN pg_catalog.jsonb_build_object(
      'state', 'already_completed',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'status', v_env.status,
      'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
      'completedAt', CASE WHEN v_env.completed_at IS NOT NULL
        THEN pg_catalog.to_char(v_env.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasSealedPdf', v_has_sealed_pdf,
      'hasCertificate', v_has_certificate,
      'signers', v_signers_progress,
      'deposit', v_deposit,
      'installments', v_installments,
      'installmentBank', v_installment_bank
    );
  END IF;

  IF v_tok.used_at IS NOT NULL
     OR v_signer.status NOT IN ('pending', 'viewed')
     OR v_env.status NOT IN ('sent', 'in_progress')
     OR v_env.inspect_status IS DISTINCT FROM 'passed'
     OR (v_env.expires_at IS NOT NULL AND v_env.expires_at <= v_now) THEN
    RETURN NULL;
  END IF;

  IF v_signer.passcode_hash IS NOT NULL AND v_signer.passcode_verified_at IS NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'passcode_required',
      'passcodeRequired', true,
      'orgName', v_tenant.name,
      'title', v_env.title,
      'passcodeHint', v_signer.passcode_hint,
      'passcodeLockedUntil', CASE WHEN v_signer.passcode_locked_until IS NOT NULL AND v_signer.passcode_locked_until > v_now THEN v_signer.passcode_locked_until ELSE NULL END,
      'inPerson', v_in_person
    );
  END IF;

  UPDATE ludy_sign.signing_token
  SET last_viewed_at = v_now
  WHERE org_id = v_lookup.org_id
    AND id = v_tok.id;

  IF v_signer.status = 'pending' THEN
    v_ip_hash := ludy_sign.public_keyed_ip_hash(v_lookup.org_id, p_ip_hash);
    v_actor_label := COALESCE(NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(v_signer.email, v_signer.name), '[[:cntrl:]]+', ' ', 'g')), ''), 'Signer');
    v_actor_label := pg_catalog.left(v_actor_label, 254);

    UPDATE ludy_sign.signer
    SET status = 'viewed',
        viewed_at = COALESCE(v_signer.viewed_at, v_now),
        signer_ip_hash = COALESCE(v_ip_hash, v_signer.signer_ip_hash),
        signer_user_agent = COALESCE(v_ua, v_signer.signer_user_agent),
        updated_at = v_now
    WHERE org_id = v_lookup.org_id
      AND id = v_signer.id;

    IF v_tok.in_person_host_user_id IS NOT NULL THEN
      PERFORM ludy_sign.public_append_event_with_host(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object(
          'routingOrder', v_signer.routing_order,
          'hostUserId', v_tok.in_person_host_user_id::text
        ),
        v_ip_hash,
        v_ua,
        v_now,
        v_tok.in_person_host_user_id
      );
    ELSE
      PERFORM ludy_sign.public_append_event(
        v_lookup.org_id,
        v_env.id,
        v_signer.id,
        'signer_viewed',
        'signer',
        v_actor_label,
        v_env.source_sha256,
        pg_catalog.jsonb_build_object('routingOrder', v_signer.routing_order),
        v_ip_hash,
        v_ua,
        v_now
      );
    END IF;
  END IF;

  IF v_signer.require_email_otp AND NOT v_otp_verified THEN
    RETURN pg_catalog.jsonb_build_object(
      'state', 'otp_required',
      'orgName', v_tenant.name,
      'title', v_env.title,
      'maskedEmail', ludy_sign.mask_email(v_signer.email),
      'inPerson', v_in_person
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', d.id,
        'docIndex', d.doc_index,
        'title', d.title,
        'pageCount', COALESCE(d.page_count, 1),
        'pageDimensions', COALESCE(d.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', d.source_sha256
      )
      ORDER BY d.doc_index ASC, d.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_documents
  FROM ludy_sign.envelope_document d
  WHERE d.org_id = v_lookup.org_id
    AND d.envelope_id = v_env.id;

  IF pg_catalog.jsonb_array_length(v_documents) = 0 THEN
    v_documents := pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'id', NULL,
        'docIndex', 1,
        'title', v_env.title,
        'pageCount', COALESCE(v_env.page_count, 1),
        'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
        'sourceSha256', v_env.source_sha256
      )
    );
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', f.id,
        'documentId', f.document_id,
        'fieldKey', f.field_key,
        'fieldType', f.field_type,
        'pageNumber', f.page_number,
        'xNorm', f.x_norm::text,
        'yNorm', f.y_norm::text,
        'wNorm', f.w_norm::text,
        'hNorm', f.h_norm::text,
        'label', f.label,
        'required', f.required,
        'fontSizePt', f.font_size_pt,
        'valueText', f.value_text,
        'valueChecked', f.value_checked,
        'options', f.options_json,
        'condition', f.condition_json,
        'formula', f.formula_json,
        'validation', f.validation_json,
        'attachment', CASE WHEN f.attachment_file_id IS NOT NULL THEN pg_catalog.jsonb_build_object(
          'fileId', f.attachment_file_id,
          'filename', f.attachment_filename,
          'contentType', f.attachment_content_type,
          'sizeBytes', f.attachment_size_bytes,
          'sha256', f.attachment_sha256,
          'uploadedAt', CASE WHEN f.filled_at IS NOT NULL
            THEN pg_catalog.to_char(f.filled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        ) ELSE NULL END
      )
      ORDER BY COALESCE(d.doc_index, 1) ASC, f.page_number, f.y_norm, f.x_norm, f.id
    ),
    '[]'::jsonb
  )
  INTO v_fields
  FROM ludy_sign.field f
  LEFT JOIN ludy_sign.envelope_document d
    ON d.org_id = f.org_id
   AND d.id = f.document_id
  WHERE f.org_id = v_lookup.org_id
    AND f.envelope_id = v_env.id
    AND f.signer_id = v_signer.id;

  SELECT dc.dependency_values
  INTO v_dep_values
  FROM ludy_sign.public_dependency_context(v_lookup.org_id, v_env.id, v_signer.id) AS dc;

  IF NOT v_in_person AND v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes') THEN
    SELECT pg_catalog.jsonb_build_object(
      'amountMode', 'formula',
      'formulaFieldKey', ed.formula_field_key,
      'depositPercent', ed.deposit_percent
    )
    INTO v_deposit_preview
    FROM ludy_sign.envelope_deposit ed
    WHERE ed.org_id = v_lookup.org_id
      AND ed.envelope_id = v_env.id
      AND ed.amount_mode = 'formula'
      AND ed.snapshot_frozen_at IS NOT NULL
      AND ed.formula_field_key IS NOT NULL
      AND ed.deposit_percent IS NOT NULL
    LIMIT 1;
  END IF;

  v_comments_enabled :=
    (NOT v_in_person)
    AND (v_env.source_kind NOT IN ('hr_contract', 'meeting_minutes'))
    AND v_signer.require_email_otp
    AND v_otp_verified;

  IF v_comments_enabled THEN
    v_signer_identity_hash := pg_catalog.encode(
      pg_catalog.sha256(
        pg_catalog.convert_to(
          v_lookup.org_id::text
            || '|' || v_signer.id::text
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.name, '')))
            || '|' || pg_catalog.lower(pg_catalog.btrim(COALESCE(v_signer.email, '')))
            || '|' || v_signer.delegation_count::text,
          'UTF8'
        )
      ),
      'hex'
    );
    SELECT COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', sub.id,
          'parentCommentId', sub.parent_comment_id,
          'documentId', sub.document_id,
          'docIndex', sub.doc_index,
          'pageNumber', sub.page_number,
          'quoteExcerpt', sub.quote_excerpt,
          'authorType', sub.author_type,
          'authorLabel', sub.author_label,
          'body', sub.body,
          'status', sub.status,
          'tainted', sub.tainted,
          'createdAt', pg_catalog.to_char(sub.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'resolvedAt', CASE WHEN sub.resolved_at IS NOT NULL
            THEN pg_catalog.to_char(sub.resolved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        )
        ORDER BY sub.created_at ASC, sub.id ASC
      ),
      '[]'::jsonb
    )
    INTO v_comments
    FROM (
      SELECT c.*
      FROM ludy_sign.envelope_comment c
      WHERE c.org_id = v_lookup.org_id
        AND c.envelope_id = v_env.id
        AND c.signer_id = v_signer.id
        AND c.signer_identity_hash = v_signer_identity_hash
      ORDER BY c.created_at ASC, c.id ASC
      LIMIT 200
    ) sub;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'state', 'ready',
    'orgName', v_tenant.name,
    'title', v_env.title,
    'message', v_env.message,
    'signerName', v_signer.name,
    'roleLabel', v_signer.role_label,
    'signerRole', CASE WHEN v_signer.signer_role = 'approver' THEN 'approver' ELSE 'signer' END,
    'expiresAt', pg_catalog.to_char(v_tok.expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'pageCount', COALESCE(v_env.page_count, 1),
    'pageDimensions', COALESCE(v_env.page_dimensions_json, '[]'::jsonb),
    'documents', v_documents,
    'requireEmailOtp', v_signer.require_email_otp,
    'otpVerified', v_otp_verified,
    'allowDelegation', (v_env.allow_delegation AND v_tok.in_person_host_user_id IS NULL AND v_signer.user_id IS NULL AND v_signer.signer_role IN ('signer', 'approver') AND v_signer.delegation_count < 2),
    'delegationCount', v_signer.delegation_count,
    'delegatedFromName', v_signer.delegated_from_name,
    'inPerson', v_in_person,
    'fields', v_fields,
    'dependencyValues', COALESCE(v_dep_values, '{}'::jsonb),
    'depositPreview', v_deposit_preview,
    'commentsEnabled', v_comments_enabled,
    'comments', v_comments,
    'installments', v_installments,
    'installmentBank', v_installment_bank,
    'sharedSummary', CASE
      WHEN v_env.share_summary_with_signers AND v_env.shared_summary_json IS NOT NULL THEN v_env.shared_summary_json
      ELSE NULL
    END
  );
END $$;

-- migration-lint: cross-module #9534 restate REVOKE/GRANT on ludy_sign.public_record_view
REVOKE ALL ON FUNCTION ludy_sign.public_record_view(text, text, text) FROM PUBLIC;
-- migration-lint: cross-module #9534 grant execute on ludy_sign.public_record_view to ludy_app only
GRANT EXECUTE ON FUNCTION ludy_sign.public_record_view(text, text, text) TO ludy_app;
