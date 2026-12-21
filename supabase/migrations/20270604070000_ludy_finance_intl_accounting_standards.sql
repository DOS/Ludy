-- SPDX-License-Identifier: AGPL-3.0-only
-- International Accounting Standards Slice 1 (#11393, Refs #11253):
-- 1. Seed HKD, AED, NZD, INR (minor_units = 2) into ludy_kernel.currency (synced with CURRENCY_MINOR_UNITS).
-- 2. Expand ludy_finance.chart.regime to ('tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme') and seed
--    all 51 4-digit accounts (1000..8900, parent_code = NULL) per international standard matching
--    internationalChartSeed(regime) in modules/finance/src/domain/account-map.ts 1:1.
-- 3. Backfill ('tt133', '2026.1') for any existing Global org legal entity that already has posted
--    journal entries and no legal_entity_books row, preserving historical TT133 postings.
-- 4. Add default_global_regime(), is_international_regime(), effective_books() (keeping TT133 as
--    no-row fallback until Slice 3 migrates posting templates to 4-digit international charts), and
--    configure_global_books() (owner/admin only, checks org_app_on('finance'), active global tenant,
--    period_lock FOR UPDATE, locked once any journal_entry or pending posting proposal exists).
-- 5. Make all 7 VN account-code DB checks regime-aware (check_account_ref, check_line_direction +
--    categorization_rule direction trigger, cash_voucher account trigger, check_bank_account,
--    fixed_asset trigger, stock_period_voucher_check / stock_count_tied, check_cash_voucher_fx_settlement +
--    check_cash_voucher_fx_settlement_entry preserving #11185 v_base_currency & v_minor rounding) plus
--    tax_profile_fiscal_year_guard.
-- Idempotent; 0 new indexes; SET LOCAL lock_timeout = '2s'.

SET LOCAL lock_timeout = '2s';

-- ---------------------------------------------------------------------------
-- 1. Seed missing Top-15 currencies into ludy_kernel.currency
-- ---------------------------------------------------------------------------
-- migration-lint: cross-module #11393 seed HKD, AED, NZD, INR into ludy_kernel.currency for Top-15 country presets
INSERT INTO ludy_kernel.currency (code, minor_units) VALUES
  ('HKD', 2),
  ('AED', 2),
  ('NZD', 2),
  ('INR', 2)
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 2. Expand ludy_finance.chart.regime and seed international 4-digit charts
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.chart
  DROP CONSTRAINT IF EXISTS chart_regime_check;
ALTER TABLE ludy_finance.chart
  ADD CONSTRAINT chart_regime_check
  CHECK (regime IN ('tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme')) NOT VALID;
ALTER TABLE ludy_finance.chart
  VALIDATE CONSTRAINT chart_regime_check;

INSERT INTO ludy_finance.chart (regime, version, name) VALUES
  ('us_gaap', '2026.1', 'US GAAP'),
  ('uk_gaap', '2026.1', 'UK GAAP (FRS 102 / FRS 105)'),
  ('ifrs_sme', '2026.1', 'IFRS for SMEs')
ON CONFLICT (regime, version) DO NOTHING;

-- US GAAP (51 accounts, 1000..8900, parent_code = NULL)
INSERT INTO ludy_finance.chart_account (regime, version, code, name, parent_code)
SELECT 'us_gaap', '2026.1', v.code, v.name, NULL::text FROM (VALUES
  ('1000', 'Cash on Hand'),
  ('1010', 'Cash in Bank'),
  ('1020', 'Cash in Transit'),
  ('1050', 'Short-Term Investments'),
  ('1100', 'Accounts Receivable'),
  ('1110', 'Allowance for Credit Losses'),
  ('1120', 'Other Receivables'),
  ('1130', 'Employee Advances'),
  ('1150', 'Input Sales Tax / VAT Receivable'),
  ('1200', 'Merchandise Inventory'),
  ('1210', 'Raw Materials Inventory'),
  ('1220', 'Work in Process Inventory'),
  ('1230', 'Finished Goods Inventory'),
  ('1290', 'Inventory Valuation Allowance'),
  ('1300', 'Prepaid Expenses'),
  ('1350', 'Security Deposits Paid'),
  ('1500', 'Property, Plant and Equipment'),
  ('1510', 'Accumulated Depreciation'),
  ('1600', 'Intangible Assets'),
  ('1610', 'Accumulated Amortization'),
  ('1700', 'Construction in Progress'),
  ('2000', 'Accounts Payable'),
  ('2100', 'Accrued Expenses'),
  ('2110', 'Salaries and Wages Payable'),
  ('2120', 'Payroll Taxes and Benefits Payable'),
  ('2200', 'Sales Tax Payable'),
  ('2210', 'Income Tax Payable'),
  ('2220', 'Withholding Tax Payable'),
  ('2300', 'Deferred Revenue'),
  ('2350', 'Customer Deposits Held'),
  ('2390', 'Other Current Liabilities'),
  ('2400', 'Short-Term Debt and Notes Payable'),
  ('2500', 'Long-Term Debt'),
  ('3000', 'Common Stock and Paid-In Capital'),
  ('3100', 'Retained Earnings'),
  ('3200', 'Current Year Earnings'),
  ('3300', 'Foreign Currency Translation Adjustment'),
  ('4000', 'Operating Revenue'),
  ('4100', 'Sales Returns and Allowances'),
  ('4900', 'Other Income'),
  ('5000', 'Cost of Goods Sold'),
  ('6100', 'Selling and Marketing Expenses'),
  ('6200', 'General and Administrative Expenses'),
  ('6300', 'Other Operating Expenses'),
  ('7000', 'Interest and Finance Income'),
  ('7050', 'Foreign Exchange Gain'),
  ('7100', 'Interest and Finance Expense'),
  ('7150', 'Foreign Exchange Loss'),
  ('7900', 'Other Non-Operating Expenses'),
  ('8000', 'Income Tax Expense'),
  ('8900', 'Income Summary')
) AS v(code, name)
ON CONFLICT (regime, version, code) DO NOTHING;

-- UK GAAP (FRS 102 / FRS 105) (51 accounts, 1000..8900, parent_code = NULL)
INSERT INTO ludy_finance.chart_account (regime, version, code, name, parent_code)
SELECT 'uk_gaap', '2026.1', v.code, v.name, NULL::text FROM (VALUES
  ('1000', 'Cash in Hand'),
  ('1010', 'Cash at Bank'),
  ('1020', 'Cash in Transit'),
  ('1050', 'Current Asset Investments'),
  ('1100', 'Trade Debtors'),
  ('1110', 'Provision for Doubtful Debts'),
  ('1120', 'Other Debtors'),
  ('1130', 'Staff Advances'),
  ('1150', 'Input VAT'),
  ('1200', 'Stock - Goods for Resale'),
  ('1210', 'Stock - Raw Materials'),
  ('1220', 'Work in Progress'),
  ('1230', 'Stock - Finished Goods'),
  ('1290', 'Provision for Obsolete Stock'),
  ('1300', 'Prepayments'),
  ('1350', 'Deposits Paid'),
  ('1500', 'Tangible Fixed Assets'),
  ('1510', 'Accumulated Depreciation'),
  ('1600', 'Intangible Fixed Assets'),
  ('1610', 'Accumulated Amortisation'),
  ('1700', 'Assets Under Construction'),
  ('2000', 'Trade Creditors'),
  ('2100', 'Accruals'),
  ('2110', 'Net Wages and Salaries Payable'),
  ('2120', 'National Insurance and Pension Payable'),
  ('2200', 'Output VAT'),
  ('2210', 'Corporation Tax Payable'),
  ('2220', 'PAYE and Withholding Tax Payable'),
  ('2300', 'Deferred Income'),
  ('2350', 'Deposits Received'),
  ('2390', 'Other Creditors'),
  ('2400', 'Short-Term Borrowings'),
  ('2500', 'Long-Term Borrowings'),
  ('3000', 'Called Up Share Capital'),
  ('3100', 'Profit and Loss Reserve'),
  ('3200', 'Current Year Profit or Loss'),
  ('3300', 'Foreign Exchange Translation Reserve'),
  ('4000', 'Turnover'),
  ('4100', 'Sales Discounts and Returns'),
  ('4900', 'Other Operating Income'),
  ('5000', 'Cost of Sales'),
  ('6100', 'Distribution Costs'),
  ('6200', 'Administrative Expenses'),
  ('6300', 'Other Operating Charges'),
  ('7000', 'Interest Receivable and Similar Income'),
  ('7050', 'Foreign Exchange Gain'),
  ('7100', 'Interest Payable and Similar Expenses'),
  ('7150', 'Foreign Exchange Loss'),
  ('7900', 'Other Expenses'),
  ('8000', 'Tax on Profit'),
  ('8900', 'Profit and Loss Summary')
) AS v(code, name)
ON CONFLICT (regime, version, code) DO NOTHING;

-- IFRS for SMEs (51 accounts, 1000..8900, parent_code = NULL)
INSERT INTO ludy_finance.chart_account (regime, version, code, name, parent_code)
SELECT 'ifrs_sme', '2026.1', v.code, v.name, NULL::text FROM (VALUES
  ('1000', 'Cash on Hand'),
  ('1010', 'Cash at Bank'),
  ('1020', 'Cash in Transit'),
  ('1050', 'Short-Term Financial Assets'),
  ('1100', 'Trade Receivables'),
  ('1110', 'Allowance for Impairment of Receivables'),
  ('1120', 'Other Receivables'),
  ('1130', 'Employee Advances'),
  ('1150', 'Input VAT / GST Receivable'),
  ('1200', 'Inventories - Merchandise'),
  ('1210', 'Inventories - Raw Materials'),
  ('1220', 'Inventories - Work in Progress'),
  ('1230', 'Inventories - Finished Goods'),
  ('1290', 'Allowance for Inventory Write-Down'),
  ('1300', 'Prepaid Expenses'),
  ('1350', 'Refundable Deposits Paid'),
  ('1500', 'Property, Plant and Equipment'),
  ('1510', 'Accumulated Depreciation'),
  ('1600', 'Intangible Assets'),
  ('1610', 'Accumulated Amortisation'),
  ('1700', 'Assets Under Construction'),
  ('2000', 'Trade Payables'),
  ('2100', 'Accrued Liabilities'),
  ('2110', 'Employee Benefits Payable'),
  ('2120', 'Social Security Contributions Payable'),
  ('2200', 'Output VAT / GST Payable'),
  ('2210', 'Current Tax Liabilities'),
  ('2220', 'Withholding Tax Payable'),
  ('2300', 'Contract Liabilities (Deferred Revenue)'),
  ('2350', 'Refundable Deposits Received'),
  ('2390', 'Other Payables'),
  ('2400', 'Current Borrowings'),
  ('2500', 'Non-Current Borrowings'),
  ('3000', 'Issued Capital'),
  ('3100', 'Retained Earnings'),
  ('3200', 'Current Period Profit or Loss'),
  ('3300', 'Foreign Currency Translation Reserve'),
  ('4000', 'Revenue'),
  ('4100', 'Sales Returns and Discounts'),
  ('4900', 'Other Income'),
  ('5000', 'Cost of Sales'),
  ('6100', 'Distribution and Selling Expenses'),
  ('6200', 'Administrative Expenses'),
  ('6300', 'Other Operating Expenses'),
  ('7000', 'Finance Income'),
  ('7050', 'Foreign Exchange Gain'),
  ('7100', 'Finance Costs'),
  ('7150', 'Foreign Exchange Loss'),
  ('7900', 'Other Expenses'),
  ('8000', 'Income Tax Expense'),
  ('8900', 'Profit or Loss Summary')
) AS v(code, name)
ON CONFLICT (regime, version, code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 3. Backfill historical TT133 books rows for any Global org entity that already posted entries
-- ---------------------------------------------------------------------------
INSERT INTO ludy_finance.legal_entity_books (
  org_id, legal_entity_id, regime, chart_version, effective_from, created_by
)
SELECT DISTINCT
  e.org_id,
  e.legal_entity_id,
  'tt133',
  '2026.1',
  pg_catalog.make_date(
    1900,
    (
      CASE
        WHEN le.kind = 'household' THEN 12
        ELSE coalesce(
          (
            SELECT tp.fiscal_year_end_month
              FROM ludy_kernel.tax_profile tp
             WHERE tp.org_id = e.org_id
             ORDER BY tp.created_at, tp.id
             LIMIT 1
          ),
          12
        )
      END % 12
    ) + 1,
    1
  ),
  NULL::uuid
FROM ludy_finance.journal_entry e
JOIN ludy_kernel.tenant t ON t.org_id = e.org_id AND t.localization_pack = 'global'
JOIN ludy_kernel.legal_entity le ON le.org_id = e.org_id AND le.id = e.legal_entity_id
WHERE NOT EXISTS (
  SELECT 1
    FROM ludy_finance.legal_entity_books b
   WHERE b.org_id = e.org_id AND b.legal_entity_id = e.legal_entity_id
)
ON CONFLICT (org_id, legal_entity_id, effective_from) DO NOTHING;

-- ---------------------------------------------------------------------------
-- 4. Regime helpers, effective_books, and configure_global_books
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.default_global_regime(p_country_code text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE pg_catalog.upper(pg_catalog.btrim(coalesce(p_country_code, '')))
    WHEN 'US' THEN 'us_gaap'
    WHEN 'GB' THEN 'uk_gaap'
    ELSE 'ifrs_sme'
  END;
$$;
REVOKE ALL ON FUNCTION ludy_finance.default_global_regime(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.default_global_regime(text) TO ludy_tenant;

CREATE OR REPLACE FUNCTION ludy_finance.is_international_regime(p_regime text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT coalesce(p_regime IN ('us_gaap', 'uk_gaap', 'ifrs_sme'), false);
$$;
REVOKE ALL ON FUNCTION ludy_finance.is_international_regime(text)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.is_international_regime(text) TO ludy_tenant;

-- Resolves the effective books (regime, chart_version) for (org_id, legal_entity_id) on an optional date.
-- Uses coalesce(p_on_date, current_date) so future scheduled regime switches are never prematurely active.
-- Keeps ('tt133', '2026.1') as the no-row fallback in Slice 1 so existing Global org posting commands keep
-- working with zero breakage until Slice 3 migrates posting templates to 4-digit international charts;
-- opting in via configure_global_books() writes the entity's international legal_entity_books row.
-- SECURITY INVOKER so runtime callers remain subject to RLS on legal_entity_books.
CREATE OR REPLACE FUNCTION ludy_finance.effective_books(
  p_org_id uuid,
  p_legal_entity_id uuid,
  p_on_date date DEFAULT NULL
)
RETURNS TABLE(regime text, chart_version text)
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_entity uuid := p_legal_entity_id;
  v_date date := coalesce(p_on_date, CURRENT_DATE);
  v_regime text;
  v_version text;
BEGIN
  IF v_entity IS NULL THEN
    SELECT le.id INTO v_entity
    FROM ludy_kernel.legal_entity le
    WHERE le.org_id = p_org_id AND le.is_default
    LIMIT 1;
  END IF;

  IF v_entity IS NOT NULL THEN
    SELECT b.regime, b.chart_version
      INTO v_regime, v_version
      FROM ludy_finance.legal_entity_books b
     WHERE b.org_id = p_org_id
       AND b.legal_entity_id = v_entity
       AND b.effective_from <= v_date
     ORDER BY b.effective_from DESC
     LIMIT 1;
    IF FOUND THEN
      regime := v_regime;
      chart_version := v_version;
      RETURN NEXT;
      RETURN;
    END IF;
  END IF;

  regime := 'tt133';
  chart_version := '2026.1';
  RETURN NEXT;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.effective_books(uuid, uuid, date)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.effective_books(uuid, uuid, date) TO ludy_tenant;

-- Configures or updates a Global org's accounting standard (us_gaap | uk_gaap | ifrs_sme) and optional
-- fiscal year-end month for a legal entity. Owner/admin only; enforces org_app_on('finance'), active
-- global tenant, period_lock FOR UPDATE, and refuses once any journal_entry or pending posting proposal exists.
CREATE OR REPLACE FUNCTION ludy_finance.configure_global_books(
  p_legal_entity_id uuid,
  p_regime text,
  p_fiscal_year_end_month integer DEFAULT NULL
)
RETURNS TABLE(
  legal_entity_id uuid,
  regime text,
  chart_version text,
  effective_from date,
  fiscal_year_end_month smallint
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE
  v_org uuid := ludy_kernel.ctx_org_id();
  v_user uuid := ludy_kernel.ctx_user_id();
  v_entity uuid;
  v_entity_kind text;
  v_pack text;
  v_status text;
  v_end_month smallint;
  v_current_end_month smallint;
  v_profile_id uuid;
  v_effective_from date;
  v_pending uuid[];
  v_other_entity uuid;
BEGIN
  IF v_org IS NULL THEN
    RAISE EXCEPTION 'NO_CONTEXT' USING ERRCODE = '42501';
  END IF;

  IF NOT ludy_kernel.org_app_on(v_org, 'finance') THEN
    RAISE EXCEPTION 'MODULE_OFF' USING ERRCODE = '42501',
      DETAIL = 'finance module is disabled for this organization';
  END IF;

  PERFORM 1 FROM ludy_kernel.tenant_member m
   WHERE m.org_id = v_org AND m.user_id = v_user
   FOR SHARE;
  PERFORM ludy_finance.assert_period_lock_role(ARRAY['owner', 'admin']);

  v_entity := ludy_finance.period_lock_entity(v_org, p_legal_entity_id);

  SELECT t.localization_pack, t.status
    INTO v_pack, v_status
    FROM ludy_kernel.tenant t
   WHERE t.org_id = v_org
   FOR SHARE;

  IF v_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'ORG_CLOSED' USING ERRCODE = '42501',
      DETAIL = 'cannot configure books on a non-active organization';
  END IF;
  IF v_pack IS DISTINCT FROM 'global' THEN
    RAISE EXCEPTION 'BOOKS_GLOBAL_ONLY' USING ERRCODE = '22023',
      DETAIL = 'configure_global_books is only available for global localization_pack organizations';
  END IF;
  IF NOT ludy_finance.is_international_regime(p_regime) THEN
    RAISE EXCEPTION 'BOOKS_REGIME_INVALID' USING ERRCODE = '22023',
      DETAIL = 'regime must be one of us_gaap, uk_gaap, ifrs_sme';
  END IF;
  IF p_fiscal_year_end_month IS NOT NULL AND p_fiscal_year_end_month NOT BETWEEN 1 AND 12 THEN
    RAISE EXCEPTION 'FISCAL_YEAR_END_INVALID' USING ERRCODE = '22023',
      DETAIL = 'fiscal_year_end_month must be between 1 and 12';
  END IF;

  -- Lock order matches set_books_regime and tax_profile_fiscal_year_guard: tax_profile advisory lock first, then period_lock.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || v_org::text));

  INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id)
  VALUES (v_org, v_entity)
  ON CONFLICT (org_id, legal_entity_id) DO NOTHING;
  PERFORM 1 FROM ludy_finance.period_lock p
   WHERE p.org_id = v_org AND p.legal_entity_id = v_entity
   FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM ludy_finance.journal_entry e
     WHERE e.org_id = v_org AND e.legal_entity_id = v_entity
  ) THEN
    RAISE EXCEPTION 'BOOKS_REGIME_LOCKED' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('legalEntityId', v_entity, 'reason', 'journal_entry_exists')::text;
  END IF;

  v_pending := ludy_finance.books_pending_proposals(v_org, v_entity, DATE '1900-01-01');
  IF v_pending IS NOT NULL THEN
    RAISE EXCEPTION 'BOOKS_PENDING_PROPOSALS' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('proposalIds', v_pending)::text;
  END IF;

  -- Refuse switching if the entity already holds bank, fixed-asset, or rule rows on accounts outside the target chart
  -- (e.g. TT133 1121 / 211 / 214 rows that would be stranded under a 4-digit international standard).
  IF EXISTS (
       SELECT 1 FROM ludy_finance.bank_line bl
        WHERE bl.org_id = v_org AND bl.legal_entity_id = v_entity
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = bl.bank_account)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.bank_feed_account bfa
        WHERE bfa.org_id = v_org AND bfa.legal_entity_id = v_entity
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = bfa.bank_account)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.bank_account_number ban
        WHERE ban.org_id = v_org AND ban.legal_entity_id = v_entity
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = ban.bank_account)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.fixed_asset fa
        WHERE fa.org_id = v_org AND fa.legal_entity_id = v_entity
          AND (
            fa.regime IS DISTINCT FROM p_regime
            OR fa.chart_version IS DISTINCT FROM '2026.1'
            OR NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = fa.asset_account)
            OR (fa.accumulated_account IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = fa.accumulated_account))
            OR NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = fa.expense_account)
          )
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.stock_item si
        WHERE si.org_id = v_org AND si.legal_entity_id = v_entity
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = si.stock_account)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.recurring_expense_template ret
        WHERE ret.org_id = v_org AND ret.legal_entity_id = v_entity
          AND (
            NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = ret.expense_account)
            OR NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = ret.cash_account)
          )
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.categorization_rule cr
        WHERE cr.org_id = v_org AND cr.legal_entity_id = v_entity
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = cr.debit_account)
     )
     OR EXISTS (
       SELECT 1 FROM ludy_finance.vendor_account_rule var
        WHERE var.org_id = v_org
          AND NOT EXISTS (SELECT 1 FROM ludy_finance.chart_account ca WHERE ca.regime = p_regime AND ca.version = '2026.1' AND ca.code = var.debit_account)
     ) THEN
    RAISE EXCEPTION 'BOOKS_SETUP_DATA_EXISTS' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('legalEntityId', v_entity, 'targetRegime', p_regime)::text;
  END IF;

  SELECT le.kind INTO v_entity_kind
    FROM ludy_kernel.legal_entity le
   WHERE le.org_id = v_org AND le.id = v_entity
   FOR SHARE;

  IF v_entity_kind = 'household' AND p_fiscal_year_end_month IS NOT NULL AND p_fiscal_year_end_month <> 12 THEN
    RAISE EXCEPTION 'FISCAL_YEAR_END_INVALID' USING ERRCODE = '22023',
      DETAIL = 'household legal entities must use December (12) as fiscal year-end month';
  END IF;

  SELECT tp.id, tp.fiscal_year_end_month
    INTO v_profile_id, v_current_end_month
    FROM ludy_kernel.tax_profile tp
   WHERE tp.org_id = v_org
   ORDER BY tp.created_at, tp.id
   LIMIT 1
   FOR UPDATE;

  v_current_end_month := coalesce(v_current_end_month, 12);
  v_end_month := CASE
    WHEN v_entity_kind = 'household' THEN 12::smallint
    ELSE coalesce(p_fiscal_year_end_month::smallint, v_current_end_month)
  END;

  -- Clear any unposted books rows for this entity before updating tax_profile so the new row aligns cleanly.
  DELETE FROM ludy_finance.legal_entity_books b
   WHERE b.org_id = v_org AND b.legal_entity_id = v_entity;

  IF v_entity_kind <> 'household' AND p_fiscal_year_end_month IS NOT NULL AND v_end_month IS DISTINCT FROM v_current_end_month THEN
    IF EXISTS (
      SELECT 1 FROM ludy_finance.journal_entry e
       WHERE e.org_id = v_org
    ) THEN
      RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format('the org already has posted journal entries: the month its fiscal year ends stays %s', v_current_end_month::text);
    END IF;

    -- Ensure no other non-household entity with international books has pending proposals before realigning its effective_from.
    FOR v_other_entity IN
      SELECT DISTINCT b.legal_entity_id
        FROM ludy_finance.legal_entity_books b
        JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
       WHERE b.org_id = v_org AND b.legal_entity_id <> v_entity AND le.kind <> 'household'
       ORDER BY 1
    LOOP
      v_pending := ludy_finance.books_pending_proposals(v_org, v_other_entity, DATE '1900-01-01');
      IF v_pending IS NOT NULL THEN
        RAISE EXCEPTION 'BOOKS_PENDING_PROPOSALS' USING ERRCODE = '23514',
          DETAIL = pg_catalog.json_build_object('proposalIds', v_pending)::text;
      END IF;
    END LOOP;

    IF v_profile_id IS NOT NULL THEN
      UPDATE ludy_kernel.tax_profile tp
         SET fiscal_year_end_month = v_end_month,
             updated_by = v_user,
             updated_at = pg_catalog.now()
       WHERE tp.org_id = v_org AND tp.id = v_profile_id;
    ELSE
      INSERT INTO ludy_kernel.tax_profile (org_id, fiscal_year_end_month, updated_by)
      VALUES (v_org, v_end_month, v_user);
    END IF;

    -- Realign any other unposted non-household international books rows in the org to the new FYE start month.
    UPDATE ludy_finance.legal_entity_books b
       SET effective_from = pg_catalog.make_date(1900, (v_end_month % 12) + 1, 1)
      FROM ludy_kernel.legal_entity le
     WHERE b.org_id = v_org
       AND b.legal_entity_id <> v_entity
       AND le.org_id = b.org_id
       AND le.id = b.legal_entity_id
       AND le.kind <> 'household'
       AND ludy_finance.is_international_regime(b.regime);
  END IF;

  v_effective_from := pg_catalog.make_date(1900, (v_end_month % 12) + 1, 1);

  INSERT INTO ludy_finance.legal_entity_books (
    org_id, legal_entity_id, regime, chart_version, effective_from, created_by
  )
  VALUES (v_org, v_entity, p_regime, '2026.1', v_effective_from, v_user);

  legal_entity_id := v_entity;
  regime := p_regime;
  chart_version := '2026.1';
  effective_from := v_effective_from;
  fiscal_year_end_month := v_end_month;
  RETURN NEXT;
END $$;

REVOKE ALL ON FUNCTION ludy_finance.configure_global_books(uuid, text, integer)
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
GRANT EXECUTE ON FUNCTION ludy_finance.configure_global_books(uuid, text, integer) TO ludy_tenant;

-- ---------------------------------------------------------------------------
-- 5. Regime-aware DB Check 1: ludy_finance.check_account_ref()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_account_ref() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_code text;
  v_active boolean;
  v_entity uuid;
  v_date date;
  v_regime text;
  v_version text;
BEGIN
  -- Separate statements: an expression naming a column the table does not have fails even in a branch not taken.
  IF TG_TABLE_NAME = 'journal_line' THEN
    v_code := NEW.account_code;
    SELECT e.legal_entity_id,
           e.entry_date + (CASE WHEN e.source_type = 'finance.opening_balance'
                                  OR EXISTS (SELECT 1 FROM ludy_finance.journal_entry o
                                             WHERE o.org_id = e.org_id AND o.id = e.reverses_entry_id AND o.source_type = 'finance.opening_balance' AND o.entry_date = e.entry_date)
                                THEN 1 ELSE 0 END)
      INTO v_entity, v_date
      FROM ludy_finance.journal_entry e
     WHERE e.org_id = NEW.org_id AND e.id = NEW.entry_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSIF TG_TABLE_NAME = 'purchase_line' THEN
    v_code := COALESCE(NEW.debit_account, NEW.credit_account);
    SELECT d.legal_entity_id, d.invoice_date INTO v_entity, v_date
      FROM ludy_finance.purchase_document d
     WHERE d.org_id = NEW.org_id AND d.id = NEW.document_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSIF TG_TABLE_NAME = 'bank_account_rule' THEN
    v_code := NEW.account_code;
    SELECT v.legal_entity_id, v.voucher_date INTO v_entity, v_date
      FROM ludy_finance.cash_voucher v
     WHERE v.org_id = NEW.org_id AND v.id = NEW.source_voucher_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
    IF v_regime IS NOT NULL AND (v_regime, v_version) <> ('tt133', '2026.1') THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
    -- Bank-line account rules always target standard chart accounts (custom sub-accounts are refused even on TT133).
    IF EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = v_code) THEN
      RETURN NULL;
    END IF;
    RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the chart of accounts of org %',
      TG_TABLE_NAME, v_code, NEW.org_id USING ERRCODE = '23503';
  ELSIF TG_TABLE_NAME = 'categorization_rule' THEN
    v_code := NEW.debit_account;
    v_entity := NEW.legal_entity_id;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, v_entity, NULL) eb;
    -- Apply chart_account check only for international regimes; Vietnam keeps TT133 + org_account sub-accounts
    -- so scheduling a future TT99 switch never breaks purchase approvals on custom sub-accounts.
    IF ludy_finance.is_international_regime(v_regime) THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of legal entity %',
        TG_TABLE_NAME, v_code, v_regime, v_version, v_entity USING ERRCODE = '23503';
    END IF;
  ELSE
    -- vendor_account_rule (org-scoped, no legal_entity_id column): resolve via default legal entity.
    -- Apply chart_account check only for international regimes; Vietnam keeps TT133 + org_account sub-accounts.
    v_code := NEW.debit_account;
    SELECT eb.regime, eb.chart_version INTO v_regime, v_version
      FROM ludy_finance.effective_books(NEW.org_id, NULL, NULL) eb;
    IF ludy_finance.is_international_regime(v_regime) THEN
      IF EXISTS (SELECT 1 FROM ludy_finance.chart_account a WHERE a.regime = v_regime AND a.version = v_version AND a.code = v_code) THEN
        RETURN NULL;
      END IF;
      RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the % % chart of accounts of org %',
        TG_TABLE_NAME, v_code, v_regime, v_version, NEW.org_id USING ERRCODE = '23503';
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = v_code) THEN
    RETURN NULL;
  END IF;
  IF TG_TABLE_NAME = 'vendor_account_rule' THEN
    SELECT o.active INTO v_active FROM ludy_finance.org_account o WHERE o.org_id = NEW.org_id AND o.code = v_code FOR SHARE;
  ELSE
    SELECT o.active INTO v_active FROM ludy_finance.org_account o WHERE o.org_id = NEW.org_id AND o.code = v_code;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'insert or update on table "%" violates foreign key check: account % is not in the chart of accounts of org %',
      TG_TABLE_NAME, v_code, NEW.org_id USING ERRCODE = '23503';
  END IF;
  IF TG_TABLE_NAME = 'vendor_account_rule' AND NOT v_active THEN
    RAISE EXCEPTION 'sub-account % is inactive and cannot be a vendor default', v_code USING ERRCODE = '23503';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_account_ref()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 6. Regime-aware DB Check 2: check_line_direction() + categorization_rule direction trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_line_direction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_direction text;
  v_entity uuid;
  v_date date;
  v_regime text;
  v_rev_pattern text;
BEGIN
  SELECT d.direction, d.legal_entity_id, d.invoice_date
    INTO v_direction, v_entity, v_date
    FROM ludy_finance.purchase_document d
   WHERE d.org_id = NEW.org_id AND d.id = NEW.document_id;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF (v_direction = 'purchase' AND NEW.debit_account IS NULL) OR (v_direction = 'sale' AND NEW.credit_account IS NULL) THEN
    RAISE EXCEPTION 'line % of document % must name the account of the document''s direction', NEW.line_no, NEW.document_id
      USING ERRCODE = '23514';
  END IF;

  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_date) eb;
  v_rev_pattern := CASE WHEN ludy_finance.is_international_regime(v_regime) THEN '^(4|7000|7050|2300)' ELSE '^(5|711|3387)' END;

  IF v_direction = 'sale' AND NEW.credit_account !~ v_rev_pattern THEN
    RAISE EXCEPTION 'line % of sale document % must be credited to a revenue account, not %', NEW.line_no, NEW.document_id, NEW.credit_account
      USING ERRCODE = '23514';
  END IF;
  IF v_direction = 'purchase' AND NEW.debit_account ~ v_rev_pattern THEN
    RAISE EXCEPTION 'line % of purchase document % must not be debited to the revenue account %', NEW.line_no, NEW.document_id, NEW.debit_account
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_line_direction()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

ALTER TABLE ludy_finance.categorization_rule
  DROP CONSTRAINT IF EXISTS categorization_rule_direction_account_check;

CREATE OR REPLACE FUNCTION ludy_finance.check_categorization_rule_direction() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_regime text;
  v_rev_pattern text;
BEGIN
  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, NULL) eb;
  v_rev_pattern := CASE WHEN ludy_finance.is_international_regime(v_regime) THEN '^(4|7000|7050|2300)' ELSE '^(5|711|3387)' END;

  IF (NEW.direction = 'purchase' AND NEW.debit_account ~ v_rev_pattern)
     OR (NEW.direction = 'sale' AND NEW.debit_account !~ v_rev_pattern) THEN
    RAISE EXCEPTION 'categorization_rule_direction_account_check'
      USING ERRCODE = '23514',
            CONSTRAINT = 'categorization_rule_direction_account_check',
            DETAIL = pg_catalog.format('direction %s does not match account %s for regime %s', NEW.direction, NEW.debit_account, v_regime);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_categorization_rule_direction()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_categorization_rule_direction ON ludy_finance.categorization_rule;
CREATE TRIGGER c_categorization_rule_direction
  BEFORE INSERT OR UPDATE OF direction, debit_account, legal_entity_id ON ludy_finance.categorization_rule
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_categorization_rule_direction();
ALTER TABLE ludy_finance.categorization_rule ENABLE ALWAYS TRIGGER c_categorization_rule_direction;

-- ---------------------------------------------------------------------------
-- 7. Regime-aware DB Check 3: cash_voucher account-matches-type trigger
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.cash_voucher
  DROP CONSTRAINT IF EXISTS cash_voucher_account_matches_type;

CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_account_type() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_regime text;
  v_ok boolean;
BEGIN
  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, NEW.voucher_date) eb;
  IF ludy_finance.is_international_regime(v_regime) THEN
    v_ok := (NEW.voucher_type IN ('cash_receipt', 'cash_payment') AND (NEW.cash_account = '1000' OR NEW.cash_account LIKE '1000.%'))
         OR (NEW.voucher_type IN ('bank_credit', 'bank_debit') AND (NEW.cash_account = '1010' OR NEW.cash_account LIKE '1010.%'));
  ELSE
    v_ok := (NEW.voucher_type IN ('cash_receipt', 'cash_payment') AND pg_catalog.left(NEW.cash_account, 3) = '111')
         OR (NEW.voucher_type IN ('bank_credit', 'bank_debit') AND pg_catalog.left(NEW.cash_account, 3) = '112');
  END IF;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'cash_voucher_account_matches_type'
      USING ERRCODE = '23514',
            CONSTRAINT = 'cash_voucher_account_matches_type',
            DETAIL = pg_catalog.format('cash_account %s does not match voucher_type %s for regime %s', NEW.cash_account, NEW.voucher_type, v_regime);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_cash_voucher_account_type()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_cash_voucher_account_matches_type ON ludy_finance.cash_voucher;
CREATE TRIGGER c_cash_voucher_account_matches_type
  BEFORE INSERT OR UPDATE OF voucher_type, cash_account, legal_entity_id, voucher_date ON ludy_finance.cash_voucher
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_cash_voucher_account_type();
ALTER TABLE ludy_finance.cash_voucher ENABLE ALWAYS TRIGGER c_cash_voucher_account_matches_type;

-- ---------------------------------------------------------------------------
-- 8. Regime-aware DB Check 4: ludy_finance.check_bank_account()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_bank_account() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_date date := NULL;
  v_regime text;
  v_version text;
BEGIN
  IF TG_TABLE_NAME = 'bank_line' THEN
    v_date := NEW.value_date;
  END IF;

  SELECT eb.regime, eb.chart_version INTO v_regime, v_version
    FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, v_date) eb;

  IF ludy_finance.is_international_regime(v_regime) THEN
    IF EXISTS (
      SELECT 1 FROM ludy_finance.chart_account a
       WHERE a.regime = v_regime AND a.version = v_version AND a.code = NEW.bank_account AND a.code = '1010'
    ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'account % is not a bank account (1010) of org %', NEW.bank_account, NEW.org_id USING ERRCODE = '23503';
  END IF;

  IF EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = NEW.bank_account AND pg_catalog.left(a.code, 3) = '112') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM ludy_finance.org_account o
     WHERE o.org_id = NEW.org_id AND o.code = NEW.bank_account AND pg_catalog.left(o.root_code, 3) = '112'
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'account % is not a bank account (112) of org %', NEW.bank_account, NEW.org_id USING ERRCODE = '23503';
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_bank_account()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 9. Regime-aware DB Check 5: fixed_asset accounts trigger
-- ---------------------------------------------------------------------------
ALTER TABLE ludy_finance.fixed_asset
  DROP CONSTRAINT IF EXISTS fixed_asset_accounts;

CREATE OR REPLACE FUNCTION ludy_finance.check_fixed_asset_accounts() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_eff_regime text;
  v_eff_version text;
  v_ok boolean;
BEGIN
  SELECT eb.regime, eb.chart_version
    INTO v_eff_regime, v_eff_version
    FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, NEW.start_month) eb;

  -- Never allow a row's regime column to claim an international standard on a non-international entity.
  IF ludy_finance.is_international_regime(NEW.regime) AND NOT ludy_finance.is_international_regime(v_eff_regime) THEN
    RAISE EXCEPTION 'fixed_asset_accounts'
      USING ERRCODE = '23514',
            CONSTRAINT = 'fixed_asset_accounts',
            DETAIL = pg_catalog.format('fixed_asset regime %s does not match effective books regime %s', NEW.regime, v_eff_regime);
  END IF;

  IF ludy_finance.is_international_regime(v_eff_regime) THEN
    IF NEW.regime IS DISTINCT FROM v_eff_regime OR NEW.chart_version IS DISTINCT FROM v_eff_version THEN
      RAISE EXCEPTION 'fixed_asset_accounts'
        USING ERRCODE = '23514',
              CONSTRAINT = 'fixed_asset_accounts',
              DETAIL = pg_catalog.format('fixed_asset regime/version (%s/%s) must match effective books (%s/%s)',
                NEW.regime, NEW.chart_version, v_eff_regime, v_eff_version);
    END IF;
    v_ok := coalesce(
      CASE NEW.kind
        WHEN 'fixed_asset' THEN
          (NEW.asset_account = '1500' AND NEW.accumulated_account = '1510')
          OR (NEW.asset_account = '1600' AND NEW.accumulated_account = '1610')
        ELSE
          NEW.asset_account = '1300' AND NEW.accumulated_account IS NULL
      END,
      false
    )
    AND NEW.expense_account <> '8900'
    AND (
      pg_catalog.left(NEW.expense_account, 1) IN ('5', '6', '8')
      OR pg_catalog.left(NEW.expense_account, 2) IN ('71', '79')
      OR NEW.expense_account = '1220'
    )
    AND EXISTS (
      SELECT 1 FROM ludy_finance.chart_account a
       WHERE a.regime = v_eff_regime AND a.version = v_eff_version AND a.code = NEW.expense_account
    );
  ELSE
    v_ok := coalesce(
      CASE NEW.kind
        WHEN 'fixed_asset' THEN
          pg_catalog.left(NEW.asset_account, 3) IN ('211', '213')
          AND pg_catalog.left(NEW.accumulated_account, 3) = '214'
        ELSE
          pg_catalog.left(NEW.asset_account, 3) = '242' AND NEW.accumulated_account IS NULL
      END,
      false
    )
    AND (
      pg_catalog.left(NEW.expense_account, 1) IN ('6', '8')
      OR pg_catalog.left(NEW.expense_account, 3) = '154'
    );
  END IF;

  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'fixed_asset_accounts'
      USING ERRCODE = '23514',
            CONSTRAINT = 'fixed_asset_accounts',
            DETAIL = pg_catalog.format('fixed_asset accounts (%s / %s / %s) invalid for kind %s and regime %s',
              NEW.asset_account, coalesce(NEW.accumulated_account, 'NULL'), NEW.expense_account, NEW.kind, v_eff_regime);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.check_fixed_asset_accounts()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

DROP TRIGGER IF EXISTS c_fixed_asset_accounts ON ludy_finance.fixed_asset;
CREATE TRIGGER c_fixed_asset_accounts
  BEFORE INSERT OR UPDATE OF kind, asset_account, accumulated_account, expense_account, regime, legal_entity_id, start_month ON ludy_finance.fixed_asset
  FOR EACH ROW EXECUTE FUNCTION ludy_finance.check_fixed_asset_accounts();
ALTER TABLE ludy_finance.fixed_asset ENABLE ALWAYS TRIGGER c_fixed_asset_accounts;

-- ---------------------------------------------------------------------------
-- 10. Regime-aware DB Check 6: stock_period_voucher_check() & stock_count_tied()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.stock_period_voucher_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_month_end date;
  v_regime text;
  v_is_intl boolean;
BEGIN
  IF NEW.voucher_id IS NULL THEN
    IF NEW.total_cost <> 0
       OR (SELECT coalesce(pg_catalog.sum(i.out_value), 0) FROM ludy_finance.stock_period_item i WHERE i.org_id = NEW.org_id AND i.period_id = NEW.id) <> 0 THEN
      RAISE EXCEPTION 'STOCK_PERIOD_VOUCHER' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;

  v_month_end := (NEW.period_month + interval '1 month')::date - 1;
  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, v_month_end) eb;
  v_is_intl := ludy_finance.is_international_regime(v_regime);

  IF NOT EXISTS (
       SELECT 1
       FROM ludy_finance.journal_voucher v
       JOIN ludy_finance.journal_entry e
         ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
        AND e.reverses_entry_id IS NULL AND e.entry_date = v.voucher_date
       WHERE v.org_id = NEW.org_id AND v.id = NEW.voucher_id AND v.legal_entity_id = NEW.legal_entity_id
         AND v.stock_closing_month = NEW.period_month
         AND v.voucher_date = v_month_end
         AND NOT EXISTS (
           SELECT 1 FROM ludy_finance.journal_line l
            WHERE l.org_id = e.org_id AND l.entry_id = e.id
              AND CASE WHEN v_is_intl
                THEN l.account_code NOT IN ('5000', '1200', '1210', '1220', '1230')
                ELSE l.account_code <> '632' AND l.account_code NOT LIKE '156%'
              END
         )
         AND (SELECT coalesce(pg_catalog.sum(l.debit), 0) FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.entry_id = e.id) = NEW.total_cost
     ) THEN
    RAISE EXCEPTION 'STOCK_PERIOD_VOUCHER' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_period_voucher_check()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

CREATE OR REPLACE FUNCTION ludy_finance.stock_count_tied(p_org uuid, p_count uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_count ludy_finance.stock_count%ROWTYPE;
  v_worth numeric;
  v_regime text;
  v_is_intl boolean;
BEGIN
  SELECT * INTO v_count FROM ludy_finance.stock_count c WHERE c.org_id = p_org AND c.id = p_count;
  IF NOT FOUND OR v_count.status <> 'confirmed' THEN
    RETURN false;
  END IF;
  SELECT coalesce(pg_catalog.sum(pg_catalog.abs(m.amount)), 0) INTO v_worth
  FROM ludy_finance.stock_move m
  JOIN ludy_finance.stock_count_line l ON l.org_id = m.org_id AND l.id = m.count_line_id
  WHERE l.org_id = p_org AND l.count_id = p_count;
  IF v_count.voucher_id IS NULL THEN
    RETURN v_worth = 0 AND ludy_finance.stock_count_matches_books(p_org, p_count);
  END IF;

  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(p_org, v_count.legal_entity_id, v_count.count_date) eb;
  v_is_intl := ludy_finance.is_international_regime(v_regime);

  RETURN v_worth > 0 AND EXISTS (
    SELECT 1
    FROM ludy_finance.journal_voucher v
    JOIN ludy_finance.journal_entry e
      ON e.org_id = v.org_id AND e.source_type = 'finance.journal_voucher' AND e.source_id = v.id
     AND e.reverses_entry_id IS NULL AND e.entry_date = v.voucher_date
    WHERE v.org_id = p_org AND v.id = v_count.voucher_id AND v.legal_entity_id = v_count.legal_entity_id
      AND v.stock_count_id = v_count.id AND v.voucher_date = v_count.count_date
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_line l
         WHERE l.org_id = e.org_id AND l.entry_id = e.id
           AND CASE WHEN v_is_intl
             THEN l.account_code NOT IN ('5000', '1120', '2390', '1200', '1210', '1220', '1230')
             ELSE l.account_code NOT IN ('632', '1381', '3381') AND l.account_code NOT LIKE '156%'
           END
      )
      AND (SELECT coalesce(pg_catalog.sum(l.debit), 0) FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.entry_id = e.id) = v_worth);
END $$;
REVOKE ALL ON FUNCTION ludy_finance.stock_count_tied(uuid, uuid) FROM PUBLIC, ludy_app, ludy_worker;
GRANT EXECUTE ON FUNCTION ludy_finance.stock_count_tied(uuid, uuid) TO ludy_tenant, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 11. Regime-aware DB Check 7: check_cash_voucher_fx_settlement() & check_cash_voucher_fx_settlement_entry()
--     (preserving 100% of #11185 v_base_currency and v_minor rounding)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.check_cash_voucher_fx_settlement() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_base_currency text;
  v_minor integer;
  v_regime text;
  v_is_intl boolean;
  v_gain_acc text;
  v_loss_acc text;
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

  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, NEW.legal_entity_id, NEW.voucher_date) eb;
  v_is_intl := ludy_finance.is_international_regime(v_regime);
  v_gain_acc := CASE WHEN v_is_intl THEN '7050' ELSE '515' END;
  v_loss_acc := CASE WHEN v_is_intl THEN '7150' ELSE '635' END;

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
    IF v_is_intl THEN
      IF v_is_inflow AND v_acc <> '1100' THEN
        RAISE EXCEPTION 'inflow FX settlement must post to 1100, got %', v_acc;
      END IF;
      IF NOT v_is_inflow AND v_acc <> '2000' THEN
        RAISE EXCEPTION 'outflow FX settlement must post to 2000, got %', v_acc;
      END IF;
    ELSE
      IF v_is_inflow AND pg_catalog.left(v_acc, 3) <> '131' THEN
        RAISE EXCEPTION 'inflow FX settlement must post to 131, got %', v_acc;
      END IF;
      IF NOT v_is_inflow AND pg_catalog.left(v_acc, 3) <> '331' THEN
        RAISE EXCEPTION 'outflow FX settlement must post to 331, got %', v_acc;
      END IF;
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
        WHEN v_is_inflow THEN CASE WHEN v_paid_vnd > v_book_vnd THEN v_gain_acc ELSE v_loss_acc END
        ELSE CASE WHEN v_paid_vnd > v_book_vnd THEN v_loss_acc ELSE v_gain_acc END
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
         OR (v_diff_acc IN ('515', '7050') AND (v_line.debit <> 0 OR v_line.credit <> v_diff_vnd))
         OR (v_diff_acc IN ('635', '7150') AND (v_line.credit <> 0 OR v_line.debit <> v_diff_vnd)) THEN
        RAISE EXCEPTION 'cash_voucher % FX diff line % does not match journal_line', NEW.id, v_diff_line_no;
      END IF;
    END IF;
  END LOOP;

  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION ludy_finance.check_cash_voucher_fx_settlement_entry()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 12. Regime-aware tax_profile_fiscal_year_guard()
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.tax_profile_fiscal_year_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_org uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.org_id ELSE NEW.org_id END;
  v_has_tt99 boolean;
  v_has_posted_intl boolean;
  v_before_month smallint;
  v_after_month smallint;
  v_mismatched boolean;
  v_new_aligned boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_catalog.current_setting('ludy.org_purge', true) = OLD.org_id::text
       OR NOT EXISTS (SELECT 1 FROM ludy_kernel.tenant t WHERE t.org_id = OLD.org_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.fiscal_year_end_month IS NOT DISTINCT FROM OLD.fiscal_year_end_month
     AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
     AND NEW.id IS NOT DISTINCT FROM OLD.id THEN
    RETURN NEW;
  END IF;
  -- Same key as kernel.tax_profile.save, set_books_regime(), and configure_global_books().
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('ludy_kernel.tax_profile:' || v_org::text));
  SELECT
    EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      WHERE b.org_id = v_org
        AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
        AND NOT ludy_finance.is_international_regime(b.regime)
    ),
    EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      WHERE b.org_id = v_org
        AND ludy_finance.is_international_regime(b.regime)
        AND EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry e
           WHERE e.org_id = b.org_id AND e.legal_entity_id = b.legal_entity_id
        )
    )
  INTO v_has_tt99, v_has_posted_intl;

  IF NOT v_has_tt99 AND NOT v_has_posted_intl THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;

  SELECT t.fiscal_year_end_month INTO v_before_month
  FROM ludy_kernel.tax_profile t
  WHERE t.org_id = v_org
  ORDER BY t.created_at, t.id
  LIMIT 1;
  v_before_month := coalesce(v_before_month, 12);

  IF TG_OP = 'DELETE' THEN
    SELECT t.fiscal_year_end_month INTO v_after_month
    FROM ludy_kernel.tax_profile t
    WHERE t.org_id = OLD.org_id AND t.id <> OLD.id
    ORDER BY t.created_at, t.id
    LIMIT 1;
    v_after_month := coalesce(v_after_month, 12);
    IF v_after_month IS DISTINCT FROM v_before_month
       OR EXISTS (
         SELECT 1 FROM ludy_finance.legal_entity_books b
         JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
         WHERE b.org_id = OLD.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
           AND le.kind <> 'household'
           AND pg_catalog.date_part('month', b.effective_from) <> (v_after_month % 12) + 1
       ) THEN
      RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
        DETAIL = pg_catalog.format('the org keeps locked books: the month its fiscal year ends stays %s', v_before_month::text);
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.fiscal_year_end_month = v_before_month THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('the org keeps locked books: the month its fiscal year ends stays %s', v_before_month::text);
  END IF;

  SELECT row_after.fiscal_year_end_month INTO v_after_month
  FROM (
    SELECT t.fiscal_year_end_month, t.created_at, t.id
    FROM ludy_kernel.tax_profile t
    WHERE t.org_id = NEW.org_id AND t.id <> OLD.id
    UNION ALL
    SELECT NEW.fiscal_year_end_month, NEW.created_at, NEW.id
  ) row_after
  ORDER BY row_after.created_at, row_after.id
  LIMIT 1;
  v_after_month := coalesce(v_after_month, 12);
  IF v_after_month IS NOT DISTINCT FROM v_before_month THEN
    RETURN NEW;
  END IF;

  -- Never allow the repair branch to unlock FYE once an international entity has posted entries.
  IF v_has_posted_intl THEN
    RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
      DETAIL = pg_catalog.format('the org keeps locked international books: the month its fiscal year ends stays %s', v_before_month::text);
  END IF;

  SELECT
    EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
      WHERE b.org_id = NEW.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
        AND le.kind <> 'household'
        AND pg_catalog.date_part('month', b.effective_from) <> (v_before_month % 12) + 1
    ),
    NOT EXISTS (
      SELECT 1 FROM ludy_finance.legal_entity_books b
      JOIN ludy_kernel.legal_entity le ON le.org_id = b.org_id AND le.id = b.legal_entity_id
      WHERE b.org_id = NEW.org_id AND (b.regime, b.chart_version) <> ('tt133', '2026.1')
        AND le.kind <> 'household'
        AND pg_catalog.date_part('month', b.effective_from) <> (v_after_month % 12) + 1
    )
  INTO v_mismatched, v_new_aligned;
  IF v_mismatched AND v_new_aligned THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'FISCAL_YEAR_END_LOCKED' USING ERRCODE = 'P0001',
    DETAIL = pg_catalog.format('the org keeps Circular 99 books: the month its fiscal year ends stays %s', v_before_month::text);
END $$;
REVOKE ALL ON FUNCTION ludy_finance.tax_profile_fiscal_year_guard()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;

-- ---------------------------------------------------------------------------
-- 13. Regime-aware opening_invoice_check() (1100/2000 for international, 131%/331% for Vietnam)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ludy_finance.opening_invoice_check() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_source text;
  v_opening date;
  v_entity uuid;
  v_regime text;
  v_account text;
  v_debit numeric;
  v_credit numeric;
  v_party uuid;
  v_cap numeric;
  v_others numeric;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('finance.opening_invoice:' || NEW.org_id::text || ':' || NEW.entry_id::text || ':' || NEW.line_no::text, 0));
  SELECT e.source_type, e.entry_date, e.legal_entity_id INTO v_source, v_opening, v_entity
  FROM ludy_finance.journal_entry e WHERE e.org_id = NEW.org_id AND e.id = NEW.entry_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE: new row violates row-level security policy for table "opening_invoice" (no visible opening entry)' USING ERRCODE = '42501';
  END IF;
  IF v_source <> 'finance.opening_balance' THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = NEW.org_id AND r.reverses_entry_id = NEW.entry_id) THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ENTRY_REVERSED' USING ERRCODE = '23514';
  END IF;
  SELECT l.account_code, l.debit, l.credit, l.party_id INTO v_account, v_debit, v_credit, v_party
  FROM ludy_finance.journal_line l WHERE l.org_id = NEW.org_id AND l.entry_id = NEW.entry_id AND l.line_no = NEW.line_no;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_OPENING_LINE: new row violates row-level security policy for table "opening_invoice" (no visible opening line)' USING ERRCODE = '42501';
  END IF;
  IF v_party IS NULL THEN
    RAISE EXCEPTION 'OPENING_INVOICE_NO_PARTY' USING ERRCODE = '23514';
  END IF;
  SELECT eb.regime INTO v_regime FROM ludy_finance.effective_books(NEW.org_id, v_entity, v_opening + 1) eb;
  IF ludy_finance.is_international_regime(v_regime) THEN
    IF v_account = '1100' AND v_debit > 0 THEN
      v_cap := v_debit;
    ELSIF v_account = '2000' AND v_credit > 0 THEN
      v_cap := v_credit;
    ELSE
      RAISE EXCEPTION 'OPENING_INVOICE_WRONG_SIDE' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('accountCode', v_account)::text;
    END IF;
  ELSE
    IF v_account LIKE '131%' AND v_debit > 0 THEN
      v_cap := v_debit;
    ELSIF v_account LIKE '331%' AND v_credit > 0 THEN
      v_cap := v_credit;
    ELSE
      RAISE EXCEPTION 'OPENING_INVOICE_WRONG_SIDE' USING ERRCODE = '23514',
        DETAIL = pg_catalog.json_build_object('accountCode', v_account)::text;
    END IF;
  END IF;
  IF NEW.issue_date > v_opening THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ISSUE_AFTER_OPENING' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('issueDate', NEW.issue_date, 'openingDate', v_opening)::text;
  END IF;
  IF NEW.legal_entity_id IS NULL THEN
    NEW.legal_entity_id := v_entity;
  ELSIF NEW.legal_entity_id <> v_entity THEN
    RAISE EXCEPTION 'OPENING_INVOICE_ENTITY' USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(pg_catalog.sum(o.amount), 0) INTO v_others
  FROM ludy_finance.opening_invoice o
  WHERE o.org_id = NEW.org_id AND o.entry_id = NEW.entry_id AND o.line_no = NEW.line_no AND o.id <> NEW.id;
  IF v_others + NEW.amount > v_cap THEN
    RAISE EXCEPTION 'OPENING_INVOICE_EXCEEDS_LINE' USING ERRCODE = '23514',
      DETAIL = pg_catalog.json_build_object('lineAmount', v_cap, 'others', v_others, 'amount', NEW.amount)::text;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION ludy_finance.opening_invoice_check()
  FROM PUBLIC, ludy_tenant, ludy_app, ludy_worker, ludy_definer_tenant;
