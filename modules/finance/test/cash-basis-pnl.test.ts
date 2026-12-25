// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { money } from '@ludy/l10n-vn';
import { buildAccrualToCashBridge, buildCashBasisPnl } from '../src/domain/cash-basis-pnl.ts';
import type { IntlCashFlowEntry } from '../src/domain/intl-reports.ts';

describe('buildCashBasisPnl (VN TT133/TT99)', () => {
  it('classifies operating receipts, supplier payments, payroll/opex, and tax/interest while excluding internal transfers, capex, and financing', () => {
    const entries: IntlCashFlowEntry[] = [
      // Customer collection via bank (112)
      {
        entryId: 'e1',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '110000000', credit: '0' },
          { accountCode: '131', debit: '0', credit: '110000000' },
        ],
      },
      // Supplier payment via bank (112)
      {
        entryId: 'e2',
        reversal: false,
        lines: [
          { accountCode: '331', debit: '45000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '45000000' },
        ],
      },
      // Payroll & office rent (cash opex)
      {
        entryId: 'e3',
        reversal: false,
        lines: [
          { accountCode: '334', debit: '20000000', credit: '0' },
          { accountCode: '642', debit: '5000000', credit: '0' },
          { accountCode: '1111', debit: '0', credit: '25000000' },
        ],
      },
      // CIT & interest paid
      {
        entryId: 'e4',
        reversal: false,
        lines: [
          { accountCode: '3334', debit: '4000000', credit: '0' },
          { accountCode: '6351', debit: '1000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '5000000' },
        ],
      },
      // EXCLUDED: Internal 111 <-> 112 transfer
      {
        entryId: 'e5',
        reversal: false,
        lines: [
          { accountCode: '1111', debit: '30000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '30000000' },
        ],
      },
      // EXCLUDED: Fixed asset purchase (CapEx + input VAT)
      {
        entryId: 'e6',
        reversal: false,
        lines: [
          { accountCode: '211', debit: '50000000', credit: '0' },
          { accountCode: '1331', debit: '5000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '55000000' },
        ],
      },
      // EXCLUDED: Bank loan proceeds (Financing)
      {
        entryId: 'e7',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '200000000', credit: '0' },
          { accountCode: '341', debit: '0', credit: '200000000' },
        ],
      },
      // EXCLUDED: Owner capital contribution (Financing)
      {
        entryId: 'e8',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '500000000', credit: '0' },
          { accountCode: '411', debit: '0', credit: '500000000' },
        ],
      },
    ];

    const res = buildCashBasisPnl(entries, 'tt133', 'VND');
    expect(res.cashRevenue).toBe('110000000');
    expect(res.cashCogsSuppliers).toBe('45000000');
    expect(res.cashOpex).toBe('25000000');
    expect(res.cashTaxInterest).toBe('5000000');
    expect(res.cashNetOperatingProfit).toBe('35000000');
    expect(res.lines).toHaveLength(5);
    expect(res.lines[4]?.total).toBe(true);
    expect(res.lines[4]?.amount).toBe('35000000');
  });

  it('cancels reversed vouchers cleanly to zero', () => {
    const entries: IntlCashFlowEntry[] = [
      {
        entryId: 'orig',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '12500000', credit: '0' },
          { accountCode: '5111', debit: '0', credit: '12500000' },
        ],
      },
      {
        entryId: 'rev',
        reversal: true,
        lines: [
          { accountCode: '5111', debit: '12500000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '12500000' },
        ],
      },
    ];

    const res = buildCashBasisPnl(entries, 'tt99', 'VND');
    expect(res.cashRevenue).toBe('0');
    expect(res.cashNetOperatingProfit).toBe('0');
  });

  it('excludes FX revaluation entries and nets combined cash-sale + COGS/inventory vouchers', () => {
    const entries: IntlCashFlowEntry[] = [
      {
        entryId: 'sale-with-cogs',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '10000000', credit: '0' },
          { accountCode: '5111', debit: '0', credit: '10000000' },
          { accountCode: '632', debit: '6000000', credit: '0' },
          { accountCode: '156', debit: '0', credit: '6000000' },
        ],
      },
      {
        entryId: 'fx-reval',
        reversal: false,
        fxRevaluation: true,
        lines: [
          { accountCode: '1122', debit: '500000', credit: '0' },
          { accountCode: '4131', debit: '0', credit: '500000' },
        ],
      },
    ];

    const res = buildCashBasisPnl(entries, 'tt133', 'VND');
    expect(res.cashRevenue).toBe('10000000');
    expect(res.cashCogsSuppliers).toBe('0');
    expect(res.cashNetOperatingProfit).toBe('10000000');
  });

  it('excludes TT99 subsidiary/associate investments (221/222) and deducts 521 cash refunds from cashRevenue', () => {
    const entries: IntlCashFlowEntry[] = [
      {
        entryId: 'sale',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '100000000', credit: '0' },
          { accountCode: '5111', debit: '0', credit: '100000000' },
        ],
      },
      {
        entryId: 'refund-521',
        reversal: false,
        lines: [
          { accountCode: '5212', debit: '20000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '20000000' },
        ],
      },
      {
        entryId: 'invest-221',
        reversal: false,
        lines: [
          { accountCode: '221', debit: '300000000', credit: '0' },
          { accountCode: '1121', debit: '0', credit: '300000000' },
        ],
      },
      {
        entryId: 'divest-222',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '150000000', credit: '0' },
          { accountCode: '222', debit: '0', credit: '150000000' },
        ],
      },
    ];

    const res = buildCashBasisPnl(entries, 'tt99', 'VND');
    expect(res.cashRevenue).toBe('80000000');
    expect(res.cashOpex).toBe('0');
    expect(res.cashNetOperatingProfit).toBe('80000000');
  });
});

describe('buildCashBasisPnl (International US/UK GAAP & IFRS SME)', () => {
  it('handles 2dp decimal amounts in USD without float drift and excludes capex/financing/internal transfers', () => {
    const entries: IntlCashFlowEntry[] = [
      {
        entryId: 'us1',
        reversal: false,
        lines: [
          { accountCode: '1010', debit: '1234.56', credit: '0' },
          { accountCode: '1100', debit: '0', credit: '1234.56' },
        ],
      },
      {
        entryId: 'us2',
        reversal: false,
        lines: [
          { accountCode: '2000', debit: '400.10', credit: '0' },
          { accountCode: '1010', debit: '0', credit: '400.10' },
        ],
      },
      {
        entryId: 'us3',
        reversal: false,
        lines: [
          { accountCode: '6100', debit: '200.25', credit: '0' },
          { accountCode: '1010', debit: '0', credit: '200.25' },
        ],
      },
      {
        entryId: 'us4',
        reversal: false,
        lines: [
          { accountCode: '7100', debit: '34.21', credit: '0' },
          { accountCode: '1010', debit: '0', credit: '34.21' },
        ],
      },
      // Internal transfer 1000 <-> 1010
      {
        entryId: 'us5',
        reversal: false,
        lines: [
          { accountCode: '1000', debit: '500.00', credit: '0' },
          { accountCode: '1010', debit: '0', credit: '500.00' },
        ],
      },
      // CapEx 1500
      {
        entryId: 'us6',
        reversal: false,
        lines: [
          { accountCode: '1500', debit: '9000.00', credit: '0' },
          { accountCode: '1010', debit: '0', credit: '9000.00' },
        ],
      },
      // Loan proceeds 2500
      {
        entryId: 'us7',
        reversal: false,
        lines: [
          { accountCode: '1010', debit: '25000.00', credit: '0' },
          { accountCode: '2500', debit: '0', credit: '25000.00' },
        ],
      },
    ];

    const res = buildCashBasisPnl(entries, 'us_gaap', 'USD');
    expect(res.cashRevenue).toBe('1234.56');
    expect(res.cashCogsSuppliers).toBe('400.1');
    expect(res.cashOpex).toBe('200.25');
    expect(res.cashTaxInterest).toBe('34.21');
    expect(res.cashNetOperatingProfit).toBe('600');
  });
});

describe('buildAccrualToCashBridge', () => {
  it('reconciles accrual profit to cash net operating profit exactly for VN regimes', () => {
    const bridge = buildAccrualToCashBridge({
      regime: 'tt133',
      accrualNetProfit: '80000000',
      cashNetOperatingProfit: '35000000',
      arOpening: '10000000',
      arClosing: '70000000', // AR increased by 60M -> -60M cash impact
      apOpening: '15000000',
      apClosing: '25000000', // AP increased by 10M -> +10M cash impact
      depreciationPeriod: '5000000', // +5M non-cash add-back
    });

    expect(bridge.deltaAr).toBe('-60000000');
    expect(bridge.deltaAp).toBe('10000000');
    expect(bridge.nonCashDepreciation).toBe('5000000');
    expect(bridge.otherOperatingAdjustments).toBe('0');
    expect(bridge.arAccountCode).toBe('131');
    expect(bridge.apAccountCode).toBe('331');
    expect(bridge.depreciationAccountCode).toBe('214');

    const check = money(bridge.accrualNetProfit)
      .plus(money(bridge.deltaAr))
      .plus(money(bridge.deltaAp))
      .plus(money(bridge.nonCashDepreciation))
      .plus(money(bridge.otherOperatingAdjustments));
    expect(check.equals(money(bridge.cashNetOperatingProfit))).toBe(true);
  });

  it('uses international COA codes (1100/2000/1510) and captures residual operating timing adjustments', () => {
    const bridge = buildAccrualToCashBridge({
      regime: 'ifrs_sme',
      accrualNetProfit: '1000.50',
      cashNetOperatingProfit: '820.25',
      arOpening: '200.00',
      arClosing: '450.25', // deltaAr = -250.25
      apOpening: '100.00',
      apClosing: '150.00', // deltaAp = +50
      depreciationPeriod: '30.00', // +30
    });

    expect(bridge.deltaAr).toBe('-250.25');
    expect(bridge.deltaAp).toBe('50');
    expect(bridge.nonCashDepreciation).toBe('30');
    // 1000.50 - 250.25 + 50 + 30 = 830.25; cash = 820.25 => other = -10
    expect(bridge.otherOperatingAdjustments).toBe('-10');
    expect(bridge.arAccountCode).toBe('1100');
    expect(bridge.apAccountCode).toBe('2000');
    expect(bridge.depreciationAccountCode).toBe('1510');
  });
});
