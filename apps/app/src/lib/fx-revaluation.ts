// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet's pure helpers (#6896): the date it opens on, and the request built from what the user typed (one rate per currency, the balances the books cannot know, the invoices left out).
// Every amount stays a decimal string; the server validates again and decides (finance.fx.revaluation). Nothing here is stored.
import { CURRENCY_MINOR_UNITS, type FxRevaluationInput } from '@ludy/kernel-contract';
import { defaultCloseYear } from './year-end.ts';

// Foreign currencies excluding the org's book currency, in code order.
export function fxCurrenciesFor(bookCurrency?: string | null): readonly string[] {
  const normalized = typeof bookCurrency === 'string' && bookCurrency.trim() !== '' ? bookCurrency.trim().toUpperCase() : 'VND';
  return Object.keys(CURRENCY_MINOR_UNITS)
    .filter((c) => c !== normalized)
    .sort();
}

// Default foreign currencies for a VND book, in code order.
export const FX_CURRENCIES: readonly string[] = fxCurrenciesFor('VND');

// The reporting date the worksheet opens on: the last day of the year the year-end checklist is normally for.
export const defaultFxDate = (today: Date, fiscalYearEndMonth = 12): string => {
  const year = defaultCloseYear(today, fiscalYearEndMonth);
  return fiscalYearEndMonth === 12 ? `${year}-12-31` : `${year}-${String(fiscalYearEndMonth).padStart(2, '0')}-${new Date(Date.UTC(year, fiscalYearEndMonth, 0)).getUTCDate()}`;
};

const RATE = /^\d{1,13}(\.\d{1,10})?$/;
const FOREIGN = /^\d{1,16}(\.\d{1,4})?$/;
const WHOLE = /^-?\d{1,15}$/;
const DECIMAL_BOOK = /^-?\d{1,15}(\.\d{1,4})?$/;
const ACCOUNT = /^\d{3,8}$/;

/** A typed rate as the server takes it: a positive decimal with at most 10 decimals, or null. Spaces are dropped; a comma is not a decimal point here (the field says so). */
export function fxRate(text: string): string | null {
  const value = text.replace(/\s+/g, '');
  return RATE.test(value) && /[1-9]/.test(value) ? value : null;
}

/** A typed foreign balance: digits with up to 4 decimals after a dot. */
export const fxForeign = (text: string): string | null => {
  const value = text.replace(/\s+/g, '');
  return FOREIGN.test(value) ? value : null;
};

// ISO 4217 minor units for a book currency: defaults to VND (0) when omitted, uses CURRENCY_MINOR_UNITS via Object.hasOwn, and falls back to 2 decimals for unlisted codes.
export function fxMinorUnits(bookCurrency?: string | null): number {
  const code = typeof bookCurrency === 'string' ? bookCurrency.trim().toUpperCase() : '';
  if (!code) return 0;
  return Object.hasOwn(CURRENCY_MINOR_UNITS, code) ? CURRENCY_MINOR_UNITS[code]! : 2;
}

/** A typed book value in the org's book currency: whole units strip grouping dots/commas (VND); decimal currencies require a dot decimal and reject commas (matching fxRate/fxForeign). Empty stays null (the ledger's balance is then used). */
export const fxBook = (text: string, bookCurrency?: string | null): string | null => {
  const units = fxMinorUnits(bookCurrency);
  if (units === 0) {
    const value = text.replace(/[\s.,]/g, '');
    return value !== '' && WHOLE.test(value) ? value : null;
  }
  const value = text.replace(/\s+/g, '');
  if (value === '' || !DECIMAL_BOOK.test(value)) return null;
  const dot = value.indexOf('.');
  if (dot !== -1 && value.length - dot - 1 > units) return null;
  return value;
};

export interface FxRowDraft {
  // A stable key for the row in the list (never shown or sent), so removing a row keeps the other rows' inputs and focus.
  id: string;
  account: string;
  currency: string;
  label: string;
  foreign: string;
  book: string;
}

let nextRowId = 0;
export const emptyFxRow = (bookCurrency?: string | null): FxRowDraft => {
  const normalized = typeof bookCurrency === 'string' && bookCurrency.trim() !== '' ? bookCurrency.trim().toUpperCase() : 'VND';
  return { id: `fx-row-${(nextRowId += 1)}`, account: '', currency: normalized === 'USD' ? 'EUR' : 'USD', label: '', foreign: '', book: '' };
};

const blank = (r: FxRowDraft) => r.account.trim() === '' && r.foreign.trim() === '' && r.book.trim() === '' && r.label.trim() === '';

/** The drafts as request items; `invalid` lists the indexes of the rows that are not complete and right (a row left empty is ignored). */
export function fxItemsOf(drafts: readonly FxRowDraft[], bookCurrency = 'VND'): { items: NonNullable<FxRevaluationInput['items']>; invalid: number[] } {
  const allowedCurrencies = fxCurrenciesFor(bookCurrency);
  const items: NonNullable<FxRevaluationInput['items']> = [];
  const invalid: number[] = [];
  drafts.forEach((r, index) => {
    if (blank(r)) return;
    const foreign = fxForeign(r.foreign);
    const book = r.book.trim() === '' ? undefined : fxBook(r.book, bookCurrency);
    if (!ACCOUNT.test(r.account.trim()) || !allowedCurrencies.includes(r.currency) || foreign === null || book === null) {
      invalid.push(index);
      return;
    }
    items.push({ account: r.account.trim(), currency: r.currency, foreignBalance: foreign, ...(book !== undefined ? { bookVnd: book } : {}), ...(r.label.trim() !== '' ? { label: r.label.trim() } : {}) });
  });
  return { items, invalid };
}

/** The rates typed per currency; a currency whose text is not a rate is left out (its rows then ask for one) and listed in `invalid` when something was typed. */
export function fxRatesOf(texts: Readonly<Record<string, string>>): { rates: Array<{ currency: string; rate: string }>; invalid: string[] } {
  const rates: Array<{ currency: string; rate: string }> = [];
  const invalid: string[] = [];
  for (const [currency, text] of Object.entries(texts)) {
    if (text.trim() === '') continue;
    const rate = fxRate(text);
    if (rate === null) invalid.push(currency);
    else rates.push({ currency, rate });
  }
  return { rates, invalid };
}
