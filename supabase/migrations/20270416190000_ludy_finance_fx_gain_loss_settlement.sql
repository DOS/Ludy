-- SPDX-License-Identifier: AGPL-3.0-only
-- Realized FX gain/loss settlement tracking on cash_voucher and invoice void/settlement invariants (TT133 Art. 52, #963).
-- Adds a nullable fx_settlements jsonb column on existing append-only ludy_finance.cash_voucher (zero impact on VND rows).

ALTER TABLE ludy_finance.cash_voucher
  ADD COLUMN IF NOT EXISTS fx_settlements jsonb;

ALTER TABLE ludy_finance.cash_voucher
  DROP CONSTRAINT IF EXISTS cash_voucher_fx_settlements_array_chk;
ALTER TABLE ludy_finance.cash_voucher
  ADD CONSTRAINT cash_voucher_fx_settlements_array_chk
  CHECK (
    fx_settlements IS NULL OR (
      pg_catalog.jsonb_typeof(fx_settlements) = 'array'
      AND pg_catalog.jsonb_array_length(fx_settlements) >= 1
    )
  );

CREATE INDEX IF NOT EXISTS cash_voucher_fx_settlements_org_idx
  ON ludy_finance.cash_voucher (org_id, voucher_date)
  WHERE fx_settlements IS NOT NULL;

CREATE INDEX IF NOT EXISTS cash_voucher_fx_settlements_gin_idx
  ON ludy_finance.cash_voucher USING gin (fx_settlements jsonb_path_ops)
  WHERE fx_settlements IS NOT NULL;

CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_fx_settlement() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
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
    IF v_currency !~ '^[A-Z]{3}$' OR v_currency = 'VND' THEN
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

    IF v_paid_vnd <> pg_catalog.round((v_item ->> 'foreignAmount')::numeric * (v_item ->> 'settlementRate')::numeric, 0) THEN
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
    IF v_doc_rec.currency = 'VND' OR v_doc_rec.currency <> v_batch_rec.currency THEN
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

    -- Legacy full VND-exact bank-match settlements recorded before fx_settlements existed.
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
      RAISE EXCEPTION 'FX settlement exceeds remaining book VND for document %', v_doc_id;
    END IF;
    IF v_prior_foreign + v_batch_rec.batch_foreign < v_doc_rec.foreign_total
       AND v_prior_book + v_batch_rec.batch_book >= v_doc_rec.total THEN
      RAISE EXCEPTION 'partial FX settlement must leave at least 1 VND of remaining book value for document %', v_doc_id;
    END IF;
    IF v_prior_foreign + v_batch_rec.batch_foreign = v_doc_rec.foreign_total
       AND v_prior_book + v_batch_rec.batch_book <> v_doc_rec.total THEN
      RAISE EXCEPTION 'final FX settlement must clear exact remaining book VND for document %', v_doc_id;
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

DROP TRIGGER IF EXISTS cash_voucher_fx_settlement_bi ON ludy_finance.cash_voucher;
CREATE TRIGGER cash_voucher_fx_settlement_bi
  BEFORE INSERT ON ludy_finance.cash_voucher
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_cash_voucher_fx_settlement();

-- At commit: verify every element in fx_settlements matches the exact settlement (131/331) and FX diff (515/635) journal_lines.
CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_fx_settlement_entry() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_entry_id uuid;
  v_is_inflow boolean;
  v_item jsonb;
  v_acc text;
  v_book_vnd numeric(20, 4);
  v_diff_acc text;
  v_diff_vnd numeric(20, 4);
  v_settle_line_no integer;
  v_diff_line_no integer;
  v_line record;
BEGIN
  IF NEW.fx_settlements IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT e.id
    INTO v_entry_id
    FROM ludy_finance.journal_entry e
   WHERE e.org_id = NEW.org_id
     AND e.source_type = 'finance.cash_voucher'
     AND e.source_id = NEW.id
     AND e.reverses_entry_id IS NULL
   ORDER BY e.source_revision DESC
   LIMIT 1;

  IF v_entry_id IS NULL THEN
    RAISE EXCEPTION 'cash_voucher % has fx_settlements but no posted journal_entry', NEW.id;
  END IF;

  v_is_inflow := NEW.voucher_type IN ('cash_receipt', 'bank_credit');

  FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(NEW.fx_settlements)
  LOOP
    v_acc := v_item ->> 'accountCode';
    v_book_vnd := (v_item ->> 'bookVnd')::numeric(20, 4);
    v_diff_vnd := (v_item ->> 'fxDiffVnd')::numeric(20, 4);
    v_diff_acc := NULLIF(v_item ->> 'fxDiffAccount', '');
    v_settle_line_no := (v_item ->> 'settlementJournalLineNo')::integer;

    SELECT l.account_code, l.debit, l.credit, l.party_id
      INTO v_line
      FROM ludy_finance.journal_line l
     WHERE l.org_id = NEW.org_id AND l.entry_id = v_entry_id AND l.line_no = v_settle_line_no;

    IF NOT FOUND
       OR v_line.account_code <> v_acc
       OR v_line.party_id IS DISTINCT FROM NEW.party_id
       OR (v_is_inflow AND (v_line.debit <> 0 OR v_line.credit <> v_book_vnd))
       OR (NOT v_is_inflow AND (v_line.credit <> 0 OR v_line.debit <> v_book_vnd)) THEN
      RAISE EXCEPTION 'cash_voucher % settlement line % does not match journal_line', NEW.id, v_settle_line_no;
    END IF;

    IF v_diff_vnd > 0 THEN
      v_diff_line_no := (v_item ->> 'diffJournalLineNo')::integer;
      SELECT l.account_code, l.debit, l.credit, l.party_id
        INTO v_line
        FROM ludy_finance.journal_line l
       WHERE l.org_id = NEW.org_id AND l.entry_id = v_entry_id AND l.line_no = v_diff_line_no;

      IF NOT FOUND
         OR v_line.account_code <> v_diff_acc
         OR v_line.party_id IS NOT NULL
         OR (v_diff_acc = '515' AND (v_line.debit <> 0 OR v_line.credit <> v_diff_vnd))
         OR (v_diff_acc = '635' AND (v_line.credit <> 0 OR v_line.debit <> v_diff_vnd)) THEN
        RAISE EXCEPTION 'cash_voucher % FX diff line % does not match journal_line', NEW.id, v_diff_line_no;
      END IF;
    END IF;
  END LOOP;

  RETURN NULL;
END
$$;

DROP TRIGGER IF EXISTS cash_voucher_fx_settlement_entry ON ludy_finance.cash_voucher;
CREATE CONSTRAINT TRIGGER cash_voucher_fx_settlement_entry
  AFTER INSERT ON ludy_finance.cash_voucher
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_cash_voucher_fx_settlement_entry();

-- Prevent voiding a foreign-currency purchase/sale document while an FX settlement voucher is active on or after the reversal date.
CREATE OR REPLACE FUNCTION ludy_finance.check_purchase_document_void_fx_settlement() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_void_date date;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('ludy_finance.fx_settlement:' || NEW.org_id::text || ':' || NEW.document_id::text, 0)
  );
  SELECT e.entry_date
    INTO v_void_date
    FROM ludy_finance.journal_entry e
   WHERE e.org_id = NEW.org_id AND e.id = NEW.reversal_entry_id;

  IF EXISTS (
    SELECT 1
      FROM ludy_finance.cash_voucher cv
      CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(cv.fx_settlements) AS elem
     WHERE cv.org_id = NEW.org_id
       AND cv.fx_settlements IS NOT NULL
       AND cv.fx_settlements @> pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('documentId', NEW.document_id::text))
       AND pg_catalog.lower(elem ->> 'documentId')::uuid = NEW.document_id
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
            AND EXISTS (
              SELECT 1
                FROM ludy_finance.journal_entry r
               WHERE r.org_id = j.org_id
                 AND r.reverses_entry_id = j.id
                 AND (v_void_date IS NULL OR r.entry_date <= v_void_date)
            )
       )
  ) THEN
    RAISE EXCEPTION 'cannot void purchase_document % while an unreversed FX settlement voucher references it', NEW.document_id;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS purchase_document_void_fx_settlement_bi ON ludy_finance.purchase_document_void;
CREATE TRIGGER purchase_document_void_fx_settlement_bi
  BEFORE INSERT ON ludy_finance.purchase_document_void
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_purchase_document_void_fx_settlement();

-- Disallow live-revising (source_revision > 1) a cash_voucher carrying fx_settlements; reverse and create a new voucher instead.
CREATE OR REPLACE FUNCTION ludy_finance.check_journal_entry_no_fx_cash_voucher_revision() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM ludy_finance.cash_voucher cv
     WHERE cv.org_id = NEW.org_id
       AND cv.id = NEW.source_id
       AND cv.fx_settlements IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'cash_voucher % with fx_settlements cannot be live-revised (create a new voucher instead)', NEW.source_id;
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS journal_entry_no_fx_cash_voucher_revision_bi ON ludy_finance.journal_entry;
CREATE TRIGGER journal_entry_no_fx_cash_voucher_revision_bi
  BEFORE INSERT ON ludy_finance.journal_entry
  FOR EACH ROW
  WHEN (NEW.source_type = 'finance.cash_voucher' AND NEW.reverses_entry_id IS NULL AND NEW.source_revision > 1)
  EXECUTE FUNCTION ludy_finance.check_journal_entry_no_fx_cash_voucher_revision();

REVOKE ALL ON FUNCTION
  ludy_finance.check_cash_voucher_fx_settlement(),
  ludy_finance.check_cash_voucher_fx_settlement_entry(),
  ludy_finance.check_purchase_document_void_fx_settlement(),
  ludy_finance.check_journal_entry_no_fx_cash_voucher_revision()
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  ludy_finance.check_cash_voucher_fx_settlement(),
  ludy_finance.check_cash_voucher_fx_settlement_entry(),
  ludy_finance.check_purchase_document_void_fx_settlement(),
  ludy_finance.check_journal_entry_no_fx_cash_voucher_revision()
TO ludy_app, ludy_worker;
