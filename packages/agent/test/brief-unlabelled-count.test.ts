// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11884: a count of the brief's code that a shape proves is kept (also with an unlabelled line cited beside it); an exact quote of a line a person wrote, with no labelled line of the wording's kind cited, keeps the verdict
// of the reader of dev; the generic wordings and the callers without kinds are untouched. The sentences that must be dropped are in test/invariant/member-vy-figure-unlabelled-count-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

const receivable = (open: number, overdue: number): string =>
  `Customer receivable for Công ty A: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;

describe('a proven count is kept, a quote of a person is read as before, the rest is untouched', () => {
  it('keeps a proven count with a decision cited beside the line, even when the decision holds the same figure', () => {
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [receivable(3, 1), decision('giữ hợp đồng 2 năm, 2 triệu')], undefined, ['customer_receivable', 'decision'])).toBe(true);
    expect(briefFiguresPaired('Tổng 3 hóa đơn mở.', [decision('Chốt 3 hóa đơn mở'), receivable(3, 1)], undefined, ['decision', 'customer_receivable'])).toBe(true);
    expect(briefFiguresPaired('Còn 2 người chưa ký.', [decision('hạn 2 tuần'), 'eSign contract for Công ty A: Hợp đồng bơ (sent; signed: 1 of 3; expires: 2026-12-31)'], undefined, ['decision', 'sign_contract'])).toBe(true);
  });

  it('keeps an exact quote of a person\'s line when no labelled line of the wording\'s kind is cited (the words are the person\'s, the reader of dev decides)', () => {
    const lines = [decision('Còn 2 hóa đơn chưa quá hạn'), decision('Còn 2 hóa đơn chưa quá hạn, cần nhắc khách'), decision('cần xem: còn 2 hóa đơn chưa quá hạn'), decision('CÒN  2 hóa đơn  chưa quá hạn.')];
    for (const line of lines) for (const form of ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn', 'Còn 2 hóa đơn chưa quá hạn!'.normalize('NFD')]) {
      expect(briefFiguresPaired(form, [line], undefined, ['decision']), `${form} | ${line}`).toBe(true);
    }
    expect(briefFiguresPaired('Tổng 3 hóa đơn mở.', ['Open item: Tổng 3 hóa đơn mở (not given to anyone yet)'], undefined, ['item'])).toBe(true);
  });

  it('keeps the brief end to end for a quote of a decision, and for a proven count cited next to it', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'decision', text: decision('Còn 2 hóa đơn chưa quá hạn') }, { kind: 'customer_receivable', text: receivable(3, 1), typed: ['Công ty A'] }];
    expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', [1]), facts).sentences.length).toBe(1);
    expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', [2]), facts).sentences.length).toBe(1);
    expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', [1, 2]), facts).sentences.length).toBe(1);
    expect(checkBrief(answer('Còn 3 hóa đơn chưa quá hạn.', [1]), facts).sentences.length).toBe(0);
  });

  it('leaves the callers that know no kinds as they were, and the generic wordings that quote a person\'s line (#11892 binds the rest to the kind of line)', () => {
    // a person\'s line that says the generic count words themselves grounds them ("Còn 1 nghĩa vụ quá hạn."); a figure that only stands in a line does not (#11892)
    expect(briefFiguresPaired('Có 2 hóa đơn mở.', [decision('Chốt 2 hóa đơn mở với khách')], undefined, ['decision'])).toBe(false);
    expect(briefFiguresPaired('Còn 1 nghĩa vụ quá hạn.', [decision('Còn 1 nghĩa vụ quá hạn cần nhắc')], undefined, ['decision'])).toBe(true);
    // the other features pass no kinds: the shapes do not apply and neither does this rule
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [decision('giữ hợp đồng 2 năm, 2 triệu')])).toBe(true);
    expect(briefFiguresPaired('Tổng 2 hóa đơn mở.', [decision('hạn 2 tuần')])).toBe(true);
  });

  it('keeps a payable sentence that its own payable line proves when a second labelled line is cited beside it (the shapes want one labelled line; the readers still judge it)', () => {
    const payable = 'Supplier payable for Công ty A: 5.000.000 VND; 3 unpaid bills; since 2026-10-02';
    const others: ReadonlyArray<readonly [string, string]> = [
      [receivable(1, 0), 'customer_receivable'],
      ['eSign contract for Công ty A: Hợp đồng bơ (sent; signed: 1 of 2; expires: 2026-12-31)', 'sign_contract'],
      ['Confirmed obligation for Công ty A: Hợp đồng bơ (value: 100 VND; 2 pending obligations (1 overdue))', 'sign_obligation'],
    ];
    for (const sentence of ['Nhà cung cấp còn 3 hóa đơn chưa trả.', 'Nhà cung cấp có 3 hóa đơn chưa trả.']) {
      for (const [other, kind] of others) {
        for (const form of [sentence, sentence.normalize('NFD')]) {
          expect(briefFiguresPaired(form, [payable, other], [['Công ty A'], undefined], ['supplier_payable', kind]), `${form} | ${kind}`).toBe(true);
          expect(briefFiguresPaired(form, [other, payable], [undefined, ['Công ty A']], [kind, 'supplier_payable']), `${form} | ${kind}`).toBe(true);
        }
      }
    }
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'supplier_payable', text: payable, typed: ['Công ty A'] }, { kind: 'customer_receivable', text: receivable(1, 0), typed: ['Công ty A'] }];
    expect(checkBrief(answer('Nhà cung cấp còn 3 hóa đơn chưa trả.', [1, 2]), facts).sentences.length).toBe(1);
    // the same sentence with a count the payable does not hold is dropped, whatever else is cited
    expect(checkBrief(answer('Nhà cung cấp còn 1 hóa đơn chưa trả.', [1, 2]), facts).sentences.length).toBe(0);
  });

  it('reads the two spellings of "hóa" and "hoá" as one in an exact quote of a person\'s line, as the wordings do', () => {
    for (const [sentence, line] of [
      ['Nhà cung cấp còn 3 hóa đơn chưa trả.', 'Nhà cung cấp còn 3 hoá đơn chưa trả, cần nhắc'],
      ['Nhà cung cấp còn 3 hoá đơn chưa trả.', 'Nhà cung cấp còn 3 hóa đơn chưa trả, cần nhắc'],
      ['Tổng 3 hoá đơn mở.', 'Tổng 3 hóa đơn mở'],
    ] as const) {
      for (const form of [sentence, sentence.normalize('NFD')]) expect(briefFiguresPaired(form, [decision(line)], undefined, ['decision']), `${form} | ${line}`).toBe(true);
    }
  });
});
