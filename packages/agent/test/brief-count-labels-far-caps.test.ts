// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of the state words written in capitals after a head noun (#12080, plan 1): "Hóa đơn ĐÃ GỬI ĐỦ còn 1 quá hạn." over an obligation that holds 1 overdue is kept (the capitalised words were read as a party name, so the far noun made the sentence about invoices and dropped it). A closed list of 17 single state words in capitals plus the pairs THANH TOÁN and HOÀN TẤT ends the far noun when no party marker follows; a party written in capitals stays a party (the drop rows are in test/invariant/member-vy-figure-far-caps-core.test.ts).
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const both = (text: string): string[] => [text, text.normalize('NFD')];
const WORDINGS = ['ĐÃ GỬI ĐỦ', 'ĐÃ XONG', 'HOÀN TẤT', 'ĐÃ THANH TOÁN', 'ĐÃ KÝ', 'ĐÃ DUYỆT', 'CHỜ DUYỆT', 'ĐÃ HỦY', 'ĐÃ NHẬN', 'HẾT HẠN', 'PAID', 'DONE', 'OK', 'SENT', 'VOID'];
// The verb forms whose rows are kept now: with "hiện có" the sentence is dropped by the window rule even without the capitals (see the todo below).
const VERBS = ['còn', 'hiện còn', 'tính đến nay còn'];

describe('a state word in capitals after the head noun does not make the count a count of that noun', () => {
  it('keeps an honest count of obligations behind "Hóa đơn ĐÃ GỬI ĐỦ", "Hóa đơn PAID" and the other state words', () => {
    for (const wording of WORDINGS) for (const verb of VERBS) for (const form of both(`Hóa đơn ${wording} ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
  });
  it('keeps an honest count of invoices behind "Nghĩa vụ ĐÃ KÝ" and the other state words', () => {
    for (const wording of WORDINGS) for (const verb of VERBS) for (const form of both(`Nghĩa vụ ${wording} ${verb} 2 quá hạn.`)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
  });
  it('keeps "THANH TOÁN" and "HOÀN TẤT" right after the noun, where the pair is the state', () => {
    for (const verb of VERBS) for (const form of both(`Hóa đơn THANH TOÁN ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    for (const verb of VERBS) for (const form of both(`Nghĩa vụ THANH TOÁN ${verb} 2 quá hạn.`)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const verb of VERBS) for (const form of both(`Hóa đơn HOÀN TẤT ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
  });
  it('keeps every single word of the list, alone after the noun, with its marks as written ("KÝ", "KÍ", "HỦY", "HUỶ", ...)', () => {
    for (const word of ['ĐÃ', 'GỬI', 'ĐỦ', 'XONG', 'KÝ', 'KÍ', 'DUYỆT', 'CHỜ', 'HẾT', 'HỦY', 'HUỶ', 'NHẬN', 'PAID', 'DONE', 'OK', 'SENT', 'VOID']) for (const verb of VERBS) {
      for (const form of both(`Hóa đơn ${word} ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
      for (const form of both(`Nghĩa vụ ${word} ${verb} 2 quá hạn.`)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
  });
  it('keeps a wording that starts with "ĐÃ" and goes on with a word that is not on the list ("ĐÃ GIAO", "ĐÃ BÁN")', () => {
    for (const wording of ['ĐÃ GIAO', 'ĐÃ BÁN']) for (const verb of VERBS) for (const form of both(`Hóa đơn ${wording} ${verb} 1 quá hạn.`)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
  });
  it('keeps the line of the follow-up', () => {
    for (const form of both('Hóa đơn ĐÃ GỬI ĐỦ còn 1 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    for (const form of both('Hóa đơn ĐÃ GỬI ĐỦ hiện có 1 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
  });
});

describe('what stays as it was', () => {
  // 22 of the 104 rows of the measurement (11 wordings x 2 nouns), all with "hiện có": "Hóa đơn ĐÃ XONG hiện có 1 quá hạn." over the obligation is dropped on dev and now, and so is its lower-case twin "Hóa đơn đã xong hiện có 1 quá hạn." and the plain "Hóa đơn hiện có 1 quá hạn.": the window rule reads the head noun next to "hiện có", the capitals are not the cause.
  it.todo('keeps "Hóa đơn ĐÃ XONG hiện có 1 quá hạn." over an obligation that holds 1 overdue (the same sentence in lower case is dropped by the window rule too) (#12080)');
  // A party is still a party right after "của", after a party kind and after any capitalised party word, whatever it is written like ("Nghĩa vụ của DONE hiện có 2 quá hạn.", "Nghĩa vụ của Công ty TNHH HUY HOÀNG còn 2 quá hạn."): the invariant file has those rows. What is left is a bare party name straight after the noun whose FIRST word is a state word written exactly as the list has it ("Hóa đơn DONE FOODS còn 1 quá hạn.", "Nghĩa vụ OK VIỆT còn 2 quá hạn."): it is the same shape as the honest "Hóa đơn ĐÃ XONG còn 1 quá hạn.", so it ends the far noun and that wrong count is kept (30 of 380 rows where the whole name is a listed word, 15 words x 2 nouns with "còn"; 24 of 1,280 rows of a probe of 20 real names x 8 shapes x 4 verbs: "DONE FOODS", "PAID CORP", "ĐỦ ĐẦY", "OK VIỆT"; with "hiện có" the window rule drops it anyway).
  it.todo('drops "Hóa đơn DONE FOODS còn 1 quá hạn." over the obligation that holds the 1 overdue, a bare party name that starts with a state word written in capitals (#12080)');
});
