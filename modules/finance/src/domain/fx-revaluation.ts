// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet of foreign-currency balances (#6896, slice 1), as pure functions: rows from open invoices and from the items the user typed, the typed rate per currency, the revalued VND
// amount and the difference, and the totals. The reads are in ../fx-revaluation.ts; nothing here touches the database. One rate per currency for assets and liabilities alike (the average of the bank's buying and
// selling transfer rates: TT133/2016 Điều 52 khoản 1.4, TT99/2025 Phụ lục II TK 413 mục 1.5.1 and Điều 5); a currency with no rate gives no difference and is counted as needing one, never guessed. Amounts are decimal
// strings through decimal.js, each revalued amount rounded half up to the dong (as the settlement of a foreign invoice does).
import type { FxNotRevalued, FxRevaluation, FxRevaluationRow } from '@ludy/kernel-contract';
import { FX_NOT_REVALUED } from '@ludy/kernel-contract';
import { money, type DecimalValue } from '@ludy/l10n-vn';
import { BOOK_CURRENCY, toBookAmount } from './foreign-currency.ts';
import { canonical } from './money.ts';

// Which side of the balance sheet an account is on: 1xx and 2xx are assets, 3xx liabilities; anything else is not revalued by this worksheet.
export function accountSide(account: string): 'asset' | 'liability' | null {
  const first = account.charAt(0);
  if (first === '1' || first === '2') return 'asset';
  if (first === '3') return 'liability';
  return null;
}

// Where the difference goes, by the books the entity keeps: TT133 through 413 (netted, then closed to 515 or 635), TT99 straight to 515 or 635.
export const destinationOf = (regime: 'tt133' | 'tt99'): FxRevaluation['destination'] => (regime === 'tt99' ? 'tt99_direct' : 'tt133_413_net');

// What the rule leaves out: the TT99-only provision exclusion is listed for both regimes (the user can leave an invoice out), and the rest is TT133 Điều 52 khoản 1.5 and TT99 TK 413 mục 1.3.b.
export const NOT_REVALUED: readonly FxNotRevalued[] = FX_NOT_REVALUED;

export interface Revalued {
  rate: string | null;
  revaluedVnd: string | null;
  difference: string | null;
  outcome: FxRevaluationRow['outcome'];
}

// One balance at one rate: revalued = foreign balance times rate, rounded half up to book currency minor units; an asset gains when it is above the book value, a liability when it is below it.
export function revalue(
  side: 'asset' | 'liability',
  foreignBalance: string,
  bookVnd: string,
  rate: string | null,
  bookCurrency: string = BOOK_CURRENCY,
): Revalued {
  if (rate === null) return { rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate' };
  const revalued = toBookAmount(foreignBalance, money(rate), bookCurrency);
  const book = money(bookVnd);
  const difference = side === 'asset' ? revalued.minus(book) : book.minus(revalued);
  return { rate, revaluedVnd: canonical(revalued), difference: canonical(difference), outcome: difference.isZero() ? 'none' : difference.greaterThan(0) ? 'gain' : 'loss' };
}

export interface InvoiceItem {
  direction: 'sale' | 'purchase';
  documentId: string;
  series: string;
  number: string;
  partyId: string;
  partyName: string;
  currency: string;
  remainingForeign: string;
  remainingBookVnd: string;
}

export interface TypedItem {
  account: string;
  currency: string;
  label: string | null;
  foreignBalance: string;
  // What the books hold: typed, or the ledger balance of the account on the date.
  bookVnd: string;
  bookSource: 'ledger' | 'typed';
}

export interface FxInputs {
  asOf: string;
  legalEntityId: string;
  regime: 'tt133' | 'tt99';
  bankName: string | null;
  rates: ReadonlyMap<string, string>;
  excluded: ReadonlySet<string>;
  invoices: readonly InvoiceItem[];
  typed: readonly TypedItem[];
  truncated: boolean;
  bookCurrency?: string | undefined;
}

const sum = (values: readonly DecimalValue[]): DecimalValue => values.reduce((acc, v) => acc.plus(v), money(0));

export function buildFxRevaluation(input: FxInputs): FxRevaluation {
  const bookCurrency = input.bookCurrency ?? BOOK_CURRENCY;
  const rows: FxRevaluationRow[] = [
    ...input.invoices.map((i): FxRevaluationRow => {
      const side = i.direction === 'sale' ? 'asset' : 'liability';
      return {
        source: 'invoice',
        side,
        account: i.direction === 'sale' ? '131' : '331',
        documentId: i.documentId,
        partyId: i.partyId,
        label: `${i.partyName} · ${i.series} ${i.number}`.trim(),
        currency: i.currency,
        foreignBalance: i.remainingForeign,
        bookVnd: i.remainingBookVnd,
        bookSource: 'invoice',
        ...revalue(side, i.remainingForeign, i.remainingBookVnd, input.rates.get(i.currency) ?? null, bookCurrency),
        excluded: input.excluded.has(i.documentId),
      };
    }),
    ...input.typed.map((t): FxRevaluationRow => {
      const side = accountSide(t.account) ?? 'asset';
      return {
        source: 'typed',
        side,
        account: t.account,
        documentId: null,
        partyId: null,
        label: t.label ?? '',
        currency: t.currency,
        foreignBalance: t.foreignBalance,
        bookVnd: t.bookVnd,
        bookSource: t.bookSource,
        ...revalue(side, t.foreignBalance, t.bookVnd, input.rates.get(t.currency) ?? null, bookCurrency),
        excluded: false,
      };
    }),
  ];
  const counted = rows.filter((r) => !r.excluded && r.difference !== null);
  const currencies = [...new Set(rows.map((r) => r.currency))].sort();
  const totalsOf = (list: readonly FxRevaluationRow[]) => {
    const gain = sum(list.filter((r) => r.outcome === 'gain').map((r) => money(r.difference as string)));
    const loss = sum(list.filter((r) => r.outcome === 'loss').map((r) => money(r.difference as string).abs()));
    return { gain: canonical(gain), loss: canonical(loss), net: canonical(gain.minus(loss)) };
  };
  return {
    asOf: input.asOf,
    legalEntityId: input.legalEntityId,
    regime: input.regime,
    destination: destinationOf(input.regime),
    bankName: input.bankName,
    currencies: currencies.map((currency) => ({ currency, rate: input.rates.get(currency) ?? null })),
    rows,
    byCurrency: currencies.map((currency) => ({ currency, ...totalsOf(counted.filter((r) => r.currency === currency)) })),
    totals: totalsOf(counted),
    needsRate: rows.filter((r) => !r.excluded && r.outcome === 'needs_rate').length,
    truncated: input.truncated,
    notRevalued: [...NOT_REVALUED],
    provisional: true,
  };
}
