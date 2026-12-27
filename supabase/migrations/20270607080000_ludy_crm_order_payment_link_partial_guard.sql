-- SPDX-License-Identifier: AGPL-3.0-only
-- Sales order duplicate-payment guard when Finance is off (Issue #12423, follow-up of #12303).
--   1. Restates `ludy_crm.sales_order_link_view(text)` whole from `20270607020000_ludy_crm_order_payment_link.sql` with two
--      changes: `v_has_partial_collection` no longer depends on Finance being on (as in `ludy_crm.quote_link_view`), and
--      quotes that failed or were cancelled before a carrier took the parcel are left out before the five-row limit.
--   2. Adds `ludy_crm.sales_order_has_collection(uuid, uuid)`, the same check for the seller's screens and payment reminders:
--      `ctx.query` answers `not_installed` for Finance while the app is off, so CRM needs a read of its own.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- migration-lint: cross-module #12423 restate audited ludy_crm.sales_order_link_view so a collected payment still hides transfer instructions while Finance is off
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_link_view(p_token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_link ludy_crm.sales_order_link;
  v_order ludy_crm.sales_order;
  v_tenant ludy_kernel.tenant;
  v_finance_on boolean := false;
  v_quote_payment_status text := 'unpaid';
  v_quote_payment_code text := NULL;
  v_effective_payment_status text := 'unpaid';
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_has_partial_collection boolean := false;
  v_total_lines integer := 0;
  v_delivered_lines integer := 0;
  v_any_delivered boolean := false;
  v_fulfillment_status text := 'pending';
  v_shipments jsonb := '[]'::jsonb;
BEGIN
  IF p_token IS NULL OR pg_catalog.length(p_token) <> 43 OR p_token !~ '^[A-Za-z0-9_-]{43}$' THEN
    RETURN NULL;
  END IF;
  SELECT l.* INTO v_link FROM ludy_crm.sales_order_link l
  WHERE l.token_sha256 = pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_token, 'UTF8')), 'hex');
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;
  SELECT t.* INTO v_tenant
  FROM ludy_kernel.tenant t
  WHERE t.org_id = v_link.org_id AND t.status = 'active' AND ludy_kernel.org_app_on(t.org_id, 'crm');
  IF v_tenant.org_id IS NULL THEN
    RETURN NULL;
  END IF;

  -- Lock order first, then link (consistent lock order to prevent deadlocks).
  SELECT o.* INTO v_order FROM ludy_crm.sales_order o
  WHERE o.org_id = v_link.org_id AND o.id = v_link.order_id FOR UPDATE;
  IF v_order.id IS NULL OR v_order.status NOT IN ('confirmed', 'cancelled') THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM ludy_kernel.party p
    WHERE p.org_id = v_order.org_id AND p.id = v_order.party_id AND p.erased_at IS NULL
  ) THEN
    RETURN NULL;
  END IF;

  -- Re-verify link is still active after locking the order so a concurrent revocation is never bypassed.
  SELECT l.* INTO v_link FROM ludy_crm.sales_order_link l
  WHERE l.org_id = v_order.org_id AND l.id = v_link.id FOR UPDATE;
  IF v_link.id IS NULL OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RETURN NULL;
  END IF;

  UPDATE ludy_crm.sales_order_link
  SET views = views + 1,
      first_viewed_at = COALESCE(first_viewed_at, pg_catalog.now())
  WHERE org_id = v_link.org_id AND id = v_link.id AND revoked_at IS NULL;

  v_finance_on := ludy_kernel.org_app_on(v_order.org_id, 'finance');

  IF v_order.quote_id IS NOT NULL THEN
    SELECT COALESCE(q.payment_status, 'unpaid'), q.payment_code
    INTO v_quote_payment_status, v_quote_payment_code
    FROM ludy_crm.quote q
    WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id;
  END IF;
  -- If the linked quote already has a proposed or confirmed payment, never ask the customer to pay again:
  -- surface `proposed` (awaiting seller confirmation on the order) without auto-marking the order `paid`.
  v_effective_payment_status := CASE
    WHEN v_order.payment_status = 'unpaid' AND COALESCE(v_quote_payment_status, 'unpaid') <> 'unpaid' THEN 'proposed'
    ELSE v_order.payment_status
  END;

  -- Money already collected blocks a second transfer whether or not Finance is on now (#12423): the bank note below is
  -- shown with Finance off, so this check must not depend on v_finance_on.
  IF v_order.status = 'confirmed' THEN
    SELECT EXISTS (
      SELECT 1 FROM ludy_finance.payment_collection_intent i
      WHERE i.org_id = v_order.org_id
        AND (v_order.issuer_entity_id IS NULL OR i.legal_entity_id = v_order.issuer_entity_id)
        AND i.provider = 'tingee'
        AND (
          (i.reference_kind = 'sales_order' AND (i.reference_id = v_order.id::text OR (v_order.payment_code IS NOT NULL AND i.reference_id = v_order.payment_code)))
          OR (v_order.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = v_order.quote_id::text OR (v_quote_payment_code IS NOT NULL AND i.reference_id = v_quote_payment_code)))
        )
        AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
    ) INTO v_has_partial_collection;
  END IF;

  IF v_order.status = 'confirmed' AND v_finance_on THEN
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
    WHERE i.org_id = v_order.org_id
      AND (v_order.issuer_entity_id IS NULL OR i.legal_entity_id = v_order.issuer_entity_id)
      AND i.provider = 'tingee'
      AND (
        (i.reference_kind = 'sales_order' AND (i.reference_id = v_order.id::text OR (v_order.payment_code IS NOT NULL AND i.reference_id = v_order.payment_code)))
        OR (v_order.quote_id IS NOT NULL AND i.reference_kind = 'quote' AND (i.reference_id = v_order.quote_id::text OR (v_quote_payment_code IS NOT NULL AND i.reference_id = v_quote_payment_code)))
      )
      AND i.amount = v_order.total
      AND i.currency = v_order.currency
      AND (
        i.status = 'paid'
        OR (
          i.status = 'pending'
          AND v_effective_payment_status = 'unpaid'
          AND NOT v_has_partial_collection
          AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
        )
      )
    ORDER BY (i.status = 'paid') DESC, (i.reference_kind = 'sales_order') DESC, i.created_at DESC
    LIMIT 1;

    IF v_order.currency = 'VND' AND v_order.payment_code IS NOT NULL THEN
      IF v_effective_payment_status = 'paid' THEN
        v_vietqr := pg_catalog.jsonb_build_object(
          'status', 'paid',
          'transferCode', v_order.payment_code,
          'amount', pg_catalog.trim_scale(COALESCE(v_order.payment_paid_amount, v_order.total))::text,
          'currency', 'VND',
          'bankCode', NULL,
          'accountNumber', NULL,
          'paidAt', CASE WHEN v_order.payment_paid_at IS NOT NULL
            THEN pg_catalog.to_char(v_order.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
            ELSE NULL END
        );
      ELSIF v_effective_payment_status = 'unpaid'
        AND NOT v_has_partial_collection
        AND v_order.issuer_entity_id IS NOT NULL THEN
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
        INTO v_vietqr_candidates
        FROM (
          SELECT b.bank_code, b.account_number
          FROM ludy_finance.bank_account_number b
          WHERE b.org_id = v_order.org_id
            AND b.legal_entity_id = v_order.issuer_entity_id
            AND b.bank_code IS NOT NULL
            AND pg_catalog.left(b.bank_account, 4) <> '1122'
          ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
          LIMIT 10
        ) c;
        IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'pending',
            'transferCode', v_order.payment_code,
            'amount', pg_catalog.trim_scale(v_order.total)::text,
            'currency', 'VND',
            'candidates', v_vietqr_candidates,
            'paidAt', NULL
          );
        END IF;
      END IF;
    END IF;
  END IF;

  -- Zero-PII line-level delivery progress.
  SELECT
    pg_catalog.count(*)::int,
    pg_catalog.count(*) FILTER (WHERE COALESCE(d.delivered_qty, 0) >= COALESCE(l.quantity, 0) AND l.quantity IS NOT NULL)::int,
    COALESCE(pg_catalog.bool_or(COALESCE(d.delivered_qty, 0) > 0), false)
  INTO v_total_lines, v_delivered_lines, v_any_delivered
  FROM ludy_crm.sales_order_line l
  LEFT JOIN (
    SELECT d1.line_no, pg_catalog.sum(d1.quantity) AS delivered_qty
    FROM ludy_crm.sales_order_delivery d1
    WHERE d1.org_id = v_order.org_id
      AND d1.order_id = v_order.id
      AND d1.kind = 'delivery'
      AND NOT EXISTS (
        SELECT 1 FROM ludy_crm.sales_order_delivery r
        WHERE r.org_id = d1.org_id AND r.reverses_id = d1.id AND r.kind = 'reversal'
      )
    GROUP BY d1.line_no
  ) d ON d.line_no = l.line_no
  WHERE l.org_id = v_order.org_id AND l.order_id = v_order.id AND l.kind = 'item';

  IF v_total_lines > 0 AND v_delivered_lines >= v_total_lines THEN
    v_fulfillment_status := 'delivered';
  ELSIF v_any_delivered THEN
    v_fulfillment_status := 'partial';
  ELSE
    v_fulfillment_status := 'pending';
  END IF;

  -- Zero-PII shipment tracking summary (never recipient name, phone, address, district/ward, or internal IDs).
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'carrier', s.carrier,
        'status', s.status,
        'trackingCode', s.tracking_code,
        'expectedDeliveryAt', CASE WHEN s.expected_delivery_at IS NOT NULL
          THEN pg_catalog.to_char(s.expected_delivery_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END,
        'statusAt', CASE WHEN s.status_at IS NOT NULL
          THEN pg_catalog.to_char(s.status_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
          ELSE NULL END
      ) ORDER BY s.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_shipments
  FROM (
    SELECT sh.carrier, sh.status, sh.tracking_code, sh.expected_delivery_at, sh.status_at, sh.created_at
    FROM ludy_crm.sales_order_shipment sh
    WHERE sh.org_id = v_order.org_id
      AND sh.order_id = v_order.id
      AND sh.status NOT IN ('quoting', 'quoted')
      -- A quote that failed or was cancelled before the carrier took the parcel has no tracking code; it must not use
      -- up the five rows and hide a real shipment (#12423).
      AND NOT (sh.status IN ('failed', 'cancelled') AND sh.tracking_code IS NULL)
    ORDER BY sh.created_at DESC
    LIMIT 5
  ) s;

  RETURN (
    SELECT pg_catalog.jsonb_build_object(
      'number', v_order.number,
      'orderDate', v_order.order_date::text,
      'status', v_order.status,
      'confirmedAt', pg_catalog.to_char(v_order.confirmed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'cancelledAt', CASE WHEN v_order.cancelled_at IS NOT NULL
        THEN pg_catalog.to_char(v_order.cancelled_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'currency', v_order.currency,
      'localizationPack', COALESCE(v_tenant.localization_pack, 'vn'),
      'subtotal', pg_catalog.trim_scale(v_order.subtotal)::text,
      'vatAmount', pg_catalog.trim_scale(v_order.vat_amount)::text,
      'total', pg_catalog.trim_scale(v_order.total)::text,
      'paymentCode', CASE WHEN v_order.currency = 'VND' THEN v_order.payment_code ELSE NULL END,
      'paymentStatus', v_effective_payment_status,
      'paymentPaidAt', CASE WHEN v_order.payment_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_order.payment_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'seller', (
        SELECT pg_catalog.jsonb_build_object(
          'name', COALESCE(e.name, v_tenant.name),
          'taxCode', e.tax_code,
          'address', v_tenant.address,
          'phone', s.phone,
          'email', s.email,
          'bankNote', CASE
            WHEN v_order.status = 'confirmed' AND v_effective_payment_status = 'unpaid' AND NOT v_has_partial_collection
            THEN s.bank_note
            ELSE NULL
          END
        )
        FROM (SELECT 1) AS _one
        LEFT JOIN ludy_kernel.legal_entity e ON e.org_id = v_order.org_id AND e.id = v_order.issuer_entity_id
        LEFT JOIN ludy_crm.quote_setting s ON s.org_id = v_order.org_id
      ),
      'hasLogo', EXISTS (
        SELECT 1 FROM ludy_kernel.file f
        WHERE f.org_id = v_order.org_id AND f.source = 'social' AND f.content_type IN ('image/png', 'image/jpeg')
          AND f.id = COALESCE(
            (SELECT q.seller_logo_file_id FROM ludy_crm.quote q WHERE q.org_id = v_order.org_id AND q.id = v_order.quote_id AND q.seller_logo_frozen),
            (SELECT s.logo_file_id FROM ludy_crm.quote_setting s WHERE s.org_id = v_order.org_id)
          )
      ),
      'lines', COALESCE((
        SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
          'lineNo', l.line_no,
          'kind', l.kind,
          'description', l.description,
          'unit', l.unit,
          'quantity', CASE WHEN l.quantity IS NOT NULL THEN pg_catalog.trim_scale(l.quantity)::text ELSE NULL END,
          'unitPrice', CASE WHEN l.unit_price IS NOT NULL THEN pg_catalog.trim_scale(l.unit_price)::text ELSE NULL END,
          'discountPercent', pg_catalog.trim_scale(l.discount_percent)::text,
          'vatRate', l.vat_rate,
          'amount', pg_catalog.trim_scale(l.amount)::text,
          'vatAmount', pg_catalog.trim_scale(l.vat_amount)::text,
          'deliveredQuantity', pg_catalog.trim_scale(COALESCE((
            SELECT pg_catalog.sum(d.quantity)
            FROM ludy_crm.sales_order_delivery d
            WHERE d.org_id = l.org_id AND d.order_id = l.order_id AND d.line_no = l.line_no AND d.kind = 'delivery'
              AND NOT EXISTS (
                SELECT 1 FROM ludy_crm.sales_order_delivery r
                WHERE r.org_id = d.org_id AND r.reverses_id = d.id AND r.kind = 'reversal'
              )
          ), 0))::text
        ) ORDER BY l.line_no)
        FROM ludy_crm.sales_order_line l
        WHERE l.org_id = v_order.org_id AND l.order_id = v_order.id
      ), '[]'::jsonb),
      'fulfillment', pg_catalog.jsonb_build_object(
        'status', v_fulfillment_status,
        'deliveredLines', v_delivered_lines,
        'totalLines', v_total_lines,
        'shipments', v_shipments
      ),
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr,
      'hasPartialCollection', v_has_partial_collection
    )
  );
END $$;

REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\') AND rolname <> current_user
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.sales_order_link_view(text) FROM %I', r.rolname);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_link_view(text) TO ludy_app;

-- SECURITY INVOKER on purpose: the order, its quote and the collection rows are read under the caller's own row security
-- (org and legal entity), so it shows nothing the caller could not read. It answers one boolean, never an amount.
-- NULL means "cannot tell", never "nothing collected": the order is not visible, or its legal entity is outside the
-- caller's scope, where the collection rows are hidden too. Callers must treat NULL as a refusal.
-- migration-lint: cross-module #12423 read whether a payment collection of the order or its quote already received money, whatever the Finance app switch says
CREATE OR REPLACE FUNCTION ludy_crm.sales_order_has_collection(p_org_id uuid, p_order_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE WHEN ludy_kernel.ctx_le_allowed(o.issuer_entity_id) THEN EXISTS (
    SELECT 1
    FROM ludy_finance.payment_collection_intent i
    WHERE i.org_id = o.org_id
      AND i.reference_id = ANY (ARRAY[o.id::text, o.payment_code, o.quote_id::text, q.payment_code])
      AND (o.issuer_entity_id IS NULL OR i.legal_entity_id = o.issuer_entity_id)
      AND i.provider = 'tingee'
      AND (
        (i.reference_kind = 'sales_order' AND i.reference_id IN (o.id::text, o.payment_code))
        OR (i.reference_kind = 'quote' AND i.reference_id IN (o.quote_id::text, q.payment_code))
      )
      AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
  ) END
  FROM ludy_crm.sales_order o
  LEFT JOIN ludy_crm.quote q ON q.org_id = o.org_id AND q.id = o.quote_id
  WHERE o.org_id = p_org_id AND o.id = p_order_id
$$;

REVOKE ALL ON FUNCTION ludy_crm.sales_order_has_collection(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_crm.sales_order_has_collection(uuid, uuid) TO ludy_tenant;
