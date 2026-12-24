// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Expense Budgets and Monthly Expense Variance Global pack and currency-aware threshold parity (#12384).
// Verifies US GAAP, UK GAAP, and IFRS for SMEs operating spend (6100/6200/6300/1220), 4-digit expense variance rollups,
// currency-scaled SME variance thresholds (USD/EUR/GBP/SGD/JPY/KWD), and 100% Vietnam TT133/TT99 + VND zero-regression.
import { describe, expect, it } from 'vitest';
import {
  CURRENCY_MINOR_UNITS,
  EXPENSE_BUDGET_REGIMES,
  EXPENSE_VARIANCE_MIN_AMOUNT,
  EXPENSE_VARIANCE_REGIMES,
  expenseVarianceMinAmount,
  zExpenseBudgetRegime,
  zExpenseVarianceRegime,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildExpenseBudgets,
  categoryAccountPrefixes,
  classifyExpenseAccount,
  isOperatingExpenseAccount,
  operatingExpensePrefixes,
  usableDefaultMonths,
} from '../src/domain/expense-budgets.ts';
import {
  THRESHOLD_AMOUNT,
  accountingBooksOnDate,
  booksOnDate,
  buildExpenseVariance,
  compareTo,
  expenseAccountPrefixes,
  expenseVarianceClosingAccount,
  expenseVarianceThresholdAmount,
  isExpenseAccount,
  varianceLineCode,
  type BooksRow,
  type MonthAmounts,
} from '../src/domain/expense-variance.ts';

const D = (v: string) => new Decimal(v);
const month = (m: string, rows: Array<[string, string]>): MonthAmounts => ({
  month: m,
  rows: rows.map(([accountCode, net]) => ({ accountCode, net })),
});

const US_GAAP_BOOKS: readonly BooksRow[] = [{ regime: 'us_gaap', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
const UK_GAAP_BOOKS: readonly BooksRow[] = [{ regime: 'uk_gaap', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];
const IFRS_SME_BOOKS: readonly BooksRow[] = [{ regime: 'ifrs_sme', chartVersion: '2026.1', effectiveFrom: '2025-01-01' }];

describe('contract regime schemas and currency-aware minimum variance threshold (#12384)', () => {
  it('accepts all 5 AccountingRegime values on both budget and variance schemas', () => {
    expect(EXPENSE_BUDGET_REGIMES).toEqual(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']);
    expect(EXPENSE_VARIANCE_REGIMES).toEqual(['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme']);
    for (const regime of ['tt133', 'tt99', 'us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(zExpenseBudgetRegime.safeParse(regime).success, regime).toBe(true);
      expect(zExpenseVarianceRegime.safeParse(regime).success, regime).toBe(true);
    }
    expect(zExpenseBudgetRegime.safeParse('unknown').success).toBe(false);
    expect(zExpenseVarianceRegime.safeParse('unknown').success).toBe(false);
  });

  it('keeps 5,000,000 for VND and scales thresholds sensibly across supported currencies', () => {
    expect(EXPENSE_VARIANCE_MIN_AMOUNT).toBe('5000000');
    expect(expenseVarianceMinAmount()).toBe('5000000');
    expect(expenseVarianceMinAmount('VND')).toBe('5000000');
    expect(expenseVarianceMinAmount(' vnd ')).toBe('5000000');
    expect(expenseVarianceMinAmount('USD')).toBe('200');
    expect(expenseVarianceMinAmount('EUR')).toBe('200');
    expect(expenseVarianceMinAmount('GBP')).toBe('150');
    expect(expenseVarianceMinAmount('SGD')).toBe('250');
    expect(expenseVarianceMinAmount('JPY')).toBe('30000');
    expect(expenseVarianceMinAmount('KWD')).toBe('60');
    expect(expenseVarianceMinAmount('ZZZ')).toBe('200');

    // Every ISO currency in CURRENCY_MINOR_UNITS resolves to a positive canonical decimal string.
    for (const code of Object.keys(CURRENCY_MINOR_UNITS)) {
      const amt = expenseVarianceThresholdAmount(code);
      expect(amt.isPositive(), code).toBe(true);
      expect(amt.decimalPlaces(), code).toBeLessThanOrEqual(CURRENCY_MINOR_UNITS[code] ?? 0);
    }
    expect(THRESHOLD_AMOUNT.toFixed()).toBe('5000000');
  });
});

describe('booksOnDate backwards compatibility and accountingBooksOnDate (#12384)', () => {
  it('keeps booksOnDate coercing non-TT99 regimes to TT133 while accountingBooksOnDate preserves Global regimes', () => {
    expect(booksOnDate(US_GAAP_BOOKS, '2026-06-30')).toEqual({ regime: 'tt133', version: '2026.1' });
    expect(booksOnDate(UK_GAAP_BOOKS, '2026-06-30')).toEqual({ regime: 'tt133', version: '2026.1' });
    expect(booksOnDate(IFRS_SME_BOOKS, '2026-06-30')).toEqual({ regime: 'tt133', version: '2026.1' });

    expect(accountingBooksOnDate(US_GAAP_BOOKS, '2026-06-30')).toEqual({ regime: 'us_gaap', version: '2026.1' });
    expect(accountingBooksOnDate(UK_GAAP_BOOKS, '2026-06-30')).toEqual({ regime: 'uk_gaap', version: '2026.1' });
    expect(accountingBooksOnDate(IFRS_SME_BOOKS, '2026-06-30')).toEqual({ regime: 'ifrs_sme', version: '2026.1' });
    expect(accountingBooksOnDate([], '2026-06-30')).toEqual({ regime: 'tt133', version: '2026.1' });
    expect(accountingBooksOnDate([{ regime: 'tt99', chartVersion: '2026.1', effectiveFrom: '2026-01-01' }], '2026-06-30')).toEqual({
      regime: 'tt99',
      version: '2026.1',
    });
  });
});

describe('Expense Budgets Global COA parity (#12384)', () => {
  it('resolves Global operating expense prefixes (6100/6200/6300/1220) and excludes COGS/non-operating accounts', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(operatingExpensePrefixes(regime)).toEqual(['6100', '6200', '6300', '1220']);
      expect(isOperatingExpenseAccount('6100', regime)).toBe(true);
      expect(isOperatingExpenseAccount('6100.1', regime)).toBe(true);
      expect(isOperatingExpenseAccount('6200', regime)).toBe(true);
      expect(isOperatingExpenseAccount('6300', regime)).toBe(true);
      expect(isOperatingExpenseAccount('1220', regime)).toBe(true);
      expect(isOperatingExpenseAccount('5000', regime)).toBe(false);
      expect(isOperatingExpenseAccount('4000', regime)).toBe(false);
      expect(isOperatingExpenseAccount('7100', regime)).toBe(false);
      expect(isOperatingExpenseAccount('7900', regime)).toBe(false);
      expect(isOperatingExpenseAccount('8000', regime)).toBe(false);
      expect(isOperatingExpenseAccount('8900', regime)).toBe(false);
      expect(isOperatingExpenseAccount('641', regime)).toBe(false);
      expect(classifyExpenseAccount('6100', regime)).toBe('ads');
      expect(classifyExpenseAccount('6200', regime)).toBe('office_other');
      expect(classifyExpenseAccount('6300', regime)).toBe('office_other');
      expect(classifyExpenseAccount('1220', regime)).toBe('office_other');
      expect(categoryAccountPrefixes('ads', regime)).toEqual(['6100']);
      expect(categoryAccountPrefixes('rent', regime)).toEqual(['6200']);
      expect(categoryAccountPrefixes('office_other', regime)).toEqual(['6200', '6300', '1220']);
    }

    // Vietnam TT133/TT99 zero-regression
    expect(operatingExpensePrefixes('tt133')).toEqual(['641', '642', '154']);
    expect(operatingExpensePrefixes('tt99')).toEqual(['641', '642', '154']);
    expect(isOperatingExpenseAccount('6421')).toBe(true);
    expect(isOperatingExpenseAccount('6100')).toBe(false);
  });

  it('aggregates actual operating spend and 3-month USD defaults for US GAAP instead of zeroing them out', () => {
    const monthlyAmounts: MonthAmounts[] = [
      month('2026-02', [['6100', '1000.00'], ['6200', '2000.00'], ['6300', '300.00'], ['5000', '9000.00']]),
      month('2026-03', [['6100', '1200.00'], ['6200', '2100.00'], ['6300', '300.00']]),
      month('2026-04', [['6100', '1400.00'], ['6200', '1900.00'], ['6300', '300.00']]),
      month('2026-05', [['6100', '1500.50'], ['6200', '2200.25'], ['6300', '299.75'], ['5000', '12000.00']]),
    ];

    const out = buildExpenseBudgets({
      month: '2026-05',
      today: '2026-05-20',
      books: US_GAAP_BOOKS,
      booksStart: '2026-02-01',
      monthlyAmounts,
      manualBudgets: new Map(),
      bookCurrency: 'USD',
    });

    expect(out.regime).toBe('us_gaap');
    expect(out.defaultMonthsUsed).toEqual(['2026-02', '2026-03', '2026-04']);

    const ads = out.categories.find((c) => c.category === 'ads');
    expect(ads).toMatchObject({
      budget: '1200',
      actual: '1500.5',
      remaining: '-300.5',
      percentUsed: '125.0',
      status: 'over',
      source: 'default_3m_avg',
      accountPrefixes: ['6100'],
    });

    const office = out.categories.find((c) => c.category === 'office_other');
    expect(office).toMatchObject({
      budget: '2300',
      actual: '2500',
      remaining: '-200',
      percentUsed: '108.7',
      status: 'over',
      source: 'default_3m_avg',
    });

    // COGS (5000) is excluded from operating expense budget totals.
    expect(out.kpis.totalBudget).toBe('3500');
    expect(out.kpis.totalActual).toBe('4000.5');
    expect(out.kpis.totalRemaining).toBe('-500.5');
    expect(out.kpis.overCount).toBe(2);
  });

  it('prevents cross-regime default mixing when an entity switches into an international chart', () => {
    const books: BooksRow[] = [
      { regime: 'tt133', chartVersion: '2026.1', effectiveFrom: '2025-01-01' },
      { regime: 'ifrs_sme', chartVersion: '2026.1', effectiveFrom: '2026-04-01' },
    ];
    const defaults = usableDefaultMonths('2026-05', '2026-05-15', books, '2025-06-01');
    expect(defaults.regime).toBe('ifrs_sme');
    expect(defaults.months).toEqual(['2026-04']);
  });
});

describe('Monthly Expense Variance Global COA and currency threshold parity (#12384)', () => {
  it('resolves Global expense prefixes, 8900 closing account, and 4-digit parent rollups', () => {
    for (const regime of ['us_gaap', 'uk_gaap', 'ifrs_sme'] as const) {
      expect(expenseAccountPrefixes(regime)).toEqual(['5', '6', '7100', '7150', '7900', '8000']);
      expect(expenseVarianceClosingAccount(regime)).toBe('8900');

      for (const code of ['5000', '50001', '6100', '6100.1', '6200', '6300', '7100', '7150', '7900', '8000']) {
        expect(isExpenseAccount(code, regime), `${regime}:${code}`).toBe(true);
      }
      for (const code of ['4000', '4100', '4900', '7000', '7050', '8900', '1000', '1100', '2000', '3000']) {
        expect(isExpenseAccount(code, regime), `${regime}:${code}`).toBe(false);
      }

      expect(varianceLineCode('5000', regime)).toBe('5000');
      expect(varianceLineCode('6100', regime)).toBe('6100');
      expect(varianceLineCode('6100.1', regime)).toBe('6100');
      expect(varianceLineCode('62001', regime)).toBe('6200');
      expect(varianceLineCode('7100', regime)).toBe('7100');
      expect(varianceLineCode('7150', regime)).toBe('7150');
      expect(varianceLineCode('7900', regime)).toBe('7900');
      expect(varianceLineCode('8000', regime)).toBe('8000');
    }

    // Vietnam TT133/TT99 zero-regression
    expect(expenseAccountPrefixes('tt133')).toEqual(['6', '811', '821']);
    expect(expenseVarianceClosingAccount('tt133')).toBe('911');
    expect(expenseVarianceClosingAccount('tt99')).toBe('911');
    expect(varianceLineCode('64211', 'tt133')).toBe('6421');
    expect(varianceLineCode('64211', 'tt99')).toBe('642');
    expect(varianceLineCode('6321', 'tt133')).toBe('632');
  });

  it('flags USD and EUR SME spikes using currency-scaled thresholds instead of 5,000,000 VND', () => {
    // Under USD (min amount $200, min percent 30%):
    // - 6100 moves from $500 to $750 (+$250, +50%) -> FLAGGED with 4-digit code '6100'
    // - 6200 moves from $100 to $250 (+$150, +150%) -> NOT flagged (below $200 threshold)
    // - 7100 and 7150 stay distinct 4-digit lines (not mangled to 3 digits)
    // - 7000 (finance income) and 8900 (P&L summary) are ignored
    const rows: MonthAmounts[] = [
      month('2026-08', [['6100', '500'], ['6200', '100'], ['7100', '400'], ['7150', '400']]),
      month('2026-09', [['6100', '500'], ['6200', '100'], ['7100', '400'], ['7150', '400']]),
      month('2026-10', [['6100', '500'], ['6200', '100'], ['7100', '400'], ['7150', '400'], ['7000', '5000']]),
      month('2026-11', [['6100', '600'], ['6100.1', '150'], ['6200', '250'], ['7100', '400'], ['7150', '700'], ['7000', '90000'], ['8900', '90000']]),
    ];

    const usd = buildExpenseVariance('2026-11', rows, US_GAAP_BOOKS, '2026-01-01', 'USD');
    expect(usd.regime).toBe('us_gaap');
    expect(usd.lines.map((l) => l.code)).toEqual(['7150', '6100']);
    expect(usd.lines[0]).toMatchObject({ code: '7150', amount: '700', direction: 'up' });
    expect(usd.lines[0]?.previous).toEqual({ basis: '400', change: '300', percent: '75.0', flagged: true });
    expect(usd.lines[1]).toMatchObject({ code: '6100', amount: '750', direction: 'up' });
    expect(usd.lines[1]?.previous).toEqual({ basis: '500', change: '250', percent: '50.0', flagged: true });

    // Exact decimal threshold edge for EUR ($200 -> 199.99 not flagged, 200.00 flagged)
    const eurMin = expenseVarianceThresholdAmount('EUR');
    expect(compareTo(D('199.99'), D('0'), eurMin).flagged).toBe(false);
    expect(compareTo(D('200.00'), D('0'), eurMin).flagged).toBe(true);

    // GBP threshold is 150
    const gbp = buildExpenseVariance(
      '2026-11',
      [
        month('2026-08', [['6300', '300']]),
        month('2026-09', [['6300', '300']]),
        month('2026-10', [['6300', '300']]),
        month('2026-11', [['6300', '460']]),
      ],
      UK_GAAP_BOOKS,
      '2026-01-01',
      'GBP',
    );
    expect(gbp.regime).toBe('uk_gaap');
    expect(gbp.lines.map((l) => l.code)).toEqual(['6300']);
    expect(gbp.lines[0]?.previous).toEqual({ basis: '300', change: '160', percent: '53.3', flagged: true });
  });

  it('preserves 100% Vietnam TT133/TT99 + VND 5,000,000 threshold zero-regression', () => {
    const underVnd = buildExpenseVariance(
      '2026-11',
      [
        month('2026-08', [['6421', '10000000']]),
        month('2026-09', [['6421', '10000000']]),
        month('2026-10', [['6421', '10000000']]),
        month('2026-11', [['6421', '14999999']]),
      ],
      [],
      '2026-01-01',
      'VND',
    );
    expect(underVnd.regime).toBe('tt133');
    expect(underVnd.lines).toEqual([]);

    const atVnd = buildExpenseVariance(
      '2026-11',
      [
        month('2026-08', [['6421', '10000000']]),
        month('2026-09', [['6421', '10000000']]),
        month('2026-10', [['6421', '10000000']]),
        month('2026-11', [['6421', '15000000']]),
      ],
      [],
      '2026-01-01',
      'VND',
    );
    expect(atVnd.lines.map((l) => l.code)).toEqual(['6421']);
    expect(atVnd.lines[0]?.previous.change).toBe('5000000');
  });
});
