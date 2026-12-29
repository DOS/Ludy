// SPDX-License-Identifier: AGPL-3.0-only
// A product of the org as the start of an autopilot brief (#13676, plan docs/plan/ads-autopilot.md Slice 2). The drafter may only state figures the
// brief states, so the price goes in here, where the person sees and edits it. Plain text, never a model call, so it works with AI off.
import { ADS_REQUEST_BRIEF_MAX, type QuotePreset } from '@ludy/kernel-contract';
import { computeLineTotals, money, parseVatRate } from '@ludy/l10n-vn';
import { minorUnitsOf } from './vouchers.ts';

export type ProductForBrief = Pick<QuotePreset, 'name' | 'description' | 'unit' | 'unitPrice' | 'vatRate'>;

/**
 * What a customer pays for one unit: the template's price plus its VAT. A quote adds VAT on top of the template's price, and an ad has no such line,
 * so the bare price would promise less than the invoice asks. Null when the VAT rate cannot be read.
 */
export function customerPrice(product: Pick<ProductForBrief, 'unitPrice' | 'vatRate'>, currency: string): { amount: string; withVat: boolean } | null {
  const vat = parseVatRate(product.vatRate);
  if (vat.kind === 'unknown' || vat.percent === null) return null;
  try {
    const line = computeLineTotals({ quantity: '1', unitPrice: product.unitPrice, vatRate: product.vatRate, minorUnits: minorUnitsOf(currency) });
    const total = money(line.amount).plus(line.vatAmount);
    return total.greaterThan(0) ? { amount: total.toFixed(), withVat: vat.percent.greaterThan(0) } : null;
  } catch {
    return null;
  }
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** A formatted price as ads write it: "218.900đ", not "218.900 ₫". The drafter's figure check knows both spellings from this one, but not this one from the other. */
export function adPrice(formatted: string, currency: string): string {
  return currency.trim().toUpperCase() === 'VND' ? `${formatted.replace(/[₫\s]/g, '')}đ` : oneLine(formatted);
}

/**
 * The brief text of a product: its name first (the no-AI drafter makes the headline of the first sentence), then its price and description.
 * The price goes before the description because that drafter cuts a long brief to the platform's text limit.
 * The last sentence has no period of its own, because that drafter goes on after it with one.
 */
export function productBrief(product: Pick<ProductForBrief, 'name' | 'description'>, priceText: string | null): string {
  const name = oneLine(product.name);
  const description = oneLine(product.description);
  const parts = [name, priceText ? oneLine(priceText) : '', description.toLowerCase() === name.toLowerCase() ? '' : description];
  return parts.filter((part) => part !== '').map(sentence).join(' ').replace(/\.$/, '');
}

/**
 * The brief with `next` in the place of the text the picker wrote before, or after what the person typed when that text is not there any more.
 * Null when it does not fit: a brief cut in the middle could lose a digit of the price.
 */
export function briefWithProduct(brief: string, previous: string, next: string): string | null {
  const at = previous === '' ? -1 : brief.lastIndexOf(previous);
  const before = at < 0 ? brief : brief.slice(0, at);
  const after = at < 0 ? '' : brief.slice(at + previous.length);
  const result = [before, next, after].map((part) => part.trim()).filter((part) => part !== '').join('\n');
  return result.length <= ADS_REQUEST_BRIEF_MAX ? result : null;
}
