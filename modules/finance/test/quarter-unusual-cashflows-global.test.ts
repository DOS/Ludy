// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for Wave 15-5 (#12385): Quarter Summary, Unusual Entries Audit, and Home/Overview Cash Flows
// Global pack parity (US GAAP, UK GAAP, IFRS for SMEs) and 100% Vietnam TT133/TT99 zero-regression.
import { describe, expect, it } from 'vitest';
import {
  ACCOUNTING_REGIMES,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  UNUSUAL_AMOUNT_MIN_DIFF,
  UNUSUAL_OFF_DAY_MIN_AMOUNT,
  zFinanceQuarterSummary,
  zFinanceUnusualEntries,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { cashAccountPrefixFor } from '../src/cash-balance.ts';
import { cashFlowPrefixesFor } from '../src/cash-flows.ts';
import { bankAccountPrefixFor, buildIntlHomeMoney, homeMoneyPrefixesFor } from '../src/home-money.ts';
import { buildHomeMoney } from '../src/domain/home-money.ts';
import {
  buildInternationalBalanceSheet,
  buildInternationalIncomeStatement,
  trialBalanceFromEntries,
} from '../src/domain/intl-reports.ts';
import {
  balanceColumn,
  buildFigures,
  intlBalanceColumn,
  intlResultColumn,
  quarterSummaryBalancePrefixesFor,
  quarterSummaryResultsPatternFor,
  resultColumn,
  splitIntlUnmapped,
} from '../src/domain/quarter-summary.ts';
import { buildB01, buildB02, type ReportEntry } from '../src/domain/tt133-reports.ts';
import { b01For } from '../src/domain/tt99-reports.ts';
import {
  CONTROL_ACCOUNT_PATTERN,
  NOT_GROUPED_PATTERN,
  closingAccountFor,
  controlAccountPatternFor,
  controlGroupOf,
  holidaysIn,
  notGroupedPatternFor,
  unusualAmountMinDiffForCurrency,
  unusualOffDayMinAmountForCurrency,
} from '../src/domain/unusual-entries.ts';

const ENTITY = '00000000-0000-4000-8000-000000000001';
const OTHER_ENTITY = '00000000-0000-4000-8000-000000000002';

function makeEntry(
  entryDate: string,
  lines: Array<[string, string, string] | [string, string, string, string]>,
  opts: { currency?: string; legalEntityId?: string; reversal?: boolean } = {},
): ReportEntry {
  return {
    legalEntityId: opts.legalEntityId ?? ENTITY,
    entryDate,
    currency: opts.currency ?? 'USD',
    reversal: opts.reversal ?? false,
    lines: lines.map(([accountCode, debit, credit, partyId]) => ({
      accountCode,
      partyId: (partyId as string | undefined) ?? null,
      debit,
      credit,
    })),
  };
}

describe('Quarter Summary Global pack parity (#12385)', () => {
  it('resolves balance prefixes and class 4..8 results pattern for Global regimes while preserving VN TT133/TT99', () => {
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(quarterSummaryBalancePrefixesFor(regime)).toEqual(['1000', '1010', '1020', '1100', '2000']);
      expect(quarterSummaryResultsPatternFor(regime)).toBe('^[4-8]');
      expect(new RegExp(quarterSummaryResultsPatternFor(regime)).test('4000')).toBe(true);
      expect(new RegExp(quarterSummaryResultsPatternFor(regime)).test('4100')).toBe(true);
    }
    for (const regime of ['tt133', 'tt99'] as const) {
      expect(quarterSummaryBalancePrefixesFor(regime)).toEqual(['111', '112', '113', '131', '331']);
      expect(quarterSummaryResultsPatternFor(regime)).toBe('^[5-8]');
      expect(new RegExp(quarterSummaryResultsPatternFor(regime)).test('4000')).toBe(false);
      expect(new RegExp(quarterSummaryResultsPatternFor(regime)).test('511')).toBe(true);
    }
  });

  it('computes Global quarterly P&L (including class-4 revenue and contra-revenue 4100) and Balance Sheet totals via decimal.js', () => {
    const entries: ReportEntry[] = [
      // Operating revenue (4000) and sales returns/discounts (4100)
      makeEntry('2026-07-10', [
        ['1100', '12500.50', '0', 'cust-1'],
        ['4000', '0', '12500.50'],
      ]),
      makeEntry('2026-07-15', [
        ['4100', '500.25', '0'],
        ['1100', '0', '500.25', 'cust-1'],
      ]),
      // Customer payment into Bank (1010) and customer advance (credit balance on 1100)
      makeEntry('2026-07-20', [
        ['1010', '7000.25', '0'],
        ['1100', '0', '7000.25', 'cust-1'],
      ]),
      makeEntry('2026-07-22', [
        ['1000', '350.00', '0'],
        ['1100', '0', '350.00', 'cust-2'],
      ]),
      // COGS (5000), Selling (6100), Admin (6200)
      makeEntry('2026-08-05', [
        ['5000', '4200.00', '0'],
        ['2000', '0', '4200.00', 'vend-1'],
      ]),
      makeEntry('2026-08-10', [
        ['6100', '850.50', '0'],
        ['6200', '1149.50', '0'],
        ['1010', '0', '2000.00'],
      ]),
      // Vendor prepayment (debit balance on 2000 must not reduce AP)
      makeEntry('2026-08-15', [
        ['2000', '400.00', '0', 'vend-2'],
        ['1010', '0', '400.00'],
      ]),
      // Finance income (7000), FX gain (7050), Finance expense (7100), Other income (4900), Other expense (7900)
      makeEntry('2026-09-01', [
        ['1010', '175.00', '0'],
        ['7000', '0', '100.00'],
        ['7050', '0', '25.00'],
        ['4900', '0', '50.00'],
      ]),
      makeEntry('2026-09-12', [
        ['7100', '60.25', '0'],
        ['7900', '15.00', '0'],
        ['1010', '0', '75.25'],
      ]),
      // Closing entry touching 8900 must be excluded from P&L
      makeEntry('2026-09-30', [
        ['4000', '12000.25', '0'],
        ['8900', '0', '12000.25'],
      ]),
    ];

    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      const resTb = trialBalanceFromEntries(entries, {
        legalEntityId: ENTITY,
        from: '2026-07-01',
        to: '2026-09-30',
        bookCurrency: 'USD',
        excludeAccountPrefixes: ['8900'],
      });
      const incomeReport = buildInternationalIncomeStatement(regime, resTb, { currency: 'USD' });
      const res = intlResultColumn(incomeReport);
      // Net revenue = 12500.50 - 500.25 = 12000.25
      expect(res.revenue).toBe('12000.25');
      // Other income = 100 + 25 + 50 = 175
      expect(res.otherIncome).toBe('175');
      // Costs = 4200 + 850.50 + 1149.50 + 60.25 + 15 = 6275.25
      expect(res.costs).toBe('6275.25');
      // Profit before tax = 12000.25 + 175 - 6275.25 = 5900
      expect(res.profit).toBe('5900');
      expect(res.includesUnmapped).toBe(false);
      expect(money(res.revenue).plus(res.otherIncome).minus(res.costs).toFixed()).toBe(res.profit);

      const balTb = trialBalanceFromEntries(entries, {
        legalEntityId: ENTITY,
        asOf: '2026-09-30',
        bookCurrency: 'USD',
      });
      const bsReport = buildInternationalBalanceSheet(regime, balTb, { currency: 'USD' });
      const bal = intlBalanceColumn(bsReport);
      // Cash = 1000 (350) + 1010 (7000.25 - 2000 - 400 + 175 - 75.25 = 4700) = 5050
      expect(bal.cash).toBe('5050');
      // AR = cust-1 debit balance only (12500.50 - 500.25 - 7000.25 = 5000); cust-2 advance excluded
      expect(bal.receivables).toBe('5000');
      // AP = vend-1 credit balance only (4200); vend-2 prepayment excluded
      expect(bal.payables).toBe('4200');
    }
  });

  it('splits unmapped international class 4..8 balances cleanly while preserving revenue + otherIncome - costs = profit', () => {
    const split = splitIntlUnmapped([
      { accountCode: '4190', amount: '120.5' },
      { accountCode: '4850', amount: '-300' },
      { accountCode: '7090', amount: '-50.25' },
      { accountCode: '6950', amount: '210.75' },
      { accountCode: '6999', amount: '0' },
    ]);
    expect(split.any).toBe(true);
    expect(split.deductions.toFixed()).toBe('120.5');
    expect(split.income.toFixed()).toBe('350.25');
    expect(split.costs.toFixed()).toBe('210.75');

    const entries = [
      makeEntry('2026-07-05', [
        ['1010', '1000', '0'],
        ['4000', '0', '1000'],
      ]),
      makeEntry('2026-07-06', [
        ['6950', '150', '0'],
        ['1010', '0', '150'],
      ]),
    ];
    const tb = trialBalanceFromEntries(entries, {
      legalEntityId: ENTITY,
      from: '2026-07-01',
      to: '2026-09-30',
      bookCurrency: 'USD',
      excludeAccountPrefixes: ['8900'],
    });
    const col = intlResultColumn(buildInternationalIncomeStatement('us_gaap', tb, { currency: 'USD' }));
    expect(col).toEqual({
      revenue: '1000',
      otherIncome: '0',
      costs: '150',
      profit: '850',
      includesUnmapped: true,
    });
    expect(money(col.revenue).plus(col.otherIncome).minus(col.costs).toFixed()).toBe(col.profit);
  });

  it('validates zFinanceQuarterSummary contract for all 5 regimes and null VAT on Global orgs', () => {
    const figures = buildFigures({
      household: false,
      results: {
        now: { revenue: '12000.25', otherIncome: '175', costs: '6275.25', profit: '5900', includesUnmapped: false },
        previous: null,
        lastYear: null,
      },
      balances: {
        now: { cash: '5050', receivables: '5000', payables: '4200' },
        previous: null,
        lastYear: null,
      },
      stock: null,
    });
    for (const regime of ACCOUNTING_REGIMES) {
      const parsed = zFinanceQuarterSummary.parse({
        quarter: '2026-Q3',
        from: '2026-07-01',
        to: '2026-09-30',
        legalEntityId: ENTITY,
        kind: 'company',
        regime,
        booksStart: '2026-07-01',
        partialBasis: false,
        previousQuarter: '2026-Q2',
        lastYearQuarter: '2025-Q3',
        steadyPercent: '5',
        empty: false,
        includesUnmapped: false,
        figures,
        overdue: { oldestDueOn: null, amount: '0', count: 0, truncated: false },
        vat: null,
        householdTax: null,
        stockProvisional: null,
        lock: { state: 'open', lockedThrough: null },
      });
      expect(parsed.regime).toBe(regime);
      expect(parsed.vat).toBeNull();
    }
  });

  it('keeps 100% VN TT133 and TT99 Quarter Summary zero-regression', () => {
    const vnEntries = [
      makeEntry('2026-07-10', [['131', '50000000', '0', 'c1'], ['511', '0', '50000000']], { currency: 'VND' }),
      makeEntry('2026-07-12', [['113', '10000000', '0'], ['131', '0', '10000000', 'c1']], { currency: 'VND' }),
      makeEntry('2026-07-15', [['642', '12000000', '0'], ['331', '0', '12000000', 'v1']], { currency: 'VND' }),
    ];
    const b02 = buildB02(vnEntries, ENTITY, '2026-07-01', '2026-09-30', 'VND');
    expect(resultColumn(b02.lines, b02.unmapped)).toEqual({
      revenue: '50000000',
      otherIncome: '0',
      costs: '12000000',
      profit: '38000000',
      includesUnmapped: false,
    });
    // TT99 counts 113 in cash (B01 line 110); TT133 keeps 111/112 only
    const tt99Bal = balanceColumn(buildB01(vnEntries, ENTITY, '2026-09-30', 'VND', b01For('tt99')).lines);
    expect(tt99Bal).toEqual({ cash: '10000000', receivables: '40000000', payables: '12000000' });
  });
});

describe('Unusual Entries Audit Global pack parity (#12385)', () => {
  it('resolves Global control accounts, non-grouped accounts, and closing account (8900) while preserving VN patterns', () => {
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(closingAccountFor(regime)).toBe('8900');

      const controlRe = new RegExp(controlAccountPatternFor(regime));
      for (const code of ['1100', '1100.US', '2000', '1150', '2200', '2210', '2220', '2110']) {
        expect(controlRe.test(code), `${regime} control ${code}`).toBe(true);
      }
      for (const code of ['1000', '1010', '1020', '2100', '4000', '5000', '6100', '6200', '8900', '131', '331']) {
        expect(controlRe.test(code), `${regime} non-control ${code}`).toBe(false);
      }

      const notGroupedRe = new RegExp(notGroupedPatternFor(regime));
      for (const code of ['1100', '2000', '1150', '2200', '2210', '2220', '2110', '1000', '1010', '1020', '8900']) {
        expect(notGroupedRe.test(code), `${regime} excluded ${code}`).toBe(true);
      }
      for (const code of ['4000', '4100', '5000', '6100', '6200', '6300', '2100', '1200']) {
        expect(notGroupedRe.test(code), `${regime} grouped ${code}`).toBe(false);
      }

      expect(controlGroupOf('1100', regime)).toBe('receivable');
      expect(controlGroupOf('2000', regime)).toBe('payable');
      expect(controlGroupOf('1150', regime)).toBe('input_vat');
      expect(controlGroupOf('2200', regime)).toBe('tax');
      expect(controlGroupOf('2210', regime)).toBe('tax');
      expect(controlGroupOf('2220', regime)).toBe('tax');
      expect(controlGroupOf('2110', regime)).toBe('employee');
      expect(controlGroupOf('2100', regime)).toBeNull();
      expect(controlGroupOf('6100', regime)).toBeNull();
    }

    for (const regime of ['tt133', 'tt99'] as const) {
      expect(closingAccountFor(regime)).toBe('911');
      expect(controlAccountPatternFor(regime)).toBe(CONTROL_ACCOUNT_PATTERN);
      expect(notGroupedPatternFor(regime)).toBe(NOT_GROUPED_PATTERN);
      expect(controlGroupOf('131', regime)).toBe('receivable');
      expect(controlGroupOf('331', regime)).toBe('payable');
      expect(controlGroupOf('1331', regime)).toBe('input_vat');
      expect(controlGroupOf('33311', regime)).toBe('tax');
      expect(controlGroupOf('334', regime)).toBe('employee');
      expect(controlGroupOf('1100', regime)).toBeNull();
    }
  });

  it('scales amount_outlier and off_day minimum thresholds deterministically per currency via decimal.js while keeping 5000000 for VND', () => {
    expect(unusualAmountMinDiffForCurrency('VND')).toBe(UNUSUAL_AMOUNT_MIN_DIFF);
    expect(unusualAmountMinDiffForCurrency('vnd')).toBe('5000000');
    expect(unusualOffDayMinAmountForCurrency('VND')).toBe(UNUSUAL_OFF_DAY_MIN_AMOUNT);

    expect(unusualAmountMinDiffForCurrency('USD')).toBe('200');
    expect(unusualAmountMinDiffForCurrency('EUR')).toBe('200');
    expect(unusualAmountMinDiffForCurrency('GBP')).toBe('160');
    expect(unusualAmountMinDiffForCurrency('SGD')).toBe('250');
    expect(unusualAmountMinDiffForCurrency('CAD')).toBe('250');
    expect(unusualAmountMinDiffForCurrency('AUD')).toBe('320');
    expect(unusualAmountMinDiffForCurrency('JPY')).toBe('25000');
    expect(unusualAmountMinDiffForCurrency('KRW')).toBe('250000');
    expect(unusualAmountMinDiffForCurrency('KWD')).toBe('50');
    expect(unusualAmountMinDiffForCurrency('CLF')).toBe('5');
    expect(unusualAmountMinDiffForCurrency('CHF')).toBe('200');

    expect(unusualOffDayMinAmountForCurrency('USD')).toBe('200');
    expect(unusualOffDayMinAmountForCurrency('GBP')).toBe('160');
    expect(unusualOffDayMinAmountForCurrency('SGD')).toBe('250');
  });

  it('skips Vietnam public holidays (Tet, Hung Kings, National Day) on Global orgs while preserving VN holiday checks', () => {
    // Tet 2027, Hung Kings 2026, National Day 2026
    for (const month of ['2027-02', '2026-04', '2026-09', '2027-01']) {
      expect(holidaysIn(month, 'global')).toEqual([]);
      expect(holidaysIn(month, 'vn').length).toBeGreaterThan(0);
      expect(holidaysIn(month)).toEqual(holidaysIn(month, 'vn'));
    }
  });

  it('validates zFinanceUnusualEntries contract for all 5 regimes', () => {
    for (const regime of ACCOUNTING_REGIMES) {
      const parsed = zFinanceUnusualEntries.parse({
        month: '2026-09',
        legalEntityId: ENTITY,
        regime,
        chartVersion: '2026.1',
        thresholds: {
          amountFactor: 3,
          amountMinDiff: regime === 'tt133' || regime === 'tt99' ? '5000000' : '200',
          madFactor: 5,
          historyMonths: 6,
          minHistory: 6,
          offDayMinAmount: regime === 'tt133' || regime === 'tt99' ? '5000000' : '200',
        },
        historyFrom: '2026-03-01',
        empty: false,
        hits: [],
        moreHits: 0,
        reviewed: 0,
        reviewedHits: [],
      });
      expect(parsed.regime).toBe(regime);
    }
  });
});

describe('Home & Overview Cash Flows Global COA parity (#12385)', () => {
  it('resolves cash/bank/AR/AP prefixes for Global (1000/1010/1100/2000) vs VN (111/112/131/331)', () => {
    for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
      expect(cashFlowPrefixesFor(regime)).toEqual(['1000', '1010', '1020']);
      expect(homeMoneyPrefixesFor(regime)).toEqual(['1010', '1100', '2000']);
      expect(bankAccountPrefixFor(regime)).toBe('1010');
      expect(cashAccountPrefixFor(regime)).toBe('1000');
    }
    for (const regime of ['tt133', 'tt99'] as const) {
      expect(cashFlowPrefixesFor(regime)).toEqual(['111', '112']);
      expect(homeMoneyPrefixesFor(regime)).toEqual(['112', '131', '331']);
      expect(bankAccountPrefixFor(regime)).toBe('112');
      expect(cashAccountPrefixFor(regime)).toBe('111');
    }
  });

  it('builds Global Home money tiles accurately from 1010/1100/2000 accounts with decimal currency precision', () => {
    const names = new Map([
      ['1010.CHASE', 'Chase Operating'],
      ['1010.SVB', 'Mercury Reserve'],
    ]);
    const entries = [
      // AR debit for cust-1 (800.50 - 300.25 = 500.25) and customer advance credit for cust-2 (ignored in receivables)
      makeEntry('2026-10-01', [['1100', '800.50', '0', 'c1'], ['4000', '0', '800.50']]),
      makeEntry('2026-10-02', [['1010.CHASE', '300.25', '0'], ['1100', '0', '300.25', 'c1']]),
      makeEntry('2026-10-03', [['1010.SVB', '950.00', '0'], ['1100', '0', '950.00', 'c2']]),
      // Overdraft on CHASE (-400.00 -> net -99.75)
      makeEntry('2026-10-04', [['6200', '400.00', '0'], ['1010.CHASE', '0', '400.00']]),
      // AP credit for vend-1 (245.75) and prepayment debit for vend-2 (ignored in payables)
      makeEntry('2026-10-05', [['5000', '245.75', '0'], ['2000', '0', '245.75', 'v1']]),
      makeEntry('2026-10-06', [['2000', '100.00', '0', 'v2'], ['1010.SVB', '0', '100.00']]),
      // Future entry and another legal entity must be ignored
      makeEntry('2026-11-10', [['1010.SVB', '9999.00', '0'], ['3000', '0', '9999.00']]),
      makeEntry('2026-10-01', [['1010.SVB', '8888.00', '0'], ['3000', '0', '8888.00']], { legalEntityId: OTHER_ENTITY }),
    ];

    const tiles = buildIntlHomeMoney('us_gaap', entries, ENTITY, '2026-11-04', names, 'USD');
    expect(tiles.receivables).toBe('500.25');
    expect(tiles.payables).toBe('245.75');
    // SVB = 950 - 100 = 850, CHASE = 300.25 - 400 = -99.75 -> total = 750.25
    expect(tiles.bank).toBe('750.25');
    expect(tiles.bankAccountCount).toBe(2);
    expect(tiles.bankAccounts).toEqual([
      { code: '1010.SVB', name: 'Mercury Reserve', balance: '850' },
      { code: '1010.CHASE', name: 'Chase Operating', balance: '-99.75' },
    ]);
  });

  it('keeps 100% VN Home money tiles zero-regression on 112/131/331', () => {
    const names = new Map([['1121', 'Vietcombank']]);
    const entries = [
      makeEntry('2026-10-01', [['131', '5000000', '0', 'c1'], ['511', '0', '5000000']], { currency: 'VND' }),
      makeEntry('2026-10-02', [['1121', '3000000', '0'], ['131', '0', '3000000', 'c1']], { currency: 'VND' }),
      makeEntry('2026-10-03', [['642', '1200000', '0'], ['331', '0', '1200000', 'v1']], { currency: 'VND' }),
    ];
    const tiles = buildHomeMoney(entries, ENTITY, '2026-11-04', names);
    expect(tiles).toEqual({
      receivables: '2000000',
      payables: '1200000',
      bank: '3000000',
      bankAccounts: [{ code: '1121', name: 'Vietcombank', balance: '3000000' }],
      bankAccountCount: 1,
    });
  });
});
