-- SPDX-License-Identifier: AGPL-3.0-only
-- Batch 97 P1 security & attribution guards (Issue #12537, Refs #12388 #12390):
--   1. Restates `ludy_crm.booking_status(text, text, bytea)` and `ludy_crm.booking_manage_view(text, text, text)`
--      verbatim from `20270607120000_ludy_crm_booking_deposits.sql` except evaluating `v_has_partial` whenever
--      `v_bk.status = 'awaiting_deposit' AND v_bk.deposit_status = 'pending'` regardless of `v_finance_on`,
--      so turning Finance off mid-hold never exposes `bankNote` after a partial/paid collection or bank-feed credit
--      (while keeping `v_payment_collection` and `v_vietqr` strictly gated on `v_finance_on`).
--   2. Adds `SECURITY INVOKER` helper `ludy_crm.booking_deposit_has_collection(uuid, uuid)` (mirroring
--      `ludy_crm.sales_order_has_collection` from #12423) so `crm.booking.expire_deposits` still protects
--      bookings with collected Tingee or bank-feed payments when Finance is switched off for the org.
--   3. Restates `ludy_email.signup_form_submit(text, text, text, text, text)` verbatim from
--      `20270607090000_ludy_crm_attribution.sql` except recording `email_campaign` first/last attribution touches
--      into `ludy_crm.attribution_touch` directly inside the `SECURITY DEFINER` function via transaction-local
--      `ludy.public_utm` when `ludy_kernel.org_app_on(v_form.org_id, 'crm')` is true, removing the failing
--      `actor.type = 'system'` `crm.attribution.record` call on the `ludy_app` HTTP pool.
-- Idempotent; applied files stay untouched.
SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_crm.booking_status (partial-collection guard active with Finance off)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12537 audited ludy_crm.booking_status keeps partial-collection guard active with Finance off while gating VietQR and paymentCollection on org_app_on(org_id, 'finance')
CREATE OR REPLACE FUNCTION ludy_crm.booking_status(p_org text, p_type text, p_token_sha256 bytea)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_type_id uuid;
  v_bk ludy_crm.booking;
  v_finance_on boolean := false;
  v_default_entity_id uuid := NULL;
  v_has_partial boolean := false;
  v_can_show_pay boolean := false;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  SELECT b.org_id, b.event_type_id INTO v_org, v_type_id
  FROM ludy_crm.booking_event_type(p_org, p_type) b;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT bk.* INTO v_bk
  FROM ludy_crm.booking bk
  WHERE bk.org_id = v_org
    AND bk.event_type_id = v_type_id
    AND bk.request_token_sha256 = p_token_sha256;
  IF v_bk.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_bk.deposit_status <> 'none' THEN
    v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');

    SELECT e.id INTO v_default_entity_id
    FROM ludy_kernel.legal_entity e
    WHERE e.org_id = v_org
    ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
    LIMIT 1;

    -- Money already collected blocks a second transfer whether or not Finance is on now (#12537):
    -- bankNote is shown with Finance off, so this guard must not depend on v_finance_on.
    IF v_bk.status = 'awaiting_deposit' AND v_bk.deposit_status = 'pending' THEN
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.payment_collection_intent i
        WHERE i.org_id = v_org
          AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
          AND i.provider = 'tingee'
          AND i.reference_kind = 'deposit'
          AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
          AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
      ) INTO v_has_partial;

      IF NOT v_has_partial AND v_bk.deposit_payment_code IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_finance.bank_line bl
          WHERE bl.org_id = v_org
            AND (v_default_entity_id IS NULL OR bl.legal_entity_id = v_default_entity_id)
            AND pg_catalog.left(bl.bank_account, 4) <> '1122'
            AND bl.amount > 0
            AND bl.value_date >= (v_bk.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            AND pg_catalog.upper(COALESCE(bl.description, '') || ' ' || COALESCE(bl.bank_ref, '')) ~ ('(^|[^A-Z0-9])' || v_bk.deposit_payment_code || '([^A-Z0-9]|$)')
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM bl.id)
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM bl.id)
        ) INTO v_has_partial;
      END IF;
    END IF;

    v_can_show_pay :=
      v_bk.status = 'awaiting_deposit'
      AND v_bk.deposit_status = 'pending'
      AND NOT v_has_partial
      AND v_bk.deposit_expires_at IS NOT NULL
      AND v_bk.deposit_expires_at > pg_catalog.now();

    IF v_finance_on THEN
      SELECT pg_catalog.jsonb_build_object(
        'provider', i.provider,
        'status', i.status,
        'amount', pg_catalog.trim_scale(i.amount)::text,
        'currency', i.currency,
        'paymentUrl', CASE WHEN i.status = 'pending' AND i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
        'qrData', CASE WHEN i.status = 'pending' THEN i.qr_data ELSE NULL END,
        'virtualAccountNumber', CASE WHEN i.status = 'pending' THEN i.virtual_account_number ELSE NULL END,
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
      WHERE i.org_id = v_org
        AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
        AND i.provider = 'tingee'
        AND i.reference_kind = 'deposit'
        AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
        AND i.amount = v_bk.deposit_amount
        AND i.currency = v_bk.deposit_currency
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
        AND (
          i.status = 'paid'
          OR (
            i.status = 'pending'
            AND v_can_show_pay
            AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
          )
        )
      ORDER BY (i.status = 'paid') DESC, i.created_at DESC
      LIMIT 1;

      IF v_bk.deposit_currency = 'VND' AND v_bk.deposit_payment_code IS NOT NULL THEN
        IF v_bk.deposit_status = 'paid' THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', v_bk.deposit_payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(v_bk.deposit_paid_amount, v_bk.deposit_amount))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
              THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          );
        ELSIF v_can_show_pay THEN
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
          INTO v_vietqr_candidates
          FROM (
            SELECT b.bank_code, b.account_number
            FROM ludy_finance.bank_account_number b
            WHERE b.org_id = v_org
              AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
              AND b.bank_code IS NOT NULL
              AND pg_catalog.left(b.bank_account, 4) <> '1122'
            ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
            LIMIT 10
          ) c;
          IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
            v_vietqr := pg_catalog.jsonb_build_object(
              'status', 'pending',
              'transferCode', v_bk.deposit_payment_code,
              'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
              'currency', 'VND',
              'candidates', v_vietqr_candidates,
              'paidAt', NULL
            );
          END IF;
        END IF;
      END IF;
    END IF;

    IF v_can_show_pay THEN
      SELECT s.bank_note INTO v_bank_note
      FROM ludy_crm.quote_setting s
      WHERE s.org_id = v_org;
    END IF;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_bk.deposit_status,
      'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
      'currency', v_bk.deposit_currency,
      'paymentCode', v_bk.deposit_payment_code,
      'expiresAt', CASE WHEN v_bk.deposit_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasPartialCollection', v_has_partial,
      'bankNote', v_bank_note,
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'status', v_bk.status,
    'refusal', v_bk.refusal,
    'startsAt', v_bk.starts_at,
    'endsAt', v_bk.ends_at,
    'timeZone', v_bk.time_zone,
    'deposit', v_deposit
  );
END $$;

-- migration-lint: cross-module #12537 restated ludy_crm.booking_status EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.booking_status(text, text, bytea) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #12537 restated ludy_crm.booking_status EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12537 restated ludy_crm.booking_status EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_status(text, text, bytea) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12537 restated ludy_crm.booking_status EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.booking_status(text, text, bytea) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 2. ludy_crm.booking_manage_view (partial-collection guard active with Finance off)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12537 audited ludy_crm.booking_manage_view keeps partial-collection guard active with Finance off while gating VietQR and paymentCollection on org_app_on(org_id, 'finance')
CREATE OR REPLACE FUNCTION ludy_crm.booking_manage_view(p_org text, p_type text, p_token text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid;
  v_booking_id uuid;
  v_token_revision integer;
  v_bk ludy_crm.booking;
  v_tenant ludy_kernel.tenant;
  v_type ludy_crm.event_type;
  v_finance_on boolean := false;
  v_default_entity_id uuid := NULL;
  v_has_partial boolean := false;
  v_can_show_pay boolean := false;
  v_payment_collection jsonb := NULL;
  v_vietqr jsonb := NULL;
  v_vietqr_candidates jsonb := NULL;
  v_bank_note text := NULL;
  v_deposit jsonb := NULL;
BEGIN
  SELECT f.org_id, f.booking_id, f.token_revision
  INTO v_org, v_booking_id, v_token_revision
  FROM ludy_crm.booking_manage_find(p_org, p_type, p_token) f;
  IF v_org IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT bk.* INTO v_bk FROM ludy_crm.booking bk WHERE bk.org_id = v_org AND bk.id = v_booking_id;
  SELECT t.* INTO v_tenant FROM ludy_kernel.tenant t WHERE t.org_id = v_org;
  SELECT e.* INTO v_type FROM ludy_crm.event_type e WHERE e.org_id = v_org AND e.id = v_bk.event_type_id;
  IF v_bk.id IS NULL OR v_tenant.org_id IS NULL OR v_type.id IS NULL THEN
    RETURN NULL;
  END IF;

  IF v_bk.deposit_status <> 'none' THEN
    v_finance_on := ludy_kernel.org_app_on(v_org, 'finance');

    SELECT e.id INTO v_default_entity_id
    FROM ludy_kernel.legal_entity e
    WHERE e.org_id = v_org
    ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
    LIMIT 1;

    -- Money already collected blocks a second transfer whether or not Finance is on now (#12537):
    -- bankNote is shown with Finance off, so this guard must not depend on v_finance_on.
    IF v_bk.status = 'awaiting_deposit' AND v_bk.deposit_status = 'pending' THEN
      SELECT EXISTS (
        SELECT 1 FROM ludy_finance.payment_collection_intent i
        WHERE i.org_id = v_org
          AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
          AND i.provider = 'tingee'
          AND i.reference_kind = 'deposit'
          AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
          AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
          AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
      ) INTO v_has_partial;

      IF NOT v_has_partial AND v_bk.deposit_payment_code IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM ludy_finance.bank_line bl
          WHERE bl.org_id = v_org
            AND (v_default_entity_id IS NULL OR bl.legal_entity_id = v_default_entity_id)
            AND pg_catalog.left(bl.bank_account, 4) <> '1122'
            AND bl.amount > 0
            AND bl.value_date >= (v_bk.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            AND pg_catalog.upper(COALESCE(bl.description, '') || ' ' || COALESCE(bl.bank_ref, '')) ~ ('(^|[^A-Z0-9])' || v_bk.deposit_payment_code || '([^A-Z0-9]|$)')
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM bl.id)
            AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM bl.id)
        ) INTO v_has_partial;
      END IF;
    END IF;

    v_can_show_pay :=
      v_bk.status = 'awaiting_deposit'
      AND v_bk.deposit_status = 'pending'
      AND NOT v_has_partial
      AND v_bk.deposit_expires_at IS NOT NULL
      AND v_bk.deposit_expires_at > pg_catalog.now();

    IF v_finance_on THEN
      SELECT pg_catalog.jsonb_build_object(
        'provider', i.provider,
        'status', i.status,
        'amount', pg_catalog.trim_scale(i.amount)::text,
        'currency', i.currency,
        'paymentUrl', CASE WHEN i.status = 'pending' AND i.payment_url IS NOT NULL AND i.payment_url LIKE 'https://%' THEN i.payment_url ELSE NULL END,
        'qrData', CASE WHEN i.status = 'pending' THEN i.qr_data ELSE NULL END,
        'virtualAccountNumber', CASE WHEN i.status = 'pending' THEN i.virtual_account_number ELSE NULL END,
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
      WHERE i.org_id = v_org
        AND (v_default_entity_id IS NULL OR i.legal_entity_id = v_default_entity_id)
        AND i.provider = 'tingee'
        AND i.reference_kind = 'deposit'
        AND (i.reference_id = v_bk.id::text OR (v_bk.deposit_payment_code IS NOT NULL AND i.reference_id = v_bk.deposit_payment_code))
        AND i.amount = v_bk.deposit_amount
        AND i.currency = v_bk.deposit_currency
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR v_bk.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
        AND (v_bk.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR v_bk.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
        AND (
          i.status = 'paid'
          OR (
            i.status = 'pending'
            AND v_can_show_pay
            AND (i.expires_at IS NULL OR i.expires_at > pg_catalog.now())
          )
        )
      ORDER BY (i.status = 'paid') DESC, i.created_at DESC
      LIMIT 1;

      IF v_bk.deposit_currency = 'VND' AND v_bk.deposit_payment_code IS NOT NULL THEN
        IF v_bk.deposit_status = 'paid' THEN
          v_vietqr := pg_catalog.jsonb_build_object(
            'status', 'paid',
            'transferCode', v_bk.deposit_payment_code,
            'amount', pg_catalog.trim_scale(COALESCE(v_bk.deposit_paid_amount, v_bk.deposit_amount))::text,
            'currency', 'VND',
            'bankCode', NULL,
            'accountNumber', NULL,
            'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
              THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              ELSE NULL END
          );
        ELSIF v_can_show_pay THEN
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('bankCode', c.bank_code, 'accountNumber', c.account_number))
          INTO v_vietqr_candidates
          FROM (
            SELECT b.bank_code, b.account_number
            FROM ludy_finance.bank_account_number b
            WHERE b.org_id = v_org
              AND (v_default_entity_id IS NULL OR b.legal_entity_id = v_default_entity_id)
              AND b.bank_code IS NOT NULL
              AND pg_catalog.left(b.bank_account, 4) <> '1122'
            ORDER BY (pg_catalog.left(b.bank_account, 4) = '1121') DESC, b.created_at ASC, b.id ASC
            LIMIT 10
          ) c;
          IF v_vietqr_candidates IS NOT NULL AND pg_catalog.jsonb_array_length(v_vietqr_candidates) > 0 THEN
            v_vietqr := pg_catalog.jsonb_build_object(
              'status', 'pending',
              'transferCode', v_bk.deposit_payment_code,
              'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
              'currency', 'VND',
              'candidates', v_vietqr_candidates,
              'paidAt', NULL
            );
          END IF;
        END IF;
      END IF;
    END IF;

    IF v_can_show_pay THEN
      SELECT s.bank_note INTO v_bank_note
      FROM ludy_crm.quote_setting s
      WHERE s.org_id = v_org;
    END IF;

    v_deposit := pg_catalog.jsonb_build_object(
      'status', v_bk.deposit_status,
      'amount', pg_catalog.trim_scale(v_bk.deposit_amount)::text,
      'currency', v_bk.deposit_currency,
      'paymentCode', v_bk.deposit_payment_code,
      'expiresAt', CASE WHEN v_bk.deposit_expires_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'paidAt', CASE WHEN v_bk.deposit_paid_at IS NOT NULL
        THEN pg_catalog.to_char(v_bk.deposit_paid_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ELSE NULL END,
      'hasPartialCollection', v_has_partial,
      'bankNote', v_bank_note,
      'paymentCollection', v_payment_collection,
      'vietQr', v_vietqr
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'orgName', v_tenant.name,
    'eventType', pg_catalog.jsonb_build_object(
      'slug', v_type.slug,
      'title', v_type.title,
      'durationMin', v_type.duration_min,
      'locationKind', v_type.location_kind,
      'active', v_type.active
    ),
    'status', v_bk.status,
    'startsAt', v_bk.starts_at,
    'endsAt', v_bk.ends_at,
    'timeZone', v_bk.time_zone,
    'usable', v_token_revision = v_bk.revision AND v_bk.status = 'confirmed' AND v_bk.starts_at > pg_catalog.now(),
    'requestId', v_bk.manage_request_id,
    'outcome', v_bk.manage_outcome,
    'deposit', v_deposit
  );
END $$;

-- migration-lint: cross-module #12537 restated ludy_crm.booking_manage_view EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.booking_manage_view(text, text, text) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #12537 restated ludy_crm.booking_manage_view EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12537 restated ludy_crm.booking_manage_view EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_manage_view(text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12537 restated ludy_crm.booking_manage_view EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.booking_manage_view(text, text, text) TO ludy_app;

-- ---------------------------------------------------------------------------
-- 3. SECURITY INVOKER guard ludy_crm.booking_deposit_has_collection(uuid, uuid)
--    for bookingExpireDeposits while Finance is switched off (#12537, #12388).
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER on purpose: the booking, legal entity, and Finance rows are read under the caller's own RLS
-- (org and legal entity), answering one boolean and never an amount. NULL means "cannot tell" (wrong org or
-- default entity outside caller scope), never "nothing collected"; callers must treat NULL as protected.
-- migration-lint: cross-module #12537 read whether a booking deposit already received a payment collection or bank-feed credit, whatever the Finance app switch says
CREATE OR REPLACE FUNCTION ludy_crm.booking_deposit_has_collection(p_org_id uuid, p_booking_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
  SELECT CASE
    WHEN ludy_kernel.ctx_org_id() IS DISTINCT FROM b.org_id THEN NULL
    ELSE (
      WITH default_entity AS (
        SELECT e.id
        FROM ludy_kernel.legal_entity e
        WHERE e.org_id = b.org_id
        ORDER BY e.is_default DESC, e.created_at ASC, e.id ASC
        LIMIT 1
      )
      SELECT CASE
        WHEN EXISTS (SELECT 1 FROM default_entity de WHERE NOT ludy_kernel.ctx_le_allowed(de.id)) THEN NULL
        ELSE (
          EXISTS (
            SELECT 1 FROM ludy_finance.payment_collection_intent i
            WHERE i.org_id = b.org_id
              AND (NOT EXISTS (SELECT 1 FROM default_entity) OR i.legal_entity_id = (SELECT id FROM default_entity))
              AND i.provider = 'tingee'
              AND i.reference_kind = 'deposit'
              AND (i.reference_id = b.id::text OR (b.deposit_payment_code IS NOT NULL AND i.reference_id = b.deposit_payment_code))
              AND (i.status IN ('partial', 'paid') OR COALESCE(i.paid_amount, 0) > 0)
              AND (b.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR b.deposit_dismissed_ref_id IS DISTINCT FROM i.id)
              AND (b.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR b.deposit_dismissed_paired_ref_id IS DISTINCT FROM i.id)
          )
          OR (
            b.deposit_payment_code IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM ludy_finance.bank_line bl
              WHERE bl.org_id = b.org_id
                AND (NOT EXISTS (SELECT 1 FROM default_entity) OR bl.legal_entity_id = (SELECT id FROM default_entity))
                AND pg_catalog.left(bl.bank_account, 4) <> '1122'
                AND bl.amount > 0
                AND bl.value_date >= (b.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
                AND pg_catalog.upper(COALESCE(bl.description, '') || ' ' || COALESCE(bl.bank_ref, '')) ~ ('(^|[^A-Z0-9])' || b.deposit_payment_code || '([^A-Z0-9]|$)')
                AND (b.deposit_dismissed_source IS DISTINCT FROM 'bank_feed' OR b.deposit_dismissed_ref_id IS DISTINCT FROM bl.id)
                AND (b.deposit_dismissed_source IS DISTINCT FROM 'payment_collection' OR b.deposit_dismissed_paired_ref_id IS DISTINCT FROM bl.id)
            )
          )
        )
      END
    )
  END
  FROM ludy_crm.booking b
  WHERE b.org_id = p_org_id AND b.id = p_booking_id
$$;

-- migration-lint: cross-module #12537 ludy_crm.booking_deposit_has_collection EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_crm.booking_deposit_has_collection(uuid, uuid) FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #12537 ludy_crm.booking_deposit_has_collection EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12537 ludy_crm.booking_deposit_has_collection EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_crm.booking_deposit_has_collection(uuid, uuid) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12537 ludy_crm.booking_deposit_has_collection EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_crm.booking_deposit_has_collection(uuid, uuid) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 4. ludy_email.signup_form_submit (record email_campaign attribution in SQL definer)
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #12537 restate ludy_email.signup_form_submit to record email_campaign attribution directly into ludy_crm.attribution_touch via transaction-local ludy.public_utm when CRM is enabled
CREATE OR REPLACE FUNCTION ludy_email.signup_form_submit(
  p_slug text,
  p_email text,
  p_name text,
  p_token_sha256 text,
  p_meta_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_form record;
  v_email text := pg_catalog.lower(pg_catalog.btrim(COALESCE(p_email, '')));
  v_name text := NULLIF(pg_catalog.btrim(COALESCE(p_name, '')), '');
  v_raw_phone text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_phone', true), '')), '');
  v_raw_company text := NULLIF(pg_catalog.btrim(COALESCE(pg_catalog.current_setting('ludy_email.signup_company', true), '')), '');
  v_utm_raw text := NULLIF(pg_catalog.current_setting('ludy.public_utm', true), '');
  v_utm_json jsonb := NULL;
  v_utm_source text := NULL;
  v_utm_medium text := NULL;
  v_utm_campaign text := NULL;
  v_utm_content text := NULL;
  v_referrer_host text := NULL;
  v_source_ref_id text := NULL;
  v_record_attribution boolean := false;
  v_phone text := NULL;
  v_phone_norm text := NULL;
  v_company text := NULL;
  v_company_party_id uuid := NULL;
  v_hash text;
  v_suppressed boolean := false;
  v_liftable_marketing_suppressed boolean := false;
  v_party_id uuid;
  v_is_new_party boolean := false;
  v_party_kind text;
  v_party_phone text;
  v_party_company_id uuid;
  v_existing_company_id uuid := NULL;
  v_lock_id uuid;
  v_cp_id uuid;
  v_existing_status text;
  v_welcome_sent_at timestamptz;
  v_welcome_eligible boolean := false;
  v_event_id uuid;
  v_sub_id uuid;
  v_token_id uuid;
  v_msg_id uuid;
  v_msg_hdr text;
  v_expires_at timestamptz;
  v_source text;
  v_version text;
  v_expected_form_version text;
  v_actual_form_version text;
  v_evidence jsonb;
  v_now timestamptz := pg_catalog.now();
  v_token_ts timestamptz;
  v_slug_org_id uuid;
BEGIN
  IF p_slug IS NULL OR p_slug !~ '^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$' THEN
    RETURN NULL;
  END IF;

  SELECT f.org_id INTO v_slug_org_id
    FROM ludy_email.signup_form f
   WHERE f.slug = p_slug;
  IF v_slug_org_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock_shared(
      pg_catalog.hashtextextended('ludy_email.topic:' || v_slug_org_id::text, 0)
    );
  END IF;

  SELECT f.org_id, f.id, f.slug, f.title, f.description, f.topic_id, f.consent_text, f.consent_text_version, f.double_opt_in,
         f.collect_phone, f.collect_company,
         t.name AS org_name, tp.name AS topic_name, tp.preference_text, tp.welcome_template_id
    INTO v_form
    FROM ludy_email.signup_form f
    JOIN ludy_email.topic tp ON tp.org_id = f.org_id AND tp.id = f.topic_id AND tp.archived_at IS NULL
    JOIN ludy_kernel.tenant t ON t.org_id = f.org_id AND t.status = 'active'
   WHERE f.slug = p_slug
     AND f.enabled
     AND ludy_kernel.org_app_on(t.org_id, 'email')
     FOR SHARE OF f, tp;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_expected_form_version := NULLIF(pg_catalog.current_setting('ludy_email.expected_form_version', true), '');
  IF v_expected_form_version IS NOT NULL THEN
    v_actual_form_version := pg_catalog.left(
      pg_catalog.encode(
        pg_catalog.sha256(
          pg_catalog.convert_to(v_form.org_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.slug, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.title, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(COALESCE(v_form.description, ''), 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_id::text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.topic_name, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.preference_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text_version, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(v_form.consent_text, 'UTF8')
          || '\x00'::bytea || pg_catalog.convert_to(CASE WHEN v_form.double_opt_in THEN '1' ELSE '0' END, 'UTF8')
        ),
        'hex'
      ),
      32
    );
    IF v_actual_form_version IS DISTINCT FROM v_expected_form_version THEN
      RAISE EXCEPTION 'SIGNUP_FORM_VERSION_CHANGED' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF pg_catalog.length(v_email) NOT BETWEEN 3 AND 254 OR v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF v_name IS NOT NULL THEN
    v_name := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_name, '[[:cntrl:]]+', ' ', 'g')), '');
  END IF;
  IF v_name IS NOT NULL AND v_name ~ '^[=+\-@]' THEN
    v_name := '''' || pg_catalog.left(v_name, 199);
  ELSIF v_name IS NOT NULL AND pg_catalog.length(v_name) > 200 THEN
    v_name := pg_catalog.left(v_name, 200);
  END IF;

  IF v_form.collect_phone AND v_raw_phone IS NOT NULL THEN
    v_phone := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_phone, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_phone IS NOT NULL THEN
      IF pg_catalog.length(v_phone) NOT BETWEEN 6 AND 40
         OR v_phone !~ '^[+0-9() .-]+$'
         OR pg_catalog.length(pg_catalog.regexp_replace(v_phone, '[^0-9]', '', 'g')) < 6 THEN
        RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
      END IF;
      v_phone_norm := pg_catalog.lower(pg_catalog.btrim(v_phone));
    END IF;
  END IF;

  IF v_form.collect_company AND v_raw_company IS NOT NULL THEN
    v_company := NULLIF(pg_catalog.btrim(pg_catalog.regexp_replace(v_raw_company, '[[:cntrl:]]+', ' ', 'g')), '');
    IF v_company IS NOT NULL AND v_company ~ '^[=+\-@]' THEN
      v_company := '''' || pg_catalog.left(v_company, 119);
    ELSIF v_company IS NOT NULL AND pg_catalog.length(v_company) > 120 THEN
      v_company := pg_catalog.left(v_company, 120);
    END IF;
  END IF;

  IF p_token_sha256 IS NOT NULL AND p_token_sha256 !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;
  IF p_meta_hash IS NOT NULL AND p_meta_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  v_hash := ludy_kernel.mail_address_hash(v_email);

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(pg_catalog.concat('ludy_email.signup_email:', v_form.org_id::text, ':', v_email), 0));
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('ludy_email.signup_form:' OPERATOR(pg_catalog.||) v_form.id::text, 0));
  v_source := 'form_id:' || v_form.id::text;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.consent_event ce
     WHERE ce.org_id = v_form.org_id
       AND ce.source IN (v_source, 'form:' || v_form.slug)
       AND ce.created_at > v_now - interval '1 hour'
  ) >= 120 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT cp.id, cp.party_id
    INTO v_cp_id, v_party_id
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p ON p.org_id = cp.org_id AND p.id = cp.party_id
   WHERE cp.org_id = v_form.org_id
     AND cp.kind = 'email'
     AND cp.value_norm = v_email
     AND cp.erased_at IS NULL
     AND p.duplicate_of IS NULL
   ORDER BY cp.created_at ASC, cp.id ASC
   LIMIT 1;

  IF v_party_id IS NULL THEN
    SELECT p.id
      INTO v_party_id
      FROM ludy_kernel.party p
     WHERE p.org_id = v_form.org_id
       AND p.duplicate_of IS NULL
       AND p.erased_at IS NULL
       AND p.email IS NOT NULL
       AND pg_catalog.lower(pg_catalog.btrim(p.email)) = v_email
     ORDER BY p.created_at ASC, p.id ASC
     LIMIT 1;
  END IF;

  IF v_company IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_email.signup_company:' || v_form.org_id::text || ':' || pg_catalog.lower(v_company), 0)
    );
    SELECT co.id
      INTO v_existing_company_id
      FROM ludy_kernel.party co
     WHERE co.org_id = v_form.org_id
       AND co.kind = 'organization'
       AND co.duplicate_of IS NULL
       AND co.erased_at IS NULL
       AND pg_catalog.lower(pg_catalog.btrim(co.name)) = pg_catalog.lower(v_company)
     ORDER BY co.created_at ASC, co.id ASC
     LIMIT 1;
  END IF;

  FOR v_lock_id IN
    SELECT DISTINCT x.id
      FROM pg_catalog.unnest(ARRAY[v_party_id, v_existing_company_id]::uuid[]) AS x(id)
     WHERE x.id IS NOT NULL
     ORDER BY x.id ASC
  LOOP
    IF v_lock_id = v_party_id THEN
      SELECT p.kind, p.phone, p.company_id
        INTO v_party_kind, v_party_phone, v_party_company_id
        FROM ludy_kernel.party p
       WHERE p.org_id = v_form.org_id
         AND p.id = v_lock_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL
         FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        v_cp_id := NULL;
        v_party_id := NULL;
      END IF;
    ELSE
      SELECT co.id
        INTO v_existing_company_id
        FROM ludy_kernel.party co
       WHERE co.org_id = v_form.org_id
         AND co.id = v_lock_id
         AND co.kind = 'organization'
         AND co.duplicate_of IS NULL
         AND co.erased_at IS NULL
         FOR SHARE;
      IF NOT FOUND THEN
        v_existing_company_id := NULL;
      END IF;
    END IF;
  END LOOP;

  IF v_cp_id IS NOT NULL THEN
    SELECT cp.id
      INTO v_cp_id
      FROM ludy_kernel.contact_point cp
     WHERE cp.org_id = v_form.org_id
       AND cp.id = v_cp_id
       AND cp.erased_at IS NULL
       FOR UPDATE;
    IF NOT FOUND THEN
      v_cp_id := NULL;
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'ludy_kernel.mail_suppression:' || v_form.org_id::text || ':b' || ((('x' || pg_catalog.left(v_hash, 2))::bit(8)::int) & 31)::text,
      0
    )
  );

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.scope <> 'followup'
       AND ms.lifted_at IS NULL
       AND (
         ms.scope = 'all'
         OR ms.reason IN ('erasure', 'hard_bounce', 'provider', 'manual')
       )
  ) INTO v_suppressed;

  IF v_suppressed THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  IF NOT v_form.double_opt_in AND EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
  ) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', false,
      'sendConfirmation', false
    );
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM ludy_kernel.mail_suppression ms
     WHERE ms.org_id = v_form.org_id
       AND ms.to_hash = v_hash
       AND ms.lifted_at IS NULL
       AND ms.scope = 'marketing'
       AND ms.reason IN ('complaint', 'unsubscribe_all')
  ) INTO v_liftable_marketing_suppressed;

  IF v_cp_id IS NULL THEN
    IF v_party_id IS NULL THEN
      v_is_new_party := true;
      IF v_company IS NOT NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      v_party_id := ludy_kernel.uuid_v7();
      INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, company_id, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, v_party_id, 'person', COALESCE(v_name, 'Người đăng ký'), v_email, v_phone, v_company_party_id, 'external', v_now, v_now);
      v_party_kind := 'person';
      v_party_phone := v_phone;
      v_party_company_id := v_company_party_id;
    END IF;

    v_cp_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_party_id, 'email', v_email, 'external', v_now, v_now);
  END IF;

  IF (
    SELECT pg_catalog.count(*)
      FROM ludy_email.opt_in_token ot
     WHERE ot.org_id = v_form.org_id
       AND ot.contact_point_id = v_cp_id
       AND ot.topic_id = v_form.topic_id
       AND ot.created_at > v_now - interval '1 hour'
  ) >= 5 THEN
    RAISE EXCEPTION 'RATE_LIMITED' USING ERRCODE = '54000';
  END IF;

  SELECT s.id, s.status, s.welcome_sent_at INTO v_sub_id, v_existing_status, v_welcome_sent_at
    FROM ludy_email.subscription s
   WHERE s.org_id = v_form.org_id
     AND s.contact_point_id = v_cp_id
     AND s.topic_id = v_form.topic_id
   FOR UPDATE;

  IF v_existing_status = 'subscribed' AND NOT (v_form.double_opt_in AND v_liftable_marketing_suppressed) THEN
    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'doubleOptIn', v_form.double_opt_in,
      'sendConfirmation', false
    );
  END IF;

  IF v_is_new_party THEN
    IF v_phone_norm IS NOT NULL THEN
      INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
      VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
    END IF;
  ELSIF NOT v_form.double_opt_in THEN
    IF (v_phone IS NOT NULL AND v_party_phone IS NULL)
       OR (v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL) THEN
      IF v_company IS NOT NULL AND v_party_kind = 'person' AND v_party_company_id IS NULL THEN
        v_company_party_id := v_existing_company_id;
        IF v_company_party_id IS NULL THEN
          v_company_party_id := ludy_kernel.uuid_v7();
          INSERT INTO ludy_kernel.party (org_id, id, kind, name, source_trust, created_at, updated_at)
          VALUES (v_form.org_id, v_company_party_id, 'organization', v_company, 'external', v_now, v_now);
        END IF;
      END IF;

      UPDATE ludy_kernel.party p
         SET phone = COALESCE(p.phone, v_phone),
             company_id = CASE WHEN p.kind = 'person' THEN COALESCE(p.company_id, v_company_party_id) ELSE p.company_id END,
             updated_at = v_now
       WHERE p.org_id = v_form.org_id
         AND p.id = v_party_id
         AND p.duplicate_of IS NULL
         AND p.erased_at IS NULL;

      IF v_phone_norm IS NOT NULL AND v_party_phone IS NULL AND NOT EXISTS (
        SELECT 1
          FROM ludy_kernel.contact_point cp_phone
         WHERE cp_phone.org_id = v_form.org_id
           AND cp_phone.party_id = v_party_id
           AND cp_phone.kind = 'phone'
           AND cp_phone.value_norm = v_phone_norm
           AND cp_phone.erased_at IS NULL
      ) THEN
        INSERT INTO ludy_kernel.contact_point (org_id, id, party_id, kind, value_norm, source_trust, created_at, updated_at)
        VALUES (v_form.org_id, ludy_kernel.uuid_v7(), v_party_id, 'phone', v_phone_norm, 'external', v_now, v_now);
      END IF;
    END IF;
  END IF;

  IF v_form.double_opt_in AND p_token_sha256 IS NULL THEN
    RAISE EXCEPTION 'VALIDATION' USING ERRCODE = '22023';
  END IF;

  -- Record email_campaign first/last attribution touch directly inside this SECURITY DEFINER (#12537, #12390)
  -- because the public HTTP server runs on the ludy_app pool where enter_system_context is refused.
  v_record_attribution := (v_party_id IS NOT NULL) AND (NOT v_form.double_opt_in OR v_is_new_party);
  IF v_record_attribution AND ludy_kernel.org_app_on(v_form.org_id, 'crm') THEN
    IF v_utm_raw IS NOT NULL THEN
      BEGIN
        v_utm_json := v_utm_raw::jsonb;
        IF pg_catalog.jsonb_typeof(v_utm_json) = 'object' THEN
          v_utm_source := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_source', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_medium := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_medium', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_campaign := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_campaign', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_utm_content := pg_catalog.left(nullif(pg_catalog.btrim(pg_catalog.regexp_replace(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'utm_content', ''), '[[:cntrl:]]+', ' ', 'g'), '[<>]', '', 'g')), ''), 120);
          v_referrer_host := pg_catalog.left(nullif(pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(v_utm_json ->> 'referrer_host', ''), '[[:cntrl:]]+', '', 'g'))), ''), 253);
          IF v_referrer_host IS NOT NULL AND v_referrer_host !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$' THEN
            v_referrer_host := NULL;
          END IF;
        END IF;
      EXCEPTION WHEN others THEN
        v_utm_source := NULL;
        v_utm_medium := NULL;
        v_utm_campaign := NULL;
        v_utm_content := NULL;
        v_referrer_host := NULL;
      END;
    END IF;

    v_source_ref_id := pg_catalog.left('form:' || v_form.slug, 120);

    -- migration-lint: cross-module #12537 record email_campaign first-touch attribution in ludy_crm.attribution_touch
    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, deal_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      touched_at, created_at, updated_at
    )
    VALUES (
      v_form.org_id, v_party_id, NULL, 'first', 'email_campaign', v_source_ref_id,
      v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_referrer_host,
      v_now, v_now, v_now
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL
    DO NOTHING;

    -- migration-lint: cross-module #12537 record email_campaign last-touch attribution in ludy_crm.attribution_touch
    INSERT INTO ludy_crm.attribution_touch (
      org_id, party_id, deal_id, touch_role, source_kind, source_ref_id,
      utm_source, utm_medium, utm_campaign, utm_content, referrer_host,
      touched_at, created_at, updated_at
    )
    VALUES (
      v_form.org_id, v_party_id, NULL, 'last', 'email_campaign', v_source_ref_id,
      v_utm_source, v_utm_medium, v_utm_campaign, v_utm_content, v_referrer_host,
      v_now, v_now, v_now
    )
    ON CONFLICT (org_id, party_id, touch_role) WHERE deal_id IS NULL
    DO UPDATE SET
      source_kind = EXCLUDED.source_kind,
      source_ref_id = EXCLUDED.source_ref_id,
      utm_source = EXCLUDED.utm_source,
      utm_medium = EXCLUDED.utm_medium,
      utm_campaign = EXCLUDED.utm_campaign,
      utm_content = EXCLUDED.utm_content,
      referrer_host = EXCLUDED.referrer_host,
      touched_at = EXCLUDED.touched_at,
      updated_at = EXCLUDED.updated_at
    WHERE ludy_crm.attribution_touch.touched_at <= EXCLUDED.touched_at;
  END IF;

  v_version := ludy_email.normalize_consent_text_version(v_form.org_id, v_form.consent_text_version);
  v_evidence := pg_catalog.jsonb_build_object('consentTextVersion', v_version);
  IF p_meta_hash IS NOT NULL THEN
    v_evidence := v_evidence || pg_catalog.jsonb_build_object('metaHash', p_meta_hash);
  END IF;

  IF v_form.double_opt_in THEN
    INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'double_opt_in', v_source, v_evidence, v_now)
    RETURNING id INTO v_event_id;

    INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
    VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'pending', v_event_id, v_now, v_now)
    ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
      SET status = EXCLUDED.status,
          latest_event_id = EXCLUDED.latest_event_id,
          updated_at = EXCLUDED.updated_at;

    UPDATE ludy_email.opt_in_token
       SET consumed_at = v_now
     WHERE org_id = v_form.org_id
       AND contact_point_id = v_cp_id
       AND topic_id = v_form.topic_id
       AND consumed_at IS NULL;

    v_token_ts := pg_catalog.clock_timestamp();
    v_expires_at := v_token_ts + interval '24 hours';
    v_token_id := ludy_kernel.uuid_v7();
    INSERT INTO ludy_email.opt_in_token (org_id, id, contact_point_id, topic_id, consent_event_id, to_hash, token_sha256, source, consent_text_version, expires_at, created_at)
    VALUES (v_form.org_id, v_token_id, v_cp_id, v_form.topic_id, v_event_id, v_hash, p_token_sha256, v_source, v_version, v_expires_at, v_token_ts);

    v_msg_id := ludy_kernel.uuid_v7();
    v_msg_hdr := '<' || v_msg_id::text || '@ludy.local>';
    INSERT INTO ludy_kernel.mail_message (
      org_id, id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status, created_at, updated_at
    ) VALUES (
      v_form.org_id, v_msg_id, 'transactional', 'email.signup.confirm', v_token_id, 'email.signup_direct_confirm',
      v_email, v_hash, 'Xác nhận đăng ký nhận email từ ' || v_form.org_name,
      pg_catalog.jsonb_build_object(
        'contactPointId', v_cp_id,
        'topicId', v_form.topic_id,
        'orgName', v_form.org_name,
        'topicName', v_form.topic_name,
        'preferenceText', v_form.preference_text,
        'formTitle', v_form.title,
        'source', v_source,
        'consentTextVersion', v_version
      ),
      v_msg_hdr, 'sending', v_now, v_now
    );

    RETURN pg_catalog.jsonb_build_object(
      'orgId', v_form.org_id,
      'formId', v_form.id,
      'partyId', v_party_id,
      'recordAttribution', v_record_attribution,
      'doubleOptIn', true,
      'sendConfirmation', true,
      'messageId', v_msg_id,
      'messageIdHeader', v_msg_hdr,
      'orgName', v_form.org_name,
      'formTitle', v_form.title,
      'topicName', v_form.topic_name,
      'preferenceText', v_form.preference_text,
      'expiresAt', v_expires_at
    );
  END IF;

  INSERT INTO ludy_email.consent_event (org_id, contact_point_id, topic_id, action, basis, source, evidence, occurred_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'opt_in', 'form', v_source, v_evidence, v_now)
  RETURNING id INTO v_event_id;

  INSERT INTO ludy_email.subscription (org_id, contact_point_id, topic_id, status, latest_event_id, created_at, updated_at)
  VALUES (v_form.org_id, v_cp_id, v_form.topic_id, 'subscribed', v_event_id, v_now, v_now)
  ON CONFLICT (org_id, contact_point_id, topic_id) DO UPDATE
    SET status = EXCLUDED.status,
        latest_event_id = EXCLUDED.latest_event_id,
        updated_at = EXCLUDED.updated_at;

  UPDATE ludy_email.opt_in_token
     SET consumed_at = v_now
   WHERE org_id = v_form.org_id
     AND contact_point_id = v_cp_id
     AND topic_id = v_form.topic_id
     AND consumed_at IS NULL;

  v_welcome_eligible := v_form.welcome_template_id IS NOT NULL AND v_welcome_sent_at IS NULL;

  RETURN pg_catalog.jsonb_build_object(
    'orgId', v_form.org_id,
    'formId', v_form.id,
    'partyId', v_party_id,
    'recordAttribution', v_record_attribution,
    'doubleOptIn', false,
    'sendConfirmation', false,
    'contactPointId', v_cp_id,
    'topicId', v_form.topic_id,
    'welcomeEligible', v_welcome_eligible
  );
END $$;

-- migration-lint: cross-module #12537 restated ludy_email.signup_form_submit EXECUTE matrix
REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
-- migration-lint: cross-module #12537 restated ludy_email.signup_form_submit EXECUTE matrix
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT rolname
    FROM pg_catalog.pg_roles
    WHERE (rolname LIKE 'ludy\_%' ESCAPE '\' OR rolname LIKE 'crove\_%' ESCAPE '\')
      AND rolname <> current_user
  LOOP
    -- migration-lint: cross-module #12537 restated ludy_email.signup_form_submit EXECUTE matrix
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) FROM %I', r.rolname);
  END LOOP;
END $$;
-- migration-lint: cross-module #12537 restated ludy_email.signup_form_submit EXECUTE matrix
GRANT EXECUTE ON FUNCTION ludy_email.signup_form_submit(text, text, text, text, text) TO ludy_app;
