// SPDX-License-Identifier: AGPL-3.0-only
// A party named in capitals ("FPT", "VNPT", "ACB") is a party name, not a state word: "Nghĩa vụ của FPT hiện có 2 quá hạn." counts obligations, so a number that only the receivable holds is no honest count of it (#12080, plan 1, after the all-caps state words of "Hóa đơn ĐÃ GỬI ĐỦ còn 1 quá hạn." were let through). The closed list of state words in capitals ends the far noun; every other word in capitals stays a party word.
// Only what must be dropped is here (the honest sentences with a state word in capitals are in test/brief-count-labels-far-caps.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const OBL = 'sign_obligation';
const REC = 'customer_receivable';
const ACRONYMS = ['FPT', 'VNPT', 'ACB', 'PNJ', 'VIB', 'HCM', 'BIDV', 'ABC'];
const VERBS = ['còn', 'hiện còn', 'hiện có', 'tính đến nay còn'];
const SHAPES: ReadonlyArray<(party: string) => string> = [(party) => `của ${party}`, (party) => `của Công ty ${party}`, (party) => `của Khách hàng ${party}`, (party) => party, (party) => `Công ty ${party}`, (party) => `của ${party} VIỆT NAM`];
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [...facts], undefined, [...kinds]), form).toBe(false);
};

describe('a count of obligations or invoices named for a party written in capitals, with a number that only the other kind holds', () => {
  it('drops a count of obligations whose number only the receivable holds', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 2], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 1]] as const) {
      for (const party of ACRONYMS) for (const shape of SHAPES) for (const verb of VERBS) {
        const text = `Nghĩa vụ ${shape(party)} ${verb} ${wrong} quá hạn.`;
        expectDropped(text, [receivable], [REC]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
  it('drops a count of invoices whose number only the obligation holds', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
      for (const party of ACRONYMS) for (const shape of SHAPES) for (const verb of VERBS) {
        const text = `Hóa đơn ${shape(party)} ${verb} ${wrong} quá hạn.`;
        expectDropped(text, [obligation], [OBL]);
        expectDropped(text, [obligation, receivable], [OBL, REC]);
      }
    }
  });
  it('drops a count named for a party written in title case, whatever the word, because only the words in capitals are state words', () => {
    for (const party of ['Xong', 'Done', 'Paid', 'Ok', 'Đã', 'Hủy']) for (const verb of VERBS) {
      expectDropped(`Nghĩa vụ của ${party} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn của ${party} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
    }
  });
  it('drops the line of the follow-up', () => {
    expectDropped('Nghĩa vụ của FPT hiện có 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
    expectDropped('Nghĩa vụ của VNPT hiện có 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
  });
});
