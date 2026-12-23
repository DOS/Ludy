// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the head nouns of a count (#11407): "công nợ" and "chứng từ" are said of the invoices and bills, "việc" of the obligations, so a count with one of them is of that kind of fact, whatever qualifier ("quá hạn", "mở", "chưa trả", "chờ") stands beside it. A number that only the OTHER kind holds
// is no honest count of it: "Còn 1 công nợ quá hạn." is dropped over an obligation that holds 1 overdue and a receivable that holds 2, "Còn 2 việc quá hạn." over the same facts. Only what must be dropped is here (the honest counts and the nouns that stay the fallback are in test/brief-count-labels-head-nouns.test.ts).
// Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const PAYABLE = (unpaid: number): string => `Supplier payable for Công ty Bột Sạch: 36.500.000 VND; ${unpaid} unpaid bills; since 2026-10-02`;
const KIND = { obligation: 'sign_obligation', receivable: 'customer_receivable', payable: 'supplier_payable' } as const;
const OPENERS = ['Còn', 'Có', 'Hiện còn', 'Chỉ còn'];
const kept = (text: string, facts: readonly string[], kinds: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, [...kinds]);
const expectDropped = (text: string, facts: readonly string[], kinds: readonly string[]): void => {
  for (const form of [text, text.normalize('NFD')]) expect(kept(form, facts, kinds), form).toBe(false);
};

describe('a count of invoices ("công nợ", "chứng từ") that only the obligation holds', () => {
  for (const noun of ['công nợ', 'chứng từ']) {
    it(`drops "${noun} quá hạn" with the number of the overdue obligations, citing both facts or the obligation alone`, () => {
      // the obligation holds 1 overdue and the receivable 2; and the other way round
      for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 1], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 2]] as const) {
        for (const opener of OPENERS) {
          const text = `${opener} ${wrong} ${noun} quá hạn.`;
          expectDropped(text, [obligation, receivable], [KIND.obligation, KIND.receivable]);
          expectDropped(text, [obligation], [KIND.obligation]);
        }
      }
    });
    it(`drops "${noun} chưa trả" with the number of the pending obligations, over the obligation and a payable`, () => {
      for (const opener of OPENERS) expectDropped(`${opener} 2 ${noun} chưa trả.`, [OBLIGATION(2, 1), PAYABLE(3)], [KIND.obligation, KIND.payable]);
    });
  }
});

describe('a count of obligations ("việc") that only the receivable or the payable holds', () => {
  it('drops "việc quá hạn" with the number of the overdue invoices, citing both facts or the receivable alone', () => {
    for (const [obligation, receivable, wrong] of [[OBLIGATION(3, 1), RECEIVABLE(5, 2), 2], [OBLIGATION(3, 2), RECEIVABLE(5, 1), 1]] as const) {
      for (const opener of OPENERS) {
        const text = `${opener} ${wrong} việc quá hạn.`;
        expectDropped(text, [receivable], [KIND.receivable]);
        expectDropped(text, [obligation, receivable], [KIND.obligation, KIND.receivable]);
      }
    }
  });
  it('drops "việc" with a number that only a payable holds', () => {
    for (const opener of OPENERS) expectDropped(`${opener} 3 việc quá hạn.`, [PAYABLE(3)], [KIND.payable]);
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief)', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [
      { kind: KIND.obligation, text: OBLIGATION(3, 1) },
      { kind: KIND.receivable, text: RECEIVABLE(5, 2) },
    ];
    for (const [text, cites] of [['Còn 1 công nợ quá hạn.', [1, 2]], ['Còn 1 chứng từ quá hạn.', [1, 2]], ['Còn 1 chứng từ quá hạn.', [1]], ['Còn 2 việc quá hạn.', [1, 2]], ['Còn 2 việc quá hạn.', [2]]] as const) {
      expect(checkBrief(answer(text, [...cites]), facts).sentences.length, `${text} ${cites}`).toBe(0);
    }
  });
});
