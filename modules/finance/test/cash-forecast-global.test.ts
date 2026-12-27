// SPDX-License-Identifier: AGPL-3.0-only
// Global pack (US GAAP, UK GAAP, IFRS for SMEs) parity regression tests for Cash Forecast and Cash Count (#12342).
// Verifies regime-aware COA prefix resolution (1000/1010/1100/2000/2110/2120 vs VN 111/112/131/331/334/338x),
// international payroll ledger row mapping, Cash Count account/suspense resolution, and VN zero-regression.
import { describe, expect, it } from 'vitest';
import type { AccountingRegime } from '@ludy/kernel-contract';
import {
  activeRegimesInWindow,
  cashForecastPrefixesForRegime,
  computeOpeningCash,
  mapPayrollLedgerRow,
  payrollPrefixesForRegimes,
  type RawPayrollLedgerRow,
} from '../src/cash-forecast.ts';
import {
  VN_CASH_SHORTAGE_ACCOUNT,
  VN_CASH_SURPLUS_ACCOUNT,
  cashCountAccountPrefix,
  cashCountSuspenseAccounts,
  defaultCashCountAccount,
  isDongCashAccount,
  isInternationalCashAccount,
  isSupportedCashCountAccount,
} from '../src/domain/cash-count.ts';
import { buildCashForecast } from '../src/domain/cash-forecast.ts';

const ENTITY = '0192f0aa-1111-7222-8333-944445555777';
const INTERNATIONAL_REGIMES: readonly AccountingRegime[] = ['us_gaap', 'uk_gaap', 'ifrs_sme'];

function rawPayrollRow(overrides: Partial<RawPayrollLedgerRow> = {}): RawPayrollLedgerRow {
  return {
    entry_date: '2026-10-31',
    vn_is_cash_settlement: false,
    intl_is_cash_settlement: false,
    vn_wages_debit: '0',
    vn_wages_net_credit: '0',
    base_ins_debit: '0',
    base_ins_net_credit: '0',
    ins_3385_debit: '0',
    ins_3385_net_credit: '0',
    ins_3386_debit: '0',
    ins_3386_net_credit: '0',
    intl_wages_debit: '0',
    intl_wages_net_credit: '0',
    intl_ins_debit: '0',
    intl_ins_net_credit: '0',
    ...overrides,
  };
}

describe('Cash Forecast Global COA prefix resolution (#12342)', () => {
  it('resolves international regimes (US GAAP, UK GAAP, IFRS for SMEs) to 1000/1010/1020/1100/2000/2110/2120', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(cashForecastPrefixesForRegime(regime)).toEqual({
        cash: ['1000', '1010', '1020'],
        receivable: '1100',
        payable: '2000',
        payrollWages: '2110',
        payrollInsurance: ['2120'],
      });
    }
  });

  it('matches finance.overview opening cash rules: nets bank overdrafts on international regimes while preserving VN B01 line 110', () => {
    const intlRows = [
      { account_code: '1000', debit: '1000.50', credit: '0' },
      { account_code: '1010', debit: '200.00', credit: '500.25' },
      { account_code: '1020', debit: '100.00', credit: '0' },
    ];
    expect(computeOpeningCash(intlRows, 'us_gaap')).toBe('800.25');
    expect(computeOpeningCash(intlRows, 'uk_gaap')).toBe('800.25');
    expect(computeOpeningCash(intlRows, 'ifrs_sme')).toBe('800.25');

    const vnRows = [
      { account_code: '1111', debit: '1000000', credit: '0' },
      { account_code: '1121', debit: '200000', credit: '500000' },
    ];
    expect(computeOpeningCash(vnRows, 'tt133')).toBe('1000000');
    expect(computeOpeningCash(vnRows, 'tt99')).toBe('1000000');
  });

  it('preserves exact Vietnam TT133 and TT99 COA prefixes without regression', () => {
    expect(cashForecastPrefixesForRegime('tt133')).toEqual({
      cash: ['111', '112'],
      receivable: '131',
      payable: '331',
      payrollWages: '334',
      payrollInsurance: ['3382', '3383', '3384', '3385'],
    });
    expect(cashForecastPrefixesForRegime('tt99')).toEqual({
      cash: ['111', '112'],
      receivable: '131',
      payable: '331',
      payrollWages: '334',
      payrollInsurance: ['3382', '3383', '3384', '3386'],
    });
  });

  it('selects only international payroll prefixes for pure Global books windows and unions on regime switches', () => {
    const usBooks = [{ regime: 'us_gaap', version: '2026.1', effectiveFrom: '2026-01-01' }];
    const usRegimes = activeRegimesInWindow(usBooks, '2026-05-01', '2026-11-01');
    expect([...usRegimes]).toEqual(['us_gaap']);
    expect(payrollPrefixesForRegimes(usRegimes)).toEqual(['2110', '2120']);

    const tt133Regimes = activeRegimesInWindow([], '2026-05-01', '2026-11-01');
    expect([...tt133Regimes]).toEqual(['tt133']);
    expect(payrollPrefixesForRegimes(tt133Regimes)).toEqual(['334', '3382', '3383', '3384', '3385']);

    const tt99Books = [{ regime: 'tt99', version: '2026.1', effectiveFrom: '2026-01-01' }];
    const tt99Regimes = activeRegimesInWindow(tt99Books, '2026-05-01', '2026-11-01');
    expect([...tt99Regimes]).toEqual(['tt99']);
    expect(payrollPrefixesForRegimes(tt99Regimes)).toEqual(['334', '3382', '3383', '3384', '3386']);

    const switchBooks = [{ regime: 'ifrs_sme', version: '2026.1', effectiveFrom: '2026-07-01' }];
    const mixedRegimes = activeRegimesInWindow(switchBooks, '2026-05-01', '2026-11-01');
    expect(mixedRegimes.has('tt133')).toBe(true);
    expect(mixedRegimes.has('ifrs_sme')).toBe(true);
    expect(payrollPrefixesForRegimes(mixedRegimes)).toEqual(['334', '3382', '3383', '3384', '3385', '2110', '2120']);
  });

  it('maps international payroll rows from 2110/2120 and 1000/1010 with exact decimal.js precision', () => {
    const accrual = mapPayrollLedgerRow(
      rawPayrollRow({
        entry_date: '2026-10-31',
        vn_is_cash_settlement: true,
        intl_is_cash_settlement: false,
        vn_wages_net_credit: '999999',
        intl_wages_net_credit: '8500.50',
        intl_ins_net_credit: '1499.25',
      }),
      'us_gaap',
    );
    expect(accrual).toEqual({
      entryDate: '2026-10-31',
      isCashSettlement: false,
      wagesDebit: '0',
      wagesNetCredit: '8500.5',
      insuranceDebit: '0',
      insuranceNetCredit: '1499.25',
    });

    const payout = mapPayrollLedgerRow(
      rawPayrollRow({
        entry_date: '2026-11-05',
        vn_is_cash_settlement: false,
        intl_is_cash_settlement: true,
        intl_wages_debit: '8500.50',
        intl_wages_net_credit: '-8500.50',
        intl_ins_debit: '1499.25',
        intl_ins_net_credit: '-1499.25',
      }),
      'uk_gaap',
    );
    expect(payout).toEqual({
      entryDate: '2026-11-05',
      isCashSettlement: true,
      wagesDebit: '8500.5',
      wagesNetCredit: '-8500.5',
      insuranceDebit: '1499.25',
      insuranceNetCredit: '-1499.25',
    });
  });

  it('keeps TT133 (3385) and TT99 (3386) payroll row mapping isolated from international columns', () => {
    const row = rawPayrollRow({
      entry_date: '2026-10-31',
      vn_is_cash_settlement: true,
      intl_is_cash_settlement: false,
      vn_wages_debit: '50000000',
      vn_wages_net_credit: '50000000',
      base_ins_debit: '10000000',
      base_ins_net_credit: '10000000',
      ins_3385_debit: '1000000',
      ins_3385_net_credit: '1000000',
      ins_3386_debit: '2000000',
      ins_3386_net_credit: '2000000',
      intl_wages_debit: '9999',
      intl_ins_debit: '8888',
    });
    expect(mapPayrollLedgerRow(row, 'tt133')).toEqual({
      entryDate: '2026-10-31',
      isCashSettlement: true,
      wagesDebit: '50000000',
      wagesNetCredit: '50000000',
      insuranceDebit: '11000000',
      insuranceNetCredit: '11000000',
    });
    expect(mapPayrollLedgerRow(row, 'tt99')).toEqual({
      entryDate: '2026-10-31',
      isCashSettlement: true,
      wagesDebit: '50000000',
      wagesNetCredit: '50000000',
      insuranceDebit: '12000000',
      insuranceNetCredit: '12000000',
    });
  });

  it('builds a decimal USD Global Cash Forecast with non-zero cash, AR, AP, and payroll and zero VN tax lines', () => {
    const forecast = buildCashForecast({
      legalEntityId: ENTITY,
      today: '2026-11-10',
      openingCash: '25000.50',
      empty: false,
      receivables: [{ dueDate: '2026-11-20', amountDue: '4250.25' }],
      unlinkedReceivables: '0',
      payables: [{ dueDate: '2026-11-25', amountDue: '1750.75', estimated: false }],
      unlinkedPayables: '0',
      approvedPayments: [],
      taxMarkers: [],
      taxEstimates: [],
      includeTaxEstimates: true,
      entered: [],
      payrollRows: [
        mapPayrollLedgerRow(
          rawPayrollRow({
            entry_date: '2026-10-05',
            intl_is_cash_settlement: true,
            intl_wages_debit: '6000.50',
            intl_ins_debit: '1200.25',
          }),
          'us_gaap',
        ),
        mapPayrollLedgerRow(
          rawPayrollRow({
            entry_date: '2026-11-05',
            intl_is_cash_settlement: true,
            intl_wages_debit: '6000.50',
            intl_ins_debit: '1200.25',
          }),
          'us_gaap',
        ),
      ],
      truncated: false,
    });

    expect(forecast.openingCash).toBe('25000.5');
    expect(forecast.taxEstimates).toEqual([]);
    expect(forecast.taxMarkers).toEqual([]);
    expect(forecast.payrollEstimate?.baselinePeriod).toBe('2026-10');
    expect(forecast.payrollEstimate?.monthlyTotal).toBe('7200.75');
    expect(forecast.payrollEstimate?.occurrences.length).toBeGreaterThan(0);
    // 30-day checkpoint: 25000.50 + 4250.25 (AR) - 1750.75 (AP) - 7200.75 (Dec 5 payroll) = 20299.25
    expect(forecast.checkpoints[0]?.balance).toBe('20299.25');
  });
});

describe('Cash Count Global COA and suspense account resolution (#12342)', () => {
  it('resolves cash-on-hand prefix and default account for international vs VN regimes', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(cashCountAccountPrefix(regime)).toBe('1000');
      expect(defaultCashCountAccount(regime)).toBe('1000');
      expect(defaultCashCountAccount(regime, 'company')).toBe('1000');
    }
    expect(cashCountAccountPrefix('tt133')).toBe('111');
    expect(cashCountAccountPrefix('tt99')).toBe('111');
    expect(defaultCashCountAccount('tt133')).toBe('1111');
    expect(defaultCashCountAccount('tt99')).toBe('111');
    expect(defaultCashCountAccount('tt133', 'household')).toBe('111');
  });

  it('matches 1000 and 1000.* for international regimes while keeping VN 111/1111* untouched', () => {
    for (const account of ['1000', '1000.USD', '1000.PETTY']) {
      expect(isInternationalCashAccount(account)).toBe(true);
      expect(isSupportedCashCountAccount(account, 'us_gaap')).toBe(true);
      expect(isSupportedCashCountAccount(account, 'uk_gaap')).toBe(true);
      expect(isSupportedCashCountAccount(account, 'ifrs_sme')).toBe(true);
      expect(isSupportedCashCountAccount(account, 'tt133')).toBe(false);
    }
    for (const account of ['1010', '10001', '111', '1111', '1120', '']) {
      expect(isInternationalCashAccount(account)).toBe(false);
      expect(isSupportedCashCountAccount(account, 'us_gaap')).toBe(false);
    }
    for (const account of ['111', '1111', '11111']) {
      expect(isDongCashAccount(account)).toBe(true);
      expect(isSupportedCashCountAccount(account, 'tt133')).toBe(true);
      expect(isSupportedCashCountAccount(account, 'tt99')).toBe(true);
    }
    expect(isSupportedCashCountAccount('1112', 'tt133')).toBe(false);
  });

  it('maps shortage/surplus suspense accounts to 1120/2390 for Global regimes and 1381/3381 for VN', () => {
    for (const regime of INTERNATIONAL_REGIMES) {
      expect(cashCountSuspenseAccounts(regime)).toEqual({
        shortage: '1120',
        surplus: '2390',
      });
    }
    expect(cashCountSuspenseAccounts('tt133')).toEqual({
      shortage: VN_CASH_SHORTAGE_ACCOUNT,
      surplus: VN_CASH_SURPLUS_ACCOUNT,
    });
    expect(cashCountSuspenseAccounts('tt99')).toEqual({
      shortage: '1381',
      surplus: '3381',
    });
  });
});
