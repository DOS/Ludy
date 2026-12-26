// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the head nouns of a count (#11407): "công nợ" and "chứng từ" are said of the invoices and bills, so a count with one of them is of that kind of fact, whatever qualifier ("quá hạn", "chưa trả") stands beside it. A number that only an obligation holds
// is no honest count of them: "Còn 1 công nợ quá hạn." is dropped over an obligation that holds 1 overdue and a receivable that holds 2. Only what must be dropped is here (the honest counts, "việc" and the nouns that stay the fallback are in test/brief-count-labels-head-nouns.test.ts).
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

describe('the counted noun itself, with a verb and a second noun in the next clause', () => {
  it('drops "Còn 1 công nợ quá hạn, cần gửi chứng từ." over an obligation that holds 1 overdue: the counted noun is "công nợ", the next clause changes nothing', () => {
    for (const noun of ['công nợ', 'chứng từ']) for (const sep of [', cần gửi', '; đang chờ', ' và thiếu']) {
      expectDropped(`Còn 1 ${noun} quá hạn${sep} ${noun === 'công nợ' ? 'chứng từ' : 'công nợ'}.`, [OBLIGATION(3, 1)], [KIND.obligation]);
    }
  });
});

describe('a word of people before the noun keeps the count a count of people (the security review of #12022)', () => {
  const SIGN_TITLE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên cung cấp bơ (in progress; signed: 1 of 3; expires: 2026-12-05)';
  it('drops "Còn 1 người công nợ quá hạn." and its forms over an obligation that holds 1 overdue and a receivable that holds 2, as on dev', () => {
    for (const noun of ['công nợ', 'chứng từ']) {
      for (const people of ['người', 'bên', 'chữ ký']) for (const num of people === 'chữ ký' ? ['1'] : ['1', 'hai']) {
        for (const opener of OPENERS) expectDropped(`${opener} ${num} ${people} ${noun} quá hạn.`, [OBLIGATION(3, 1), RECEIVABLE(5, 2)], [KIND.obligation, KIND.receivable]);
      }
    }
    expectDropped('Còn 1 người công nợ quá hạn.', [OBLIGATION(3, 1)], [KIND.obligation]);
    expectDropped('Có 1 bên chứng từ quá hạn.', [OBLIGATION(3, 1), RECEIVABLE(5, 2)], [KIND.obligation, KIND.receivable]);
    expectDropped('Còn hai người công nợ quá hạn.', [OBLIGATION(3, 1), RECEIVABLE(5, 2)], [KIND.obligation, KIND.receivable]);
  });
  it('drops "Có 2 bên chứng từ chưa ký." over a contract whose title says "2 bên" (the title guard stands)', () => {
    for (const text of ['Có 2 bên chứng từ chưa ký.', 'Có 2 bên công nợ chưa ký.']) {
      for (const form of [text, text.normalize('NFD')]) expect(briefFiguresPaired(form, [SIGN_TITLE], [['Hợp đồng 2 bên cung cấp bơ']], ['sign_contract']), form).toBe(false);
    }
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief)', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [
      { kind: KIND.obligation, text: OBLIGATION(3, 1) },
      { kind: KIND.receivable, text: RECEIVABLE(5, 2) },
    ];
    for (const [text, cites] of [['Còn 1 công nợ quá hạn.', [1, 2]], ['Còn 1 chứng từ quá hạn.', [1, 2]], ['Còn 1 chứng từ quá hạn.', [1]], ['Còn 1 người công nợ quá hạn.', [1, 2]]] as const) {
      expect(checkBrief(answer(text, [...cites]), facts).sentences.length, `${text} ${cites}`).toBe(0);
    }
  });
});
