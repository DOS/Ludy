// SPDX-License-Identifier: AGPL-3.0-only
// The one line-totals rule (docs/plan/crm-quotes.md 4.4, #2693): a quote line and an e-invoice draft line are computed by the
// same function, so a quote total equals the total of the invoice made from it. Decimal strings in, decimal strings out, never
// a JS number. Each line is quantity x unit price x (1 - discount / 100) rounded half up to the whole dong, its VAT the rate of
// that amount rounded half up; the totals are the sums of the rounded lines, so a document adds up as printed.
import { money, toMoney } from './money.ts';
import { parseVatRate } from './vat-rate.ts';

type Decimal = ReturnType<typeof money>;

// The VAT rates a line may carry: 0, 5, 8 and 10 percent, not subject to tax (KCT), not declared (KKKNT), and another rate
// written KHAC:<ratio>. Which rate is valid on which date is the e-invoice checks' rule, not this list's.
export const LINE_VAT_PERCENTS = ['0', '5', '8', '10'] as const;

// The rate as it is written on the invoice ('10%', 'KCT'), or null for one that is not allowed.
export function normalizeVatRate(raw: string): string | null {
  const parsed = parseVatRate(raw);
  if (parsed.kind === 'exempt') return parsed.code;
  if (parsed.kind === 'percent') {
    const percent = parsed.percent.toFixed();
    return (LINE_VAT_PERCENTS as readonly string[]).includes(percent) ? `${percent}%` : null;
  }
  if (parsed.kind === 'other') return parsed.percent ? `KHAC:${parsed.percent.toFixed()}%` : null;
  return null;
}

export function ratePercent(rate: string): Decimal {
  const parsed = parseVatRate(rate);
  return parsed.kind === 'exempt' || parsed.kind === 'unknown' ? money(0) : (parsed.percent ?? money(0));
}

export interface LineTotalsInput {
  quantity: string;
  unitPrice: string;
  // Percent off the line, 0 to 100; omitted means none.
  discountPercent?: string | undefined;
  vatRate: string;
  // Currency minor units (0 for VND/JPY/KRW, 2 for USD/EUR/SGD, up to 4); omitted defaults to 0 (whole dong).
  minorUnits?: number | undefined;
}

export interface LineTotals {
  vatRate: string;
  amount: string;
  vatAmount: string;
}

const UNSIGNED_DECIMAL = /^\d+(?:\.\d+)?$/;
const SIGNED_DECIMAL = /^-?\d+(?:\.\d+)?$/;

function parseLineDecimal(value: string, field: 'quantity' | 'unitPrice' | 'discountPercent' | 'amount' | 'vatAmount', allowNegative: boolean): Decimal {
  if (typeof value !== 'string') throw new RangeError(`Invalid ${field}: expected a decimal string`);
  const trimmed = value.trim();
  const pattern = allowNegative ? SIGNED_DECIMAL : UNSIGNED_DECIMAL;
  if (trimmed === '' || !pattern.test(trimmed)) throw new RangeError(`Invalid ${field}: ${value}`);
  return money(trimmed);
}

// Strict line-totals calculation: rejects empty, malformed, or out-of-range numeric inputs instead of silently returning zero.
// Unit price may be negative for adjusting e-invoices (#2504); quantity must be non-negative; discountPercent must be in [0, 100].
export function computeLineTotals(line: LineTotalsInput): LineTotals {
  const rate = normalizeVatRate(line.vatRate) ?? line.vatRate;
  const quantity = parseLineDecimal(line.quantity, 'quantity', false);
  const unitPrice = parseLineDecimal(line.unitPrice, 'unitPrice', true);
  const discount = line.discountPercent === undefined ? money(0) : parseLineDecimal(line.discountPercent, 'discountPercent', false);
  if (discount.greaterThan(100)) throw new RangeError(`Invalid discountPercent: ${line.discountPercent}`);
  const scale = line.minorUnits ?? 0;
  if (!Number.isInteger(scale) || scale < 0 || scale > 4) throw new RangeError(`Invalid minorUnits: ${line.minorUnits}`);
  const gross = quantity.times(unitPrice);
  const amount = gross.times(money(100).minus(discount)).dividedBy(100).toDecimalPlaces(scale);
  const vat = amount.times(ratePercent(rate)).dividedBy(100).toDecimalPlaces(scale);
  return { vatRate: rate, amount: toMoney(amount), vatAmount: toMoney(vat) };
}

// Explicit non-throwing variant for live-typing UI previews and draft validation checks.
// Returns null when any numeric field is empty, malformed, or out of range; server/domain persistence paths must call computeLineTotals.
export function tryComputeLineTotals(line: LineTotalsInput): LineTotals | null {
  try {
    return computeLineTotals(line);
  } catch {
    return null;
  }
}

export interface DocumentTotals {
  subtotal: string;
  vatAmount: string;
  total: string;
}

// The document's totals from lines already computed (the sum of the rounded lines).
export function sumLineTotals(lines: readonly { amount: string; vatAmount: string }[]): DocumentTotals {
  const subtotal = lines.reduce((acc, l) => acc.plus(parseLineDecimal(l.amount, 'amount', true)), money(0));
  const vat = lines.reduce((acc, l) => acc.plus(parseLineDecimal(l.vatAmount, 'vatAmount', true)), money(0));
  return { subtotal: toMoney(subtotal), vatAmount: toMoney(vat), total: toMoney(subtotal.plus(vat)) };
}
