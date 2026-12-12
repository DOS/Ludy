// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic 2026-12-31 vs 2027-01-01 VAT 8% expiry boundary and money-safety smoke tests (Audit #8165 Section C, #8282):
// verifies clean transition across VAT rate lookup, sales e-invoice drafting, e-invoice correction rate proposals,
// VAT return periods and Form 01/GTGT indicators, reduced-rate worksheet, marketplace settlement VAT, and order handoff verification.
import { describe, expect, it } from 'vitest';
import type { SalesOrderHandoff } from '@ludy/kernel-contract';
import {
  REDUCED_RATE_PERIODS,
  computeLineTotals,
  enterpriseCheckDigit,
  money,
  reducedRateApplies,
  reducedRateRunEnd,
  salesVatRatesOn,
  toMoney,
} from '@ludy/l10n-vn';
import { checkDraft, computeDraft, type DraftInput } from '../src/domain/einvoice-draft.ts';
import { correctionRateReason, proposeCorrectionRate, proposeCorrectionRates, reducedEnd } from '../src/domain/einvoice-correction-rate.ts';
import { reducedRateWorksheet } from '../src/domain/reduced-rate-appendix.ts';
import { documentVatByRate, form01Indicators, previousVatPeriods, sideTotals, vatPeriod } from '../src/domain/vat-return.ts';
import { reducedRateOutsideDays } from '../src/marketplace-settlement-vat.ts';
import { verifyHandoff } from '../src/order-handoff.ts';

const PREFIX = '010010910';
const VALID_TAX_CODE = `${PREFIX}${enterpriseCheckDigit(PREFIX)}`;
const SERIES_ID = '00000000-0000-4000-8000-000000000001';
const ORDER_ID = '00000000-0000-4000-8000-000000000010';
const ENTITY_ID = '00000000-0000-4000-8000-000000000020';

const makeDraft = (extra: Partial<DraftInput> = {}): DraftInput => ({
  date: '2026-12-31',
  saleDate: null,
  lateReason: null,
  currency: 'VND',
  seriesId: SERIES_ID,
  buyer: { kind: 'business', taxCode: VALID_TAX_CODE, name: 'Công ty Mua Thử', address: '1 Phố Thử, Hà Nội', email: null, identity: null },
  lines: [{ description: 'Dịch vụ phần mềm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '8%' }],
  ...extra,
});

const makeHandoff = (
  lineOverride: Partial<SalesOrderHandoff['lines'][number]> = {},
  totalsOverride: Partial<Pick<SalesOrderHandoff, 'subtotal' | 'vatAmount' | 'total'>> = {},
): SalesOrderHandoff => {
  const amount = lineOverride.amount ?? '1000000';
  const vatAmount = lineOverride.vatAmount ?? '80000';
  const total = toMoney(money(amount).plus(money(vatAmount)));
  return {
    orderId: ORDER_ID,
    orderNumber: 'DH-2026-0099',
    orderDate: '2026-12-31',
    legalEntityId: ENTITY_ID,
    currency: 'VND',
    buyer: { kind: 'business', name: 'Công ty Mua Thử', taxCode: VALID_TAX_CODE, address: '1 Phố Thử', email: null },
    lines: [
      {
        lineNo: 1,
        kind: 'item',
        stockItemId: null,
        description: 'Hàng A',
        unit: 'cái',
        quantity: '1',
        unitPrice: '1000000',
        discountPercent: '0',
        discountAmount: '0',
        amount,
        vatRate: '8%',
        vatAmount,
        ...lineOverride,
      },
    ],
    subtotal: totalsOverride.subtotal ?? amount,
    vatAmount: totalsOverride.vatAmount ?? vatAmount,
    total: totalsOverride.total ?? total,
  };
};

describe('VAT 8% expiry boundary: 2026-12-31 vs 2027-01-01 (#8282)', () => {
  it('switches reduced-rate lookup cleanly between 2026-12-31 (active) and 2027-01-01 (expired)', () => {
    expect(REDUCED_RATE_PERIODS.at(-1)?.to).toBe('2026-12-31');
    expect(reducedEnd()).toBe('2026-12-31');

    expect(reducedRateApplies('2026-12-31')).toBe(true);
    expect(reducedRateRunEnd('2026-12-31')).toBe('2026-12-31');
    expect(salesVatRatesOn('2026-12-31')).toEqual(['0%', '5%', '8%', '10%', 'KCT', 'KKKNT']);

    expect(reducedRateApplies('2027-01-01')).toBe(false);
    expect(reducedRateRunEnd('2027-01-01')).toBeNull();
    expect(salesVatRatesOn('2027-01-01')).toEqual(['0%', '5%', '10%', 'KCT', 'KKKNT']);
  });

  it('validates sales e-invoice drafts cleanly across 2026-12-31 and 2027-01-01', () => {
    // 2026-12-31: 8% is allowed and totals compute deterministically via decimal.js.
    const lastDay = makeDraft({ date: '2026-12-31' });
    const lastDayComputed = computeDraft(lastDay.lines);
    expect([lastDayComputed.subtotal, lastDayComputed.vatAmount, lastDayComputed.total]).toEqual(['3000000', '240000', '3240000']);
    expect(checkDraft(lastDay, lastDayComputed, '2026-12-31')).toEqual([]);

    // 2027-01-01: 8% is refused with LINE_VAT_RATE_REDUCED_OUTSIDE_PERIOD (no crash, no silent rewrite).
    const firstDayEight = makeDraft({ date: '2027-01-01' });
    const firstDayEightComputed = computeDraft(firstDayEight.lines);
    expect([firstDayEightComputed.subtotal, firstDayEightComputed.vatAmount, firstDayEightComputed.total]).toEqual(['3000000', '240000', '3240000']);
    expect(checkDraft(firstDayEight, firstDayEightComputed, '2027-01-01')).toEqual([{ field: 'lines.1.vatRate', code: 'LINE_VAT_RATE_REDUCED_OUTSIDE_PERIOD' }]);

    // 2027-01-01: reverting to 10% passes with zero issues and exact totals.
    const firstDayTen = makeDraft({
      date: '2027-01-01',
      lines: [{ description: 'Dịch vụ phần mềm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%' }],
    });
    const firstDayTenComputed = computeDraft(firstDayTen.lines);
    expect([firstDayTenComputed.subtotal, firstDayTenComputed.vatAmount, firstDayTenComputed.total]).toEqual(['3000000', '300000', '3300000']);
    expect(checkDraft(firstDayTen, firstDayTenComputed, '2027-01-01')).toEqual([]);

    // Sale on 2026-12-31 invoiced on 2027-01-04 (next working day after New Year holiday): 8% still valid by saleDate.
    const lateSaleFrom2026 = makeDraft({ date: '2027-01-04', saleDate: '2026-12-31' });
    expect(checkDraft(lateSaleFrom2026, computeDraft(lateSaleFrom2026.lines), '2027-01-04')).toEqual([]);
  });

  it('transitions e-invoice correction rate proposals cleanly on 2026-12-31 vs 2027-01-01', () => {
    const onLastDay = proposeCorrectionRate({ nature: 'amount_change', rate: '8%', originalDate: '2026-11-20', correctionDate: '2026-12-31' });
    expect(onLastDay).toEqual({ basis: 'correction_date', rate: '8%', reasonCode: 'amount_change_still_reduced' });

    const onFirstDay = proposeCorrectionRate({ nature: 'amount_change', rate: '8%', originalDate: '2026-11-20', correctionDate: '2027-01-01' });
    expect(onFirstDay).toEqual({ basis: 'correction_date', rate: '10%', reasonCode: 'amount_change_standard' });

    const wholeOnFirstDay = proposeCorrectionRates({ nature: 'amount_change', rates: ['8%', '10%'], originalDate: '2026-11-20', correctionDate: '2027-01-01' });
    expect(wholeOnFirstDay.changes).toEqual([{ from: '8%', to: '10%' }]);
    expect(correctionRateReason(wholeOnFirstDay, '2027-01-01')).toContain('01/01/2027');
    expect(correctionRateReason(wholeOnFirstDay, '2027-01-01')).toContain('31/12/2026');

    // Return of a 2026-12-31 invoice on 2027-01-01 keeps original 8%.
    const returnOnFirstDay = proposeCorrectionRate({ nature: 'return', rate: '8%', originalDate: '2026-12-31', correctionDate: '2027-01-01' });
    expect(returnOnFirstDay).toEqual({ basis: 'original', rate: '8%', reasonCode: 'kept_return' });
  });

  it('computes VAT periods, Form 01/GTGT indicators, and reduced-rate worksheet cleanly across 2026-12 and 2027-01', () => {
    expect(vatPeriod('2026-12')).toEqual({ period: '2026-12', kind: 'month', from: '2026-12-01', to: '2026-12-31' });
    expect(vatPeriod('2027-01')).toEqual({ period: '2027-01', kind: 'month', from: '2027-01-01', to: '2027-01-31' });
    expect(vatPeriod('2027-Q1')).toEqual({ period: '2027-Q1', kind: 'quarter', from: '2027-01-01', to: '2027-03-31' });
    expect(previousVatPeriods(vatPeriod('2027-01'))).toEqual(['2026-12', '2026-Q4']);
    expect(previousVatPeriods(vatPeriod('2027-Q1'))).toEqual(['2026-Q4', '2026-12']);

    const decLine = computeLineTotals({ quantity: '1', unitPrice: '1000000', vatRate: '8%' });
    const decDoc = documentVatByRate({ subtotal: decLine.amount, vatAmount: decLine.vatAmount, lines: [{ amount: decLine.amount, vatRate: '8%' }] });
    const decIndicators = form01Indicators(sideTotals([]), sideTotals([decDoc]));
    expect(decIndicators.find((i) => i.code === '32')?.amount).toBe('1000000');
    expect(decIndicators.find((i) => i.code === '33')?.amount).toBe('80000');

    const decWorksheet = reducedRateWorksheet([
      {
        issueDate: '2026-12-31',
        series: 'C26TAB',
        number: '100',
        partyName: 'Công ty A',
        rates: decDoc.rates,
        warnings: reducedRateApplies('2026-12-31') ? [] : ['reduced_rate_outside_period'],
      },
    ]);
    expect(decWorksheet).toMatchObject({ taxable: '1000000', reduced: '20000', outsidePeriod: 0 });
    expect(decWorksheet?.rows).toHaveLength(1);

    // 2027-01-01: an invoice mistakenly carrying 8% is flagged outside period and excluded from the 2% reduction worksheet without crashing.
    const janBadWorksheet = reducedRateWorksheet([
      {
        issueDate: '2027-01-01',
        series: 'C27TAB',
        number: '1',
        partyName: 'Công ty B',
        rates: decDoc.rates,
        warnings: reducedRateApplies('2027-01-01') ? [] : ['reduced_rate_outside_period'],
      },
    ]);
    expect(janBadWorksheet).toEqual({ rows: [], taxable: '0', reduced: '0', outsidePeriod: 1 });

    // 2027-01-01: a standard 10% invoice produces clean Form 01/GTGT indicators and no reduced-rate worksheet.
    const janLine = computeLineTotals({ quantity: '1', unitPrice: '1000000', vatRate: '10%' });
    const janDoc = documentVatByRate({ subtotal: janLine.amount, vatAmount: janLine.vatAmount, lines: [{ amount: janLine.amount, vatRate: '10%' }] });
    const janIndicators = form01Indicators(sideTotals([]), sideTotals([janDoc]));
    expect(janIndicators.find((i) => i.code === '32')?.amount).toBe('1000000');
    expect(janIndicators.find((i) => i.code === '33')?.amount).toBe('100000');
    expect(
      reducedRateWorksheet([
        { issueDate: '2027-01-01', series: 'C27TAB', number: '2', partyName: 'Công ty B', rates: janDoc.rates, warnings: [] },
      ]),
    ).toBeNull();
  });

  it('flags marketplace 8% deliveries starting 2027-01-01 while allowing 2026-12-31', () => {
    const eight = { method: 'deduction' as const, vatPercent: '8' };
    const ten = { method: 'deduction' as const, vatPercent: '10' };
    expect(reducedRateOutsideDays({ '2026-12-31': eight, '2027-01-01': ten })).toEqual([]);
    expect(reducedRateOutsideDays({ '2026-12-31': eight, '2027-01-01': eight })).toEqual(['2027-01-01']);
  });
});

describe('verifyHandoff rejects malformed numeric line amounts (#8282)', () => {
  it('accepts a valid order handoff payload', () => {
    expect(() => verifyHandoff(makeHandoff())).not.toThrow();
  });

  it.each([
    { quantity: 'abc', amount: '0', vatAmount: '0' },
    { quantity: '1.2.3', amount: '0', vatAmount: '0' },
    { quantity: 'NaN', amount: '0', vatAmount: '0' },
    { quantity: 'Infinity', amount: '0', vatAmount: '0' },
    { quantity: '', amount: '0', vatAmount: '0' },
    // Totals match the unvalidated arithmetic (-1 * 1,000,000 = -1,000,000; VAT -80,000; total -1,080,000) so rejection proves range enforcement.
    { quantity: '-1', amount: '-1000000', vatAmount: '-80000' },
    { unitPrice: 'abc', amount: '0', vatAmount: '0' },
    { unitPrice: '', amount: '0', vatAmount: '0' },
    // Totals match the unvalidated arithmetic (1,000,000 * (1 - 150%) = -500,000; VAT -40,000; total -540,000) so rejection proves discount range enforcement.
    { discountPercent: '150', amount: '-500000', vatAmount: '-40000' },
    { discountPercent: 'abc', amount: '0', vatAmount: '0' },
  ])('rejects malformed payload %j with ORDER_PAYLOAD_MISMATCH instead of silently zeroing', (override) => {
    expect(() => verifyHandoff(makeHandoff(override))).toThrow(/không khớp/i);
  });

  it('rejects blank top-level handoff totals even when line amounts sum to zero', () => {
    expect(() =>
      verifyHandoff(makeHandoff({ quantity: '0', amount: '0', vatAmount: '0' }, { subtotal: '', vatAmount: '0', total: '0' })),
    ).toThrow(/không khớp/i);
  });
});
