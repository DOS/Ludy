// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests of the VAT-cut transition screening (#14427): the window, the late spike, the dates across the end, the invoices that need evidence and the findings.
import { describe, expect, it } from 'vitest';
import {
  VAT_CUT_INVOICES_PER_FINDING,
  findVatCutSpike,
  needsVatCutEvidence,
  vatCutBaselineMonths,
  vatCutDateAcross,
  vatCutFindings,
  vatCutGroup,
  vatCutReport,
  vatCutWindow,
  type VatCutMonthSales,
  type VatCutTransitionFacts,
} from '../src/domain/vat-cut-transition.ts';

const END = '2026-12-31';
const month = (m: string, lateCount: number, lateValue: string, monthCount = lateCount + 1): VatCutMonthSales => ({ month: m, monthCount, lateCount, lateValue });
const usual = [month('2026-09', 4, '40000000'), month('2026-10', 5, '50000000'), month('2026-11', 6, '60000000')];

describe('VAT-cut transition window', () => {
  it('starts with the last month of the reduced rate, read from the rate periods', () => {
    expect(vatCutWindow('2026-11')).toBeNull();
    expect(vatCutWindow('2026-12')).toEqual({ stage: 'before', endDate: END });
    expect(vatCutWindow('2027-01')).toEqual({ stage: 'after', endDate: END });
    expect(vatCutWindow('2027-02')).toEqual({ stage: 'later', endDate: END });
    expect(vatCutBaselineMonths(END)).toEqual(['2026-09', '2026-10', '2026-11']);
  });
});

describe('late spike', () => {
  it('compares the same half of the month with the average of the months before', () => {
    expect(findVatCutSpike([...usual, month('2026-12', 7, '150000000')], END)).toEqual({
      lateCount: 7,
      lateValue: '150000000',
      baselineMonths: 3,
      baselineCount: '5',
      baselineValue: '50000000',
    });
  });

  it('is found on the number of invoices alone', () => {
    expect(findVatCutSpike([...usual, month('2026-12', 15, '60000000')], END)).toMatchObject({ lateCount: 15 });
    expect(findVatCutSpike([...usual, month('2026-12', 14, '60000000')], END)).toBeNull();
  });

  it('stays quiet just under twice the average, and for a small business whose increase is small', () => {
    expect(findVatCutSpike([...usual, month('2026-12', 7, '99999999')], END)).toBeNull();
    const small = [month('2026-10', 1, '1000000'), month('2026-11', 1, '1000000')];
    expect(findVatCutSpike([...small, month('2026-12', 3, '9000000')], END)).toBeNull();
  });

  it('needs two active months to compare with, and counts an active month with no late sale as zero', () => {
    const december = month('2026-12', 9, '900000000');
    expect(findVatCutSpike([december], END)).toBeNull();
    expect(findVatCutSpike([month('2026-11', 4, '40000000'), december], END)).toBeNull();
    expect(findVatCutSpike([month('2026-10', 0, '0', 3), month('2026-11', 4, '40000000'), december], END)).toMatchObject({ baselineMonths: 2, baselineCount: '2', baselineValue: '20000000' });
    expect(findVatCutSpike(usual, END)).toBeNull();
  });
});

describe('dates across the end', () => {
  const invoice = (invoiceDate: string, dates: Partial<Record<'saleDate' | 'firstDelivery' | 'lastDelivery', string>> = {}) => ({
    invoiceDate,
    saleDate: null,
    firstDelivery: null,
    lastDelivery: null,
    ...dates,
  });

  it('finds a sale or a delivery on the other side, in either direction', () => {
    expect(vatCutDateAcross(invoice('2026-12-31', { firstDelivery: '2027-01-01', lastDelivery: '2027-01-03' }), END)).toBe('2027-01-01');
    expect(vatCutDateAcross(invoice('2026-12-30', { firstDelivery: '2026-12-29', lastDelivery: '2027-01-02' }), END)).toBe('2027-01-02');
    expect(vatCutDateAcross(invoice('2027-01-01', { saleDate: '2026-12-31' }), END)).toBe('2026-12-31');
  });

  it('says nothing when the dates are on one side or unknown', () => {
    expect(vatCutDateAcross(invoice('2026-12-31', { saleDate: '2026-12-01', firstDelivery: '2026-12-31', lastDelivery: '2026-12-31' }), END)).toBeNull();
    expect(vatCutDateAcross(invoice('2027-01-01', { firstDelivery: '2027-01-01' }), END)).toBeNull();
    expect(vatCutDateAcross(invoice('2027-01-01'), END)).toBeNull();
  });
});

describe('invoices that need evidence', () => {
  it('are the high-value ones of the half-months on each side of the end', () => {
    const asks = (invoiceDate: string, total: string) => needsVatCutEvidence({ invoiceDate, total }, END);
    expect(asks('2026-12-16', '20000000')).toBe(true);
    expect(asks('2027-01-15', '20000000')).toBe(true);
    expect(asks('2026-12-31', '19999999')).toBe(false);
    expect(asks('2026-12-15', '90000000')).toBe(false);
    expect(asks('2027-01-16', '90000000')).toBe(false);
  });
});

describe('findings', () => {
  const row = (id: string, total: string, relatedDate: string | null = null) => ({ id, series: 'C27TAA', number: id, invoiceDate: '2027-01-05', counterparty: 'Khách A', total, relatedDate });
  const facts = (over: Partial<VatCutTransitionFacts> = {}): VatCutTransitionFacts => ({
    window: { stage: 'after', endDate: END },
    spike: null,
    rateAfterEnd: vatCutGroup('vat_cut_rate_after_end', []),
    timing: vatCutGroup('vat_cut_timing_mismatch', []),
    missingEvidence: vatCutGroup('vat_cut_missing_evidence', []),
    truncated: false,
    ...over,
  });

  it('are none for clean facts', () => {
    expect(vatCutFindings(facts())).toEqual([]);
    expect(vatCutReport(facts())).toEqual({ stage: 'after', endDate: END, spike: null, invoices: [], truncated: false });
  });

  it('weigh a spike least, since it can be ordinary, and an 8% invoice after the end most', () => {
    const spike = { lateCount: 7, lateValue: '150000000', baselineMonths: 3, baselineCount: '5', baselineValue: '50000000' };
    const found = vatCutFindings(
      facts({
        spike,
        rateAfterEnd: vatCutGroup('vat_cut_rate_after_end', [row('1', '108000')]),
        timing: vatCutGroup('vat_cut_timing_mismatch', [row('2', '200000', '2026-12-30')]),
        missingEvidence: vatCutGroup('vat_cut_missing_evidence', [row('3', '20000000')]),
      }),
    );
    expect(found).toEqual([
      { code: 'vat_cut_late_spike', severity: 'low', count: 7, amount: '150000000' },
      { code: 'vat_cut_rate_after_end', severity: 'high', count: 1, amount: '108000' },
      { code: 'vat_cut_timing_mismatch', severity: 'medium', count: 1, amount: '200000' },
      { code: 'vat_cut_missing_evidence', severity: 'medium', count: 1, amount: '20000000' },
    ]);
  });

  it('count every invoice, list the largest, and add amounts exactly', () => {
    const rows = Array.from({ length: VAT_CUT_INVOICES_PER_FINDING + 5 }, (_, i) => row(String(i + 1), `${i + 1}.1`));
    const group = vatCutGroup('vat_cut_rate_after_end', rows);
    expect(group.count).toBe(25);
    expect(group.total).toBe('327.5');
    expect(group.invoices).toHaveLength(VAT_CUT_INVOICES_PER_FINDING);
    expect(group.invoices[0]).toMatchObject({ reference: 'C27TAA 25', amount: '25.1' });
    expect(vatCutGroup('vat_cut_rate_after_end', [row('1', '-500')]).total).toBe('500');
  });
});
