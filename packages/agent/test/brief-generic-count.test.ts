// SPDX-License-Identifier: AGPL-3.0-only
// What stays kept after #11892: the generic count wordings that a line of their own kind proves by itself (alone, beside a decision or a line of another kind, in both orders, NFC and NFD), and the exact quote of a person's line when no line of the
// wording's own kind is cited. The callers that pass no kinds (customer voice, project status, open focus) read as before. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const receivable = (open: number, overdue: number): string =>
  `Customer receivable for Công ty A: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-01`;
const obligation = (pending: number, overdue: number): string =>
  `Confirmed obligation for Công ty A: Hợp đồng (${pending} pending ${pending === 1 ? 'obligation' : 'obligations'}${overdue > 0 ? ` (${overdue} overdue)` : ''})`;
const sign = (signed: number, total: number): string => `eSign contract for Công ty A: Hợp đồng bơ (sent; signed: ${signed} of ${total}; expires: 2026-12-31)`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const forms = (text: string): string[] => [text, text.normalize('NFD')];

describe('the generic count wordings that their own line proves stay kept', () => {
  it('keeps a wording over the one line of its own kind that holds the count, alone and beside a decision or a line of another kind, in both orders', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['Có 5 hóa đơn mở.', receivable(5, 2), 'customer_receivable'],
      ['Còn 2 hóa đơn quá hạn.', receivable(5, 2), 'customer_receivable'],
      ['Còn 1 nghĩa vụ quá hạn.', obligation(4, 1), 'sign_obligation'],
      ['Có 4 nghĩa vụ.', obligation(4, 1), 'sign_obligation'],
      ['Còn 1 quá hạn, là nghĩa vụ.', obligation(4, 1), 'sign_obligation'],
      ['Hợp đồng có 2 người đã kí.', sign(2, 3), 'sign_contract'],
    ];
    for (const [text, line, kind] of cases) {
      for (const form of forms(text)) {
        expect(briefFiguresPaired(form, [line], undefined, [kind]), `${form} | ${line}`).toBe(true);
        expect(briefFiguresPaired(form, [line, decision('giữ hợp đồng 9 năm')], undefined, [kind, 'decision']), `${form} | ${line}`).toBe(true);
        expect(briefFiguresPaired(form, [decision('giữ hợp đồng 9 năm'), line], undefined, ['decision', kind]), `${form} | ${line}`).toBe(true);
      }
    }
  });

  it('keeps the exact quote of a person\'s line when no line of the wording\'s own kind is cited, a quote inside a longer clause too', () => {
    for (const form of forms('Còn 1 nghĩa vụ quá hạn.')) expect(briefFiguresPaired(form, [decision('Còn 1 nghĩa vụ quá hạn cần nhắc')], undefined, ['decision']), form).toBe(true);
    for (const form of forms('Có 3 hóa đơn mở.')) expect(briefFiguresPaired(form, [decision('Có 3 hóa đơn mở')], undefined, ['decision']), form).toBe(true);
  });

  it('keeps "chưa trả" over the one cited line of either kind that proves it (a customer\'s open invoices or a supplier\'s unpaid bills), the other kind being another fact, and drops it when neither proves it', () => {
    const payable = (n: number): string => `Supplier payable for Công ty B: 5.000.000 VND; ${n} unpaid bills; since 2026-10-02`;
    for (const form of forms('Có 3 hóa đơn chưa trả.')) {
      expect(briefFiguresPaired(form, [payable(3)], undefined, ['supplier_payable']), form).toBe(true);
      expect(briefFiguresPaired(form, [receivable(3, 0)], undefined, ['customer_receivable']), form).toBe(true);
      expect(briefFiguresPaired(form, [payable(3), receivable(2, 0)], undefined, ['supplier_payable', 'customer_receivable']), form).toBe(true);
      expect(briefFiguresPaired(form, [receivable(3, 0), payable(2)], undefined, ['customer_receivable', 'supplier_payable']), form).toBe(true);
      expect(briefFiguresPaired(form, [payable(4), receivable(2, 0)], undefined, ['supplier_payable', 'customer_receivable']), form).toBe(false);
      expect(briefFiguresPaired(form, [decision('giữ hợp đồng 3 năm, 3 triệu')], undefined, ['decision']), form).toBe(false);
    }
  });

  it('keeps a wording whose count phrase (without its verb) a person says plainly in a line that no label reads', () => {
    for (const form of forms('Có 2 hóa đơn mở.')) expect(briefFiguresPaired(form, [decision('Chốt 2 hóa đơn mở với khách')], undefined, ['decision']), form).toBe(true);
    for (const form of forms('Còn 1 nghĩa vụ quá hạn.')) expect(briefFiguresPaired(form, [decision('Nhắc 1 nghĩa vụ quá hạn với khách')], undefined, ['decision']), form).toBe(true);
  });

  it('reads the callers that pass no kinds as before (the gate is for the brief path only)', () => {
    expect(briefFiguresPaired('Có 3 hóa đơn mở.', [decision('Có 3 hóa đơn mở')])).toBe(true);
    // a caller that gives the typed pieces but no kinds reads as before (#11771: with neither, a count against a builder line is dropped)
    expect(briefFiguresPaired('Có 5 hóa đơn mở.', [receivable(5, 2)], [['Công ty A']])).toBe(true);
  });
});
