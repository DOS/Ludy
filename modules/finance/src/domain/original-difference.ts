// SPDX-License-Identifier: AGPL-3.0-only
// What an original (XML) that arrived after its invoice was posted says differently from the posted document (#2376, part B of
// #2335). Pure: code compares, nothing here reads the database or calls a model. The result is what the Inbox card shows in fixed
// words, and the only thing the coworker is told about (as closed codes, never an amount), so no figure of it comes from a model.
//
// What is compared (the same fields as `amountsDiffer` in extract.ts, which raises the flag this explains):
// - the currency;
// - the three totals, in the invoice's own currency for a foreign one (its dong amounts depend on the rate each side used) and in
//   dong otherwise;
// - the lines, only for an invoice in dong and only when both sides have the very same line numbers: a line that moved, was
//   added or was left out is a count difference, never matched by its description.
// A difference is the original's amount minus the posted one: positive when the original reads higher. Amounts are decimal
// strings and the arithmetic goes through decimal.js (`@ludy/l10n-vn`), never JS numbers.
import { lineContribution, money, type LineNature } from '@ludy/l10n-vn';
import { BOOK_CURRENCY } from './foreign-currency.ts';

export const DIFFERENCE_FIELDS = ['subtotal', 'vat', 'total'] as const;
export type DifferenceField = (typeof DIFFERENCE_FIELDS)[number];

export interface PostedDocumentFigures {
  currency: string;
  subtotal: string;
  vat_amount: string;
  total: string;
  foreign_subtotal: string | null;
  foreign_vat_amount: string | null;
  foreign_total: string | null;
}

export interface OriginalFigures {
  currency: string;
  subtotal: string;
  vatTotal: string;
  total: string;
  // The original's lines as it reads them: what the books keep of a line is its signed contribution (a discount is negative, a note or a promotion nothing, and a line of nothing is not kept), so the same is taken here.
  lines: ReadonlyArray<{ lineNo: number; nature: LineNature; amount: string }>;
}

export interface FieldDifference {
  field: DifferenceField;
  // The posted amount, null when the document kept none in this currency (a foreign invoice booked without its own amounts).
  posted: string | null;
  read: string;
  // read - posted, null when posted is null.
  delta: string | null;
}

export interface LineDifference {
  lineNo: number;
  posted: string;
  read: string;
  delta: string;
}

// Why the lines were not compared line by line, or how they compare.
//   same_count  the same line numbers on both sides: `lines` lists the ones whose amounts differ (possibly none)
//   count       the line numbers are not the same on both sides (a line added, left out or moved)
//   not_compared  a foreign-currency invoice: the lines are stored in dong, the original reads them in its own currency
export type LinesComparison = 'same_count' | 'count' | 'not_compared';

export interface OriginalDifference {
  // The currencies when they differ, else null.
  currency: { posted: string; read: string } | null;
  // The currency of every amount in `fields` and `lines`: the posted document's own, upper-cased.
  currencyCode: string;
  // Only the fields that differ, in the order subtotal, vat, total.
  fields: FieldDifference[];
  linesComparison: LinesComparison;
  // The posted line count and the original's, when the comparison is `count`.
  lineCounts: { posted: number; read: number } | null;
  // The lines whose amounts differ, in line order; empty unless `linesComparison` is `same_count`.
  lines: LineDifference[];
}

const eq = (a: string, b: string): boolean => money(a).equals(money(b));

export function originalDifference(
  document: PostedDocumentFigures,
  postedLines: ReadonlyArray<{ lineNo: number; amount: string }>,
  original: OriginalFigures,
): OriginalDifference {
  const postedCurrency = document.currency.trim().toUpperCase();
  const readCurrency = original.currency.trim().toUpperCase();
  const dong = postedCurrency === BOOK_CURRENCY;
  const posted: ReadonlyArray<string | null> = dong
    ? [document.subtotal, document.vat_amount, document.total]
    : [document.foreign_subtotal, document.foreign_vat_amount, document.foreign_total];
  const read = [original.subtotal, original.vatTotal, original.total];
  const fields: FieldDifference[] = [];
  DIFFERENCE_FIELDS.forEach((field, i) => {
    const p = posted[i] ?? null;
    const r = read[i] ?? '0';
    // With different currencies the amounts are not comparable, so none is listed; the currency says it.
    if (postedCurrency !== readCurrency) return;
    if (p !== null && eq(p, r)) return;
    fields.push({ field, posted: p === null ? null : money(p).toFixed(), read: money(r).toFixed(), delta: p === null ? null : money(r).minus(money(p)).toFixed() });
  });
  const currency = postedCurrency === readCurrency ? null : { posted: postedCurrency, read: readCurrency };
  if (!dong || currency !== null) {
    return { currency, currencyCode: postedCurrency, fields, linesComparison: 'not_compared', lineCounts: null, lines: [] };
  }
  const postedByNo = new Map(postedLines.map((l) => [l.lineNo, l.amount]));
  const readLines = original.lines.flatMap((l) => {
    const amount = lineContribution({ lineNo: l.lineNo, nature: l.nature, code: null, description: '', unit: null, quantity: null, unitPrice: null, amount: l.amount, vatRate: null });
    return money(amount).isZero() ? [] : [{ lineNo: l.lineNo, amount }];
  });
  const readByNo = new Map(readLines.map((l) => [l.lineNo, l.amount]));
  const sameNumbers = postedByNo.size === postedLines.length && readByNo.size === readLines.length && postedByNo.size === readByNo.size && [...postedByNo.keys()].every((no) => readByNo.has(no));
  if (!sameNumbers) {
    return { currency, currencyCode: postedCurrency, fields, linesComparison: 'count', lineCounts: { posted: postedLines.length, read: readLines.length }, lines: [] };
  }
  const lines: LineDifference[] = [...postedByNo.keys()]
    .sort((a, b) => a - b)
    .flatMap((lineNo) => {
      const p = postedByNo.get(lineNo) as string;
      const r = readByNo.get(lineNo) as string;
      return eq(p, r) ? [] : [{ lineNo, posted: money(p).toFixed(), read: money(r).toFixed(), delta: money(r).minus(money(p)).toFixed() }];
    });
  return { currency, currencyCode: postedCurrency, fields, linesComparison: 'same_count', lineCounts: null, lines };
}
