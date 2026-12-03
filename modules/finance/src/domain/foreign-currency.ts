// Foreign-currency invoices booked in VND (#918). TT133 books are kept in VND at the rate of the transaction: the
// invoice's own exchange rate (TGia of an e-invoice XML), or the rate the accountant enters for an invoice read without
// one. Every amount is converted and rounded half up to whole dong; the totals are converted first and the parts are
// fitted to them, so the entry balances and the parts always add up to the totals:
//   - subtotal and VAT are each converted, and the total is their sum;
//   - each line is converted, and the rounding difference against the converted subtotal goes to the line with the
//     largest amount (the first of them on a tie);
//   - the invoice's VAT table is fitted the same way to the converted subtotal of its rows and to the converted VAT.
// Exchange differences on payment (515, 635) are not booked here.
import { isInflow, type OpenForeignInvoice, type VoucherFxSettlement, type VoucherType } from '@ludy/kernel-contract';
import { Decimal, money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { AMOUNT_LIMIT, AMOUNT_SCALE, CURRENCY_MINOR_UNITS, FX_RATE_LIMIT, FX_RATE_SCALE, MoneyError, canonical, parseDecimal, roundToCurrency } from './money.ts';

export const BOOK_CURRENCY = 'VND';
export const FX_GAIN_ACCOUNT = '515';
export const FX_LOSS_ACCOUNT = '635';
const MAX_VND_TOTAL = '999999999999999';

export type FxSettlementErrorCode =
  | 'NOT_FOREIGN_CURRENCY'
  | 'INVALID_FOREIGN_AMOUNT'
  | 'INVALID_FX_RATE'
  | 'OVER_SETTLED'
  | 'AMOUNT_TOO_SMALL'
  | 'AMOUNT_TOO_LARGE';

export class FxSettlementError extends Error {
  readonly code: FxSettlementErrorCode;
  constructor(code: FxSettlementErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'FxSettlementError';
    this.code = code;
  }
}

// A rate as a positive decimal within the fx rate scale, or MoneyError INVALID_FX_RATE.
export function checkRate(rate: string): DecimalValue {
  const r = parseDecimal(rate);
  if (!r.isPositive() || r.isZero() || r.decimalPlaces() > FX_RATE_SCALE || r.abs().greaterThanOrEqualTo(FX_RATE_LIMIT)) {
    throw new MoneyError('INVALID_FX_RATE', `rate must be positive with at most ${FX_RATE_SCALE} decimals, got ${rate}`);
  }
  return r;
}

export function toDong(amount: Money, rate: DecimalValue): DecimalValue {
  return roundToCurrency(money(amount).times(rate), BOOK_CURRENCY);
}

// Each value converted, then the difference against target added to the value of the largest magnitude.
export function fitted(values: readonly Money[], rate: DecimalValue, target: DecimalValue): Money[] {
  const converted = values.map((v) => toDong(v, rate));
  if (converted.length === 0) return [];
  const diff = converted.reduce((acc, v) => acc.minus(v), target);
  if (!diff.isZero()) {
    let largest = 0;
    converted.forEach((v, i) => {
      if (v.abs().greaterThan(converted[largest]!.abs())) largest = i;
    });
    converted[largest] = converted[largest]!.plus(diff);
  }
  return converted.map(canonical);
}

// A unit price in VND, kept to 4 decimals like other amounts.
export function unitPriceToDong(unitPrice: Money | null, rate: DecimalValue): Money | null {
  return unitPrice === null ? null : canonical(money(unitPrice).times(rate).toDecimalPlaces(4, Decimal.ROUND_HALF_UP));
}

export interface ForeignAmounts {
  currency: string;
  rate: Money;
  subtotal: Money;
  vatTotal: Money;
  total: Money;
}

export interface ConvertibleInvoice<L> {
  currency: string;
  subtotal: Money;
  vatTotal: Money;
  total: Money;
  lines: L[];
  taxBreakdown?: Array<{ rate: string; taxableAmount: Money; vatAmount: Money }> | undefined;
}

// The invoice in VND: lines (their signed amount as `amountOf` reads it, written back with `withAmount`), totals and
// VAT table, with the original currency, rate and totals.
export function convertInvoice<L extends { unitPrice: Money | null }, I extends ConvertibleInvoice<L>>(
  invoice: I,
  rateText: string,
  amountOf: (line: L) => Money,
  withAmount: (line: L, amount: Money) => L,
): { invoice: I; foreign: ForeignAmounts } {
  const rate = checkRate(rateText);
  const subtotal = toDong(invoice.subtotal, rate);
  const vat = toDong(invoice.vatTotal, rate);
  const amounts = fitted(invoice.lines.map(amountOf), rate, subtotal);
  const lines = invoice.lines.map((line, i) => ({ ...withAmount(line, amounts[i]!), unitPrice: unitPriceToDong(line.unitPrice, rate) }));
  const rows = invoice.taxBreakdown;
  let taxBreakdown = rows;
  if (rows && rows.length > 0) {
    const taxableTarget = toDong(canonical(rows.reduce((acc, r) => acc.plus(money(r.taxableAmount)), money(0))), rate);
    const taxable = fitted(rows.map((r) => r.taxableAmount), rate, taxableTarget);
    const vats = fitted(rows.map((r) => r.vatAmount), rate, vat);
    taxBreakdown = rows.map((r, i) => ({ ...r, taxableAmount: taxable[i]!, vatAmount: vats[i]! }));
  }
  return {
    invoice: {
      ...invoice,
      subtotal: canonical(subtotal),
      vatTotal: canonical(vat),
      total: canonical(subtotal.plus(vat)),
      lines,
      ...(taxBreakdown ? { taxBreakdown } : {}),
    },
    foreign: {
      currency: invoice.currency.toUpperCase(),
      rate: canonical(rate),
      subtotal: invoice.subtotal,
      vatTotal: invoice.vatTotal,
      total: invoice.total,
    },
  };
}

// The original amount and rate as an entry's description shows them: "USD 400, tỷ giá 25450".
export function foreignNote(foreign: Pick<ForeignAmounts, 'currency' | 'rate' | 'total'>): string {
  return `${foreign.currency} ${canonical(money(foreign.total))}, tỷ giá ${canonical(money(foreign.rate))}`;
}

// Validates the settled foreign-currency amount and computes book VND cleared on 131/331, paid VND on 111/112,
// and realized FX difference posted to 515 (gain) or 635 (loss) under TT133 Article 52 (#963).
export function computeFxSettlement(params: {
  voucherType: VoucherType;
  invoice: Pick<OpenForeignInvoice, 'documentId' | 'series' | 'number' | 'currency' | 'bookRate' | 'foreignTotal' | 'bookTotal' | 'settledForeign' | 'settledBookVnd'>;
  foreignAmount: string;
  settlementRate: string;
}): VoucherFxSettlement {
  const { voucherType, invoice, foreignAmount, settlementRate } = params;
  const currency = invoice.currency.trim().toUpperCase();
  if (currency === BOOK_CURRENCY || !/^[A-Z]{3}$/.test(currency)) {
    throw new FxSettlementError('NOT_FOREIGN_CURRENCY', `document ${invoice.documentId} is not in a foreign currency`);
  }
  let bookRate: DecimalValue;
  let payRate: DecimalValue;
  try {
    bookRate = checkRate(invoice.bookRate);
    payRate = checkRate(settlementRate);
  } catch (error) {
    if (error instanceof MoneyError) throw new FxSettlementError('INVALID_FX_RATE', error.message);
    throw error;
  }
  let paidForeign: DecimalValue;
  try {
    paidForeign = parseDecimal(foreignAmount);
  } catch (error) {
    if (error instanceof MoneyError) throw new FxSettlementError('INVALID_FOREIGN_AMOUNT', error.message);
    throw error;
  }
  const maxForeignScale = Math.max(CURRENCY_MINOR_UNITS[currency] ?? AMOUNT_SCALE, parseDecimal(invoice.foreignTotal).decimalPlaces());
  if (!paidForeign.isPositive() || paidForeign.isZero() || paidForeign.decimalPlaces() > maxForeignScale || paidForeign.abs().greaterThanOrEqualTo(AMOUNT_LIMIT)) {
    throw new FxSettlementError('INVALID_FOREIGN_AMOUNT', `foreign amount must be positive with at most ${maxForeignScale} decimals`);
  }

  const remainingForeign = money(invoice.foreignTotal).minus(money(invoice.settledForeign));
  const remainingBookVnd = money(invoice.bookTotal).minus(money(invoice.settledBookVnd));
  if (remainingForeign.lessThanOrEqualTo(0) || remainingBookVnd.lessThanOrEqualTo(0)) {
    throw new FxSettlementError('OVER_SETTLED', `document ${invoice.documentId} has no remaining balance to settle`);
  }
  if (paidForeign.greaterThan(remainingForeign)) {
    throw new FxSettlementError('OVER_SETTLED', `foreign amount ${canonical(paidForeign)} exceeds remaining ${canonical(remainingForeign)}`);
  }

  const paidVnd = toDong(canonical(paidForeign), payRate);
  if (paidVnd.lessThanOrEqualTo(0)) {
    throw new FxSettlementError('AMOUNT_TOO_SMALL', 'settled VND amount must be at least 1 VND');
  }
  if (paidVnd.greaterThan(MAX_VND_TOTAL)) {
    throw new FxSettlementError('AMOUNT_TOO_LARGE', 'settled VND amount exceeds maximum');
  }

  let bookVnd: DecimalValue;
  if (paidForeign.equals(remainingForeign)) {
    // Full or final installment clears the exact remaining book VND on 131/331 so no 1-dong rounding residue stays.
    bookVnd = remainingBookVnd;
  } else {
    // Partial installment always reserves at least 1 VND of book balance so subsequent installments can close cleanly.
    if (remainingBookVnd.lessThanOrEqualTo(1)) {
      throw new FxSettlementError('OVER_SETTLED', `remaining book VND for document ${invoice.documentId} must remain at least 1 VND until final payment`);
    }
    const rawBook = toDong(canonical(paidForeign), bookRate);
    const maxPartialBook = remainingBookVnd.minus(1);
    bookVnd = rawBook.greaterThan(maxPartialBook) ? maxPartialBook : rawBook;
  }
  if (bookVnd.lessThanOrEqualTo(0)) {
    throw new FxSettlementError('AMOUNT_TOO_SMALL', 'book VND amount must be at least 1 VND');
  }
  if (bookVnd.greaterThan(MAX_VND_TOTAL)) {
    throw new FxSettlementError('AMOUNT_TOO_LARGE', 'book VND amount exceeds maximum');
  }

  const diff = paidVnd.minus(bookVnd);
  const fxDiffVnd = canonical(diff.abs());
  const inflow = isInflow(voucherType);
  const fxDiffAccount = diff.isZero()
    ? null
    : inflow
      ? diff.isPositive()
        ? FX_GAIN_ACCOUNT
        : FX_LOSS_ACCOUNT
      : diff.isPositive()
        ? FX_LOSS_ACCOUNT
        : FX_GAIN_ACCOUNT;

  return {
    documentId: invoice.documentId.toLowerCase(),
    invoiceSeries: invoice.series,
    invoiceNumber: invoice.number,
    currency,
    foreignAmount: canonical(paidForeign),
    bookRate: canonical(bookRate),
    settlementRate: canonical(payRate),
    bookVnd: canonical(bookVnd),
    paidVnd: canonical(paidVnd),
    fxDiffAccount,
    fxDiffVnd,
  };
}
