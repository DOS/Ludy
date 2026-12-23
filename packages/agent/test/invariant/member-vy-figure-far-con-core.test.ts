// SPDX-License-Identifier: AGPL-3.0-only
// "còn có", "còn tới" and "còn đến" before the figure are the verb of the count, so a head noun that is the first word of the clause still says what the count is of (#12080, a residual of #12025): "Nghĩa vụ còn có 2 quá hạn." counts obligations, "Hóa đơn của Tiệm Bánh Nắng Mai còn tới 1 quá hạn."
// counts invoices, so a number that only the OTHER kind holds is no honest count of it. Only what must be dropped is here (the honest sentences are in test/brief-count-labels-far-noun.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const OBL = 'sign_obligation';
const REC = 'customer_receivable';
const cap = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
const TEMPLATES: ReadonlyArray<(noun: string, count: number) => string> = [
  (noun, count) => `${cap(noun)} còn có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} còn tới ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} còn đến ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} hiện còn có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} tính đến nay còn có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của Tiệm Bánh Nắng Mai còn có ${count} quá hạn.`,
  (noun, count) => `${cap(noun)} của Khách sạn Biển Xanh còn tới ${count} quá hạn.`,
  (noun, count) => `Về ${noun} của Công ty Bột Sạch còn có ${count} quá hạn.`,
];
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [...facts], undefined, [...kinds]), form).toBe(false);
};

describe('a count of obligations with "còn có", "còn tới" or "còn đến" before the figure, with a number that only the receivable holds', () => {
  it('drops it, citing the receivable alone or both facts', () => {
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

describe('a count of invoices with "còn có", "còn tới" or "còn đến" before the figure, with a number that only the obligation holds', () => {
  it('drops it, citing the obligation alone or both facts', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
      for (const template of TEMPLATES) {
        const text = template('hóa đơn', wrong);
        expectDropped(text, [obligation], [OBL]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
});

// After "và" or "and" the far noun is left unread ONLY when the clause before is a bare list of head nouns ("Nghĩa vụ và hóa đơn của ... có 1 quá hạn."). After any other clause (a contract that is signed, a name, a source, a clause with a figure) the first noun of the clause is the only head noun of its count, as on dev, and a number that only the other kind holds is no honest count of it.
describe('a count after "và" whose earlier clause is no bare list of nouns, with a number that only the other kind holds', () => {
  it('drops it', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['Hợp đồng đã ký xong và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Tiệm Bánh Nắng Mai đã ký và hóa đơn hiện còn 1 quá hạn.', OBLIGATION(3, 1), OBL],
      ['Theo báo cáo và về nghĩa vụ của Công ty Bột Sạch hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Hóa đơn tháng mười, Tiệm Bánh đã ký và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Khách sạn Biển Xanh đã thanh toán xong and hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', OBLIGATION(3, 1), OBL],
      ['Còn 1 hóa đơn mở và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      // a state, signing or label wording is no head noun: the clause that holds only such words, or a noun with one, is no bare list of nouns
      ['Đã ký và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Ký xong và hóa đơn hiện còn 1 quá hạn.', OBLIGATION(3, 1), OBL],
      ['Quá hạn và về nghĩa vụ của Công ty Bột Sạch hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Tổng và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Người ký và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Hóa đơn đã ký và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Hóa đơn mở và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', RECEIVABLE(5, 1), REC],
      ['Nghĩa vụ quá hạn và hóa đơn của Khách sạn Biển Xanh hiện có 1 quá hạn.', OBLIGATION(3, 1), OBL],
    ];
    for (const [text, fact, kind] of cases) expectDropped(text, [fact], [kind]);
  });
});
