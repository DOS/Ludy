import { describe, expect, it } from 'vitest';
import {
  checkRate,
  computeFxSettlement,
  convertInvoice,
  fitted,
  foreignNote,
  FX_GAIN_ACCOUNT,
  FX_LOSS_ACCOUNT,
  FxSettlementError,
  toDong,
} from '../src/domain/foreign-currency.ts';

interface Line {
  amount: string;
  unitPrice: string | null;
}

const convert = (invoice: { subtotal: string; vatTotal: string; total: string; lines: Line[]; taxBreakdown?: Array<{ rate: string; taxableAmount: string; vatAmount: string }> }, rate: string) =>
  convertInvoice<Line, typeof invoice & { currency: string }>(
    { ...invoice, currency: 'usd' },
    rate,
    (l) => l.amount,
    (l, amount) => ({ ...l, amount }),
  );

describe('foreign-currency invoices booked in VND (#918)', () => {
  it('converts every amount at the rate, rounded half up to whole dong', () => {
    expect(toDong('100.5', checkRate('25450.5')).toFixed()).toBe('2557775');
    expect(toDong('0.01', checkRate('25450')).toFixed()).toBe('255');
    expect(toDong('0.02', checkRate('24.98')).toFixed()).toBe('0');
  });

  it('fits the lines to the converted subtotal, putting the difference on the largest line, the first of a tie', () => {
    // Three lines of 0.01 USD at 25,450: each 254.5 rounds to 255 (765), while 0.03 USD is 763.5, so 764.
    expect(fitted(['0.01', '0.01', '0.01'], checkRate('25450'), toDong('0.03', checkRate('25450')))).toEqual(['254', '255', '255']);
    expect(fitted(['5', '-1', '10'], checkRate('3'), toDong('14', checkRate('3')))).toEqual(['15', '-3', '30']);
    expect(fitted([], checkRate('3'), toDong('0', checkRate('3')))).toEqual([]);
  });

  it('keeps the entry balanced: lines add up to the subtotal, the VAT table to the VAT, and the total is their sum', () => {
    const { invoice, foreign } = convert(
      {
        subtotal: '100.03',
        vatTotal: '10.01',
        total: '110.04',
        lines: [
          { amount: '33.34', unitPrice: '33.34' },
          { amount: '33.34', unitPrice: '16.67' },
          { amount: '33.35', unitPrice: null },
        ],
        taxBreakdown: [
          { rate: '10%', taxableAmount: '66.68', vatAmount: '6.67' },
          { rate: '10%', taxableAmount: '33.35', vatAmount: '3.34' },
        ],
      },
      '25450.5',
    );
    const sum = (values: string[]) => values.reduce((a, v) => a + Number(v), 0);
    expect(invoice.subtotal).toBe(toDong('100.03', checkRate('25450.5')).toFixed());
    expect(sum(invoice.lines.map((l) => l.amount))).toBe(Number(invoice.subtotal));
    expect(sum((invoice.taxBreakdown ?? []).map((r) => r.vatAmount))).toBe(Number(invoice.vatTotal));
    expect(Number(invoice.total)).toBe(Number(invoice.subtotal) + Number(invoice.vatTotal));
    expect(invoice.lines.map((l) => l.unitPrice)).toEqual(['848519.67', '424259.835', null]);
    expect(foreign).toEqual({ currency: 'USD', rate: '25450.5', subtotal: '100.03', vatTotal: '10.01', total: '110.04' });
    expect(foreignNote(foreign)).toBe('USD 110.04, tỷ giá 25450.5');
  });

  it('refuses a rate that is not positive or has too many decimals', () => {
    for (const rate of ['0', '-1', '1.12345678901', 'abc']) expect(() => checkRate(rate), rate).toThrow();
    expect(checkRate('0.0000000001').toFixed()).toBe('0.0000000001');
  });
});

describe('computeFxSettlement (#963)', () => {
  const docId = '0192f0c0-0000-7000-8000-000000000099';
  const invoice = (patch: Partial<Parameters<typeof computeFxSettlement>[0]['invoice']> = {}) => ({
    documentId: docId,
    series: 'C26TAA',
    number: '0000100',
    currency: 'USD',
    bookRate: '25000',
    foreignTotal: '100',
    bookTotal: '2500000',
    settledForeign: '0',
    settledBookVnd: '0',
    ...patch,
  });

  it('books FX loss on 635 when paying a vendor at a higher rate and FX gain on 515 when paying lower', () => {
    const loss = computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice(), foreignAmount: '100', settlementRate: '25500' });
    expect(loss).toEqual({
      documentId: docId,
      invoiceSeries: 'C26TAA',
      invoiceNumber: '0000100',
      currency: 'USD',
      foreignAmount: '100',
      bookRate: '25000',
      settlementRate: '25500',
      bookVnd: '2500000',
      paidVnd: '2550000',
      fxDiffAccount: FX_LOSS_ACCOUNT,
      fxDiffVnd: '50000',
    });

    const gain = computeFxSettlement({ voucherType: 'cash_payment', invoice: invoice(), foreignAmount: '100', settlementRate: '24800' });
    expect(gain).toMatchObject({
      bookVnd: '2500000',
      paidVnd: '2480000',
      fxDiffAccount: FX_GAIN_ACCOUNT,
      fxDiffVnd: '20000',
    });

    const exact = computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice(), foreignAmount: '100', settlementRate: '25000' });
    expect(exact).toMatchObject({ bookVnd: '2500000', paidVnd: '2500000', fxDiffAccount: null, fxDiffVnd: '0' });
  });

  it('books FX gain on 515 when collecting a customer at a higher rate and FX loss on 635 when collecting lower', () => {
    const gain = computeFxSettlement({ voucherType: 'bank_credit', invoice: invoice(), foreignAmount: '100', settlementRate: '25400' });
    expect(gain).toMatchObject({ bookVnd: '2500000', paidVnd: '2540000', fxDiffAccount: FX_GAIN_ACCOUNT, fxDiffVnd: '40000' });

    const loss = computeFxSettlement({ voucherType: 'cash_receipt', invoice: invoice(), foreignAmount: '100', settlementRate: '24900' });
    expect(loss).toMatchObject({ bookVnd: '2500000', paidVnd: '2490000', fxDiffAccount: FX_LOSS_ACCOUNT, fxDiffVnd: '10000' });
  });

  it('clears the exact remaining book VND on the final partial installment so no rounding residue stays on 131/331', () => {
    // 0.03 USD at 25,450 booked = round(763.5) = 764 VND.
    const base = invoice({ foreignTotal: '0.03', bookRate: '25450', bookTotal: '764' });
    // First installment 0.01 USD at book rate rounds to 255 VND; second 0.01 USD rounds to 255 VND; final 0.01 USD clears 764 - 510 = 254 VND.
    const first = computeFxSettlement({ voucherType: 'bank_debit', invoice: base, foreignAmount: '0.01', settlementRate: '25500' });
    expect(first).toMatchObject({ bookVnd: '255', paidVnd: '255', fxDiffAccount: null, fxDiffVnd: '0' });

    const second = computeFxSettlement({
      voucherType: 'bank_debit',
      invoice: { ...base, settledForeign: '0.01', settledBookVnd: '255' },
      foreignAmount: '0.01',
      settlementRate: '25500',
    });
    expect(second).toMatchObject({ bookVnd: '255', paidVnd: '255', fxDiffAccount: null, fxDiffVnd: '0' });

    const final = computeFxSettlement({
      voucherType: 'bank_debit',
      invoice: { ...base, settledForeign: '0.02', settledBookVnd: '510' },
      foreignAmount: '0.01',
      settlementRate: '25500',
    });
    expect(final).toMatchObject({ bookVnd: '254', paidVnd: '255', fxDiffAccount: FX_LOSS_ACCOUNT, fxDiffVnd: '1' });

    // Even if raw converted VND meets/exceeds remaining book VND before final settlement, at least 1 VND is reserved for remaining foreign balance.
    const reserved = computeFxSettlement({
      voucherType: 'bank_debit',
      invoice: { ...invoice(), foreignTotal: '10', bookRate: '25000', bookTotal: '100', settledForeign: '8', settledBookVnd: '90' },
      foreignAmount: '1',
      settlementRate: '25000',
    });
    expect(reserved).toMatchObject({ bookVnd: '9' });
    expect(() =>
      computeFxSettlement({
        voucherType: 'bank_debit',
        invoice: { ...invoice(), foreignTotal: '10', bookRate: '25000', bookTotal: '100', settledForeign: '8', settledBookVnd: '99' },
        foreignAmount: '1',
        settlementRate: '25000',
      }),
    ).toThrowError(FxSettlementError);
  });

  it('refuses over-settlement, invalid currency/amount/rate and sub-1-dong amounts cleanly', () => {
    expect(() =>
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice({ settledForeign: '80', settledBookVnd: '2000000' }), foreignAmount: '25', settlementRate: '25000' }),
    ).toThrowError(FxSettlementError);
    try {
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice({ settledForeign: '80', settledBookVnd: '2000000' }), foreignAmount: '25', settlementRate: '25000' });
    } catch (e) {
      expect((e as FxSettlementError).code).toBe('OVER_SETTLED');
    }
    expect(() =>
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice({ currency: 'VND' }), foreignAmount: '10', settlementRate: '1' }),
    ).toThrowError(FxSettlementError);
    expect(() =>
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice(), foreignAmount: '1.234', settlementRate: '25000' }),
    ).toThrowError(FxSettlementError);
    expect(() =>
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice(), foreignAmount: '10', settlementRate: '0' }),
    ).toThrowError(FxSettlementError);
    expect(() =>
      computeFxSettlement({ voucherType: 'bank_debit', invoice: invoice({ foreignTotal: '0.02', bookRate: '24.98', bookTotal: '1' }), foreignAmount: '0.01', settlementRate: '20' }),
    ).toThrowError(FxSettlementError);
  });
});
