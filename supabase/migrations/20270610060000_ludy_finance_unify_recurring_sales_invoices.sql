-- ludy: idempotent
-- SPDX-License-Identifier: AGPL-3.0-only
-- Issue #13038 (Refs #12904, #10100): Unify duplicate recurring sales invoice features onto the canonical
-- ludy_finance.recurring_sales_invoice and ludy_finance.recurring_sales_invoice_run tables.
-- Adds optional payment-link attachment (attach_payment_link, payment_collection_intent_id) and idempotently
-- carries over any saved rows from ludy_finance.recurring_invoice_template and ludy_finance.recurring_invoice_generation
-- without dropping legacy tables (preserved for base invariant suites and org_purge compatibility).
SET LOCAL lock_timeout = '2s';

ALTER TABLE ludy_finance.recurring_sales_invoice
  ADD COLUMN IF NOT EXISTS attach_payment_link boolean NOT NULL DEFAULT false;

ALTER TABLE ludy_finance.recurring_sales_invoice_run
  ADD COLUMN IF NOT EXISTS payment_collection_intent_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'ludy_finance'
       AND t.relname = 'recurring_sales_invoice_run'
       AND c.conname = 'recurring_sales_invoice_run_intent_fk'
  ) THEN
    ALTER TABLE ludy_finance.recurring_sales_invoice_run
      ADD CONSTRAINT recurring_sales_invoice_run_intent_fk
      FOREIGN KEY (org_id, payment_collection_intent_id)
      REFERENCES ludy_finance.payment_collection_intent (org_id, id)
      ON DELETE SET NULL (payment_collection_intent_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS recurring_sales_invoice_run_intent_idx
  ON ludy_finance.recurring_sales_invoice_run (org_id, payment_collection_intent_id)
  WHERE payment_collection_intent_id IS NOT NULL;

-- migration-lint: cross-module #13038 carry over saved recurring_invoice_template rows with buyer snapshot from ludy_kernel.party
DO $$
DECLARE
  v_today_vn date := (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date;
  v_month_start date := pg_catalog.date_trunc('month', v_today_vn)::date;
  v_month_last_day integer := EXTRACT(DAY FROM (v_month_start + INTERVAL '1 month - 1 day'))::integer;
  v_quarter_start date := pg_catalog.date_trunc('quarter', v_today_vn)::date;
  v_quarter_month_last_day integer := EXTRACT(DAY FROM (v_quarter_start + INTERVAL '1 month - 1 day'))::integer;
  v_next_quarter_start date := (v_quarter_start + INTERVAL '3 months')::date;
  v_next_quarter_month_last_day integer := EXTRACT(DAY FROM (v_next_quarter_start + INTERVAL '1 month - 1 day'))::integer;
BEGIN
  INSERT INTO ludy_finance.recurring_sales_invoice (
    org_id,
    id,
    legal_entity_id,
    name,
    status,
    cadence,
    day_of_month,
    start_date,
    end_date,
    next_run_on,
    last_run_on,
    series_id,
    currency,
    buyer_kind,
    buyer_party_id,
    buyer_tax_code,
    buyer_name,
    buyer_address,
    buyer_email,
    lines,
    note,
    attach_payment_link,
    created_by,
    created_at,
    updated_at
  )
  SELECT
    t.org_id,
    t.id,
    t.legal_entity_id,
    t.label,
    CASE WHEN t.active THEN 'active' ELSE 'paused' END,
    t.frequency,
    t.day_of_month::integer,
    CASE
      WHEN t.frequency = 'quarterly' THEN
        pg_catalog.date_trunc(
          'quarter',
          LEAST(
            (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
            COALESCE(
              (
                SELECT MIN(COALESCE(d.invoice_date, (g.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date))
                  FROM ludy_finance.recurring_invoice_generation g
                  LEFT JOIN ludy_finance.einvoice_draft d
                    ON d.org_id = g.org_id AND d.id = g.einvoice_draft_id
                 WHERE g.org_id = t.org_id
                   AND g.template_id = t.id
                   AND (g.einvoice_draft_id IS NOT NULL OR g.payment_collection_intent_id IS NOT NULL)
              ),
              (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            )
          )
        )::date
      ELSE
        pg_catalog.date_trunc(
          'month',
          LEAST(
            (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date,
            COALESCE(
              (
                SELECT MIN(COALESCE(d.invoice_date, (g.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date))
                  FROM ludy_finance.recurring_invoice_generation g
                  LEFT JOIN ludy_finance.einvoice_draft d
                    ON d.org_id = g.org_id AND d.id = g.einvoice_draft_id
                 WHERE g.org_id = t.org_id
                   AND g.template_id = t.id
                   AND (g.einvoice_draft_id IS NOT NULL OR g.payment_collection_intent_id IS NOT NULL)
              ),
              (t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
            )
          )
        )::date
    END,
    NULL,
    CASE
      WHEN NOT t.active THEN NULL
      WHEN t.frequency = 'quarterly' THEN (
        CASE
          WHEN pg_catalog.make_date(
            EXTRACT(YEAR FROM v_quarter_start)::integer,
            EXTRACT(MONTH FROM v_quarter_start)::integer,
            LEAST(t.day_of_month::integer, v_quarter_month_last_day)
          ) >= v_today_vn
          THEN pg_catalog.make_date(
            EXTRACT(YEAR FROM v_quarter_start)::integer,
            EXTRACT(MONTH FROM v_quarter_start)::integer,
            LEAST(t.day_of_month::integer, v_quarter_month_last_day)
          )
          ELSE pg_catalog.make_date(
            EXTRACT(YEAR FROM v_next_quarter_start)::integer,
            EXTRACT(MONTH FROM v_next_quarter_start)::integer,
            LEAST(t.day_of_month::integer, v_next_quarter_month_last_day)
          )
        END
      )
      ELSE (
        CASE
          WHEN pg_catalog.make_date(
            EXTRACT(YEAR FROM v_today_vn)::integer,
            EXTRACT(MONTH FROM v_today_vn)::integer,
            LEAST(t.day_of_month::integer, v_month_last_day)
          ) >= v_today_vn
          THEN pg_catalog.make_date(
            EXTRACT(YEAR FROM v_today_vn)::integer,
            EXTRACT(MONTH FROM v_today_vn)::integer,
            LEAST(t.day_of_month::integer, v_month_last_day)
          )
          ELSE pg_catalog.make_date(
            EXTRACT(YEAR FROM (v_month_start + INTERVAL '1 month'))::integer,
            EXTRACT(MONTH FROM (v_month_start + INTERVAL '1 month'))::integer,
            LEAST(
              t.day_of_month::integer,
              EXTRACT(DAY FROM (v_month_start + INTERVAL '2 months' - INTERVAL '1 day'))::integer
            )
          )
        END
      )
    END,
    (
      SELECT MAX(
        pg_catalog.make_date(
          pg_catalog.left(g.period_ym, 4)::integer,
          pg_catalog.substring(g.period_ym, 6, 2)::integer,
          LEAST(
            t.day_of_month::integer,
            EXTRACT(DAY FROM (pg_catalog.to_date(g.period_ym || '-01', 'YYYY-MM-DD') + INTERVAL '1 month - 1 day'))::integer
          )
        )
      )
        FROM ludy_finance.recurring_invoice_generation g
       WHERE g.org_id = t.org_id
         AND g.template_id = t.id
         AND g.einvoice_draft_id IS NOT NULL
    ),
    NULL,
    t.currency,
    CASE WHEN p.kind = 'person' THEN 'individual' ELSE 'business' END,
    t.party_id,
    CASE
      WHEN p.tax_code IS NOT NULL AND pg_catalog.char_length(p.tax_code) BETWEEN 1 AND 20 THEN p.tax_code
      ELSE NULL
    END,
    NULLIF(pg_catalog.left(pg_catalog.btrim(p.name), 400), ''),
    NULLIF(pg_catalog.left(pg_catalog.btrim(p.address), 500), ''),
    CASE
      WHEN p.email IS NOT NULL AND pg_catalog.char_length(p.email) BETWEEN 3 AND 254 THEN p.email
      ELSE NULL
    END,
    -- Canonicalize non-VN plain percentage VAT rates (e.g. '9%', '20%') to 'KHAC:<n>%' for computeRecurringSalesLines.
    COALESCE(
      (
        SELECT pg_catalog.jsonb_agg(
          CASE
            WHEN elem ? 'vatRate'
              AND (elem ->> 'vatRate') ~ '^\d+(?:\.\d+)?%$'
              AND (elem ->> 'vatRate') NOT IN ('0%', '5%', '8%', '10%')
            THEN pg_catalog.jsonb_set(elem, '{vatRate}', pg_catalog.to_jsonb('KHAC:' || (elem ->> 'vatRate')))
            WHEN elem ? 'vat_rate'
              AND (elem ->> 'vat_rate') ~ '^\d+(?:\.\d+)?%$'
              AND (elem ->> 'vat_rate') NOT IN ('0%', '5%', '8%', '10%')
            THEN pg_catalog.jsonb_set(elem, '{vat_rate}', pg_catalog.to_jsonb('KHAC:' || (elem ->> 'vat_rate')))
            ELSE elem
          END
          ORDER BY ord
        )
        FROM pg_catalog.jsonb_array_elements(t.lines_json) WITH ORDINALITY AS arr(elem, ord)
      ),
      t.lines_json
    ),
    NULL,
    t.auto_payment_link,
    t.created_by,
    t.created_at,
    t.updated_at
  FROM ludy_finance.recurring_invoice_template t
  LEFT JOIN ludy_kernel.party p
    ON p.org_id = t.org_id AND p.id = t.party_id
  ON CONFLICT (org_id, id) DO NOTHING;

  -- Carry over both live draft runs and deleted-draft orphaned payment-collection intents (preferring live drafts,
  -- then paid/partial intents, then pending intents) so double collection is strictly prevented.
  -- Only collapse period_ym to YYYY-Q# when s.cadence = 'quarterly', period_ym is a quarter-start month (01/04/07/10),
  -- and there is only 1 qualifying run in that quarter; otherwise preserve g.period_ym verbatim so legacy monthly-then-quarterly
  -- templates never lose runs or mis-anchor run_date.
  WITH qualifying_runs AS (
    SELECT
      g.org_id,
      g.id,
      g.legal_entity_id,
      g.template_id,
      g.period_ym,
      g.einvoice_draft_id,
      g.payment_collection_intent_id,
      g.created_by,
      g.created_at,
      s.cadence,
      s.day_of_month,
      pi.status AS intent_status,
      pg_catalog.left(g.period_ym, 4) || '-Q' || (((pg_catalog.substring(g.period_ym, 6, 2)::integer - 1) / 3) + 1)::text AS quarter_key,
      pg_catalog.count(*) OVER (
        PARTITION BY
          g.org_id,
          g.template_id,
          pg_catalog.left(g.period_ym, 4) || '-Q' || (((pg_catalog.substring(g.period_ym, 6, 2)::integer - 1) / 3) + 1)::text
      ) AS quarter_run_count
    FROM ludy_finance.recurring_invoice_generation g
    JOIN ludy_finance.recurring_sales_invoice s
      ON s.org_id = g.org_id
     AND s.legal_entity_id = g.legal_entity_id
     AND s.id = g.template_id
    LEFT JOIN ludy_finance.payment_collection_intent pi
      ON pi.org_id = g.org_id AND pi.id = g.payment_collection_intent_id
    WHERE g.template_id IS NOT NULL
      AND (g.einvoice_draft_id IS NOT NULL OR g.payment_collection_intent_id IS NOT NULL)
  )
  INSERT INTO ludy_finance.recurring_sales_invoice_run (
    org_id,
    id,
    legal_entity_id,
    schedule_id,
    billing_period,
    run_date,
    trigger_kind,
    status,
    einvoice_draft_id,
    payment_collection_intent_id,
    error_code,
    created_by,
    created_at
  )
  SELECT
    q.org_id,
    q.id,
    q.legal_entity_id,
    q.template_id,
    CASE
      WHEN q.cadence = 'quarterly'
        AND pg_catalog.substring(q.period_ym, 6, 2) IN ('01', '04', '07', '10')
        AND q.quarter_run_count = 1
        THEN q.quarter_key
      ELSE q.period_ym
    END,
    pg_catalog.make_date(
      pg_catalog.left(q.period_ym, 4)::integer,
      pg_catalog.substring(q.period_ym, 6, 2)::integer,
      LEAST(
        q.day_of_month,
        EXTRACT(DAY FROM (pg_catalog.to_date(q.period_ym || '-01', 'YYYY-MM-DD') + INTERVAL '1 month - 1 day'))::integer
      )
    ),
    'manual',
    'generated',
    q.einvoice_draft_id,
    q.payment_collection_intent_id,
    NULL,
    q.created_by,
    q.created_at
  FROM qualifying_runs q
  ORDER BY
    (q.einvoice_draft_id IS NOT NULL) DESC,
    CASE
      WHEN q.intent_status IN ('paid', 'partial') THEN 0
      WHEN q.intent_status = 'pending' THEN 1
      ELSE 2
    END ASC,
    q.created_at DESC,
    q.id DESC
  ON CONFLICT DO NOTHING;

  -- Advance next_run_on by one cadence step for carried-over active schedules whose next_run_on period already has a generated run.
  UPDATE ludy_finance.recurring_sales_invoice s
     SET next_run_on = pg_catalog.make_date(
           EXTRACT(YEAR FROM (pg_catalog.date_trunc('month', s.next_run_on)::date + ((CASE WHEN s.cadence = 'quarterly' THEN 3 WHEN s.cadence = 'yearly' THEN 12 ELSE 1 END) * INTERVAL '1 month')))::integer,
           EXTRACT(MONTH FROM (pg_catalog.date_trunc('month', s.next_run_on)::date + ((CASE WHEN s.cadence = 'quarterly' THEN 3 WHEN s.cadence = 'yearly' THEN 12 ELSE 1 END) * INTERVAL '1 month')))::integer,
           LEAST(
             s.day_of_month,
             EXTRACT(DAY FROM (
               pg_catalog.date_trunc('month', s.next_run_on)::date
               + (((CASE WHEN s.cadence = 'quarterly' THEN 3 WHEN s.cadence = 'yearly' THEN 12 ELSE 1 END) + 1) * INTERVAL '1 month')
               - INTERVAL '1 day'
             ))::integer
           )
         )
   WHERE s.status = 'active'
     AND s.next_run_on IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM ludy_finance.recurring_invoice_template t
        WHERE t.org_id = s.org_id AND t.id = s.id
     )
     AND EXISTS (
       SELECT 1
         FROM ludy_finance.recurring_sales_invoice_run r
        WHERE r.org_id = s.org_id
          AND r.schedule_id = s.id
          AND r.status = 'generated'
          AND r.einvoice_draft_id IS NOT NULL
          AND (
            r.billing_period = (
              CASE
                WHEN s.cadence = 'quarterly'
                  THEN pg_catalog.to_char(s.next_run_on, 'YYYY') || '-Q' || (((EXTRACT(MONTH FROM s.next_run_on)::integer - 1) / 3) + 1)::text
                WHEN s.cadence = 'yearly'
                  THEN pg_catalog.to_char(s.next_run_on, 'YYYY')
                ELSE pg_catalog.to_char(s.next_run_on, 'YYYY-MM')
              END
            )
            OR r.billing_period = pg_catalog.to_char(s.next_run_on, 'YYYY-MM')
          )
     );
END $$;
