// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #12015: a head noun that stands earlier in the clause, out of the reach of the window of the count, says what the count is of, and an honest count over the fact that holds it is kept; a party named with the word
// ("Công ty Hóa Đơn Việt") is kept; the closure of the noun after "để" is pinned (the purpose clause stays out of reach); the rules that were measured and not built stay `it.todo` with their measured loss; and the readings stay linear.
// What must be dropped is in test/invariant/member-vy-figure-far-noun-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const both = (text: string): string[] => [text, text.normalize('NFD')];

describe('a noun far before the count says what the count is of', () => {
  it('keeps an honest count of obligations over the obligation that holds it', () => {
    for (const text of ['Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', 'Nghĩa vụ của Tiệm Bánh Nắng Mai tính đến nay còn 1 quá hạn.', 'Tổng hợp nghĩa vụ của Tiệm Bánh Nắng Mai tháng mười hiện còn 1 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    }
  });
  it('keeps an honest count of invoices over the receivable that holds it', () => {
    for (const text of ['Hóa đơn của Khách sạn Biển Xanh hiện có 2 quá hạn.', 'Hóa đơn của Khách sạn Biển Xanh tính đến nay còn 2 quá hạn.', 'Tổng hợp hóa đơn của Khách sạn Biển Xanh tháng mười hiện còn 2 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
  });
  it('keeps an honest count when a second fact is cited beside the one the party names', () => {
    for (const form of both('Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Hóa đơn của Khách sạn Biển Xanh hiện có 2 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), form).toBe(true);
  });
  it('keeps a party whose name holds the word, and a noun that is not far before the count', () => {
    for (const form of both('Khách hàng Công ty Hóa Đơn Việt hiện có 2 quá hạn.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Còn 2 hóa đơn quá hạn.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
  });
});

// By decision of the Meetings PO after the measurement of #12015: the noun after "để" is the purpose of the sentence, not the kind of the count before it ("Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng.": a rule that read it dropped this honest sentence), so that clause stays out of reach.
describe('the purpose clause stays out of reach', () => {
  it('keeps "Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng." over the receivable that holds the 2 overdue', () => {
    for (const form of both('Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Còn 2 hóa đơn quá hạn, để tránh nghĩa vụ phạt.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
  });
});

// Measured and not built, by decision of the Meetings PO (the comment on #12015): each closes the shapes of the issue but drops an honest sentence that dev keeps.
describe('not built (#12015)', () => {
  it.todo('a noun in an earlier CLAUSE as the topic of the count, "Về nghĩa vụ, 2 quá hạn.", "Trong các nghĩa vụ của X, còn 2 quá hạn." (topic carry): closes the two shapes, but drops "Hóa đơn đã gửi đủ, còn 1 quá hạn." over an obligation (the leading noun is not the count\'s kind); 0 loss on the gold sentences, the test files and the corpus');
  it.todo('the subject of the count before it for a second count after "và", "Còn 3 nghĩa vụ chờ và 2 quá hạn." (inherit): closes the shape, but drops 4 corpus lines when the party is named in the first clause and a second fact is cited, "Khách sạn Biển Xanh còn 2 hóa đơn mở, 1 quá hạn."');
});

describe('the readings stay linear', () => {
  it('reads a clause of 200,000 and 400,000 characters of counts with a far noun once, with a bound for every case', () => {
    for (const size of [200_000, 400_000]) {
      for (const text of [
        `Nghĩa vụ ${'của Tiệm Bánh Nắng Mai '.repeat(Math.floor(size / 24))}hiện có 1 quá hạn.`,
        `${'hóa đơn '.repeat(Math.floor(size / 16))}${'của khách '.repeat(Math.floor(size / 20))}hiện có 2 quá hạn.`,
        `Nghĩa vụ ${Array.from({ length: Math.floor(size / 40) }, () => 'của Tiệm Bánh Nắng Mai hiện có 1 quá hạn').join(' ')}.`,
        `Nghĩa vụ ${'của Bột Sạch '.repeat(Math.floor(size / 28))}${Array.from({ length: Math.floor(size / 80) }, () => 'hiện còn 1 quá hạn').join(' ')}.`,
      ]) {
        const started = performance.now();
        paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]);
        expect(performance.now() - started, `${size} ${text.slice(0, 24)}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});
