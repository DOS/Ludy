// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11407: "công nợ" and "chứng từ" are head nouns of the invoices and bills, and "việc" of the obligations, so an honest count with them over a fact of that kind is still kept; "khoản", "đơn" and "hợp đồng" stay the wide fallback
// (pinned as they were, by decision of the Meetings PO after the measurement in #11407: they are said of too many kinds, and "đơn" is a part of "hóa đơn"); and the readings stay linear. What must be dropped is in test/invariant/member-vy-figure-head-nouns-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable', 'Supplier payable': 'supplier_payable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligation${pending === 1 ? '' : 's'} (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const PAYABLE = (unpaid: number): string => `Supplier payable for Công ty Bột Sạch: 36.500.000 VND; ${unpaid} unpaid bills; since 2026-10-02`;
const both = (text: string): string[] => [text, text.normalize('NFD')];

describe('"công nợ" and "chứng từ" count invoices and bills', () => {
  it('keeps an honest count of overdue ones over the receivable that holds it, composed and decomposed', () => {
    for (const noun of ['công nợ', 'chứng từ']) {
      for (const opener of ['Còn', 'Có', 'Hiện còn', 'Chỉ còn']) for (const text of both(`${opener} 2 ${noun} quá hạn.`)) expect(paired(text, [RECEIVABLE(5, 2)]), text).toBe(true);
      for (const text of both(`Còn 1 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 2), RECEIVABLE(5, 1)]), text).toBe(true);
    }
  });
  it('keeps an honest count of unpaid ones over the payable that holds it', () => {
    for (const noun of ['công nợ', 'chứng từ']) for (const text of both(`Còn 3 ${noun} chưa trả.`)) expect(paired(text, [PAYABLE(3)]), text).toBe(true);
  });
});

describe('"việc" counts obligations', () => {
  it('keeps an honest count of overdue and pending ones over the obligation that holds it', () => {
    for (const text of both('Còn 1 việc quá hạn.')) expect(paired(text, [OBLIGATION(3, 1)]), text).toBe(true);
    for (const text of both('Còn 2 việc chờ.')) expect(paired(text, [OBLIGATION(2, 1)]), text).toBe(true);
    for (const text of both('Còn 2 việc chờ, trong đó 1 việc quá hạn.')) expect(paired(text, [OBLIGATION(2, 1)]), text).toBe(true);
  });
  it('keeps the gold sentence "còn 1 việc chờ" of the brief gold set over its obligation', () => {
    expect(paired('Nghĩa vụ đã xác nhận trị giá 120.000.000 VND, còn 1 việc chờ: Giao bơ trước tám giờ, hạn 2026-12-01.', [OBLIGATION(1, 0)])).toBe(true);
  });
});

// By decision of the Meetings PO after the measurement of #11407 (the comment on the issue): these three are said of too many kinds ("khoản": an expense, a debt; "đơn": an order, and a part of "hóa đơn"; "hợp đồng": the word of the signing domain) and stay the fallback, so the count is read as the
// wide reading of its qualifier. This pins today's behaviour; a change is decided again.
describe('"khoản", "đơn" and "hợp đồng" stay the fallback', () => {
  for (const noun of ['khoản', 'đơn', 'hợp đồng']) {
    it(`reads "${noun}" with the wide reading: a number that either kind holds is kept`, () => {
      for (const text of both(`Còn 1 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), text).toBe(true);
      for (const text of both(`Còn 2 ${noun} quá hạn.`)) expect(paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), text).toBe(true);
    });
  }
  it('still reads "hóa đơn" as the invoices, not as "đơn"', () => {
    for (const text of both('Còn 3 hóa đơn chưa trả.')) expect(paired(text, [PAYABLE(3)]), text).toBe(true);
    for (const text of both('Còn 2 hóa đơn quá hạn.')) expect(paired(text, [OBLIGATION(3, 2), RECEIVABLE(5, 1)]), text).toBe(false);
  });
});

describe('the readings stay linear', () => {
  it('reads a sentence of 200,000 and 400,000 characters of counts with the new nouns once, with a bound for every case', () => {
    for (const size of [200_000, 400_000]) {
      for (const clause of ['còn 2 công nợ quá hạn', 'còn 2 chứng từ quá hạn', 'còn 1 việc quá hạn', 'còn 2 khoản quá hạn']) {
        const started = performance.now();
        paired(`${Array.from({ length: Math.floor(size / (clause.length + 2)) }, () => clause).join(', ')}.`, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]);
        expect(performance.now() - started, `${size} ${clause}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});
