// SPDX-License-Identifier: AGPL-3.0-only
// The pure rules of finance.sales_order.settlement (#9130): what the drafted lines of an order are, and the order's state from its documents and what the aging still has open on them.
import { describe, expect, it } from 'vitest';
import { Decimal } from '@ludy/l10n-vn';
import { invoicedOf, settlementOf } from '../src/sales-order-settlement.ts';

describe('invoicedOf', () => {
  it('reads no line as none, no issued line as draft, every line issued as issued, and a mix as partly', () => {
    expect(invoicedOf(undefined)).toBe('none');
    expect(invoicedOf([])).toBe('none');
    expect(invoicedOf(['draft', 'pending', 'failed'])).toBe('draft');
    expect(invoicedOf(['issued', 'issued'])).toBe('issued');
    expect(invoicedOf(['issued', 'submitting'])).toBe('partly');
  });
});

describe('settlementOf', () => {
  it('is not invoiced with no document, whatever is open', () => {
    expect(settlementOf(0, new Decimal(0), [])).toEqual({ openAmount: '0', state: 'not_invoiced', dueDate: null });
  });

  it('is paid when nothing is left open on the documents', () => {
    expect(settlementOf(2, new Decimal('1500'), [])).toEqual({ openAmount: '0', state: 'paid', dueDate: null });
    expect(settlementOf(1, new Decimal('1500'), [{ amountDue: '0', dueDate: '2026-12-01', daysOverdue: 5 }])).toEqual({ openAmount: '0', state: 'paid', dueDate: null });
  });

  it('is unpaid when the whole is open and nothing is past due, partly paid when less is, and overdue when any open amount is past due', () => {
    expect(settlementOf(1, new Decimal('500'), [{ amountDue: '500', dueDate: '2026-12-26', daysOverdue: -10 }])).toEqual({ openAmount: '500', state: 'unpaid', dueDate: '2026-12-26' });
    expect(settlementOf(1, new Decimal('500'), [{ amountDue: '300.5', dueDate: '2026-12-26', daysOverdue: 0 }])).toEqual({ openAmount: '300.5', state: 'partly_paid', dueDate: '2026-12-26' });
    expect(
      settlementOf(2, new Decimal('1300'), [
        { amountDue: '500', dueDate: '2026-12-26', daysOverdue: -10 },
        { amountDue: '800', dueDate: '2026-11-16', daysOverdue: 30 },
      ]),
    ).toEqual({ openAmount: '1300', state: 'overdue', dueDate: '2026-11-16' });
  });

  it('exposes estimated and undatedAmount only when documents exist and undatedAmount is positive (#9257)', () => {
    expect(settlementOf(0, new Decimal(0), [], new Decimal('500'))).toEqual({ openAmount: '0', state: 'not_invoiced', dueDate: null });
    expect(settlementOf(1, new Decimal('500'), [{ amountDue: '500', dueDate: '2026-12-26', daysOverdue: -10 }], new Decimal('0'))).toEqual({
      openAmount: '500',
      state: 'unpaid',
      dueDate: '2026-12-26',
    });
    expect(settlementOf(1, new Decimal('500'), [{ amountDue: '500', dueDate: '2026-12-26', daysOverdue: -10 }], new Decimal('250.50'))).toEqual({
      openAmount: '500',
      state: 'unpaid',
      dueDate: '2026-12-26',
      estimated: true,
      undatedAmount: '250.5',
    });
    expect(settlementOf(1, new Decimal('500'), [], new Decimal('250'))).toEqual({
      openAmount: '0',
      state: 'paid',
      dueDate: null,
      estimated: true,
      undatedAmount: '250',
    });
  });
});
