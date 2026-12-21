// SPDX-License-Identifier: AGPL-3.0-only
// Multi-invoice bank reconciliation (#9176): open amounts, 1-N and N-1 suggestions, the checks of an edited allocation and
// the voucher lines, all in decimal strings.
import { describe, expect, it } from 'vitest';
import {
  ALLOCATIONS_PER_VOUCHER_MAX,
  allocationProblems,
  exactSubset,
  fitOf,
  layOpenInvoices,
  openInvoices,
  suggestManyToOne,
  suggestOneToMany,
  unallocatedOf,
  voucherLinesFor,
  type MultiMatchInvoiceRow,
} from '../src/domain/bank-multi-match.ts';

const inv = (id: string, date: string, total: string): MultiMatchInvoiceRow => ({ id, series: 'C26T', number: id, date, total });

describe('openInvoices', () => {
  it('lays the balance over the invoices newest first and returns the open ones oldest first', () => {
    const open = openInvoices('6500000', [inv('3', '2026-09-20', '5000000'), inv('1', '2026-09-01', '2000000'), inv('2', '2026-09-10', '3000000')]);
    expect(open.map((i) => [i.id, i.open])).toEqual([
      ['2', '1500000'],
      ['3', '5000000'],
    ]);
  });

  it('keeps decimal precision and returns nothing for a zero or negative balance', () => {
    expect(openInvoices('0.3', [inv('1', '2026-09-01', '0.1'), inv('2', '2026-09-02', '0.2')]).map((i) => i.open)).toEqual(['0.1', '0.2']);
    expect(openInvoices('0', [inv('1', '2026-09-01', '100')])).toEqual([]);
    expect(openInvoices('-5', [inv('1', '2026-09-01', '100')])).toEqual([]);
  });

  it('takes what a receipt already settled of an invoice by name off it before laying the rest', () => {
    // Two invoices of 100 and 200; the newer one was paid by name, so the balance of 100 is the older one.
    const open = openInvoices('100', [inv('1', '2026-09-01', '100'), { ...inv('2', '2026-09-02', '200'), settled: '200' }]);
    expect(open.map((i) => [i.id, i.open])).toEqual([['1', '100']]);
  });

  it('breaks a date tie by id, so the result never depends on the read order', () => {
    const a = openInvoices('150', [inv('a', '2026-09-01', '100'), inv('b', '2026-09-01', '100')]);
    const b = openInvoices('150', [inv('b', '2026-09-01', '100'), inv('a', '2026-09-01', '100')]);
    expect(a).toEqual(b);
    expect(a.map((i) => [i.id, i.open])).toEqual([
      ['a', '50'],
      ['b', '100'],
    ]);
  });

  it('tracks remaining unallocated balance across pages when newer invoices are already settled (#9291)', () => {
    // Newest page has only named/FX-settled invoices while party balance is still 300 -> remainingBalance stays 300.
    const page1 = layOpenInvoices('300', [
      { ...inv('4', '2026-09-04', '200'), settled: '200' },
      { ...inv('3', '2026-09-03', '150'), settled: '150' },
    ]);
    expect(page1.invoices).toEqual([]);
    expect(page1.remainingBalance).toBe('300');

    // Next older page covers 250 and leaves 50 still unallocated.
    const page2 = layOpenInvoices(page1.remainingBalance, [
      inv('2', '2026-09-02', '100'),
      inv('1', '2026-09-01', '150'),
    ]);
    expect(page2.invoices.map((i) => [i.id, i.open])).toEqual([
      ['1', '150'],
      ['2', '100'],
    ]);
    expect(page2.remainingBalance).toBe('50');

    // Once balance is fully covered, remainingBalance drops to 0.
    const page3 = layOpenInvoices(page2.remainingBalance, [inv('0', '2026-08-31', '200')]);
    expect(page3.invoices.map((i) => [i.id, i.open])).toEqual([['0', '50']]);
    expect(page3.remainingBalance).toBe('0');
  });
});

describe('1-N: one transfer over several invoices', () => {
  const open = openInvoices('10000000', [inv('1', '2026-09-01', '2200000'), inv('2', '2026-09-10', '3300000'), inv('3', '2026-09-20', '4500000')]);

  it('finds an exact set of whole invoices', () => {
    expect(exactSubset('6700000', open)?.map((i) => i.id)).toEqual(['1', '3']);
    const s = suggestOneToMany({ id: 'L', amount: '5500000' }, open);
    expect(s.fit).toBe('exact');
    expect(s.allocations).toEqual([
      { bankLineId: 'L', invoiceId: '1', amount: '2200000' },
      { bankLineId: 'L', invoiceId: '2', amount: '3300000' },
    ]);
  });

  it('pays the oldest first and the last one in part when no exact set exists', () => {
    const s = suggestOneToMany({ id: 'L', amount: '4000000' }, open);
    expect(s.fit).toBe('partial');
    expect(s.allocations.map((a) => [a.invoiceId, a.amount])).toEqual([
      ['1', '2200000'],
      ['2', '1800000'],
    ]);
    expect(unallocatedOf([{ id: 'L', amount: '4000000' }], s.allocations)).toEqual([{ bankLineId: 'L', amount: '0' }]);
  });

  it('leaves what no invoice takes unallocated, and suggests nothing without open invoices', () => {
    const s = suggestOneToMany({ id: 'L', amount: '12000000' }, open);
    expect(unallocatedOf([{ id: 'L', amount: '12000000' }], s.allocations)).toEqual([{ bankLineId: 'L', amount: '2000000' }]);
    expect(suggestOneToMany({ id: 'L', amount: '100' }, [])).toEqual({ fit: 'none', allocations: [] });
  });

  it('never puts more invoices on one voucher than it can hold', () => {
    const many = openInvoices('1000', Array.from({ length: 30 }, (_, i) => inv(String(i).padStart(2, '0'), `2026-09-${String(i + 1).padStart(2, '0')}`, '1')));
    // 30 invoices of 1 each but a balance of 1000 means all 30 are open; a line of 25 cannot be one exact set of at most 4.
    const s = suggestOneToMany({ id: 'L', amount: '25' }, many);
    expect(s.allocations.length).toBe(ALLOCATIONS_PER_VOUCHER_MAX);
  });
});

describe('N-1: several transfers over one invoice', () => {
  const open = openInvoices('9000000', [inv('1', '2026-09-01', '3000000'), inv('2', '2026-09-10', '6000000')]);

  it('picks the invoice whose open amount the transfers close exactly', () => {
    const s = suggestManyToOne(
      [
        { id: 'L1', amount: '2000000' },
        { id: 'L2', amount: '4000000' },
      ],
      open,
    );
    expect(s.fit).toBe('exact');
    expect(s.allocations).toEqual([
      { bankLineId: 'L1', invoiceId: '2', amount: '2000000' },
      { bankLineId: 'L2', invoiceId: '2', amount: '4000000' },
    ]);
  });

  it('takes the oldest invoice that holds a partial settlement, and none that would be over-allocated', () => {
    expect(suggestManyToOne([{ id: 'L1', amount: '1000000' }, { id: 'L2', amount: '1000000' }], open)).toMatchObject({ fit: 'partial', allocations: [{ invoiceId: '1' }, { invoiceId: '1' }] });
    expect(suggestManyToOne([{ id: 'L1', amount: '5000000' }, { id: 'L2', amount: '5000000' }], open)).toEqual({ fit: 'none', allocations: [] });
  });
});

describe('allocationProblems', () => {
  const open = openInvoices('5000000', [inv('1', '2026-09-01', '2000000'), inv('2', '2026-09-10', '3000000')]);
  const lines = [{ id: 'L1', amount: '2500000' }];

  it('accepts an allocation within the line and the invoices, case-insensitively', () => {
    expect(allocationProblems(lines, open, [{ bankLineId: 'l1', invoiceId: '1', amount: '2000000' }, { bankLineId: 'L1', invoiceId: '2', amount: '500000' }])).toEqual([]);
  });

  it('refuses over-allocation of a line or an invoice, unknown ids and duplicates', () => {
    expect(allocationProblems(lines, open, [{ bankLineId: 'L1', invoiceId: '2', amount: '2500001' }])).toEqual(['LINE_OVER_ALLOCATED']);
    expect(allocationProblems([{ id: 'L1', amount: '9000000' }], open, [{ bankLineId: 'L1', invoiceId: '1', amount: '2000001' }])).toEqual(['INVOICE_OVER_ALLOCATED']);
    expect(allocationProblems(lines, open, [{ bankLineId: 'X', invoiceId: '9', amount: '1' }])).toEqual(['UNKNOWN_LINE', 'UNKNOWN_INVOICE']);
    expect(allocationProblems(lines, open, [{ bankLineId: 'L1', invoiceId: '1', amount: '1' }, { bankLineId: 'L1', invoiceId: '1', amount: '1' }])).toEqual(['DUPLICATE_ALLOCATION']);
  });

  it('refuses two lines that together over-allocate one invoice (N-1)', () => {
    const two = [{ id: 'L1', amount: '2000000' }, { id: 'L2', amount: '2000000' }];
    expect(allocationProblems(two, open, [{ bankLineId: 'L1', invoiceId: '1', amount: '2000000' }, { bankLineId: 'L2', invoiceId: '1', amount: '1' }])).toEqual(['INVOICE_OVER_ALLOCATED']);
  });
});

describe('voucherLinesFor', () => {
  const open = openInvoices('5000000', [inv('1', '2026-09-01', '2000000'), inv('2', '2026-09-10', '3000000')]);

  it('makes one 131 line per invoice paid and one for the rest, adding up to the line (money in)', () => {
    const out = voucherLinesFor({ id: 'L1', amount: '6000000' }, true, open, [
      { bankLineId: 'L1', invoiceId: '1', amount: '2000000' },
      { bankLineId: 'L1', invoiceId: '2', amount: '3000000' },
      { bankLineId: 'OTHER', invoiceId: '2', amount: '1' },
    ]);
    expect(out).toEqual([
      { account: '131', amount: '2000000', memo: 'Thu tiền hóa đơn C26T1' },
      { account: '131', amount: '3000000', memo: 'Thu tiền hóa đơn C26T2' },
      { account: '131', amount: '1000000', memo: 'Khách hàng trả trước, chưa gắn hóa đơn' },
    ]);
  });

  it('uses 331 for money out and adds no rest line when the line is fully allocated', () => {
    expect(voucherLinesFor({ id: 'L1', amount: '2000000' }, false, open, [{ bankLineId: 'L1', invoiceId: '1', amount: '2000000' }])).toEqual([
      { account: '331', amount: '2000000', memo: 'Trả tiền hóa đơn C26T1' },
    ]);
  });
});

describe('fitOf', () => {
  const open = openInvoices('5000000', [inv('1', '2026-09-01', '2000000'), inv('2', '2026-09-10', '3000000')]);
  it('is exact only when every line is used and every invoice touched is closed', () => {
    const lines = [{ id: 'L', amount: '5000000' }];
    expect(fitOf(lines, open, [])).toBe('none');
    expect(fitOf(lines, open, [{ bankLineId: 'L', invoiceId: '1', amount: '2000000' }, { bankLineId: 'L', invoiceId: '2', amount: '3000000' }])).toBe('exact');
    expect(fitOf(lines, open, [{ bankLineId: 'L', invoiceId: '1', amount: '2000000' }])).toBe('partial');
    expect(fitOf([{ id: 'L', amount: '2500000' }], open, [{ bankLineId: 'L', invoiceId: '2', amount: '2500000' }])).toBe('partial');
  });
});
