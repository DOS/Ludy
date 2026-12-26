// SPDX-License-Identifier: AGPL-3.0-only
// A mark glued to the noun list before "và" ("Hóa đơn ✓ và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn.") is no bare list of head nouns: a check mark, a cross, an arrow, a currency sign or a bullet can carry a state ("done"), so the far noun after "và" is read as it is after any other clause and a number that only the OTHER kind holds is no honest count of it (#12080, the follow-up of #12097).
// Only what must be dropped is here (the honest lists with their separators are in test/brief-count-labels-far-marks.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const OBL = 'sign_obligation';
const REC = 'customer_receivable';
const MARKS = ['\u2713', '\u2717', '\u2714', '\u2611', '\u2022', '\u2192', '\u00a9', '$', '\u20ac', '\u2605', '\u274c', '\u2705'];
const PARTIES = ['Tiệm Bánh Nắng Mai', 'Khách sạn Biển Xanh'];
const VERBS = ['hiện có', 'hiện còn', 'còn'];
const FIRSTS: ReadonlyArray<(noun: string, mark: string) => string> = [(noun, mark) => `${noun} ${mark}`, (noun, mark) => `${noun}${mark}`, (noun, mark) => `${mark} ${noun}`, (noun, mark) => `Về ${noun} ${mark}`];
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [...facts], undefined, [...kinds]), form).toBe(false);
};

describe('a count of the second noun after "và", the first noun written with a mark, with a number that only the other kind holds', () => {
  it('drops a count of obligations whose number only the receivable holds', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 2], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 1]] as const) {
      for (const mark of MARKS) for (const first of FIRSTS) for (const party of PARTIES) for (const verb of VERBS) {
        const text = `${first('Hóa đơn', mark)} và nghĩa vụ của ${party} ${verb} ${wrong} quá hạn.`;
        expectDropped(text, [receivable], [REC]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
  it('drops a count of invoices whose number only the obligation holds', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
      for (const mark of MARKS) for (const first of FIRSTS) for (const party of PARTIES) for (const verb of VERBS) {
        const text = `${first('Nghĩa vụ', mark)} và hóa đơn của ${party} ${verb} ${wrong} quá hạn.`;
        expectDropped(text, [obligation], [OBL]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
  it('drops the lines of the follow-up of #12097', () => {
    expectDropped('Hóa đơn \u2713 và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
    expectDropped('Nghĩa vụ \u2713 và hóa đơn của Khách sạn Biển Xanh hiện còn 1 quá hạn.', [OBLIGATION(3, 1)], [OBL]);
    expectDropped('Hóa đơn \u2022 và nghĩa vụ của Tiệm Bánh Nắng Mai còn 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
  });
});
