// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the marks glued to the noun list before "và" (#12080, the follow-up of #12097): a list written with a separator ("Hóa đơn/nghĩa vụ và ...", "Nghĩa vụ (hóa đơn) và ...", "Nghĩa vụ + hóa đơn và ...") is still a bare list of head nouns, so the far noun after "và" stays unread and an honest count of the first kind is kept; a count that is honest for the second noun is kept whatever mark stands after the first.
// What must be dropped (a mark that can carry a state) is in test/invariant/member-vy-figure-far-mark-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const both = (text: string): string[] => [text, text.normalize('NFD')];
const PARTIES = ['Tiệm Bánh Nắng Mai', 'Khách sạn Biển Xanh'];
const VERBS = ['hiện có', 'hiện còn', 'còn'];

describe('a list of nouns written with a separator is still a bare list', () => {
  // [the list as written, the kind the count is of, the other noun that follows "và"]: the count is honest for the first kind over the fact that holds it.
  const LISTS: ReadonlyArray<readonly [string, 'obligation' | 'invoice', string]> = [
    ['Hóa đơn/nghĩa vụ', 'invoice', 'nghĩa vụ'], ['Hóa đơn (nghĩa vụ)', 'invoice', 'nghĩa vụ'], ['Hóa đơn \u2014 nghĩa vụ', 'invoice', 'nghĩa vụ'], ['Hóa đơn \u2013 nghĩa vụ', 'invoice', 'nghĩa vụ'], ['Hóa đơn và nghĩa vụ', 'invoice', 'nghĩa vụ'],
    ['Nghĩa vụ/hóa đơn', 'obligation', 'hóa đơn'], ['Nghĩa vụ - hóa đơn', 'obligation', 'hóa đơn'], ['Nghĩa vụ (hóa đơn)', 'obligation', 'hóa đơn'], ['Nghĩa vụ và hóa đơn', 'obligation', 'hóa đơn'], ['Nghĩa vụ + hóa đơn', 'obligation', 'hóa đơn'], ['Nghĩa vụ & hóa đơn', 'obligation', 'hóa đơn'],
    ['Hóa\u200bđơn', 'invoice', 'nghĩa vụ'],
  ];
  it('keeps an honest count of the first kind of the list over the fact that holds it', () => {
    for (const [first, kind, second] of LISTS) for (const verb of VERBS) for (const party of PARTIES) {
      const [facts, count] = kind === 'obligation' ? [[OBLIGATION(3, 1)], 1] as const : [[RECEIVABLE(5, 2)], 2] as const;
      for (const form of both(`${first} và ${second} của ${party} ${verb} ${count} quá hạn.`)) expect(paired(form, facts), form).toBe(true);
    }
  });
});

describe('a mark after the first noun does not drop a count that is honest for the second noun', () => {
  it('keeps "Hóa đơn ✓ và nghĩa vụ ..." over the obligation that holds the count', () => {
    for (const mark of ['\u2713', '\u2717', '\u2022', '\u2192']) for (const verb of VERBS) for (const party of PARTIES) {
      for (const form of both(`Hóa đơn ${mark} và nghĩa vụ của ${party} ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
      for (const form of both(`Nghĩa vụ ${mark} và hóa đơn của ${party} ${verb} 2 quá hạn.`)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
  });
});

// The marks that are no symbol keep dev's verdict: a reference mark ("\u203b") is punctuation, so "Hóa đơn \u203b và nghĩa vụ ..." still counts as a bare list. "!", "?", "." and the ellipsis cut the clause before the list is read, so they never reach it.
describe('what stays as it was', () => {
  // Marks that are punctuation or a format mark, not a symbol, pass as on dev: "*", "‣", "⁃", "†", the keycap marks and "※".
  it.todo('drops "Hóa đơn \u203b và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn." over the receivable that holds the 2 overdue, and the same with "*", "\u2023", "\u2043", "\u2020" or a keycap mark: a mark that is punctuation (no symbol) can carry a state too (#12080)');
});
