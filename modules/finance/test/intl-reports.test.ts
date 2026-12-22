// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for International Financial Statements (Refs #11394, #11253).
import { INTERNATIONAL_ACCOUNTING_REGIMES, type InternationalAccountingRegime } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { describe, expect, it } from 'vitest';
import { accountFor } from '../src/domain/account-map.ts';
import type { CashFlowEntry } from '../src/domain/b03-cash-flow.ts';
import {
  INTL_STATEMENT_LABELS,
  buildInternationalBalanceSheet,
  buildInternationalCashFlowDirect,
  buildInternationalIncomeStatement,
  intlStatementLabels,
  trialBalanceFromEntries,
  type IntlAccountBalance,
  type IntlCashFlowEntry,
  type IntlReportLine,
} from '../src/domain/intl-reports.ts';
import type { ReportEntry } from '../src/domain/tt133-reports.ts';

function lineByKey(lines: ReadonlyArray<IntlReportLine>, key: string): IntlReportLine {
  const found = lines.find((line) => line.key === key);
  if (!found) throw new Error(`missing line ${key}`);
  return found;
}

describe('International Financial Statements domain builders (#11394)', () => {
  describe('standard-specific English and Vietnamese titles and section labels', () => {
    it('provides authentic bilingual titles and labels for US GAAP, UK GAAP, and IFRS for SMEs', () => {
      const us = intlStatementLabels('us_gaap');
      const uk = intlStatementLabels('uk_gaap');
      const ifrs = intlStatementLabels('ifrs_sme');

      expect(us.balanceSheet.title.en).toBe('Balance Sheet');
      expect(us.balanceSheet.title.vi).toContain('US GAAP');
      expect(us.balanceSheet.equity.en).toBe("Stockholders' Equity");
      expect(us.incomeStatement.title.en).toBe('Income Statement');
      expect(us.incomeStatement.lines.revenue.en).toBe('Operating Revenue');

      expect(uk.balanceSheet.title.en).toBe('Balance Sheet');
      expect(uk.balanceSheet.title.vi).toContain('UK GAAP');
      expect(uk.balanceSheet.nonCurrentAssets.en).toBe('Fixed Assets');
      expect(uk.balanceSheet.equity.en).toBe('Capital and Reserves');
      expect(uk.incomeStatement.title.en).toBe('Profit and Loss Account');
      expect(uk.incomeStatement.lines.revenue.en).toBe('Turnover');
      expect(uk.incomeStatement.lines.other_income.en).toBe('Other Income');

      expect(ifrs.balanceSheet.title.en).toBe('Statement of Financial Position');
      expect(ifrs.balanceSheet.title.vi).toContain('IFRS for SMEs');
      expect(ifrs.balanceSheet.equity.en).toBe('Equity');
      expect(ifrs.incomeStatement.title.en).toBe('Statement of Comprehensive Income');
      expect(ifrs.incomeStatement.lines.revenue.en).toBe('Revenue');

      for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
        const labels = INTL_STATEMENT_LABELS[regime];
        expect(labels.balanceSheet.title.vi.length).toBeGreaterThan(0);
        expect(labels.incomeStatement.title.vi.length).toBeGreaterThan(0);
        expect(labels.cashFlowDirect.title.vi.length).toBeGreaterThan(0);
      }
    });

    it('rejects non-international regimes at runtime', () => {
      const invalidRegime = 'tt133' as unknown as InternationalAccountingRegime;
      expect(() => intlStatementLabels(invalidRegime)).toThrow(/international accounting regime/);
      expect(() => buildInternationalBalanceSheet(invalidRegime, [])).toThrow(/international accounting regime/);
      expect(() => buildInternationalIncomeStatement(invalidRegime, [])).toThrow(/international accounting regime/);
      expect(() => buildInternationalCashFlowDirect(invalidRegime, '0', [])).toThrow(/international accounting regime/);
    });
  });

  describe('Balance Sheet / Statement of Financial Position', () => {
    it('satisfies Assets = Liabilities + Equity with contra-accounts and unclosed P&L across all 3 standards', () => {
      for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
        // Balanced pre-close trial balance:
        // Debits:  1000(5000) + 1010(45000) + 1100(30000) + 1200(25000) + 1300(4000) + 1500(100000) + 1600(20000)
        //          + 3400(3000 drawings) + 4100(5000 sales ded) + 5000(60000 COGS) + 6100(12000) + 6200(15000)
        //          + 6300(3000) + 7100(2000) + 7150(500) + 7900(1000) + 8000(5500)
        //          = 336000
        // Credits: 1110(2000 AR prov) + 1290(1500 inv prov) + 1510(20000 accum dep) + 1610(4000 accum amort)
        //          + 2000(18000 AP) + 2100(4000) + 2110(6000) + 2210(5500) + 2400(10000) + 2500(40000)
        //          + 3000(50000) + 3010(15000 APIC) + 3100(28000) + 3300(2000 FX res)
        //          + 4000(125000 rev) + 4900(1500 other inc) + 7000(2500 fin inc) + 7050(1000 FX gain)
        //          = 336000
        const trialBalance: IntlAccountBalance[] = [
          { accountCode: accountFor(regime, 'cash_on_hand'), debit: '5000', credit: '0' },
          { accountCode: accountFor(regime, 'bank_account'), debit: '45000', credit: '0' },
          { accountCode: accountFor(regime, 'accounts_receivable'), debit: '30000', credit: '0' },
          { accountCode: accountFor(regime, 'allowance_doubtful_accounts'), debit: '0', credit: '2000' },
          { accountCode: accountFor(regime, 'inventory_merchandise'), debit: '25000', credit: '0' },
          { accountCode: accountFor(regime, 'inventory_provision'), debit: '0', credit: '1500' },
          { accountCode: accountFor(regime, 'prepaid_expenses'), debit: '4000', credit: '0' },
          { accountCode: accountFor(regime, 'fixed_assets'), debit: '100000', credit: '0' },
          { accountCode: accountFor(regime, 'accumulated_depreciation'), debit: '0', credit: '20000' },
          { accountCode: accountFor(regime, 'intangible_assets'), debit: '20000', credit: '0' },
          { accountCode: accountFor(regime, 'accumulated_amortization'), debit: '0', credit: '4000' },
          { accountCode: accountFor(regime, 'accounts_payable'), debit: '0', credit: '18000' },
          { accountCode: accountFor(regime, 'accrued_expenses'), debit: '0', credit: '4000' },
          { accountCode: accountFor(regime, 'payroll_payable'), debit: '0', credit: '6000' },
          { accountCode: accountFor(regime, 'income_tax_payable'), debit: '0', credit: '5500' },
          { accountCode: accountFor(regime, 'short_term_loans'), debit: '0', credit: '10000' },
          { accountCode: accountFor(regime, 'long_term_loans'), debit: '0', credit: '40000' },
          { accountCode: accountFor(regime, 'owner_equity'), debit: '0', credit: '50000' },
          { accountCode: '3010', debit: '0', credit: '15000' },
          { accountCode: accountFor(regime, 'retained_earnings'), debit: '0', credit: '28000' },
          { accountCode: accountFor(regime, 'fx_translation_reserve'), debit: '0', credit: '2000' },
          { accountCode: '3400', debit: '3000', credit: '0' },
          { accountCode: accountFor(regime, 'operating_revenue'), debit: '0', credit: '125000' },
          { accountCode: accountFor(regime, 'sales_deductions'), debit: '5000', credit: '0' },
          { accountCode: accountFor(regime, 'other_income'), debit: '0', credit: '1500' },
          { accountCode: accountFor(regime, 'cost_of_goods_sold'), debit: '60000', credit: '0' },
          { accountCode: accountFor(regime, 'selling_expense'), debit: '12000', credit: '0' },
          { accountCode: accountFor(regime, 'admin_expense'), debit: '15000', credit: '0' },
          { accountCode: accountFor(regime, 'operating_expense'), debit: '3000', credit: '0' },
          { accountCode: accountFor(regime, 'finance_income'), debit: '0', credit: '2500' },
          { accountCode: accountFor(regime, 'fx_gain'), debit: '0', credit: '1000' },
          { accountCode: accountFor(regime, 'finance_expense'), debit: '2000', credit: '0' },
          { accountCode: accountFor(regime, 'fx_loss'), debit: '500', credit: '0' },
          { accountCode: accountFor(regime, 'other_expense'), debit: '1000', credit: '0' },
          { accountCode: accountFor(regime, 'income_tax_expense'), debit: '5500', credit: '0' },
        ];

        const bs = buildInternationalBalanceSheet(regime, trialBalance, { currency: 'USD' });
        const is = buildInternationalIncomeStatement(regime, trialBalance, { currency: 'USD' });

        // Current Assets = 5000 + 45000 + 30000 - 2000 + 25000 - 1500 + 4000 = 105500
        expect(bs.currentAssets.total).toBe('105500');
        expect(lineByKey(bs.currentAssets.lines, 'allowance_doubtful_accounts').amount).toBe('-2000');
        expect(lineByKey(bs.currentAssets.lines, 'allowance_doubtful_accounts').contra).toBe(true);
        expect(lineByKey(bs.currentAssets.lines, 'inventory_provision').amount).toBe('-1500');
        expect(lineByKey(bs.currentAssets.lines, 'inventory_provision').contra).toBe(true);

        // Non-Current Assets = 100000 - 20000 + 20000 - 4000 = 96000
        expect(bs.nonCurrentAssets.total).toBe('96000');
        expect(lineByKey(bs.nonCurrentAssets.lines, 'accumulated_depreciation').amount).toBe('-20000');
        expect(lineByKey(bs.nonCurrentAssets.lines, 'accumulated_depreciation').contra).toBe(true);
        expect(lineByKey(bs.nonCurrentAssets.lines, 'accumulated_amortization').amount).toBe('-4000');
        expect(bs.totalAssets).toBe('201500');

        // Current Liabilities = 18000 + 4000 + 6000 + 5500 + 10000 = 43500
        expect(bs.currentLiabilities.total).toBe('43500');
        // Non-Current Liabilities = 40000
        expect(bs.nonCurrentLiabilities.total).toBe('40000');
        expect(bs.totalLiabilities).toBe('83500');

        // Equity:
        // Share Capital = 50000, APIC = 15000, Retained Earnings = 28000
        // Reserves & Drawings = +2000 - 3000 = -1000
        // Current Period Net Income = 125000 - 5000 - 60000 - 30000 + 2500 + 1000 - 2000 - 500 + 1500 - 1000 - 5500 = 26000
        expect(lineByKey(bs.equity.lines, 'share_capital').amount).toBe('50000');
        expect(lineByKey(bs.equity.lines, 'additional_paid_in_capital').amount).toBe('15000');
        expect(lineByKey(bs.equity.lines, 'retained_earnings').amount).toBe('28000');
        expect(lineByKey(bs.equity.lines, 'reserves_and_drawings').amount).toBe('-1000');
        expect(lineByKey(bs.equity.lines, 'current_period_net_income').amount).toBe('26000');
        expect(lineByKey(bs.equity.lines, 'current_period_net_income').amount).toBe(is.netIncome);
        expect(bs.totalEquity).toBe('118000');

        // Accounting identity: Assets = Liabilities + Equity
        expect(bs.totalLiabilitiesAndEquity).toBe('201500');
        expect(money(bs.totalAssets).equals(money(bs.totalLiabilities).plus(bs.totalEquity))).toBe(true);
        expect(bs.balanced).toBe(true);
        expect(bs.diff).toBe('0');
        expect(bs.unmapped).toEqual([]);
      }
    });

    it('surfaces exact signed diff and balanced === false for unbalanced trial balances', () => {
      const positiveDiff = buildInternationalBalanceSheet(
        'us_gaap',
        [
          { accountCode: '1010', debit: '10500.75', credit: '0' },
          { accountCode: '3000', debit: '0', credit: '10000.50' },
        ],
        { currency: 'USD' },
      );
      expect(positiveDiff.balanced).toBe(false);
      expect(positiveDiff.diff).toBe('500.25');

      const negativeDiff = buildInternationalBalanceSheet(
        'ifrs_sme',
        [
          { accountCode: '1010', debit: '8000.10', credit: '0' },
          { accountCode: '2000', debit: '0', credit: '8250.35' },
        ],
        { currency: 'EUR' },
      );
      expect(negativeDiff.balanced).toBe(false);
      expect(negativeDiff.diff).toBe('-250.25');
    });

    it('splits customer credit advances on AR and supplier debit advances on AP by party without netting', () => {
      // Customer A owes 100 (debit 1100), Customer B prepaid 40 (credit 1100)
      // Supplier X owed 200 (credit 2000), Supplier Y prepaid 50 (debit 2000)
      // Balanced with Cash 90 (debit 1010) and Equity 0:
      // Debits: 1010(90) + 1100-A(100) + 2000-Y(50) = 240
      // Credits: 1100-B(40) + 2000-X(200) = 240
      const entries: ReportEntry[] = [
        {
          legalEntityId: 'le-1',
          entryDate: '2026-07-01',
          currency: 'USD',
          reversal: false,
          lines: [
            { accountCode: '1010', partyId: null, debit: '90', credit: '0' },
            { accountCode: '1100', partyId: 'cust-a', debit: '100', credit: '0' },
            { accountCode: '1100', partyId: 'cust-b', debit: '0', credit: '40' },
            { accountCode: '2000', partyId: 'supp-x', debit: '0', credit: '200' },
            { accountCode: '2000', partyId: 'supp-y', debit: '50', credit: '0' },
          ],
        },
      ];
      const tb = trialBalanceFromEntries(entries, { legalEntityId: 'le-1', asOf: '2026-07-31', bookCurrency: 'USD' });
      const bs = buildInternationalBalanceSheet('us_gaap', tb, { currency: 'USD' });

      expect(lineByKey(bs.currentAssets.lines, 'accounts_receivable').amount).toBe('100');
      expect(lineByKey(bs.currentAssets.lines, 'prepaid_and_deposits').amount).toBe('50');
      expect(lineByKey(bs.currentLiabilities.lines, 'accounts_payable').amount).toBe('200');
      expect(lineByKey(bs.currentLiabilities.lines, 'customer_deposits').amount).toBe('40');
      expect(bs.totalAssets).toBe('240');
      expect(bs.totalLiabilities).toBe('240');
      expect(bs.balanced).toBe(true);
      expect(bs.diff).toBe('0');
      expect(bs.unmapped).toEqual([]);
    });

    it('maps custom 3xxx equity sub-accounts cleanly without leaving unmapped gaps', () => {
      const bs = buildInternationalBalanceSheet(
        'us_gaap',
        [
          { accountCode: '1010', debit: '15000', credit: '0' },
          { accountCode: '3005', debit: '0', credit: '10000' },
          { accountCode: '3110', debit: '0', credit: '5000' },
        ],
        { currency: 'USD' },
      );
      expect(bs.totalAssets).toBe('15000');
      expect(bs.totalEquity).toBe('15000');
      expect(bs.balanced).toBe(true);
      expect(bs.diff).toBe('0');
      expect(bs.unmapped).toEqual([]);
    });

    it('reports unmapped accounts outside 1xxx..8xxx without silently dropping them', () => {
      const bs = buildInternationalBalanceSheet(
        'uk_gaap',
        [
          { accountCode: '1010', debit: '1000', credit: '0' },
          { accountCode: '9999', debit: '0', credit: '1000' },
        ],
        { currency: 'GBP' },
      );
      expect(bs.balanced).toBe(false);
      expect(bs.diff).toBe('1000');
      expect(bs.unmapped).toEqual([{ accountCode: '9999', partyId: null, amount: '-1000' }]);
    });
  });

  describe('Income Statement / P&L / Statement of Comprehensive Income', () => {
    it('computes exact subtotals, contra sales deductions, and identities across all 3 standards', () => {
      for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
        const balances: IntlAccountBalance[] = [
          { accountCode: accountFor(regime, 'operating_revenue'), debit: '0', credit: '250000.50' },
          { accountCode: accountFor(regime, 'sales_deductions'), debit: '12500.25', credit: '0' },
          { accountCode: accountFor(regime, 'cost_of_goods_sold'), debit: '110000.10', credit: '0' },
          { accountCode: accountFor(regime, 'selling_expense'), debit: '22000.05', credit: '0' },
          { accountCode: accountFor(regime, 'admin_expense'), debit: '31000.00', credit: '0' },
          { accountCode: accountFor(regime, 'operating_expense'), debit: '4500.10', credit: '0' },
          { accountCode: accountFor(regime, 'finance_income'), debit: '0', credit: '1800.40' },
          { accountCode: accountFor(regime, 'fx_gain'), debit: '0', credit: '650.20' },
          { accountCode: accountFor(regime, 'finance_expense'), debit: '3200.30', credit: '0' },
          { accountCode: accountFor(regime, 'fx_loss'), debit: '450.10', credit: '0' },
          { accountCode: accountFor(regime, 'other_income'), debit: '0', credit: '900.00' },
          { accountCode: accountFor(regime, 'other_expense'), debit: '300.20', credit: '0' },
          { accountCode: accountFor(regime, 'income_tax_expense'), debit: '13880.00', credit: '0' },
          // Year-end P&L summary account should be ignored on IS
          { accountCode: accountFor(regime, 'pnl_summary'), debit: '55520', credit: '55520' },
        ];

        const is = buildInternationalIncomeStatement(regime, balances, { currency: 'USD' });

        expect(is.revenue).toBe('250000.5');
        expect(is.salesDeductions).toBe('-12500.25');
        expect(lineByKey(is.lines, 'sales_deductions').contra).toBe(true);
        expect(is.netRevenue).toBe('237500.25');
        expect(is.costOfGoodsSold).toBe('110000.1');
        expect(is.grossProfit).toBe('127500.15');
        expect(money(is.grossProfit).equals(money(is.netRevenue).minus(is.costOfGoodsSold))).toBe(true);

        expect(is.sellingExpense).toBe('22000.05');
        expect(is.adminExpense).toBe('31000');
        expect(is.otherOperatingExpense).toBe('4500.1');
        expect(is.totalOperatingExpenses).toBe('57500.15');
        expect(is.operatingIncome).toBe('70000');

        expect(is.netFinanceAndFx).toBe('-1199.8');
        expect(is.netOtherIncome).toBe('599.8');
        expect(is.profitBeforeTax).toBe('69400');
        expect(is.incomeTaxExpense).toBe('13880');
        expect(is.netIncome).toBe('55520');
        expect(is.unmapped).toEqual([]);
      }
    });

    it('derives trial balances from ReportEntry rows with reversals and excludes 8900 closing entries', () => {
      const entries: ReportEntry[] = [
        {
          legalEntityId: 'le-1',
          entryDate: '2026-06-10',
          currency: 'USD',
          reversal: false,
          lines: [
            { accountCode: '1010', partyId: null, debit: '1000.50', credit: '0' },
            { accountCode: '4000', partyId: null, debit: '0', credit: '1000.50' },
          ],
        },
        // Reversal of a $200.25 sale (swapped debit/credit)
        {
          legalEntityId: 'le-1',
          entryDate: '2026-06-12',
          currency: 'USD',
          reversal: true,
          lines: [
            { accountCode: '4000', partyId: null, debit: '200.25', credit: '0' },
            { accountCode: '1010', partyId: null, debit: '0', credit: '200.25' },
          ],
        },
        // Year-end closing entry touching 8900 (with leading whitespace to verify trimming)
        {
          legalEntityId: 'le-1',
          entryDate: '2026-12-31',
          currency: 'USD',
          reversal: false,
          lines: [
            { accountCode: '4000', partyId: null, debit: '800.25', credit: '0' },
            { accountCode: ' 8900', partyId: null, debit: '0', credit: '800.25' },
          ],
        },
        // Another entity entry that must be filtered out
        {
          legalEntityId: 'le-2',
          entryDate: '2026-06-15',
          currency: 'USD',
          reversal: false,
          lines: [
            { accountCode: '1010', partyId: null, debit: '9999', credit: '0' },
            { accountCode: '4000', partyId: null, debit: '0', credit: '9999' },
          ],
        },
      ];

      const isTb = trialBalanceFromEntries(entries, {
        legalEntityId: 'le-1',
        from: '2026-01-01',
        to: '2026-12-31',
        bookCurrency: 'USD',
        excludeAccountPrefixes: [accountFor('us_gaap', 'pnl_summary')],
      });
      const is = buildInternationalIncomeStatement('us_gaap', isTb, { currency: 'USD' });
      expect(is.revenue).toBe('800.25');
      expect(is.netIncome).toBe('800.25');

      // Balance Sheet includes closing entry and stays balanced
      const bsTb = trialBalanceFromEntries(entries, {
        legalEntityId: 'le-1',
        asOf: '2026-12-31',
        bookCurrency: 'USD',
      });
      const bs = buildInternationalBalanceSheet('us_gaap', bsTb, { currency: 'USD' });
      expect(bs.totalAssets).toBe('800.25');
      expect(bs.totalEquity).toBe('800.25');
      expect(bs.balanced).toBe(true);
      expect(bs.diff).toBe('0');
    });
  });

  describe('Direct Cash Flow Statement', () => {
    it('classifies operating, investing, financing, FX effect, and reconciles Closing Cash = Opening Cash + Net Change', () => {
      for (const regime of INTERNATIONAL_ACCOUNTING_REGIMES) {
        const entries: CashFlowEntry[] = [
          // Operating receipts: customer AR (1100) + cash sale with sales tax (4000 + 2200)
          {
            entryId: 'cf-1',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '12000.50', credit: '0' },
              { accountCode: '1100', debit: '0', credit: '12000.50' },
            ],
          },
          {
            entryId: 'cf-2',
            reversal: false,
            lines: [
              { accountCode: '1000', debit: '5500.00', credit: '0' },
              { accountCode: '4000', debit: '0', credit: '5000.00' },
              { accountCode: '2200', debit: '0', credit: '500.00' },
            ],
          },
          // Operating payments: supplier AP (2000), payroll (2110), interest (7100), income tax (2210), other (2390)
          {
            entryId: 'cf-3',
            reversal: false,
            lines: [
              { accountCode: '2000', debit: '4200.25', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '4200.25' },
            ],
          },
          {
            entryId: 'cf-4',
            reversal: false,
            lines: [
              { accountCode: '2110', debit: '3000.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '3000.00' },
            ],
          },
          {
            entryId: 'cf-5',
            reversal: false,
            lines: [
              { accountCode: '7100', debit: '250.50', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '250.50' },
            ],
          },
          {
            entryId: 'cf-6',
            reversal: false,
            lines: [
              { accountCode: '2210', debit: '800.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '800.00' },
            ],
          },
          {
            entryId: 'cf-7',
            reversal: false,
            lines: [
              { accountCode: '2390', debit: '150.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '150.00' },
            ],
          },
          // Investing: PPE purchase + input VAT (1500 + 1150), PPE disposal (1500 + 4900), interest received (7000)
          {
            entryId: 'cf-8',
            reversal: false,
            lines: [
              { accountCode: '1500', debit: '10000.00', credit: '0' },
              { accountCode: '1150', debit: '1000.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '11000.00' },
            ],
          },
          {
            entryId: 'cf-9',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '2500.00', credit: '0' },
              { accountCode: '1500', debit: '0', credit: '2000.00' },
              { accountCode: '4900', debit: '0', credit: '500.00' },
            ],
          },
          {
            entryId: 'cf-10',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '300.25', credit: '0' },
              { accountCode: '7000', debit: '0', credit: '300.25' },
            ],
          },
          // Financing: capital contribution (3000), loan proceeds (2500), loan repayment (2400), dividend (3100)
          {
            entryId: 'cf-11',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '20000.00', credit: '0' },
              { accountCode: '3000', debit: '0', credit: '20000.00' },
            ],
          },
          {
            entryId: 'cf-12',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '8000.00', credit: '0' },
              { accountCode: '2500', debit: '0', credit: '8000.00' },
            ],
          },
          {
            entryId: 'cf-13',
            reversal: false,
            lines: [
              { accountCode: '2400', debit: '2000.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '2000.00' },
            ],
          },
          {
            entryId: 'cf-14',
            reversal: false,
            lines: [
              { accountCode: '3100', debit: '1500.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '1500.00' },
            ],
          },
          // FX revaluation of cash balance (3300)
          {
            entryId: 'cf-15',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '125.75', credit: '0' },
              { accountCode: '3300', debit: '0', credit: '125.75' },
            ],
          },
          // Internal transfer between bank (1010) and cash on hand (1000) cancels to zero
          {
            entryId: 'cf-16',
            reversal: false,
            lines: [
              { accountCode: '1000', debit: '1000.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '1000.00' },
            ],
          },
          // Reversal of a $500 customer receipt reduces op_receipts_customers
          {
            entryId: 'cf-17',
            reversal: true,
            lines: [
              { accountCode: '1100', debit: '500.00', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '500.00' },
            ],
          },
        ];

        const cf = buildInternationalCashFlowDirect(regime, '10000.00', entries, { currency: 'USD' });

        // ASC 230-10-45-16 puts interest received (300.25) in operating for US GAAP; UK GAAP and IFRS for SMEs use investing.
        expect(lineByKey(cf.operating.lines, 'op_receipts_customers').amount).toBe('17000.5');
        expect(lineByKey(cf.operating.lines, 'op_payments_suppliers').amount).toBe('-4200.25');
        expect(lineByKey(cf.operating.lines, 'op_payments_employees').amount).toBe('-3000');
        expect(lineByKey(cf.operating.lines, 'op_interest_paid').amount).toBe('-250.5');
        expect(lineByKey(cf.operating.lines, 'op_income_tax_paid').amount).toBe('-800');
        expect(lineByKey(cf.operating.lines, 'op_other_payments').amount).toBe('-150');

        expect(lineByKey(cf.investing.lines, 'inv_purchase_ppe_intangibles').amount).toBe('-11000');
        expect(lineByKey(cf.investing.lines, 'inv_proceeds_ppe_intangibles').amount).toBe('2500');

        if (regime === 'us_gaap') {
          expect(lineByKey(cf.operating.lines, 'op_interest_dividends_received').amount).toBe('300.25');
          expect(cf.investing.lines.some((l) => l.key === 'inv_interest_dividends_received')).toBe(false);
          expect(cf.operating.total).toBe('8900');
          expect(cf.investing.total).toBe('-8500');
        } else {
          expect(cf.operating.lines.some((l) => l.key === 'op_interest_dividends_received')).toBe(false);
          expect(lineByKey(cf.investing.lines, 'inv_interest_dividends_received').amount).toBe('300.25');
          expect(cf.operating.total).toBe('8599.75');
          expect(cf.investing.total).toBe('-8199.75');
        }

        // Financing = 20000 + 8000 - 2000 - 1500 = 24500
        expect(cf.financing.total).toBe('24500');

        // FX effect = 125.75
        expect(cf.fxEffectOnCash).toBe('125.75');
        expect(cf.netChangeBeforeFx).toBe('24900');
        expect(cf.netChangeInCash).toBe('25025.75');
        expect(cf.openingCash).toBe('10000');
        expect(cf.closingCash).toBe('35025.75');
        expect(money(cf.closingCash).equals(money(cf.openingCash).plus(cf.netChangeInCash))).toBe(true);
        expect(cf.balanced).toBe(true);
        expect(cf.diff).toBe('0');
      }
    });

    it('attributes realized FX on loan, AR, and AP settlements to their counterpart activity and keeps supplier VAT refunds on suppliers', () => {
      const entries: CashFlowEntry[] = [
        // Foreign loan repayment with FX loss: Dr 2500 100, Dr 7150 5 / Cr 1010 105 -> all -105 in financing
        {
          entryId: 'fx-loan',
          reversal: false,
          lines: [
            { accountCode: '2500', debit: '100.00', credit: '0' },
            { accountCode: '7150', debit: '5.00', credit: '0' },
            { accountCode: '1010', debit: '0', credit: '105.00' },
          ],
        },
        // AR settlement with FX gain: Dr 1010 1010 / Cr 1100 1000, Cr 7050 10 -> all +1010 in customer receipts
        {
          entryId: 'fx-ar',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '1010.00', credit: '0' },
            { accountCode: '1100', debit: '0', credit: '1000.00' },
            { accountCode: '7050', debit: '0', credit: '10.00' },
          ],
        },
        // AP settlement with FX loss: Dr 2000 1000, Dr 7150 25 / Cr 1010 1025 -> all -1025 in supplier payments
        {
          entryId: 'fx-ap',
          reversal: false,
          lines: [
            { accountCode: '2000', debit: '1000.00', credit: '0' },
            { accountCode: '7150', debit: '25.00', credit: '0' },
            { accountCode: '1010', debit: '0', credit: '1025.00' },
          ],
        },
        // Pure cash balance FX revaluation via 7050 -> +50 in fxEffectOnCash
        {
          entryId: 'fx-cash-reval',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '50.00', credit: '0' },
            { accountCode: '7050', debit: '0', credit: '50.00' },
          ],
        },
        // Supplier refund with input VAT: Dr 1010 110 / Cr 5000 100, Cr 1150 10 -> all +110 offsets supplier payments
        {
          entryId: 'supplier-refund-vat',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '110.00', credit: '0' },
            { accountCode: '5000', debit: '0', credit: '100.00' },
            { accountCode: '1150', debit: '0', credit: '10.00' },
          ],
        },
        // Standalone tax authority VAT refund: Dr 1010 50 / Cr 1150 50 -> +50 in op_other_receipts
        {
          entryId: 'tax-vat-refund',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '50.00', credit: '0' },
            { accountCode: '1150', debit: '0', credit: '50.00' },
          ],
        },
      ];

      const cf = buildInternationalCashFlowDirect('ifrs_sme', '500.00', entries, { currency: 'USD' });
      expect(lineByKey(cf.financing.lines, 'fin_repayment_borrowings').amount).toBe('-105');
      expect(lineByKey(cf.operating.lines, 'op_receipts_customers').amount).toBe('1010');
      expect(lineByKey(cf.operating.lines, 'op_payments_suppliers').amount).toBe('-915');
      expect(lineByKey(cf.operating.lines, 'op_other_receipts').amount).toBe('50');
      expect(cf.fxEffectOnCash).toBe('50');
      expect(cf.netChangeInCash).toBe('90');
      expect(cf.closingCash).toBe('590');
      expect(cf.balanced).toBe(true);
      expect(cf.diff).toBe('0');
    });

    it('routes combined cash+AR/AP FX revaluations to fxEffectOnCash and keeps customer prepayment tax in customer receipts', () => {
      const entries: IntlCashFlowEntry[] = [
        // Combined cash + AR FX revaluation gain: Dr 1010 50, Dr 1100 30 / Cr 7050 80 -> +50 in fxEffectOnCash
        {
          entryId: 'reval-gain-cash-ar',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '50.00', credit: '0' },
            { accountCode: '1100', debit: '30.00', credit: '0' },
            { accountCode: '7050', debit: '0', credit: '80.00' },
          ],
        },
        // Combined cash + AR FX revaluation loss: Dr 7150 40 / Cr 1010 25, Cr 1100 15 -> -25 in fxEffectOnCash
        {
          entryId: 'reval-loss-cash-ar',
          reversal: false,
          lines: [
            { accountCode: '7150', debit: '40.00', credit: '0' },
            { accountCode: '1010', debit: '0', credit: '25.00' },
            { accountCode: '1100', debit: '0', credit: '15.00' },
          ],
        },
        // Reversal of a +10 cash+AR revaluation gain (swapped sides, reversal: true) -> -10 in fxEffectOnCash
        {
          entryId: 'reval-gain-reversal',
          reversal: true,
          lines: [
            { accountCode: '7050', debit: '15.00', credit: '0' },
            { accountCode: '1010', debit: '0', credit: '10.00' },
            { accountCode: '1100', debit: '0', credit: '5.00' },
          ],
        },
        // Explicit fxRevaluation voucher combining cash + AP: Dr 1010 20 / Cr 2000 5, Cr 7050 15 -> +20 in fxEffectOnCash
        {
          entryId: 'reval-explicit-cash-ap',
          reversal: false,
          fxRevaluation: true,
          lines: [
            { accountCode: '1010', debit: '20.00', credit: '0' },
            { accountCode: '2000', debit: '0', credit: '5.00' },
            { accountCode: '7050', debit: '0', credit: '15.00' },
          ],
        },
        // Customer prepayment with output tax: Dr 1010 110 / Cr 2300 100, Cr 2200 10 -> all +110 in op_receipts_customers
        {
          entryId: 'cust-prepay-vat',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '110.00', credit: '0' },
            { accountCode: '2300', debit: '0', credit: '100.00' },
            { accountCode: '2200', debit: '0', credit: '10.00' },
          ],
        },
      ];

      const cf = buildInternationalCashFlowDirect('ifrs_sme', '1000.00', entries, { currency: 'USD' });
      expect(lineByKey(cf.operating.lines, 'op_receipts_customers').amount).toBe('110');
      expect(lineByKey(cf.operating.lines, 'op_other_receipts').amount).toBe('0');
      expect(cf.operating.total).toBe('110');
      // fxEffectOnCash = +50 - 25 - 10 + 20 = +35
      expect(cf.fxEffectOnCash).toBe('35');
      expect(cf.netChangeInCash).toBe('145');
      expect(cf.closingCash).toBe('1145');
      expect(cf.balanced).toBe(true);
      expect(cf.diff).toBe('0');
    });

    it('detects closing cash discrepancy when actualClosingCash does not reconcile', () => {
      const entries: CashFlowEntry[] = [
        {
          entryId: 'cf-only',
          reversal: false,
          lines: [
            { accountCode: '1010', debit: '1000.00', credit: '0' },
            { accountCode: '4000', debit: '0', credit: '1000.00' },
          ],
        },
      ];
      const cf = buildInternationalCashFlowDirect('us_gaap', '500.00', entries, {
        currency: 'USD',
        actualClosingCash: '1485.25',
      });
      expect(cf.closingCash).toBe('1500');
      expect(cf.actualClosingCash).toBe('1485.25');
      expect(cf.balanced).toBe(false);
      expect(cf.diff).toBe('-14.75');
    });
  });

  describe('multi-currency decimal precision (USD, GBP, EUR, JPY)', () => {
    it('avoids floating-point drift across USD, GBP, EUR (2 decimals) and JPY (0 decimals)', () => {
      const cases: ReadonlyArray<{
        currency: string;
        regime: InternationalAccountingRegime;
        a: string;
        b: string;
        expectedSum: string;
      }> = [
        { currency: 'USD', regime: 'us_gaap', a: '0.10', b: '0.20', expectedSum: '0.3' },
        { currency: 'GBP', regime: 'uk_gaap', a: '1234.56', b: '8765.44', expectedSum: '10000' },
        { currency: 'EUR', regime: 'ifrs_sme', a: '99999999999.99', b: '0.01', expectedSum: '100000000000' },
        { currency: 'JPY', regime: 'ifrs_sme', a: '150000', b: '275000', expectedSum: '425000' },
      ];

      for (const tc of cases) {
        const bs = buildInternationalBalanceSheet(
          tc.regime,
          [
            { accountCode: '1000', debit: tc.a, credit: '0' },
            { accountCode: '1010', debit: tc.b, credit: '0' },
            { accountCode: '3000', debit: '0', credit: tc.expectedSum },
          ],
          { currency: tc.currency },
        );
        expect(bs.currency).toBe(tc.currency);
        expect(bs.totalAssets).toBe(tc.expectedSum);
        expect(bs.totalEquity).toBe(tc.expectedSum);
        expect(bs.balanced).toBe(true);
        expect(bs.diff).toBe('0');
      }

      // Proportional cash allocation in JPY (0 minor units) and EUR (2 minor units) preserves exact total
      const jpyCf = buildInternationalCashFlowDirect(
        'ifrs_sme',
        '100000',
        [
          {
            entryId: 'jpy-mixed',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '1000', credit: '0' },
              { accountCode: '1100', debit: '0', credit: '334' },
              { accountCode: '7000', debit: '0', credit: '333' },
              { accountCode: '3000', debit: '0', credit: '333' },
            ],
          },
        ],
        { currency: 'JPY' },
      );
      expect(jpyCf.closingCash).toBe('101000');
      expect(jpyCf.balanced).toBe(true);
      expect(jpyCf.diff).toBe('0');

      const eurCf = buildInternationalCashFlowDirect(
        'ifrs_sme',
        '1000.00',
        [
          {
            entryId: 'eur-mixed',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '100.00', credit: '0' },
              { accountCode: '1100', debit: '0', credit: '40.00' },
              { accountCode: '7000', debit: '0', credit: '40.00' },
              { accountCode: '3000', debit: '0', credit: '40.00' },
              // Offsetting non-cash debit of 20.00 makes cash inflow 100 vs totalNonCashCredit 120 -> proportional 33.33 / 33.33 / 33.34
              { accountCode: '6200', debit: '20.00', credit: '0' },
            ],
          },
        ],
        { currency: 'EUR' },
      );
      expect(eurCf.netChangeInCash).toBe('100');
      expect(eurCf.closingCash).toBe('1100');
      expect(eurCf.balanced).toBe(true);
      expect(eurCf.diff).toBe('0');
    });

    it('routes custom 3xxx equity sub-accounts (e.g. 3005) to financing equity cash flows', () => {
      const cf = buildInternationalCashFlowDirect(
        'us_gaap',
        '0',
        [
          {
            entryId: 'equity-sub-in',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '100', credit: '0' },
              { accountCode: '3005', debit: '0', credit: '100' },
            ],
          },
          {
            entryId: 'equity-sub-out',
            reversal: false,
            lines: [
              { accountCode: '3005', debit: '25', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '25' },
            ],
          },
        ],
        { currency: 'USD' },
      );

      expect(lineByKey(cf.financing.lines, 'fin_proceeds_equity').amount).toBe('100');
      expect(lineByKey(cf.financing.lines, 'fin_repayment_equity').amount).toBe('-25');
      expect(lineByKey(cf.operating.lines, 'op_other_receipts').amount).toBe('0');
      expect(lineByKey(cf.operating.lines, 'op_other_payments').amount).toBe('0');
      expect(cf.financing.total).toBe('75');
      expect(cf.closingCash).toBe('75');
      expect(cf.balanced).toBe(true);
    });

    it('allocates sub-cent multi-way splits using largest-remainder without flipping signs', () => {
      const cf = buildInternationalCashFlowDirect(
        'us_gaap',
        '0',
        [
          {
            entryId: 'sub-cent-4way',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '0.02', credit: '0' },
              { accountCode: '6200', debit: '0.02', credit: '0' },
              { accountCode: '1100', debit: '0', credit: '0.01' },
              { accountCode: '7000', debit: '0', credit: '0.01' },
              { accountCode: '3000', debit: '0', credit: '0.01' },
              { accountCode: '2500', debit: '0', credit: '0.01' },
            ],
          },
        ],
        { currency: 'USD' },
      );

      const shares = [
        lineByKey(cf.operating.lines, 'op_receipts_customers').amount,
        lineByKey(cf.operating.lines, 'op_interest_dividends_received').amount,
        lineByKey(cf.financing.lines, 'fin_proceeds_equity').amount,
        lineByKey(cf.financing.lines, 'fin_proceeds_borrowings').amount,
      ];
      for (const share of shares) {
        expect(money(share).greaterThanOrEqualTo(0)).toBe(true);
      }
      expect(cf.netChangeInCash).toBe('0.02');
      expect(cf.closingCash).toBe('0.02');
      expect(cf.balanced).toBe(true);
    });

    it('nets non-cash COGS and inventory pairs inside combined cash-sale vouchers', () => {
      const cf = buildInternationalCashFlowDirect(
        'us_gaap',
        '500',
        [
          {
            entryId: 'cash-sale-with-cogs',
            reversal: false,
            lines: [
              { accountCode: '1010', debit: '120', credit: '0' },
              { accountCode: '5000', debit: '80', credit: '0' },
              { accountCode: '4000', debit: '0', credit: '120' },
              { accountCode: '1200', debit: '0', credit: '80' },
            ],
          },
          {
            entryId: 'cash-return-with-cogs',
            reversal: false,
            lines: [
              { accountCode: '4100', debit: '30', credit: '0' },
              { accountCode: '1200', debit: '20', credit: '0' },
              { accountCode: '1010', debit: '0', credit: '30' },
              { accountCode: '5000', debit: '0', credit: '20' },
            ],
          },
        ],
        { currency: 'USD' },
      );

      expect(lineByKey(cf.operating.lines, 'op_receipts_customers').amount).toBe('90');
      expect(lineByKey(cf.operating.lines, 'op_payments_suppliers').amount).toBe('0');
      expect(cf.operating.total).toBe('90');
      expect(cf.closingCash).toBe('590');
      expect(cf.balanced).toBe(true);
    });
  });
});
