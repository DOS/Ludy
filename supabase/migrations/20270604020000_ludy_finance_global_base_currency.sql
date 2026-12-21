-- SPDX-License-Identifier: AGPL-3.0-only
-- Global Multi-Currency Slice 4 (#11185, Refs #11177):
-- 1. Replace hardcoded 'VND' checks on ludy_finance.purchase_document, ludy_finance.employee_advance,
--    and ludy_finance.check_cash_voucher_fx_settlement() with tenant.base_currency + currency.minor_units.
-- 2. Scope ludy_kernel.tenant_locale_guard() FINANCE_REQUIRES_VND to non-global orgs while keeping
--    VN_PACK_REQUIRES_VND strictly enforced for Vietnam ('vn') orgs.
-- 3. Keep Tingee/VietQR payment_collection VND CHECK constraints strictly untouched.
-- Idempotent; 0 new indexes; SET LOCAL lock_timeout = '2s'.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. ludy_finance.purchase_document: tenant.base_currency-aware foreign amounts
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.purchase_document
  DROP CONSTRAINT IF EXISTS purchase_document_foreign_amounts;

ALTER TABLE ludy_finance.purchase_document
  DROP CONSTRAINT IF EXISTS purchase_document_foreign_amounts_shape;
ALTER TABLE ludy_finance.purchase_document
  ADD CONSTRAINT purchase_document_foreign_amounts_shape CHECK (
    (exchange_rate IS NULL) = (exchange_rate_source IS NULL)
    AND (exchange_rate IS NULL) = (foreign_subtotal IS NULL)
    AND (exchange_rate IS NULL) = (foreign_vat_amount IS NULL)
    AND (exchange_rate IS NULL) = (foreign_total IS NULL)
    AND (exchange_rate IS NULL OR exchange_rate > 0)
  ) NOT VALID;
ALTER TABLE ludy_finance.purchase_document
  VALIDATE CONSTRAINT purchase_document_foreign_amounts_shape;

CREATE OR REPLACE FUNCTION ludy_finance.check_purchase_document_foreign_amounts()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_base_currency text;
BEGIN
  SELECT t.base_currency
    INTO v_base_currency
    FROM ludy_kernel.tenant t
   WHERE t.org_id = NEW.org_id;

  IF v_base_currency IS NULL THEN
    RAISE EXCEPTION 'purchase_document_foreign_amounts' USING ERRCODE = '23514',
      DETAIL = 'tenant base_currency not found for org_id';
  END IF;

  IF (pg_catalog.upper(pg_catalog.btrim(NEW.currency)) = v_base_currency) IS DISTINCT FROM (NEW.exchange_rate IS NULL) THEN
    RAISE EXCEPTION 'purchase_document_foreign_amounts' USING ERRCODE = '23514',
      DETAIL = 'exchange_rate must be null when currency matches tenant.base_currency and non-null for foreign currency';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.check_purchase_document_foreign_amounts()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS purchase_document_foreign_amounts_biu ON ludy_finance.purchase_document;
CREATE TRIGGER purchase_document_foreign_amounts_biu
  BEFORE INSERT OR UPDATE ON ludy_finance.purchase_document
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_purchase_document_foreign_amounts();
ALTER TABLE ludy_finance.purchase_document ENABLE ALWAYS TRIGGER purchase_document_foreign_amounts_biu;

-- ---------------------------------------------------------------------------
-- 2. ludy_finance.employee_advance: widen CHECK to ISO-4217 + enforce tenant.base_currency
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.employee_advance
  DROP CONSTRAINT IF EXISTS employee_advance_currency_check;
ALTER TABLE ludy_finance.employee_advance
  ADD CONSTRAINT employee_advance_currency_check CHECK (currency ~ '^[A-Z]{3}$') NOT VALID;
ALTER TABLE ludy_finance.employee_advance
  VALIDATE CONSTRAINT employee_advance_currency_check;

CREATE OR REPLACE FUNCTION ludy_finance.check_employee_advance_currency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_base_currency text;
BEGIN
  SELECT t.base_currency
    INTO v_base_currency
    FROM ludy_kernel.tenant t
   WHERE t.org_id = NEW.org_id;

  IF v_base_currency IS NULL OR NEW.currency IS DISTINCT FROM v_base_currency THEN
    RAISE EXCEPTION 'employee_advance_currency_mismatch' USING ERRCODE = '23514',
      DETAIL = 'employee_advance currency must match tenant.base_currency';
  END IF;

  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.check_employee_advance_currency()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS employee_advance_currency_biu ON ludy_finance.employee_advance;
CREATE TRIGGER employee_advance_currency_biu
  BEFORE INSERT OR UPDATE OF org_id, currency ON ludy_finance.employee_advance
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_employee_advance_currency();
ALTER TABLE ludy_finance.employee_advance ENABLE ALWAYS TRIGGER employee_advance_currency_biu;

-- ---------------------------------------------------------------------------
-- 3. ludy_finance.check_cash_voucher_fx_settlement(): use tenant.base_currency & currency.minor_units
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_fx_settlement() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_base_currency text;
  v_minor integer;
  v_is_inflow boolean;
  v_expected_dir text;
  v_voucher_party_group uuid;
  v_total_paid numeric(20, 4) := 0;
  v_item jsonb;
  v_doc_id uuid;
  v_acc text;
  v_currency text;
  v_foreign numeric(20, 4);
  v_book_rate numeric(24, 10);
  v_settle_rate numeric(24, 10);
  v_book_vnd numeric(20, 4);
  v_paid_vnd numeric(20, 4);
  v_diff_acc text;
  v_diff_vnd numeric(20, 4);
  v_expected_diff numeric(20, 4);
  v_expected_acc text;
  v_doc_rec record;
  v_batch_rec record;
  v_prior_foreign numeric(20, 4);
  v_prior_book numeric(20, 4);
  v_legacy_exists boolean;
  v_voucher_line_no integer;
  v_settle_line_no integer;
  v_diff_line_no integer;
  v_seen_voucher_lines integer[] := '{}';
  v_seen_journal_lines integer[] := '{}';
  v_hist_over boolean;
BEGIN
  IF NEW.fx_settlements IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT t.base_currency, c.minor_units
    INTO v_base_currency, v_minor
    FROM ludy_kernel.tenant t
    JOIN ludy_kernel.currency c ON c.code = t.base_currency
   WHERE t.org_id = NEW.org_id;

  IF v_base_currency IS NULL OR v_minor IS NULL THEN
    RAISE EXCEPTION 'tenant base_currency or currency metadata not found for org %', NEW.org_id;
  END IF;

  IF pg_catalog.jsonb_typeof(NEW.fx_settlements) <> 'array' OR pg_catalog.jsonb_array_length(NEW.fx_settlements) = 0 THEN
    RAISE EXCEPTION 'fx_settlements must be a non-empty JSON array';
  END IF;

  v_is_inflow := NEW.voucher_type IN ('cash_receipt', 'bank_credit');
  v_expected_dir := CASE WHEN v_is_inflow THEN 'sale' ELSE 'purchase' END;

  IF NEW.party_id IS NULL THEN
    RAISE EXCEPTION 'cash_voucher party_id is required when settling a foreign-currency invoice';
  END IF;

  SELECT coalesce(p.duplicate_of, p.id)
    INTO v_voucher_party_group
    FROM ludy_kernel.party p
   WHERE p.org_id = NEW.org_id AND p.id = NEW.party_id;

  IF v_voucher_party_group IS NULL THEN
    RAISE EXCEPTION 'cash_voucher party_id % not found in org %', NEW.party_id, NEW.org_id;
  END IF;

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(NEW.fx_settlements)
  LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object'
       OR NOT (v_item ?& ARRAY[
         'voucherLineNo', 'settlementJournalLineNo', 'documentId', 'accountCode',
         'currency', 'foreignAmount', 'bookRate', 'settlementRate', 'bookVnd', 'paidVnd', 'fxDiffVnd'
       ]) THEN
      RAISE EXCEPTION 'fx_settlements element missing required fields';
    END IF;

    IF COALESCE(v_item ->> 'voucherLineNo', '') !~ '^[1-9][0-9]*$'
       OR COALESCE(v_item ->> 'settlementJournalLineNo', '') !~ '^[1-9][0-9]*$' THEN
      RAISE EXCEPTION 'invalid journal or voucher line numbers in fx_settlements';
    END IF;
    v_voucher_line_no := (v_item ->> 'voucherLineNo')::integer;
    v_settle_line_no := (v_item ->> 'settlementJournalLineNo')::integer;
    IF v_voucher_line_no = ANY(v_seen_voucher_lines) THEN
      RAISE EXCEPTION 'duplicate voucherLineNo % in fx_settlements', v_voucher_line_no;
    END IF;
    v_seen_voucher_lines := pg_catalog.array_append(v_seen_voucher_lines, v_voucher_line_no);
    IF v_settle_line_no = ANY(v_seen_journal_lines) THEN
      RAISE EXCEPTION 'duplicate settlementJournalLineNo % in fx_settlements', v_settle_line_no;
    END IF;
    v_seen_journal_lines := pg_catalog.array_append(v_seen_journal_lines, v_settle_line_no);

    IF COALESCE(v_item ->> 'documentId', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'documentId in fx_settlements must be a lowercase canonical UUID';
    END IF;

    v_acc := COALESCE(v_item ->> 'accountCode', '');
    IF v_is_inflow AND pg_catalog.left(v_acc, 3) <> '131' THEN
      RAISE EXCEPTION 'inflow FX settlement must post to 131, got %', v_acc;
    END IF;
    IF NOT v_is_inflow AND pg_catalog.left(v_acc, 3) <> '331' THEN
      RAISE EXCEPTION 'outflow FX settlement must post to 331, got %', v_acc;
    END IF;

    v_currency := COALESCE(v_item ->> 'currency', '');
    IF v_currency !~ '^[A-Z]{3}$' OR v_currency = v_base_currency THEN
      RAISE EXCEPTION 'invalid foreign currency % in fx_settlements', v_currency;
    END IF;

    IF COALESCE(v_item ->> 'foreignAmount', '') !~ '^[0-9]+(\.[0-9]+)?$'
       OR COALESCE(v_item ->> 'bookRate', '') !~ '^[0-9]+(\.[0-9]+)?$'
       OR COALESCE(v_item ->> 'settlementRate', '') !~ '^[0-9]+(\.[0-9]+)?$'
       OR COALESCE(v_item ->> 'bookVnd', '') !~ '^[0-9]+(\.[0-9]+)?$'
       OR COALESCE(v_item ->> 'paidVnd', '') !~ '^[0-9]+(\.[0-9]+)?$'
       OR COALESCE(v_item ->> 'fxDiffVnd', '') !~ '^[0-9]+(\.[0-9]+)?$' THEN
      RAISE EXCEPTION 'invalid numeric fields in fx_settlements';
    END IF;

    v_foreign := (v_item ->> 'foreignAmount')::numeric(20, 4);
    v_book_rate := (v_item ->> 'bookRate')::numeric(24, 10);
    v_settle_rate := (v_item ->> 'settlementRate')::numeric(24, 10);
    v_book_vnd := (v_item ->> 'bookVnd')::numeric(20, 4);
    v_paid_vnd := (v_item ->> 'paidVnd')::numeric(20, 4);
    v_diff_vnd := (v_item ->> 'fxDiffVnd')::numeric(20, 4);
    v_diff_acc := NULLIF(v_item ->> 'fxDiffAccount', '');

    IF v_foreign <= 0 OR v_book_rate <= 0 OR v_settle_rate <= 0 OR v_book_vnd <= 0 OR v_paid_vnd <= 0 OR v_diff_vnd < 0 THEN
      RAISE EXCEPTION 'fx_settlements amounts and rates must be positive';
    END IF;

    IF v_paid_vnd <> pg_catalog.round((v_item ->> 'foreignAmount')::numeric * (v_item ->> 'settlementRate')::numeric, v_minor) THEN
      RAISE EXCEPTION 'paidVnd % does not match foreignAmount * settlementRate', v_paid_vnd;
    END IF;

    v_expected_diff := pg_catalog.abs(v_paid_vnd - v_book_vnd);
    IF v_diff_vnd <> v_expected_diff THEN
      RAISE EXCEPTION 'fx_diff_vnd % must equal abs(paid_vnd - book_vnd) %', v_diff_vnd, v_expected_diff;
    END IF;

    IF v_expected_diff = 0 THEN
      IF v_diff_acc IS NOT NULL OR (v_item ? 'diffJournalLineNo' AND NULLIF(v_item ->> 'diffJournalLineNo', '') IS NOT NULL) THEN
        RAISE EXCEPTION 'fx_diff_account and diffJournalLineNo must be null when fx_diff_vnd is 0';
      END IF;
    ELSE
      v_expected_acc := CASE
        WHEN v_is_inflow THEN CASE WHEN v_paid_vnd > v_book_vnd THEN '515' ELSE '635' END
        ELSE CASE WHEN v_paid_vnd > v_book_vnd THEN '635' ELSE '515' END
      END;
      IF v_diff_acc IS DISTINCT FROM v_expected_acc THEN
        RAISE EXCEPTION 'fx_diff_account % must be % for this settlement', v_diff_acc, v_expected_acc;
      END IF;
      IF COALESCE(v_item ->> 'diffJournalLineNo', '') !~ '^[1-9][0-9]*$' THEN
        RAISE EXCEPTION 'diffJournalLineNo is required when fx_diff_vnd > 0';
      END IF;
      v_diff_line_no := (v_item ->> 'diffJournalLineNo')::integer;
      IF v_diff_line_no = ANY(v_seen_journal_lines) THEN
        RAISE EXCEPTION 'diffJournalLineNo % collides with another journal line in fx_settlements', v_diff_line_no;
      END IF;
      v_seen_journal_lines := pg_catalog.array_append(v_seen_journal_lines, v_diff_line_no);
    END IF;

    v_total_paid := v_total_paid + v_paid_vnd;
  END LOOP;

  IF v_total_paid > NEW.amount THEN
    RAISE EXCEPTION 'sum of FX settlement paid_vnd (%) exceeds cash_voucher amount (%)', v_total_paid, NEW.amount;
  END IF;

  -- Check each settled document in deterministic UUID order under an advisory lock.
  FOR v_batch_rec IN
    SELECT
      pg_catalog.lower(elem ->> 'documentId')::uuid AS doc_id,
      pg_catalog.min(pg_catalog.upper(pg_catalog.btrim(elem ->> 'currency'))) AS currency,
      pg_catalog.max(pg_catalog.upper(pg_catalog.btrim(elem ->> 'currency'))) AS max_currency,
      pg_catalog.min((elem ->> 'bookRate')::numeric) AS min_book_rate,
      pg_catalog.max((elem ->> 'bookRate')::numeric) AS max_book_rate,
      pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4)) AS batch_foreign,
      pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4)) AS batch_book
    FROM pg_catalog.jsonb_array_elements(NEW.fx_settlements) AS elem
    GROUP BY pg_catalog.lower(elem ->> 'documentId')::uuid
    ORDER BY 1
  LOOP
    IF v_batch_rec.currency IS DISTINCT FROM v_batch_rec.max_currency THEN
      RAISE EXCEPTION 'conflicting currency values in fx_settlements for document % (% vs %)', v_batch_rec.doc_id, v_batch_rec.currency, v_batch_rec.max_currency;
    END IF;
    v_doc_id := v_batch_rec.doc_id;
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('ludy_finance.fx_settlement:' || NEW.org_id::text || ':' || v_doc_id::text, 0)
    );

    SELECT
      d.id, d.legal_entity_id, d.direction, d.invoice_date,
      pg_catalog.upper(pg_catalog.btrim(d.currency)) AS currency,
      d.exchange_rate, d.foreign_total, d.total,
      d.invoice_series, d.invoice_number, d.party_id,
      coalesce(p.duplicate_of, p.id) AS party_group_id,
      EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
         WHERE v.org_id = d.org_id AND v.document_id = d.id
      ) AS is_voided,
      EXISTS (
        SELECT 1 FROM ludy_finance.supplier_payment sp
         WHERE sp.org_id = d.org_id AND sp.purchase_document_id = d.id AND sp.status IN ('approved', 'paid')
      ) AS has_supplier_payment
      INTO v_doc_rec
      FROM ludy_finance.purchase_document d
      JOIN ludy_kernel.party p ON p.org_id = d.org_id AND p.id = d.party_id
     WHERE d.org_id = NEW.org_id AND d.id = v_doc_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'purchase_document % not found for FX settlement', v_doc_id;
    END IF;
    IF v_doc_rec.legal_entity_id <> NEW.legal_entity_id THEN
      RAISE EXCEPTION 'FX settlement legal_entity_id mismatch for document %', v_doc_id;
    END IF;
    IF v_doc_rec.is_voided THEN
      RAISE EXCEPTION 'cannot settle voided purchase_document %', v_doc_id;
    END IF;
    IF v_doc_rec.currency = v_base_currency OR v_doc_rec.currency <> v_batch_rec.currency THEN
      RAISE EXCEPTION 'currency mismatch settling document % (%) as %', v_doc_id, v_doc_rec.currency, v_batch_rec.currency;
    END IF;
    IF v_doc_rec.direction <> v_expected_dir THEN
      RAISE EXCEPTION 'voucher type % cannot settle % document %', NEW.voucher_type, v_doc_rec.direction, v_doc_id;
    END IF;
    IF v_doc_rec.invoice_date > NEW.voucher_date THEN
      RAISE EXCEPTION 'voucher_date % is before invoice_date % for document %', NEW.voucher_date, v_doc_rec.invoice_date, v_doc_id;
    END IF;
    IF v_doc_rec.party_group_id <> v_voucher_party_group THEN
      RAISE EXCEPTION 'FX settlement party does not match purchase_document %', v_doc_id;
    END IF;
    IF v_doc_rec.has_supplier_payment THEN
      RAISE EXCEPTION 'purchase_document % already has an approved or paid supplier payment', v_doc_id;
    END IF;
    IF v_doc_rec.foreign_total IS NULL OR v_doc_rec.foreign_total <= 0 OR v_doc_rec.total <= 0 THEN
      RAISE EXCEPTION 'purchase_document % has no positive foreign_total or book total', v_doc_id;
    END IF;
    IF v_doc_rec.exchange_rate IS NULL OR v_batch_rec.min_book_rate IS DISTINCT FROM v_doc_rec.exchange_rate OR v_batch_rec.max_book_rate IS DISTINCT FROM v_doc_rec.exchange_rate THEN
      RAISE EXCEPTION 'bookRate mismatch settling document %', v_doc_id;
    END IF;

    -- Legacy full book-exact bank-match settlements recorded before fx_settlements existed.
    SELECT EXISTS (
      SELECT 1
        FROM ludy_finance.cash_voucher cv
        JOIN ludy_finance.journal_entry j
          ON j.org_id = cv.org_id AND j.source_type = 'finance.cash_voucher' AND j.source_id = cv.id AND j.reverses_entry_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.journal_entry j2
            WHERE j2.org_id = j.org_id AND j2.source_type = j.source_type AND j2.source_id = j.source_id
              AND j2.reverses_entry_id IS NULL AND j2.source_revision > j.source_revision
         )
        JOIN ludy_kernel.proposal q ON q.org_id = cv.org_id AND q.id = cv.proposal_id
       WHERE cv.org_id = NEW.org_id
         AND cv.legal_entity_id = v_doc_rec.legal_entity_id
         AND cv.voucher_type IN (
           CASE WHEN v_is_inflow THEN 'cash_receipt' ELSE 'cash_payment' END,
           CASE WHEN v_is_inflow THEN 'bank_credit' ELSE 'bank_debit' END
         )
         AND cv.fx_settlements IS NULL
         AND cv.party_id = v_doc_rec.party_id
         AND cv.amount = v_doc_rec.total
         AND q.payload #>> '{matchedBy,invoice,number}' = v_doc_rec.invoice_number
         AND q.payload #>> '{matchedBy,invoice,series}' = v_doc_rec.invoice_series
         AND NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id)
    ) INTO v_legacy_exists;

    IF v_legacy_exists THEN
      RAISE EXCEPTION 'purchase_document % was already settled through bank matching', v_doc_id;
    END IF;

    -- Sum all active (non-reversed latest revision, or pending current tx) settlements for this document.
    SELECT
      coalesce(pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4)), 0),
      coalesce(pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4)), 0)
      INTO v_prior_foreign, v_prior_book
      FROM ludy_finance.cash_voucher cv
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
     WHERE cv.org_id = NEW.org_id
       AND cv.fx_settlements IS NOT NULL
       AND cv.id <> NEW.id
       AND cv.fx_settlements @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('documentId', v_doc_id::text))
       AND pg_catalog.lower(elem ->> 'documentId')::uuid = v_doc_id
       AND NOT EXISTS (
         SELECT 1
           FROM ludy_finance.journal_entry j
          WHERE j.org_id = cv.org_id
            AND j.source_type = 'finance.cash_voucher'
            AND j.source_id = cv.id
            AND j.reverses_entry_id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_entry j2
               WHERE j2.org_id = j.org_id AND j2.source_type = j.source_type AND j2.source_id = j.source_id
                 AND j2.reverses_entry_id IS NULL AND j2.source_revision > j.source_revision
            )
            AND EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id)
       );

    IF v_prior_foreign + v_batch_rec.batch_foreign > v_doc_rec.foreign_total THEN
      RAISE EXCEPTION 'FX settlement exceeds remaining foreign total for document %', v_doc_id;
    END IF;
    IF v_prior_book + v_batch_rec.batch_book > v_doc_rec.total THEN
      RAISE EXCEPTION 'FX settlement exceeds remaining book total for document %', v_doc_id;
    END IF;
    IF v_prior_foreign + v_batch_rec.batch_foreign < v_doc_rec.foreign_total
       AND v_prior_book + v_batch_rec.batch_book >= v_doc_rec.total THEN
      RAISE EXCEPTION 'partial FX settlement must leave positive remaining book value (%) for document %', v_base_currency, v_doc_id;
    END IF;
    IF v_prior_foreign + v_batch_rec.batch_foreign = v_doc_rec.foreign_total
       AND v_prior_book + v_batch_rec.batch_book <> v_doc_rec.total THEN
      RAISE EXCEPTION 'final FX settlement must clear exact remaining book total (%) for document %', v_base_currency, v_doc_id;
    END IF;

    -- Verify historical settlement totals across all date checkpoints so backdating after a later reversal cannot double-settle.
    WITH entries AS (
      SELECT e.entry_date AS start_date,
             (
               SELECT pg_catalog.min(r.entry_date)
                 FROM ludy_finance.journal_entry r
                WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
             ) AS end_date,
             pg_catalog.sum((elem ->> 'foreignAmount')::numeric(20, 4)) AS foreign_amt,
             pg_catalog.sum((elem ->> 'bookVnd')::numeric(20, 4)) AS book_amt
        FROM ludy_finance.cash_voucher cv
        JOIN ludy_finance.journal_entry e
          ON e.org_id = cv.org_id
         AND e.source_type = 'finance.cash_voucher'
         AND e.source_id = cv.id
         AND e.reverses_entry_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.journal_entry j2
            WHERE j2.org_id = e.org_id AND j2.source_type = e.source_type AND j2.source_id = e.source_id
              AND j2.reverses_entry_id IS NULL AND j2.source_revision > e.source_revision
         )
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
       WHERE cv.org_id = NEW.org_id
         AND cv.fx_settlements IS NOT NULL
         AND cv.id <> NEW.id
         AND cv.fx_settlements @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('documentId', v_doc_id::text))
         AND pg_catalog.lower(elem ->> 'documentId')::uuid = v_doc_id
       GROUP BY cv.id, e.entry_date, e.org_id, e.id
    ),
    checkpoints AS (
      SELECT NEW.voucher_date AS d
      UNION
      SELECT start_date AS d FROM entries
    )
    SELECT EXISTS (
      SELECT 1
        FROM checkpoints c
        CROSS JOIN LATERAL (
          SELECT coalesce(pg_catalog.sum(en.foreign_amt), 0) + (CASE WHEN NEW.voucher_date <= c.d THEN v_batch_rec.batch_foreign ELSE 0 END) AS total_foreign,
                 coalesce(pg_catalog.sum(en.book_amt), 0) + (CASE WHEN NEW.voucher_date <= c.d THEN v_batch_rec.batch_book ELSE 0 END) AS total_book
            FROM entries en
           WHERE en.start_date <= c.d
             AND (en.end_date IS NULL OR en.end_date > c.d)
        ) point
       WHERE point.total_foreign > v_doc_rec.foreign_total
          OR point.total_book > v_doc_rec.total
    ) INTO v_hist_over;

    IF v_hist_over THEN
      RAISE EXCEPTION 'FX settlement creates an over-settled historical period for document %', v_doc_id;
    END IF;
  END LOOP;

  RETURN NEW;
END
$$;

REVOKE ALL ON FUNCTION ludy_finance.check_cash_voucher_fx_settlement()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

ALTER TABLE ludy_finance.cash_voucher ENABLE ALWAYS TRIGGER cash_voucher_fx_settlement_bi;

-- ---------------------------------------------------------------------------
-- 4. ludy_kernel.tenant_locale_guard(): scope FINANCE_REQUIRES_VND to non-global orgs
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11185 scope FINANCE_REQUIRES_VND in ludy_kernel.tenant_locale_guard to non-global orgs while keeping VN_PACK_REQUIRES_VND strictly enforced
CREATE OR REPLACE FUNCTION ludy_kernel.tenant_locale_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_staff boolean;
  v_user uuid;
BEGIN
  IF NEW.country_code IS NOT DISTINCT FROM OLD.country_code
     AND NEW.localization_pack IS NOT DISTINCT FROM OLD.localization_pack
     AND NEW.base_currency IS NOT DISTINCT FROM OLD.base_currency
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.apps_off IS NOT DISTINCT FROM OLD.apps_off THEN
    RETURN NEW;
  END IF;

  SELECT r.rolsuper
         OR pg_catalog.pg_has_role(r.oid, (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID), 'USAGE')
    INTO v_staff
  FROM pg_catalog.pg_roles r WHERE r.rolname = SESSION_USER;
  IF COALESCE(v_staff, false) THEN
    RETURN NEW;
  END IF;

  IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'TENANT_CREATED_AT_IMMUTABLE' USING ERRCODE = '42501',
      DETAIL = 'tenant.created_at cannot be modified by runtime roles';
  END IF;

  IF OLD.status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ORG_CLOSED' USING ERRCODE = '42501',
      DETAIL = 'cannot change locale or base_currency on a non-active organization';
  END IF;

  v_user := ludy_kernel.ctx_user_id();
  IF ludy_kernel.ctx_actor_type() IS DISTINCT FROM 'user'
     OR (ludy_kernel.ctx_verified() ->> 'kind') IS NOT DISTINCT FROM 'member_briefing'
     OR ludy_kernel.ctx_org_id() IS DISTINCT FROM NEW.org_id
     OR NOT EXISTS (
       SELECT 1 FROM ludy_kernel.tenant_member m
        WHERE m.org_id = NEW.org_id AND m.user_id = v_user AND m.role IN ('owner', 'admin')
     ) THEN
    RAISE EXCEPTION 'ORG_LOCALE_FORBIDDEN' USING ERRCODE = '42501',
      DETAIL = 'only an owner or admin of the org in its own user context can change country_code, localization_pack, or base_currency';
  END IF;

  IF NEW.localization_pack = 'vn' AND NEW.base_currency IS DISTINCT FROM 'VND' THEN
    RAISE EXCEPTION 'VN_PACK_REQUIRES_VND' USING ERRCODE = '22023',
      DETAIL = 'Vietnam localization pack requires base_currency to be VND';
  END IF;

  IF 'finance' = ANY (OLD.apps_off)
     AND NOT ('finance' = ANY (NEW.apps_off))
     AND NEW.localization_pack IS DISTINCT FROM 'global'
     AND NEW.base_currency IS DISTINCT FROM 'VND' THEN
    RAISE EXCEPTION 'FINANCE_REQUIRES_VND' USING ERRCODE = '22023',
      DETAIL = 'Vietnam Finance cannot be enabled on an organization whose base_currency is not VND';
  END IF;

  IF NEW.base_currency IS DISTINCT FROM OLD.base_currency THEN
    -- Base currency is immutable after the org-creation transaction commits, preventing any race with
    -- concurrent ledger posting or silent re-denomination of drafts, vouchers, and journal balances.
    IF OLD.created_at IS DISTINCT FROM pg_catalog.now() THEN
      RAISE EXCEPTION 'BASE_CURRENCY_IMMUTABLE' USING ERRCODE = '22023',
        DETAIL = 'base_currency can only be set when the organization is created';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM ludy_kernel.currency c WHERE c.code = NEW.base_currency) THEN
      RAISE EXCEPTION 'UNKNOWN_CURRENCY' USING ERRCODE = '22023',
        DETAIL = 'base_currency must exist in ludy_kernel.currency';
    END IF;
  END IF;

  RETURN NEW;
END $$;

-- migration-lint: cross-module #11185 revoke EXECUTE on ludy_kernel.tenant_locale_guard from runtime roles after replace
REVOKE ALL ON FUNCTION ludy_kernel.tenant_locale_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
