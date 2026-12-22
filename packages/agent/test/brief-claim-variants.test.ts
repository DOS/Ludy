// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11893: a plain quote of a person's line is still kept (also inside a longer clause, with a comma before it, after a colon, before a note), a proven count is still kept next to a line that says the words under a negation, the generic wordings are untouched, and a full-width sentence is kept over the line that writes the same full-width words. The sentences that must be dropped (near variants of the claim wordings, a quote under a negation, a condition, a doubt, of another party, as a question, or with a mark
// after it) are in test/invariant/member-vy-figure-claim-variants-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

const receivable = (open: number, overdue: number): string =>
  `Customer receivable for Công ty A: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;

describe('a plain quote of a person\'s line is kept, whatever else the line says', () => {
  const claims: ReadonlyArray<readonly [string, string]> = [
    ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
    ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
    ['Tổng 3 hóa đơn chưa trả.', 'tổng 3 hóa đơn chưa trả'],
    ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
    ['2 open invoices, not overdue.', '2 open invoices, not overdue'],
  ];

  it('keeps the quote as the whole line, inside a longer clause, after a comma, a colon or a stop, before a note or a bracket', () => {
    for (const [sentence, words] of claims) {
      for (const text of [words, `${words}, cần nhắc khách`, `${words} cần nhắc`, `Cần xem: ${words}`, `Ghi chú: ${words}; xử lý trước thứ sáu`, `Khách chưa trả, ${words} cần nhắc`, `Khách báo ${words} nên xin gia hạn`, `Đã gọi khách. ${words}. Hẹn gửi lại thứ sáu`, `Chốt: ${words} (đã kiểm tra)`, `Theo kế toán, ${words}`]) {
        for (const form of [sentence, sentence.normalize('NFD')]) expect(briefFiguresPaired(form, [decision(text)], undefined, ['decision']), `${form} | ${text}`).toBe(true);
      }
    }
  });

  it('keeps the quote when the closing mark of the sentence differs and the person\'s line is cited among other unlabelled lines', () => {
    const lines = [decision('Còn 2 hóa đơn chưa quá hạn, cần nhắc khách'), 'Open item: Gửi báo giá (not given to anyone yet)'];
    for (const sentence of ['Còn 2 hóa đơn chưa quá hạn.', 'Còn 2 hóa đơn chưa quá hạn', 'còn 2 hóa đơn chưa quá hạn!']) {
      expect(briefFiguresPaired(sentence, lines, undefined, ['decision', 'item']), sentence).toBe(true);
      expect(briefFiguresPaired(sentence, [...lines].reverse(), undefined, ['item', 'decision']), sentence).toBe(true);
    }
  });

  it('keeps a full-width sentence over the line that writes the same full-width words (a person wrote them), as dev keeps it', () => {
    expect(briefFiguresPaired('Còn ２ hóa đơn chưa quá hạn.', [decision('Còn ２ hóa đơn chưa quá hạn')], undefined, ['decision'])).toBe(true);
    expect(briefFiguresPaired('Tổng ３ hóa đơn mở.', [decision('Chốt: tổng ３ hóa đơn mở, cần nhắc')], undefined, ['decision'])).toBe(true);
    // a full-width sentence over a line that writes the same words with ASCII digits is a quote too (the same words once the digits are read as digits), as dev keeps it
    expect(briefFiguresPaired('Còn ２ hóa đơn chưa quá hạn.', [decision('Còn 2 hóa đơn chưa quá hạn, cần nhắc khách')], undefined, ['decision'])).toBe(true);
  });

  it('keeps a quote of a decision end to end in the brief', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'decision', text: decision('Khách chưa trả, còn 2 hóa đơn chưa quá hạn cần nhắc') }, { kind: 'customer_receivable', text: receivable(3, 1), typed: ['Công ty A'] }];
    expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', [1]), facts).sentences.length).toBe(1);
    expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', [2]), facts).sentences.length).toBe(1);
  });
});

describe('what is not a claim or a quote of this change is read as before', () => {
  it('keeps a generic wording that quotes a person\'s line and drops one that only shares its figure with it (#11892)', () => {
    expect(briefFiguresPaired('Còn 1 nghĩa vụ quá hạn.', [decision('Còn 1 nghĩa vụ quá hạn cần nhắc')], undefined, ['decision'])).toBe(true);
    expect(briefFiguresPaired('Có 2 hóa đơn mở.', [decision('Có 2 hóa đơn mở với khách')], undefined, ['decision'])).toBe(true);
    // "2 hóa đơn mở" inside "Chốt 2 hóa đơn mở với khách" is not the sentence: the figure is a person's, the count of the open invoices is nobody's
    expect(briefFiguresPaired('Có 2 hóa đơn mở.', [decision('Chốt 2 hóa đơn mở với khách')], undefined, ['decision'])).toBe(false);
  });

  it('keeps a proven plain count when a decision that says the same words under a negation is cited beside the line (the shape proves it; the quote is not needed)', () => {
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [receivable(3, 1), decision('Không đúng là còn 2 hóa đơn chưa quá hạn')], undefined, ['customer_receivable', 'decision'])).toBe(true);
    expect(briefFiguresPaired('Tổng 3 hóa đơn mở.', [decision('Nếu tổng 3 hóa đơn mở thì giảm giá'), receivable(3, 1)], undefined, ['decision', 'customer_receivable'])).toBe(true);
  });

  // A count in words ("Còn hai hóa đơn chưa quá hạn.") is not read as a claim: it needs a table of number words and widens what the reader decides; it keeps the verdict of the reader of dev (#11893).
  it.todo('reads a count in words ("Còn hai hóa đơn chưa quá hạn.") as a claim of the code');
});
