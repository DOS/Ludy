// SPDX-License-Identifier: AGPL-3.0-only
// A count of the brief's code must rest on its labelled line (#11884). A sentence that is exactly one of the code-count wordings (the not-overdue counts of #11848, the fact totals "Tổng N hóa đơn mở", the signing counts "Còn U người chưa ký")
// claims a count that code computes, and the count-label reader reads a count only against the labelled lines: with no labelled line cited it reads nothing, and a figure held only by an unlabelled cited line (a decision "giữ hợp đồng 2 năm, 2 triệu",
// an invoice number "5 open invoices") was not judged against them. On the brief path such a claim that no shape proves is dropped; only a sentence that cites no labelled line of its own kind and is an exact normalised quote of a cited unlabelled line
// keeps the verdict of the reader of dev. Only what must be dropped is here (what is kept is in test/brief-unlabelled-count.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

const receivable = (open: number, overdue: number, name = 'Công ty A'): string =>
  `Customer receivable for ${name}: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const PAYABLE = (n: number): string => `Supplier payable for Công ty B: 5.000.000 VND; ${n} unpaid bills; since 2026-10-02`;
const SIGN = (signed: number, total: number): string => `eSign contract for Công ty A: Hợp đồng bơ (sent; signed: ${signed} of ${total}; expires: 2026-12-31)`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const INVOICE_LINE = 'Recent sales invoice for Công ty A: number: 5 open invoices; issued: 2026-10-01; due: 2026-11-01; total: 100 VND; open';
const forms = (text: string): string[] => [text, text.normalize('NFD')];

// The wordings of the three exact families, for a count K, with the kind of line each one is about.
const WORDINGS = (k: number): ReadonlyArray<{ readonly text: string; readonly kind: string }> => [
  { text: `Còn ${k} hóa đơn chưa quá hạn.`, kind: 'customer_receivable' },
  { text: `${k} invoices not overdue.`, kind: 'customer_receivable' },
  { text: `Có ${k} hóa đơn mở, chưa quá hạn.`, kind: 'customer_receivable' },
  { text: `${k} open invoices, not overdue.`, kind: 'customer_receivable' },
  { text: `Có ${k} hóa đơn quá hạn, còn lại chưa quá hạn.`, kind: 'customer_receivable' },
  { text: `Tổng ${k} hóa đơn mở.`, kind: 'customer_receivable' },
  { text: `Khách có tổng ${k} hóa đơn mở.`, kind: 'customer_receivable' },
  { text: `Tổng ${k} hóa đơn chưa trả.`, kind: 'supplier_payable' },
  { text: `Nhà cung cấp có tổng ${k} hóa đơn chưa trả.`, kind: 'supplier_payable' },
  { text: `Còn ${k} người chưa ký.`, kind: 'sign_contract' },
  { text: `Hợp đồng có tổng ${k} người ký (${k} chưa ký).`, kind: 'sign_contract' },
  { text: `Có 1 người đã ký và ${k} người chưa ký.`, kind: 'sign_contract' },
];

describe('a count of the brief\'s code that no labelled line proves is dropped, whatever unlabelled line holds the figure', () => {
  it('drops the reviewer\'s cases: the figure is in a decision, or in the number of an invoice', () => {
    for (const form of forms('Còn 2 hóa đơn chưa quá hạn.')) {
      expect(briefFiguresPaired(form, [decision('giữ hợp đồng 2 năm, 2 triệu')], undefined, ['decision']), form).toBe(false);
      expect(briefFiguresPaired(form, [receivable(1, 0), decision('giữ hợp đồng 2 năm, 2 triệu')], undefined, ['customer_receivable', 'decision']), form).toBe(false);
    }
    for (const form of forms('Còn 5 hóa đơn chưa quá hạn.')) {
      expect(briefFiguresPaired(form, [receivable(3, 1), INVOICE_LINE], undefined, ['customer_receivable', 'customer_invoice']), form).toBe(false);
      expect(briefFiguresPaired(form, [INVOICE_LINE], undefined, ['customer_invoice']), form).toBe(false);
    }
  });

  it('drops every wording over a line of another kind that holds its figure, with no labelled line (the whole grid K 0..9, six kinds of unlabelled line)', () => {
    for (let k = 0; k <= 9; k += 1) {
      const lines: ReadonlyArray<readonly [string, string]> = [
        [decision(`giữ hợp đồng ${k} năm, ${k} triệu`), 'decision'],
        [`Open item: Gửi ${k} hóa đơn (not given to anyone yet)`, 'item'],
        [`Open deal for Công ty A: Gói ${k} hóa đơn (stage: proposal; amount: 2.000.000 VND)`, 'deal'],
        [`Recent sales invoice for Công ty A: number: ${k} open invoices; total: 100 VND; open`, 'customer_invoice'],
        [`Recent supplier bill for Công ty B: number: ${k} unpaid bills; total: 5 VND; unpaid`, 'supplier_bill'],
        [decision(`${k}`), 'decision'],
      ];
      for (const { text } of WORDINGS(k)) for (const [line, kind] of lines) for (const form of forms(text)) expect(briefFiguresPaired(form, [line], undefined, [kind]), `${form} | ${line}`).toBe(false);
    }
  });

  it('drops a wording that contradicts the cited labelled line of its own kind even when a person wrote the same words (a quote never overrides the line)', () => {
    const cases: ReadonlyArray<readonly [string, string, string, string]> = [
      ['Còn 2 hóa đơn chưa quá hạn.', receivable(5, 1), 'customer_receivable', decision('Còn 2 hóa đơn chưa quá hạn')],
      ['Tổng 3 hóa đơn mở.', receivable(2, 0), 'customer_receivable', decision('Tổng 3 hóa đơn mở')],
      ['Tổng 3 hóa đơn chưa trả.', PAYABLE(4), 'supplier_payable', decision('Tổng 3 hóa đơn chưa trả')],
      ['Còn 2 người chưa ký.', SIGN(1, 5), 'sign_contract', decision('Còn 2 người chưa ký')],
    ];
    for (const [sentence, line, kind, human] of cases) {
      for (const form of forms(sentence)) {
        expect(briefFiguresPaired(form, [line, human], undefined, [kind, 'decision']), form).toBe(false);
        expect(briefFiguresPaired(form, [human, line], undefined, ['decision', kind]), form).toBe(false);
      }
    }
  });

  it('drops a payable sentence whose count the payable line does not hold even when a second labelled line is cited and holds it', () => {
    const sentence = 'Nhà cung cấp còn 1 hóa đơn chưa trả.';
    for (const form of forms(sentence)) {
      expect(briefFiguresPaired(form, [PAYABLE(3), receivable(1, 0)], undefined, ['supplier_payable', 'customer_receivable']), form).toBe(false);
      expect(briefFiguresPaired(form, [receivable(1, 0), PAYABLE(3)], undefined, ['customer_receivable', 'supplier_payable']), form).toBe(false);
      expect(briefFiguresPaired(form, [PAYABLE(3), SIGN(1, 2)], undefined, ['supplier_payable', 'sign_contract']), form).toBe(false);
    }
  });

  it('drops a claim when one of two cited lines of its own kind proves it and the other contradicts it (a contradiction always drops)', () => {
    for (const form of forms('Còn 2 người chưa ký.')) {
      expect(briefFiguresPaired(form, [SIGN(1, 3), SIGN(0, 5)], undefined, ['sign_contract', 'sign_contract']), form).toBe(false);
      expect(briefFiguresPaired(form, [SIGN(0, 5), SIGN(1, 3)], undefined, ['sign_contract', 'sign_contract']), form).toBe(false);
    }
    for (const form of forms('Còn 2 hóa đơn chưa quá hạn.')) {
      expect(briefFiguresPaired(form, [receivable(3, 1), receivable(5, 1)], undefined, ['customer_receivable', 'customer_receivable']), form).toBe(false);
      expect(briefFiguresPaired(form, [receivable(5, 1), receivable(3, 1)], undefined, ['customer_receivable', 'customer_receivable']), form).toBe(false);
    }
    for (const form of forms('Tổng 3 hóa đơn chưa trả.')) {
      expect(briefFiguresPaired(form, [PAYABLE(3), PAYABLE(4)], undefined, ['supplier_payable', 'supplier_payable']), form).toBe(false);
      expect(briefFiguresPaired(form, [PAYABLE(4), PAYABLE(3)], undefined, ['supplier_payable', 'supplier_payable']), form).toBe(false);
    }
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'sign_contract', text: SIGN(1, 3), typed: ['Công ty A', 'Hợp đồng bơ'] }, { kind: 'sign_contract', text: SIGN(0, 5), typed: ['Công ty A', 'Hợp đồng bơ'] }];
    expect(checkBrief(answer('Còn 2 người chưa ký.', [1, 2]), facts).sentences.length).toBe(0);
  });

  it('drops a near quote: the words of a person with another count, or another wording with the same count', () => {
    const human = decision('Còn 2 hóa đơn chưa quá hạn, cần nhắc khách');
    for (const sentence of ['Còn 3 hóa đơn chưa quá hạn.', 'Còn 22 hóa đơn chưa quá hạn.', 'Còn 1 hóa đơn chưa quá hạn.', 'Tổng 2 hóa đơn mở.', '2 invoices not overdue.', 'Có 2 hóa đơn mở, chưa quá hạn.']) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [human], undefined, ['decision']), form).toBe(false);
    }
    // the quote is a run of whole words of the line: glued to a letter or a digit it is no quote
    for (const line of [decision('xCòn 2 hóa đơn chưa quá hạn'), decision('Còn 2 hóa đơn chưa quá hạnx'), decision('Còn 2 hóa đơn chưa quá hạn7'), decision('7Còn 2 hóa đơn chưa quá hạn')]) {
      expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [line], undefined, ['decision']), line).toBe(false);
    }
  });

  it('drops a wording that cites the wrong labelled line (a payable wording over a receivable, a signing count over a payable) with a decision that holds the figure', () => {
    expect(briefFiguresPaired('Tổng 3 hóa đơn chưa trả.', [decision('Chốt 3 hóa đơn mở với khách'), receivable(3, 0)], undefined, ['decision', 'customer_receivable'])).toBe(false);
    expect(briefFiguresPaired('Còn 3 người chưa ký.', [decision('Chốt 3 hóa đơn mở'), PAYABLE(3)], undefined, ['decision', 'supplier_payable'])).toBe(false);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [SIGN(1, 3), decision('giữ hợp đồng 2 năm')], undefined, ['sign_contract', 'decision'])).toBe(false);
  });

  it('drops them in the brief end to end (checkBrief) and in the digest (checkDigest, which cites decisions and items)', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'decision', text: decision('giữ hợp đồng 2 năm, 2 triệu') }, { kind: 'customer_receivable', text: receivable(1, 0), typed: ['Công ty A'] }, { kind: 'customer_invoice', text: INVOICE_LINE }];
    for (const [text, cites] of [['Còn 2 hóa đơn chưa quá hạn.', [1]], ['Còn 2 hóa đơn chưa quá hạn.', [1, 2]], ['Còn 5 hóa đơn chưa quá hạn.', [2, 3]], ['Tổng 2 hóa đơn mở.', [1]], ['Còn 2 người chưa ký.', [1]]] as const) {
      expect(checkBrief(answer(text, [...cites]), facts).sentences.length, `${text} ${cites.join(',')}`).toBe(0);
    }
    const digestFacts = [{ kind: 'decision', text: decision('giữ hợp đồng 2 năm, 2 triệu') }, { kind: 'item', text: 'Open item: Gửi 2 hóa đơn (not given to anyone yet)' }];
    for (const [text, cites] of [['Còn 2 hóa đơn chưa quá hạn.', [1]], ['Tổng 2 hóa đơn mở.', [2]], ['Còn 2 người chưa ký.', [1, 2]]] as const) {
      expect(checkDigest(answer(text, [...cites]), digestFacts as never).sentences.length, `${text} ${cites.join(',')}`).toBe(0);
    }
  });
});
