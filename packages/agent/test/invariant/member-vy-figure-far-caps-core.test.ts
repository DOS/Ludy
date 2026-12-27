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
  it('drops a count named for a party whose name is one of the state words in capitals, right after "của" or a party kind', () => {
    const STATE_WORDS = ['ĐÃ', 'GỬI', 'ĐỦ', 'XONG', 'HOÀN', 'TẤT', 'THANH', 'TOÁN', 'KÝ', 'KÍ', 'DUYỆT', 'CHỜ', 'HẾT', 'HỦY', 'HUỶ', 'NHẬN', 'PAID', 'DONE', 'OK', 'SENT', 'VOID'];
    for (const word of STATE_WORDS) for (const shape of [`của ${word}`, `của Công ty ${word}`, `của Khách hàng ${word}`, `Công ty ${word}`]) for (const verb of ['còn', 'hiện có', 'hiện còn']) {
      expectDropped(`Nghĩa vụ ${shape} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn ${shape} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
    }
  });
  it('drops a count whose head noun has an all-caps state word followed by an explicit party marker ("của", a party kind, or "theo hợp đồng")', () => {
    for (const state of ['THANH TOÁN', 'HOÀN TẤT', 'ĐÃ DUYỆT', 'ĐÃ GỬI ĐỦ', 'PAID', 'DONE']) {
      for (const party of ['của Khách sạn Biển Xanh', 'của Công ty FPT', 'Công ty ABC', 'theo hợp đồng bơ sáu tháng với FPT']) {
        for (const verb of VERBS) {
          expectDropped(`Nghĩa vụ ${state} ${party} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
          expectDropped(`Hóa đơn ${state} ${party} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
        }
      }
    }
  });
  // A real party name that holds a word of the list ("HUY HOÀNG", "NGUYỄN THANH HUY", "FPT ĐÀ NẴNG", "MƯỜNG THANH", "Tiệm Bánh OK") or a word that folds to one ("ĐÀ" and "ĐÃ", "HUY" and "HỦY", "TOÀN" and "TOÁN", "KỲ" and "KÝ", "CHỢ" and "CHỜ", "NHÂN" and "NHẬN"): the list is compared on the written form with its marks, and once the party has started no word ends the far noun.
  it('drops a count named for a party whose name holds a state word, or a word that folds to one', () => {
    const NAMES = ['Công ty TNHH HUY HOÀNG', 'NGUYỄN THANH HUY', 'FPT ĐÀ NẴNG', 'Khách sạn MƯỜNG THANH', 'Tiệm Bánh OK', 'TOÀN CẦU', 'KỲ NAM', 'CHỢ LỚN', 'NHÂN HÒA', 'THANH BÌNH', 'HOÀN KIẾM', 'ĐÀ LẠT', 'HUY HOÀNG', 'MƯỜNG THANH', 'ĐÀ NẴNG', 'TOÁN HỌC'];
    const SHAPES: ReadonlyArray<(name: string) => string> = [(name) => `của ${name}`, (name) => `của Công ty ${name}`, (name) => `của Khách hàng ${name}`, (name) => name, (name) => `Công ty ${name}`, (name) => `của Tiệm Bánh Nắng Mai ${name}`];
    for (const name of NAMES) for (const shape of SHAPES) for (const verb of VERBS) {
      expectDropped(`Nghĩa vụ ${shape(name)} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn ${shape(name)} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
    }
  });
  it('drops a state word in capitals that is not right after the noun (after an adverb or another party word)', () => {
    for (const word of ['ĐÃ', 'DONE', 'OK', 'PAID', 'HỦY']) for (const verb of ['còn', 'hiện còn']) {
      expectDropped(`Nghĩa vụ hiện ${word} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn hiện ${word} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
      expectDropped(`Nghĩa vụ của FPT ${word} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
    }
  });
  it('drops a count named for a party that starts with "THANH" or "HOÀN" without the second word of the state pair', () => {
    for (const name of ['THANH HƯƠNG', 'THANH BÌNH', 'THANH XUÂN', 'HOÀN KIẾM', 'HOÀN MỸ']) for (const verb of VERBS) {
      expectDropped(`Hóa đơn ${name} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
      expectDropped(`Nghĩa vụ ${name} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
    }
  });
  it('drops the five names of the detector review', () => {
    for (const name of ['Công ty TNHH HUY HOÀNG', 'NGUYỄN THANH HUY', 'FPT ĐÀ NẴNG', 'Khách sạn MƯỜNG THANH', 'Tiệm Bánh OK']) expectDropped(`Nghĩa vụ của ${name} còn 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
  });
  it('drops a count named for a party written in title case, whatever the word, because only the words in capitals are state words', () => {
    // bare, straight after the noun, where a state word in capitals would end the far noun: only the capitals do
    for (const party of ['Xong', 'Done', 'Paid', 'Ok', 'Đã', 'Hủy', 'Huỷ']) for (const verb of VERBS) {
      expectDropped(`Nghĩa vụ của ${party} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn của ${party} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
      expectDropped(`Nghĩa vụ ${party} ${verb} 2 quá hạn.`, [RECEIVABLE(5, 2)], [REC]);
      expectDropped(`Hóa đơn ${party} ${verb} 1 quá hạn.`, [OBLIGATION(3, 1)], [OBL]);
    }
  });
  it('drops the line of the follow-up', () => {
    expectDropped('Nghĩa vụ của FPT hiện có 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
    expectDropped('Nghĩa vụ của VNPT hiện có 2 quá hạn.', [RECEIVABLE(5, 2)], [REC]);
  });
});
