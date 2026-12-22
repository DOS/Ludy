// SPDX-License-Identifier: AGPL-3.0-only
// The generic count wordings of `honestShape` are about ONE kind of line each (#11892): "Có K hóa đơn mở." and "Còn K hóa đơn quá hạn." a customer receivable, "Còn K nghĩa vụ quá hạn.", "Có K nghĩa vụ." and "Còn K quá hạn, là nghĩa vụ." a confirmed
// obligation, "Hợp đồng có K người đã kí." an eSign contract. The count-label reader judged them against whichever labelled line was cited and read nothing when none was, so a figure that stands in a decision, an item or a bill, or a labelled line of
// another kind, kept them over a count nobody computed. On the brief path a generic wording is dropped unless every cited line of its own kind gives the verdict of the reader of dev by itself, or no line of its own kind is cited and the sentence is an exact
// quote of a cited unlabelled line. Only what must be dropped is here (what is kept is in test/brief-generic-count.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';

const receivable = (open: number, overdue: number): string =>
  `Customer receivable for Công ty A: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-01`;
const obligation = (pending: number, overdue: number): string =>
  `Confirmed obligation for Công ty A: Hợp đồng (${pending} pending ${pending === 1 ? 'obligation' : 'obligations'}${overdue > 0 ? ` (${overdue} overdue)` : ''})`;
const payable = (n: number): string => `Supplier payable for Công ty B: 5.000.000 VND; ${n} unpaid bills; since 2026-10-02`;
const sign = (signed: number, total: number): string => `eSign contract for Công ty A: Hợp đồng bơ (sent; signed: ${signed} of ${total}; expires: 2026-12-31)`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const forms = (text: string): string[] => [text, text.normalize('NFD')];

// The generic wordings for a count K, with the kind of line each one is about.
const GENERIC = (k: number): ReadonlyArray<{ readonly text: string; readonly kind: string }> => [
  { text: `Có ${k} hóa đơn mở.`, kind: 'customer_receivable' },
  { text: `Còn ${k} hóa đơn quá hạn.`, kind: 'customer_receivable' },
  { text: `Còn ${k} nghĩa vụ quá hạn.`, kind: 'sign_obligation' },
  { text: `Có ${k} nghĩa vụ.`, kind: 'sign_obligation' },
  { text: `Còn ${k} quá hạn, là nghĩa vụ.`, kind: 'sign_obligation' },
  { text: `Hợp đồng có ${k} người đã kí.`, kind: 'sign_contract' },
];

describe('a generic count wording that no line of its own kind proves is dropped', () => {
  it('drops every wording over a decision, an item, a deal, an invoice or a bill that holds its figure, with no labelled line cited (K 0..9)', () => {
    for (let k = 0; k <= 9; k += 1) {
      const lines: ReadonlyArray<readonly [string, string]> = [
        [decision(`giữ hợp đồng ${k} năm, ${k} triệu`), 'decision'],
        [`Open item: Gửi ${k} hóa đơn (not given to anyone yet)`, 'item'],
        [`Open deal for Công ty A: Gói ${k} hóa đơn (stage: proposal; amount: 2.000.000 VND)`, 'deal'],
        [`Recent sales invoice for Công ty A: number: ${k} open invoices; total: 100 VND; open`, 'customer_invoice'],
        [`Recent supplier bill for Công ty B: number: ${k} unpaid bills; total: 5 VND; unpaid`, 'supplier_bill'],
        [decision(`${k}`), 'decision'],
      ];
      for (const { text } of GENERIC(k)) for (const [line, kind] of lines) for (const form of forms(text)) expect(briefFiguresPaired(form, [line], undefined, [kind]), `${form} | ${line}`).toBe(false);
    }
  });

  it('drops every wording over a labelled line of ANOTHER kind that holds its figure (the receivable wording over an obligation, the obligation wording over a receivable, the signing wording over both)', () => {
    for (let k = 1; k <= 9; k += 1) {
      const cases: ReadonlyArray<readonly [string, string, string]> = [
        [`Có ${k} hóa đơn mở.`, obligation(k, 0), 'sign_obligation'],
        [`Còn ${k} hóa đơn quá hạn.`, obligation(k + 1, k), 'sign_obligation'],
        [`Còn ${k} nghĩa vụ quá hạn.`, receivable(k + 1, k), 'customer_receivable'],
        [`Có ${k} nghĩa vụ.`, receivable(k, 0), 'customer_receivable'],
        [`Hợp đồng có ${k} người đã kí.`, receivable(k, 0), 'customer_receivable'],
        [`Hợp đồng có ${k} người đã kí.`, obligation(k, 0), 'sign_obligation'],
        [`Có ${k} hóa đơn mở.`, sign(k, k + 1), 'sign_contract'],
      ];
      for (const [text, line, kind] of cases) for (const form of forms(text)) expect(briefFiguresPaired(form, [line], undefined, [kind]), `${form} | ${line}`).toBe(false);
    }
  });

  it('drops a wording whose figure a decision holds while the cited line of its own kind says another count (the figure is not the line\'s)', () => {
    for (let k = 1; k <= 9; k += 1) {
      const lines: ReadonlyArray<readonly [string, string, string]> = [
        [`Có ${k} hóa đơn mở.`, receivable(k + 1, 0), 'customer_receivable'],
        [`Còn ${k} hóa đơn quá hạn.`, receivable(k + 3, k + 1), 'customer_receivable'],
        [`Còn ${k} nghĩa vụ quá hạn.`, obligation(k + 2, k + 1), 'sign_obligation'],
        [`Hợp đồng có ${k} người đã kí.`, sign(k + 1, k + 2), 'sign_contract'],
      ];
      for (const [text, line, kind] of lines) {
        const held = decision(`giữ hợp đồng ${k} năm, ${k} triệu`);
        for (const form of forms(text)) {
          expect(briefFiguresPaired(form, [held, line], undefined, ['decision', kind]), `${form} | ${line}`).toBe(false);
          expect(briefFiguresPaired(form, [line, held], undefined, [kind, 'decision']), `${form} | ${line}`).toBe(false);
        }
      }
    }
  });

  it('drops a wording that cites a payable (another kind) with the decision that holds the figure', () => {
    for (let k = 1; k <= 9; k += 1) {
      expect(briefFiguresPaired(`Có ${k} hóa đơn mở.`, [payable(k), decision(`Có ${k} người đã kí`)], undefined, ['supplier_payable', 'decision'])).toBe(false);
    }
  });

  it('drops the near variants of a generic wording as it drops the plain one (closing marks, brackets, a prefix that says who or when)', () => {
    for (let k = 1; k <= 9; k += 1) {
      const held = decision(`giữ hợp đồng ${k} năm, ${k} triệu`);
      for (const text of [`Có ${k} hóa đơn mở!!`, `(Còn ${k} hóa đơn quá hạn.)`, `Hiện còn ${k} nghĩa vụ quá hạn…`, `Khách có ${k} hóa đơn mở.`, `- Hợp đồng có ${k} người đã kí.`]) {
        for (const form of forms(text)) expect(briefFiguresPaired(form, [held], undefined, ['decision']), form).toBe(false);
      }
    }
  });

  it('drops a wording when two cited lines of its own kind disagree (one proves the count, the other says another)', () => {
    for (let k = 1; k <= 9; k += 1) {
      for (const form of forms(`Có ${k} hóa đơn mở.`)) {
        expect(briefFiguresPaired(form, [receivable(k, 0), receivable(k + 1, 0)], undefined, ['customer_receivable', 'customer_receivable']), form).toBe(false);
        expect(briefFiguresPaired(form, [receivable(k + 1, 0), receivable(k, 0)], undefined, ['customer_receivable', 'customer_receivable']), form).toBe(false);
      }
      for (const form of forms(`Còn ${k} nghĩa vụ quá hạn.`)) expect(briefFiguresPaired(form, [obligation(k + 2, k), obligation(k + 2, k + 1)], undefined, ['sign_obligation', 'sign_obligation']), form).toBe(false);
    }
  });

  it('drops a wording whose count phrase a line says under a negation, a condition or a question, or of another party', () => {
    for (let k = 1; k <= 9; k += 1) {
      for (const text of [`Có ${k} hóa đơn mở.`, `Còn ${k} nghĩa vụ quá hạn.`]) {
        const phrase = text.replace(/^(?:Có|Còn) /u, '').replace(/\.$/u, '');
        for (const line of [`Không đúng là chốt ${phrase} với khách`, `Nếu chốt ${phrase} thì giảm giá`, `Công ty khác chốt ${phrase}`, `Chốt ${phrase}?`]) {
          for (const form of forms(text)) expect(briefFiguresPaired(form, [decision(line)], undefined, ['decision']), `${form} | ${line}`).toBe(false);
        }
      }
    }
  });
});
