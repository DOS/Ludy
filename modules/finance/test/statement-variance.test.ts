// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 7C-1A (#10958): comparative financial statement variance engine,
// top mover ranking, B01/B02/B03 GL drilldown rule expansion & account attribution,
// and zero-UUID voucher label formatting.
import { describe, expect, it } from 'vitest';
import { STATEMENT_DRILLDOWN_MAX_SPAN_DAYS, zDeltaMoney } from '@ludy/kernel-contract';
import { B01_LINES, B02_LINES, buildB01, buildB02, type ReportEntry } from '../src/domain/tt133-reports.ts';
import { B01_LINES_TT99, B02_LINES_TT99 } from '../src/domain/tt99-reports.ts';
import { buildB03Direct, classifyB03EntryContributions, type CashFlowEntry } from '../src/domain/b03-cash-flow.ts';
import { asEntries, type BalanceRow } from '../src/statements.ts';
import {
  STATEMENT_VARIANCE_MIN_AMOUNT_VND,
  buildStatementsVariance,
  collectDisjointPrefixes,
  computeLineVariance,
  computeStatementVarianceMap,
  drilldownSourceKind,
  evaluateRulesByAccount,
  expandStatementLineRules,
  formatDrilldownVoucherLabel,
  rankTopMovers,
  sanitizeDrilldownDescription,
  statementMoverCategory,
  type RawAccountBalanceRow,
} from '../src/domain/statement-variance.ts';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

describe('statement-variance pure engine (#10958)', () => {
  describe('computeLineVariance (decimal.js exact arithmetic)', () => {
    it('computes exact deltaVnd and deltaPct for positive growth and decline', () => {
      const up = computeLineVariance('125000000', '100000000');
      expect(up).toEqual({
        prior: '100000000',
        deltaVnd: '25000000',
        deltaPct: '25.00',
        direction: 'up',
        material: true,
      });

      const down = computeLineVariance('87500000', '100000000');
      expect(down).toEqual({
        prior: '100000000',
        deltaVnd: '-12500000',
        deltaPct: '-12.50',
        direction: 'down',
        material: true,
      });
    });

    it('returns deltaPct = null when prior === 0 (zero-prior edge cases)', () => {
      const fromZeroUp = computeLineVariance('5000000', '0');
      expect(fromZeroUp).toEqual({
        prior: '0',
        deltaVnd: '5000000',
        deltaPct: null,
        direction: 'up',
        material: true,
      });

      const fromZeroSmall = computeLineVariance('500000', '0');
      expect(fromZeroSmall).toEqual({
        prior: '0',
        deltaVnd: '500000',
        deltaPct: null,
        direction: 'up',
        material: false,
      });

      const bothZero = computeLineVariance('0', '0');
      expect(bothZero).toEqual({
        prior: '0',
        deltaVnd: '0',
        deltaPct: null,
        direction: 'flat',
        material: false,
      });
    });

    it('handles negative-to-positive, positive-to-negative, and negative-to-negative transitions', () => {
      // Loss (-10,000,000) swung to profit (+5,000,000): delta = +15,000,000, pct = +150.00%
      const negToPos = computeLineVariance('5000000', '-10000000');
      expect(negToPos).toEqual({
        prior: '-10000000',
        deltaVnd: '15000000',
        deltaPct: '150.00',
        direction: 'up',
        material: true,
      });

      // Profit (+10,000,000) swung to loss (-5,000,000): delta = -15,000,000, pct = -150.00%
      const posToNeg = computeLineVariance('-5000000', '10000000');
      expect(posToNeg).toEqual({
        prior: '10000000',
        deltaVnd: '-15000000',
        deltaPct: '-150.00',
        direction: 'down',
        material: true,
      });

      // Loss deepened (-10,000,000 -> -15,000,000): delta = -5,000,000, pct = -50.00%
      const negDeeper = computeLineVariance('-15000000', '-10000000');
      expect(negDeeper).toEqual({
        prior: '-10000000',
        deltaVnd: '-5000000',
        deltaPct: '-50.00',
        direction: 'down',
        material: true,
      });

      // Loss shrank (-10,000,000 -> -4,000,000): delta = +6,000,000, pct = +60.00%
      const negImproved = computeLineVariance('-4000000', '-10000000');
      expect(negImproved).toEqual({
        prior: '-10000000',
        deltaVnd: '6000000',
        deltaPct: '60.00',
        direction: 'up',
        material: true,
      });
    });

    it('preserves exact decimal.js precision for large VND and HALF_UP 2-decimal rounding', () => {
      // 1 / 3 = 33.3333...% -> 33.33%; 2 / 3 = 66.6666...% -> 66.67%
      expect(computeLineVariance('4000000000000', '3000000000000').deltaPct).toBe('33.33');
      expect(computeLineVariance('5000000000000', '3000000000000').deltaPct).toBe('66.67');
      // Large 15-digit VND amount without float drift
      const huge = computeLineVariance('9007199254740995', '9007199254740992');
      expect(huge.deltaVnd).toBe('3');
      expect(huge.deltaPct).toBe('0.00');
      expect(huge.material).toBe(false);
    });

    it('applies both amount and percent materiality thresholds strictly', () => {
      // Large VND (+5,000,000) but small percent (+5.00% < 10%) -> not material
      const smallPct = computeLineVariance('105000000', '100000000');
      expect(smallPct.deltaVnd).toBe('5000000');
      expect(smallPct.deltaPct).toBe('5.00');
      expect(smallPct.material).toBe(false);

      // Large percent (+50.00%) but small VND (+500,000 < 1,000,000) -> not material
      const smallAmt = computeLineVariance('1500000', '1000000');
      expect(smallAmt.deltaVnd).toBe('500000');
      expect(smallAmt.deltaPct).toBe('50.00');
      expect(smallAmt.material).toBe(false);

      // Exact boundary: +1,000,000 on 10,000,000 = +10.00% -> material
      const boundary = computeLineVariance('11000000', '10000000', {
        minAmountVnd: STATEMENT_VARIANCE_MIN_AMOUNT_VND,
        minPercent: '10',
      });
      expect(boundary.material).toBe(true);
    });
  });

  describe('rankTopMovers & buildStatementsVariance', () => {
    it('ranks top P&L and Balance Sheet material movers deterministically under TT133', () => {
      const b02Lines = [
        { code: '01', label: 'Doanh thu bán hàng', amount: '200000000', total: false },
        { code: '02', label: 'Giảm trừ doanh thu', amount: '0', total: false },
        { code: '10', label: 'Doanh thu thuần', amount: '200000000', total: true },
        { code: '11', label: 'Giá vốn hàng bán', amount: '120000000', total: false },
        { code: '20', label: 'Lợi nhuận gộp', amount: '80000000', total: true },
        { code: '24', label: 'Chi phí quản lý kinh doanh', amount: '35000000', total: false },
        { code: '30', label: 'Lợi nhuận thuần HĐKD', amount: '45000000', total: true },
        { code: '50', label: 'Lợi nhuận trước thuế', amount: '45000000', total: true },
        { code: '51', label: 'Thuế TNDN', amount: '0', total: false },
        { code: '60', label: 'Lợi nhuận sau thuế', amount: '45000000', total: true },
      ];
      const b02Prior = {
        '01': '150000000',
        '02': '0',
        '10': '150000000',
        '11': '90000000',
        '20': '60000000',
        '24': '20000000',
        '30': '40000000',
        '50': '40000000',
        '51': '0',
        '60': '40000000',
      };

      const b01Lines = [
        { code: '110', label: 'Tiền và tương đương tiền', amount: '90000000', total: false },
        { code: '131', label: 'Phải thu của khách hàng', amount: '70000000', total: false },
        { code: '130', label: 'Các khoản phải thu', amount: '70000000', total: true },
        { code: '141', label: 'Hàng tồn kho', amount: '40000000', total: false },
        { code: '140', label: 'Hàng tồn kho', amount: '40000000', total: true },
        { code: '200', label: 'TỔNG CỘNG TÀI SẢN', amount: '200000000', total: true },
        { code: '311', label: 'Phải trả người bán', amount: '55000000', total: false },
        { code: '316', label: 'Vay và nợ thuê tài chính', amount: '30000000', total: false },
        { code: '300', label: 'NỢ PHẢI TRẢ', amount: '85000000', total: true },
        { code: '500', label: 'TỔNG CỘNG NGUỒN VỐN', amount: '200000000', total: true },
      ];
      const b01Prior = {
        '110': '50000000', // +40M (+80%)
        '131': '40000000', // +30M (+75%)
        '130': '40000000',
        '141': '60000000', // -20M (-33.33%)
        '140': '60000000',
        '200': '150000000',
        '311': '30000000', // +25M (+83.33%)
        '316': '0', // +30M (new)
        '300': '30000000',
        '500': '150000000',
      };

      const variance = buildStatementsVariance({
        regime: 'tt133',
        b01Lines,
        b01StartOfYearAmounts: b01Prior,
        b02Lines,
        b02LastYearAmounts: b02Prior,
        b02PreviousAmounts: b02Prior,
      });

      expect(variance.topMovers.b02Basis).toBe('previous');
      // B02 excludes duplicate '01' (deductions 02 == 0) and subtotals '30'/'50' (tax 51 == 0)
      expect(variance.topMovers.b02.map((m) => m.code)).toEqual(['10', '11', '20', '24', '60']);
      expect(variance.topMovers.b02[0]?.category).toBe('revenue');
      expect(variance.topMovers.b02[1]?.category).toBe('cogs');
      expect(variance.topMovers.b02[2]?.category).toBe('margin');
      expect(variance.topMovers.b02[3]?.category).toBe('operating_expense');
      expect(variance.topMovers.b02[4]?.category).toBe('profit');

      // B01 excludes structural totals (200/300/500/130/140); tie at 30M breaks by isNew (316 before 131)
      expect(variance.topMovers.b01.map((m) => m.code)).toEqual(['110', '316', '131', '311', '141']);
      expect(variance.topMovers.b01[0]?.category).toBe('cash');
      expect(variance.topMovers.b01[1]?.category).toBe('loans');
      expect(variance.topMovers.b01[1]?.isNew).toBe(true);
      expect(variance.topMovers.b01[2]?.category).toBe('receivables');
      expect(variance.topMovers.b01[3]?.category).toBe('payables');
      expect(variance.topMovers.b01[4]?.category).toBe('inventory');

      // Combined top 5 across B02 & B01: 10 (+50M), 110 (+40M), 316 (+30M new), 11 (+30M +33.33%), 131 (+30M +75%)
      // Wait: tie at 30M: 316 is isNew -> first; then 131 (+75%) before 11 (+33.33%)!
      expect(variance.topMovers.combined.map((m) => `${m.statement}:${m.code}`)).toEqual([
        'b02:10',
        'b01:110',
        'b01:316',
        'b01:131',
        'b02:11',
      ]);
    });

    it('maps TT99 selling/admin operating expenses, fixed assets, biological assets, and short-term loans categories', () => {
      expect(statementMoverCategory('b02', '25', 'tt99')).toBe('operating_expense');
      expect(statementMoverCategory('b02', '26', 'tt99')).toBe('operating_expense');
      expect(statementMoverCategory('b01', '321', 'tt99')).toBe('loans');
      expect(statementMoverCategory('b01', '151', 'tt133')).toBe('fixed_assets');
      expect(statementMoverCategory('b01', '151', 'tt99')).toBe('other');
      expect(statementMoverCategory('b01', '225', 'tt99')).toBe('fixed_assets');
      expect(statementMoverCategory('b01', '229', 'tt99')).toBe('fixed_assets');
      expect(statementMoverCategory('b03', '01', 'tt133')).toBe('cash_flow');

      // 17-digit deltaVnd from opposing 16-digit signed balances validates cleanly under zDeltaMoney
      const hugeSwing = computeLineVariance('6000000000000000', '-6000000000000000');
      expect(hugeSwing.deltaVnd).toBe('12000000000000000');
      expect(zDeltaMoney.safeParse(hugeSwing.deltaVnd).success).toBe(true);

      const map = computeStatementVarianceMap(
        [{ code: '25', amount: '25000000' }],
        { '25': '10000000' },
      );
      const ranked = rankTopMovers('b02', [{ code: '25', label: 'Chi phí bán hàng', amount: '25000000', total: false }], map, 'tt99');
      expect(ranked).toHaveLength(1);
      expect(ranked[0]?.category).toBe('operating_expense');
    });
  });

  describe('GL drilldown rule expansion & account attribution parity', () => {
    it('expands B02 formula line 10 (Net Revenue) and matches buildB02 to the dong', () => {
      const expanded = expandStatementLineRules(B02_LINES, '10');
      expect(expanded).not.toBeNull();
      expect(collectDisjointPrefixes(expanded!.rules)).toEqual(['511']);

      const entries: ReportEntry[] = [
        {
          legalEntityId: 'le-1',
          entryDate: '2026-07-10',
          currency: 'VND',
          reversal: false,
          lines: [
            { accountCode: '131', partyId: 'p1', debit: '110000000', credit: '0' },
            { accountCode: '5111', partyId: null, debit: '0', credit: '100000000' },
            { accountCode: '33311', partyId: null, debit: '0', credit: '10000000' },
          ],
        },
        {
          legalEntityId: 'le-1',
          entryDate: '2026-07-15',
          currency: 'VND',
          reversal: false,
          lines: [
            { accountCode: '5111', partyId: null, debit: '12000000', credit: '0' },
            { accountCode: '131', partyId: 'p1', debit: '0', credit: '12000000' },
          ],
        },
      ];
      const report = buildB02(entries, 'le-1', '2026-07-01', '2026-07-31', 'VND', B02_LINES);
      const line10Amount = report.lines.find((l) => l.code === '10')?.amount;

      const rawRows: RawAccountBalanceRow[] = [
        { accountCode: '5111', partyId: null, reversal: false, debit: '12000000', credit: '100000000' },
      ];
      const byAccount = evaluateRulesByAccount('b02', expanded!.rules, rawRows);
      expect(byAccount.get('5111')?.toFixed()).toBe(line10Amount);
      expect(line10Amount).toBe('88000000');
    });

    it('respects B01 byParty split on 131 (receivable vs customer advance) and contra sign on 150', () => {
      const entries: ReportEntry[] = [
        {
          legalEntityId: 'le-1',
          entryDate: '2026-07-05',
          currency: 'VND',
          reversal: false,
          lines: [
            { accountCode: '131', partyId: 'cust-a', debit: '50000000', credit: '10000000' }, // net +40M -> line 131
            { accountCode: '131', partyId: 'cust-b', debit: '0', credit: '15000000' }, // net -15M -> line 312
            { accountCode: '2111', partyId: null, debit: '100000000', credit: '0' },
            { accountCode: '2141', partyId: null, debit: '0', credit: '20000000' },
          ],
        },
      ];
      const b01 = buildB01(entries, 'le-1', '2026-07-31', 'VND');

      const exp131 = expandStatementLineRules(B01_LINES, '131')!;
      const raw131: RawAccountBalanceRow[] = [
        { accountCode: '131', partyId: 'cust-a', reversal: false, debit: '50000000', credit: '10000000' },
        { accountCode: '131', partyId: 'cust-b', reversal: false, debit: '0', credit: '15000000' },
      ];
      const acct131 = evaluateRulesByAccount('b01', exp131.rules, raw131);
      expect(acct131.get('131')?.toFixed()).toBe(b01.lines.find((l) => l.code === '131')?.amount);
      expect(acct131.get('131')?.toFixed()).toBe('40000000');

      const exp150 = expandStatementLineRules(B01_LINES, '150')!;
      const raw150: RawAccountBalanceRow[] = [
        { accountCode: '2111', partyId: null, reversal: false, debit: '100000000', credit: '0' },
        { accountCode: '2141', partyId: null, reversal: false, debit: '0', credit: '20000000' },
      ];
      const acct150 = evaluateRulesByAccount('b01', exp150.rules, raw150);
      expect(acct150.get('2111')?.toFixed()).toBe('100000000');
      expect(acct150.get('2141')?.toFixed()).toBe('-20000000');
      expect(acct150.get('2111')!.plus(acct150.get('2141')!).toFixed()).toBe(
        b01.lines.find((l) => l.code === '150')?.amount,
      );
    });

    it('handles TT99 B02 skipEntriesTouching and B01 forward formulas', () => {
      const exp02 = expandStatementLineRules(B02_LINES_TT99, '02')!;
      expect(exp02.rules).toHaveLength(2);
      const skipKey = JSON.stringify(['521']);
      const allRows: RawAccountBalanceRow[] = [
        { accountCode: '521', partyId: null, reversal: false, debit: '5000000', credit: '5000000' },
        { accountCode: '5111', partyId: null, reversal: false, debit: '5000000', credit: '0' },
      ];
      const nonTouchingRows: RawAccountBalanceRow[] = [];
      const acct02 = evaluateRulesByAccount('b02', exp02.rules, allRows, new Map([[skipKey, nonTouchingRows]]));
      // Only 521 debit (5,000,000) counts; closing entry Dr 511 / Cr 521 is skipped!
      expect(acct02.get('521')?.toFixed()).toBe('5000000');
      expect(acct02.get('5111')).toBeUndefined();

      const exp100 = expandStatementLineRules(B01_LINES_TT99, '100');
      expect(exp100).not.toBeNull();
      expect(collectDisjointPrefixes(exp100!.rules)).toContain('111');
      expect(collectDisjointPrefixes(exp100!.rules)).toContain('131');
    });

    it('attributes B03 direct cash flow entries to counterpart accounts matching buildB03Direct', () => {
      const cashEntries: CashFlowEntry[] = [
        {
          entryId: 'e-sale-receipt',
          reversal: false,
          lines: [
            { accountCode: '1121', debit: '55000000', credit: '0' },
            { accountCode: '131', debit: '0', credit: '55000000' },
          ],
        },
        {
          entryId: 'e-supplier-pay',
          reversal: false,
          lines: [
            { accountCode: '331', debit: '30000000', credit: '0' },
            { accountCode: '1121', debit: '0', credit: '30000000' },
          ],
        },
      ];
      const b03 = buildB03Direct('10000000', cashEntries);
      const c1 = classifyB03EntryContributions(cashEntries[0]!);
      expect(c1).toEqual([
        {
          code: '01',
          amount: '55000000',
          accountContributions: [{ accountCode: '131', amount: '55000000' }],
        },
      ]);
      expect(b03.lines.find((l) => l.code === '01')?.amount).toBe('55000000');

      const c2 = classifyB03EntryContributions(cashEntries[1]!);
      expect(c2).toEqual([
        {
          code: '02',
          amount: '-30000000',
          accountContributions: [{ accountCode: '331', amount: '-30000000' }],
        },
      ]);
      expect(b03.lines.find((l) => l.code === '02')?.amount).toBe('-30000000');

      // Equal-weight rounding parity: Dr 112 101, Dr 642 99, Cr 341 100, Cr 511 100 -> 51 to code 33, 50 to code 01
      const tiedEntry: CashFlowEntry = {
        entryId: 'e-tied-rounding',
        reversal: false,
        lines: [
          { accountCode: '1121', debit: '101', credit: '0' },
          { accountCode: '6422', debit: '99', credit: '0' },
          { accountCode: '3411', debit: '0', credit: '100' },
          { accountCode: '5111', debit: '0', credit: '100' },
        ],
      };
      const tiedB03 = buildB03Direct('0', [tiedEntry]);
      const tiedContribs = classifyB03EntryContributions(tiedEntry);
      const byCode = new Map(tiedContribs.map((c) => [c.code, c.amount]));
      expect(byCode.get('33')).toBe(tiedB03.lines.find((l) => l.code === '33')?.amount);
      expect(byCode.get('01')).toBe(tiedB03.lines.find((l) => l.code === '01')?.amount);
      expect(byCode.get('33')).toBe('51');
      expect(byCode.get('01')).toBe('50');
    });
  });

  describe('voucher label formatting (zero raw UUID exposure)', () => {
    it('formats invoice, cash voucher, and fallback labels without ever exposing raw UUIDs', () => {
      const invoiceLabel = formatDrilldownVoucherLabel({
        invoiceSeries: '1C26TAA',
        invoiceNumber: '0000123',
        voucherType: null,
        voucherNumber: null,
        sourceType: 'finance.purchase_document',
      });
      expect(invoiceLabel).toBe('1C26TAA-0000123');
      expect(UUID_RE.test(invoiceLabel)).toBe(false);

      const cashLabel = formatDrilldownVoucherLabel({
        invoiceSeries: null,
        invoiceNumber: null,
        voucherType: 'cash_payment',
        voucherNumber: 7,
        sourceType: 'finance.cash_voucher',
      });
      expect(UUID_RE.test(cashLabel)).toBe(false);
      expect(cashLabel.length).toBeGreaterThan(2);

      const poisonedInvoiceLabel = formatDrilldownVoucherLabel({
        invoiceSeries: null,
        invoiceNumber: '11111111-1111-4111-8111-111111111111',
        voucherType: null,
        voucherNumber: null,
        sourceType: 'finance.purchase_document',
      });
      expect(poisonedInvoiceLabel).toBe('Hóa đơn');
      expect(UUID_RE.test(poisonedInvoiceLabel)).toBe(false);

      const manualLabel = formatDrilldownVoucherLabel({
        invoiceSeries: null,
        invoiceNumber: null,
        voucherType: null,
        voucherNumber: null,
        sourceType: 'finance.journal_voucher',
      });
      expect(manualLabel).toBe('Bút toán tổng hợp');
      expect(drilldownSourceKind('finance.journal_voucher')).toBe('manual');
      expect(drilldownSourceKind('hr.payroll.post')).toBe('payroll');

      expect(
        sanitizeDrilldownDescription('22222222-2222-4222-8222-222222222222', manualLabel),
      ).toBe(manualLabel);
      expect(sanitizeDrilldownDescription('  ', manualLabel)).toBe(manualLabel);
      expect(sanitizeDrilldownDescription('Thu tiền khách hàng tháng 7', manualLabel)).toBe(
        'Thu tiền khách hàng tháng 7',
      );
    });
  });

  describe('TT99 B02 521 single-counting parity via asEntries touches_521 & 366-day cap constant (#11044)', () => {
    it('excludes 511 debits from 521-touching closing entries while keeping direct 511 returns and mixed 511 credits', () => {
      expect(STATEMENT_DRILLDOWN_MAX_SPAN_DAYS).toBe(366);
      const rows: BalanceRow[] = [
        // Regular sales on 5111 (not touching 521): Cr 50M + direct return Dr 1M
        { account_code: '5111', party_id: null, reversal: false, debit: '1000000', credit: '50000000', touches_521: false },
        // Closing entry Dr 5111 5M / Cr 5211 5M plus mixed sale credit 10M on same entry (touches_521 = true)
        { account_code: '5111', party_id: null, reversal: false, debit: '5000000', credit: '10000000', touches_521: true },
        // Revenue deduction Dr 5211 5M and closing Cr 5211 5M
        { account_code: '5211', party_id: null, reversal: false, debit: '5000000', credit: '5000000', touches_521: false },
      ];
      const report = buildB02(
        asEntries(rows, '2026-07-01', 'le-tt99'),
        'le-tt99',
        '2026-07-01',
        '2026-09-30',
        'VND',
        B02_LINES_TT99,
      );
      const byCode = new Map(report.lines.map((l) => [l.code, l.amount]));
      // Line 01: 50M + 10M = 60M; Line 02: 5M (5211 Dr) + 1M (non-521-touching 5111 Dr) = 6M (NOT 11M!); Line 10 = 54M.
      expect(byCode.get('01')).toBe('60000000');
      expect(byCode.get('02')).toBe('6000000');
      expect(byCode.get('10')).toBe('54000000');
      expect(report.unmapped).toEqual([]);
    });
  });
});
