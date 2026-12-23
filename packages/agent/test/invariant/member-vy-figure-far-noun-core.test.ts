// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of a head noun that stands EARLIER in the clause, out of the reach of the window of the count (#12015): "Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn." counts obligations, "Hóa đơn của Khách sạn Biển Xanh hiện có 1 quá hạn." counts invoices,
// so a number that only the OTHER kind holds is no honest count of it, with only a party name, "của", a time adverb and "có" or "còn" between the noun and the figure. Only what must be dropped is here (the honest counts are in test/brief-count-labels-far-noun.test.ts).
// Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const OBL = 'sign_obligation';
const REC = 'customer_receivable';
const cap = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
// the clauses in which the noun stands far from the figure, in the strict shape of the rule (#12015, the security review of #12025): the noun is the first content word of the clause (after "về", "riêng", "trong các"), and from it to the figure stand only a party name,
// "của", a time adverb and "có" or "còn"
const TEMPLATES: ReadonlyArray<(noun: string, count: number) => string> = [
  (noun, count) => `${cap(noun)} của Tiệm Bánh Nắng Mai hiện có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của Khách sạn Biển Xanh tính đến nay còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} tính đến nay còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của Tiệm Bánh còn ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của Cửa hàng Bơ Sạch hiện tại có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của chi nhánh Hà Nội hiện có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của tiệm Bánh Mai hiện có ${count} quá hạn.`,
  (noun, count) => `Về ${noun} của Tiệm Bánh Nắng Mai hiện có ${count} quá hạn.`,
  (noun, count) => `Riêng ${noun} của Tiệm Bánh Nắng Mai hiện có ${count} quá hạn.`,
  (noun, count) => `Trong các ${noun} của Công ty Bột Sạch hiện còn ${count} quá hạn.`,
];
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [...facts], undefined, [...kinds]), form).toBe(false);
};

describe('a count of obligations whose noun stands far before it, with a number that only the receivable holds', () => {
  it('drops it, citing the receivable alone or both facts, both ways round', () => {
    // the receivable holds 2 overdue and the obligation 1; and the other way round
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 2], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 1]] as const) {
      for (const template of TEMPLATES) {
        const text = template('nghĩa vụ', wrong);
        expectDropped(text, [receivable], [REC]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
});

describe('a count of invoices whose noun stands far before it, with a number that only the obligation holds', () => {
  it('drops it, citing the obligation alone or both facts, both ways round', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
      for (const template of TEMPLATES) {
        const text = template('hóa đơn', wrong);
        expectDropped(text, [obligation], [OBL]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief)', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [
      { kind: OBL, text: OBLIGATION(3, 1) },
      { kind: REC, text: RECEIVABLE(5, 2) },
    ];
    for (const [text, cites] of [
      ['Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn.', [2]],
      ['Nghĩa vụ của Khách sạn Biển Xanh tính đến nay còn 2 quá hạn.', [2]],
      ['Hóa đơn của Khách sạn Biển Xanh hiện có 1 quá hạn.', [1]],
      ['Nghĩa vụ tính đến nay còn 2 quá hạn.', [2]],
      ['Về hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [1, 2]],
    ] as const) expect(checkBrief(answer(text, [...cites]), facts).sentences.length, `${text} ${cites}`).toBe(0);
  });
});
