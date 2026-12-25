// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for International Financial Statements currency-aware variance engine
// and comparative top-mover rankings (Wave 18-1, issue #12568):
// - Currency-aware SME materiality floors covering every code in CURRENCY_MINOR_UNITS
// - Exact decimal.js arithmetic with zero JS float math
// - International semantic line key categorization & subtotal deduplication (us_gaap, uk_gaap, ifrs_sme)
// - Excel workbook export passing bookCurrency into computeLineVariance
// - 100% Vietnam TT133/TT99 + VND (1,000,000 VND floor) zero-regression
import ExcelJS from 'exceljs';
import { describe, expect, it } from 'vitest';
import {
  CURRENCY_MINOR_UNITS,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY,
  STATEMENT_VARIANCE_MIN_AMOUNT_DEFAULT_GLOBAL,
  STATEMENT_VARIANCE_MIN_AMOUNT_VND,
  buildStatementsVariance,
  computeLineVariance,
  computeStatementVarianceMap,
  rankTopMovers,
  statementMoverCategory,
  statementVarianceMinAmount,
  statementVarianceMinAmountDecimal,
} from '../src/domain/statement-variance.ts';
import { buildInternationalStatementsWorkbook } from '../src/intl-statements-export.ts';
import type { FinancialStatements } from '../src/statements.ts';

describe('currency-aware financial statement variance materiality floors (#12568)', () => {
  it('preserves 1,000,000 VND for Vietnam and covers every ISO code in CURRENCY_MINOR_UNITS', () => {
    expect(STATEMENT_VARIANCE_MIN_AMOUNT_VND).toBe('1000000');
    expect(STATEMENT_VARIANCE_MIN_AMOUNT_DEFAULT_GLOBAL).toBe('50');
    expect(statementVarianceMinAmount()).toBe('1000000');
    expect(statementVarianceMinAmount('')).toBe('1000000');
    expect(statementVarianceMinAmount('VND')).toBe('1000000');
    expect(statementVarianceMinAmount(' vnd ')).toBe('1000000');
    expect(statementVarianceMinAmount('USD')).toBe('50');
    expect(statementVarianceMinAmount('EUR')).toBe('50');
    expect(statementVarianceMinAmount('GBP')).toBe('40');
    expect(statementVarianceMinAmount('SGD')).toBe('60');
    expect(statementVarianceMinAmount('JPY')).toBe('6000');
    expect(statementVarianceMinAmount('KWD')).toBe('15');
    // Unknown currency falls back safely without prototype-pollution lookups.
    expect(statementVarianceMinAmount('ZZZ')).toBe('50');
    expect(statementVarianceMinAmount('constructor')).toBe('50');
    expect(statementVarianceMinAmount('toString')).toBe('50');

    for (const code of Object.keys(CURRENCY_MINOR_UNITS)) {
      expect(Object.hasOwn(STATEMENT_VARIANCE_MIN_AMOUNT_BY_CURRENCY, code), code).toBe(true);
      const dec = statementVarianceMinAmountDecimal(code);
      expect(dec.isPositive(), code).toBe(true);
      expect(dec.decimalPlaces(), code).toBeLessThanOrEqual(CURRENCY_MINOR_UNITS[code] ?? 0);
    }
  });

  it('evaluates materiality with bookCurrency floors (e.g. $75 USD is material while $25 USD is not)', () => {
    // Under old hardcoded 1,000,000 floor, a $5,000 USD move would have been marked non-material!
    const usdMaterial = computeLineVariance('275.00', '200.00', { bookCurrency: 'USD' });
    expect(usdMaterial).toEqual({
      prior: '200',
      deltaVnd: '75',
      deltaPct: '37.50',
      direction: 'up',
      material: true,
    });

    // Below $50 USD floor (+$25 on $100 = +25% but < $50) -> not material
    const usdBelowFloor = computeLineVariance('125.00', '100.00', { bookCurrency: 'USD' });
    expect(usdBelowFloor.deltaVnd).toBe('25');
    expect(usdBelowFloor.deltaPct).toBe('25.00');
    expect(usdBelowFloor.material).toBe(false);

    // KWD 3-decimal precision: +20.125 KWD on 100.000 KWD (>= 15 KWD and >= 10%) -> material
    const kwdMaterial = computeLineVariance('120.125', '100.000', { bookCurrency: 'KWD' });
    expect(kwdMaterial).toEqual({
      prior: '100',
      deltaVnd: '20.125',
      deltaPct: '20.13',
      direction: 'up',
      material: true,
    });

    // JPY 0-decimal: +8,000 JPY on 50,000 JPY (>= 6,000 JPY and +16%) -> material
    const jpyMaterial = computeLineVariance('58000', '50000', { bookCurrency: 'JPY' });
    expect(jpyMaterial.material).toBe(true);

    // Explicit minAmountVnd overrides currency floor when supplied
    const overridden = computeLineVariance('275', '200', { bookCurrency: 'USD', minAmountVnd: '100' });
    expect(overridden.material).toBe(false);

    // VN zero-regression: default / VND still uses exact 1,000,000 VND floor
    expect(computeLineVariance('1500000', '1000000').material).toBe(false);
    expect(computeLineVariance('11000000', '10000000', { bookCurrency: 'VND' }).material).toBe(true);
    expect(new Decimal(computeLineVariance('11000000', '10000000').deltaVnd).toFixed()).toBe('1000000');
  });
});

describe('international semantic line key mover categories and top-mover rankings (#12568)', () => {
  it('categorizes international Balance Sheet, Income Statement, and Cash Flow semantic keys accurately', () => {
    const regimes: readonly InternationalAccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];
    for (const regime of regimes) {
      expect(statementMoverCategory('b01', 'cash_and_equivalents', regime)).toBe('cash');
      expect(statementMoverCategory('b01', 'accounts_receivable', regime)).toBe('receivables');
      expect(statementMoverCategory('b01', 'inventory', regime)).toBe('inventory');
      expect(statementMoverCategory('b01', 'fixed_assets', regime)).toBe('fixed_assets');
      expect(statementMoverCategory('b01', 'accumulated_depreciation', regime)).toBe('fixed_assets');
      expect(statementMoverCategory('b01', 'accounts_payable', regime)).toBe('payables');
      expect(statementMoverCategory('b01', 'short_term_loans', regime)).toBe('loans');
      expect(statementMoverCategory('b01', 'long_term_loans', regime)).toBe('loans');
      expect(statementMoverCategory('b01', 'retained_earnings', regime)).toBe('equity');
      expect(statementMoverCategory('b01', 'prepaid_and_deposits', regime)).toBe('other');

      expect(statementMoverCategory('b02', 'revenue', regime)).toBe('revenue');
      expect(statementMoverCategory('b02', 'net_revenue', regime)).toBe('revenue');
      expect(statementMoverCategory('b02', 'cost_of_goods_sold', regime)).toBe('cogs');
      expect(statementMoverCategory('b02', 'gross_profit', regime)).toBe('margin');
      expect(statementMoverCategory('b02', 'selling_expense', regime)).toBe('operating_expense');
      expect(statementMoverCategory('b02', 'admin_expense', regime)).toBe('operating_expense');
      expect(statementMoverCategory('b02', 'finance_expense', regime)).toBe('financial');
      expect(statementMoverCategory('b02', 'fx_loss', regime)).toBe('financial');
      expect(statementMoverCategory('b02', 'net_income', regime)).toBe('profit');
      expect(statementMoverCategory('b02', 'income_tax_expense', regime)).toBe('other');

      expect(statementMoverCategory('b03', 'op_receipts_customers', regime)).toBe('cash_flow');
      expect(statementMoverCategory('b03', 'net_change_in_cash', regime)).toBe('cash_flow');
    }

    // VN TT133 / TT99 categorization remains 100% unchanged
    expect(statementMoverCategory('b01', '110', 'tt133')).toBe('cash');
    expect(statementMoverCategory('b01', '316', 'tt133')).toBe('loans');
    expect(statementMoverCategory('b02', '25', 'tt99')).toBe('operating_expense');
  });

  it('builds complete comparative variance & skips structural subtotals for US GAAP / UK GAAP / IFRS for SMEs in USD/GBP', () => {
    const b01Lines = [
      { code: 'cash_and_equivalents', label: 'Cash and Cash Equivalents', amount: '12500.50', total: false },
      { code: 'accounts_receivable', label: 'Accounts Receivable', amount: '4200.00', total: false },
      { code: 'current_assets_total', label: 'Current Assets', amount: '16700.50', total: true },
      { code: 'total_assets', label: 'Total Assets', amount: '16700.50', total: true },
      { code: 'accounts_payable', label: 'Accounts Payable', amount: '3100.00', total: false },
      { code: 'current_liabilities_total', label: 'Current Liabilities', amount: '3100.00', total: true },
      { code: 'total_liabilities', label: 'Total Liabilities', amount: '3100.00', total: true },
      { code: 'retained_earnings', label: 'Retained Earnings', amount: '13600.50', total: false },
      { code: 'total_equity', label: "Total Stockholders' Equity", amount: '13600.50', total: true },
      { code: 'total_liabilities_and_equity', label: "Total Liabilities and Stockholders' Equity", amount: '16700.50', total: true },
    ];
    const b01Start = {
      cash_and_equivalents: '8000.50', // +4,500 (+56.25%)
      accounts_receivable: '5000.00', // -800 (-16.00%)
      current_assets_total: '13000.50',
      total_assets: '13000.50',
      accounts_payable: '3080.00', // +20 (< $50 USD floor -> not material)
      current_liabilities_total: '3080.00',
      total_liabilities: '3080.00',
      retained_earnings: '9920.50', // +3,680 (+37.09%)
      total_equity: '9920.50',
      total_liabilities_and_equity: '13000.50',
    };

    const b02Lines = [
      { code: 'revenue', label: 'Operating Revenue', amount: '18000.00', total: false },
      { code: 'sales_deductions', label: 'Sales Returns and Allowances', amount: '0', total: false },
      { code: 'net_revenue', label: 'Net Revenue', amount: '18000.00', total: true },
      { code: 'cost_of_goods_sold', label: 'Cost of Goods Sold', amount: '7000.00', total: false },
      { code: 'gross_profit', label: 'Gross Profit', amount: '11000.00', total: true },
      { code: 'admin_expense', label: 'General and Administrative Expenses', amount: '3500.00', total: false },
      { code: 'total_operating_expenses', label: 'Total Operating Expenses', amount: '3500.00', total: true },
      { code: 'operating_income', label: 'Operating Income', amount: '7500.00', total: true },
      { code: 'profit_before_tax', label: 'Income Before Income Taxes', amount: '7500.00', total: true },
      { code: 'income_tax_expense', label: 'Income Tax Expense', amount: '0', total: false },
      { code: 'net_income', label: 'Net Income', amount: '7500.00', total: true },
    ];
    const b02Prev = {
      revenue: '12000.00',
      sales_deductions: '0',
      net_revenue: '12000.00', // +6,000 (+50%)
      cost_of_goods_sold: '5000.00', // +2,000 (+40%)
      gross_profit: '7000.00', // +4,000 (+57.14%)
      admin_expense: '3000.00', // +500 (+16.67%)
      total_operating_expenses: '3000.00',
      operating_income: '4000.00',
      profit_before_tax: '4000.00',
      income_tax_expense: '0',
      net_income: '4000.00', // +3,500 (+87.50%)
    };
    const b02LastYear = {
      ...b02Prev,
      revenue: '10000.00',
      net_revenue: '10000.00',
    };

    const b03Lines = [
      { code: 'op_receipts_customers', label: 'Cash Received from Customers', amount: '16500.00', total: false },
      { code: 'operating_total', label: 'Cash Flows from Operating Activities', amount: '16500.00', total: true },
      { code: 'net_change_in_cash', label: 'Net Change in Cash', amount: '4500.00', total: true },
      { code: 'closing_cash', label: 'Ending Cash', amount: '12500.50', total: true },
    ];
    const b03LastYear = {
      op_receipts_customers: '11500.00', // +5,000 (+43.48%)
      operating_total: '11500.00',
      net_change_in_cash: '2500.00', // +2,000 (+80.00%)
      closing_cash: '8000.50',
    };

    const variance = buildStatementsVariance({
      regime: 'us_gaap',
      bookCurrency: 'USD',
      b01Lines,
      b01StartOfYearAmounts: b01Start,
      b02Lines,
      b02LastYearAmounts: b02LastYear,
      b02PreviousAmounts: b02Prev,
      b03Lines,
      b03LastYearAmounts: b03LastYear,
    });

    expect(variance.topMovers.b02Basis).toBe('previous');
    // Structural BS totals are skipped, and +$20 accounts_payable is below the $50 USD floor.
    expect(variance.topMovers.b01.map((m) => m.code)).toEqual([
      'cash_and_equivalents',
      'retained_earnings',
      'accounts_receivable',
    ]);
    // Duplicate 'revenue' (sales_deductions === 0), 'total_operating_expenses', 'operating_income', and 'profit_before_tax' (tax === 0) are skipped.
    expect(variance.topMovers.b02.map((m) => m.code)).toEqual([
      'net_revenue',
      'gross_profit',
      'net_income',
      'cost_of_goods_sold',
      'admin_expense',
    ]);
    // Cash flow skips 'operating_total' and 'closing_cash', keeping 'op_receipts_customers' and 'net_change_in_cash'.
    expect(variance.topMovers.b03.map((m) => m.code)).toEqual(['op_receipts_customers', 'net_change_in_cash']);

    // Combined top 5 across IS, BS, CF sorted by |delta| DESC:
    // net_revenue (+6000), op_receipts_customers (+5000), cash_and_equivalents (+4500), gross_profit (+4000), retained_earnings (+3680)
    expect(variance.topMovers.combined.map((m) => `${m.statement}:${m.code}`)).toEqual([
      'b02:net_revenue',
      'b03:op_receipts_customers',
      'b01:cash_and_equivalents',
      'b02:gross_profit',
      'b01:retained_earnings',
    ]);

    // When sales_deductions or income_tax_expense is active, gross revenue and profit_before_tax are retained.
    const activeMap = computeStatementVarianceMap(
      [
        { code: 'revenue', amount: '20000' },
        { code: 'sales_deductions', amount: '-500' },
        { code: 'net_revenue', amount: '19500' },
        { code: 'profit_before_tax', amount: '8000' },
        { code: 'income_tax_expense', amount: '1600' },
        { code: 'net_income', amount: '6400' },
      ],
      {
        revenue: '10000',
        sales_deductions: '0',
        net_revenue: '10000',
        profit_before_tax: '4000',
        income_tax_expense: '800',
        net_income: '3200',
      },
      { bookCurrency: 'GBP' },
    );
    const ukMovers = rankTopMovers(
      'b02',
      [
        { code: 'revenue', label: 'Turnover', amount: '20000', total: false },
        { code: 'sales_deductions', label: 'Discounts', amount: '-500', total: false },
        { code: 'net_revenue', label: 'Net Turnover', amount: '19500', total: true },
        { code: 'profit_before_tax', label: 'Profit Before Taxation', amount: '8000', total: true },
        { code: 'income_tax_expense', label: 'Tax on Profit', amount: '1600', total: false },
        { code: 'net_income', label: 'Profit for the Financial Year', amount: '6400', total: true },
      ],
      activeMap,
      'uk_gaap',
      10,
    );
    expect(ukMovers.map((m) => m.code)).toContain('revenue');
    expect(ukMovers.map((m) => m.code)).toContain('profit_before_tax');
  });

  it('exports international Excel workbook with currency-aware comparative variance columns', async () => {
    const statements: FinancialStatements = {
      period: { kind: 'quarter', period: '2026-Q2', from: '2026-04-01', to: '2026-06-30' },
      regime: 'ifrs_sme',
      currency: 'USD',
      b01: {
        asOf: '2026-06-30',
        lines: [{ code: 'cash_and_equivalents', label: 'Cash and Cash Equivalents', amount: '1250.50', total: false }],
        unmapped: [],
        balanced: true,
      },
      b02: {
        from: '2026-04-01',
        to: '2026-06-30',
        lines: [{ code: 'revenue', label: 'Revenue', amount: '500.00', total: false }],
        unmapped: [],
      },
      comparison: {
        startOfYear: { asOf: '2025-12-31', amounts: { cash_and_equivalents: '1000.50', total_assets: '1000.50' }, balanced: true, unmapped: 0 },
        lastYear: { period: '2025-Q2', from: '2025-04-01', to: '2025-06-30', amounts: { revenue: '400.00' }, unmapped: 0 },
        previous: { period: '2026-Q1', from: '2026-01-01', to: '2026-03-31', amounts: { revenue: '450.00' }, unmapped: 0 },
      },
    };
    const bytes = await buildInternationalStatementsWorkbook(statements, 'Global SME Ltd');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    const bs = wb.getWorksheet('Statement of Financial Position');
    expect(bs).toBeDefined();
    const isSheet = wb.getWorksheet('Comprehensive Income');
    expect(isSheet).toBeDefined();
    const isValues = isSheet!.getSheetValues().flat().map(String).join(' ');
    expect(isValues).toContain('Prior Year Period (2025-Q2)');
    expect(isValues).toContain('Prior Period (2026-Q1)');
    expect(isValues).toContain('Change YoY (USD)');
    expect(isValues).toContain('Change PoP (USD)');
  });
});
