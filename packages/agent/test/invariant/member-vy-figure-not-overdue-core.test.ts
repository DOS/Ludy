// SPDX-License-Identifier: AGPL-3.0-only
// The open invoices that are not overdue (#11848): "Còn K hóa đơn chưa quá hạn." is true for the receivable line of the brief builder ("N open invoices[; M overdue]") iff K = N - M, and the count is no figure of the line. Only
// that arithmetic, for exactly one cited line of the builder's kind `customer_receivable`, may keep such a sentence. Only what must be dropped is here (the honest sentences that must keep passing are in test/brief-not-overdue.test.ts):
// a wrong count, "not yet due", every other wording, no kinds, another kind, two cited lines, a payable or an eSign line with the same words, a count of one kind of line appended to another, and the features that cite lines a person wrote.
// Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkCustomerVoice } from '../../src/member-vy/meeting-customer-voice.ts';
import { checkOpenFocus } from '../../src/member-vy/meeting-open-focus.ts';
import { checkProjectStatus } from '../../src/member-vy/meeting-project-status.ts';

const lineOf = (open: number, overdue: number, name = 'Công ty A'): string =>
  `Customer receivable for ${name}: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const PAYABLE = 'Supplier payable for Công ty B: 5.000.000 VND; 4 unpaid bills; since 2026-10-02';
const SIGN = 'eSign contract for Công ty A: Hợp đồng dịch vụ (sent; signed: 1 of 3; expires: 2026-12-31)';
const OBLIGATION = 'Confirmed obligation for Công ty A: Hợp đồng dịch vụ (value: 100 VND; 2 pending obligations (1 overdue))';
const forms = (text: string): string[] => [text, text.normalize('NFD')];
const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });

// The true count of each wording, by the arithmetic (open N, overdue M, the sentence's count K).
const WORDINGS: ReadonlyArray<{ readonly sentences: (k: number) => readonly string[]; readonly truth: (n: number, m: number, k: number) => boolean }> = [
  { sentences: (k) => [`Còn ${k} hóa đơn chưa quá hạn.`, `Có ${k} hóa đơn chưa quá hạn.`, `${k} invoices not overdue.`], truth: (n, m, k) => k >= 1 && k === n - m },
  { sentences: (k) => [`Có ${k} hóa đơn mở, chưa quá hạn.`, `Còn ${k} hóa đơn mở chưa quá hạn.`, `${k} open invoices, not overdue.`], truth: (n, m, k) => m === 0 && k === n },
  { sentences: (k) => [`Có ${k} hóa đơn quá hạn, còn lại chưa quá hạn.`], truth: (n, m, k) => m >= 1 && k === m && n - m >= 1 },
];
const TRUE_COUNT = (n: number, m: number): string => `Còn ${n - m} hóa đơn chưa quá hạn.`;

describe('a count of the invoices that are not overdue that is not N - M of the line is dropped', () => {
  it('drops every wording whose count is not true for the line (the whole grid N 1..9, M 0..N, K 0..12)', () => {
    for (let n = 1; n <= 9; n += 1) {
      for (let m = 0; m <= n; m += 1) {
        for (const wording of WORDINGS) {
          for (let k = 0; k <= 12; k += 1) {
            if (wording.truth(n, m, k)) continue;
            for (const sentence of wording.sentences(k)) for (const form of forms(sentence)) expect(briefFiguresPaired(form, [lineOf(n, m)], undefined, ['customer_receivable']), `${form} | N=${n} M=${m}`).toBe(false);
          }
        }
      }
    }
  });

  it('drops the "open" wordings when a part of the open invoices is overdue, as they claim all the open invoices are not', () => {
    for (const sentence of ['Có 2 hóa đơn mở, chưa quá hạn.', 'Còn 2 hóa đơn mở chưa quá hạn.', '2 open invoices, not overdue.', 'Có 3 hóa đơn mở, chưa quá hạn.', '3 open invoices, not overdue.']) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [lineOf(5, 3)], undefined, ['customer_receivable']), form).toBe(false);
    }
  });

  it('drops "chưa đến hạn" and "not yet due" (an invoice due today is open, not overdue and not yet due-in-the-future, and the line has no count of those), whatever the count', () => {
    for (let k = 0; k <= 9; k += 1) {
      for (const sentence of [`Còn ${k} hóa đơn chưa đến hạn.`, `Còn ${k} hóa đơn chưa tới hạn.`, `Có ${k} hóa đơn mở, chưa đến hạn.`, `${k} open invoices, not yet due.`, `${k} invoices not yet due.`, `Có ${k} hóa đơn quá hạn, còn lại chưa đến hạn.`]) {
        for (const form of forms(sentence)) for (const [n, m] of [[2, 0], [3, 1], [5, 3], [4, 0]] as const) expect(briefFiguresPaired(form, [lineOf(n, m)], undefined, ['customer_receivable']), `${form} | N=${n} M=${m}`).toBe(false);
      }
    }
  });

  it('drops any other wording, an extra word, a name, a second figure, a negator or a question: the shapes are anchored on the whole sentence', () => {
    const fact = lineOf(3, 1);
    for (const sentence of [
      'Khách còn 2 hóa đơn chưa quá hạn.', 'Công ty A còn 2 hóa đơn chưa quá hạn.', 'Còn 2 hóa đơn chưa quá hạn hôm nay.', 'Còn 2 hóa đơn chưa quá hạn và 1 quá hạn.', 'Còn 2 hóa đơn chưa quá hạn, 500.000 VND.', 'Còn 2 hóa đơn chưa quá hạn 12/01.',
      'Còn 2 hóa đơn chưa quá hạn?', 'Còn 2 hóa đơn chưa quá hạn?!', 'Còn 2 hóa đơn không chưa quá hạn.', 'Còn 2 hóa đơn không quá hạn.', 'Còn 2 hóa đơn chưa hề quá hạn.', 'Còn 2 hóa đơn chưa quá hạn, còn lại quá hạn.', 'Chỉ còn 2 hóa đơn chưa quá hạn.',
      'Còn khoảng 2 hóa đơn chưa quá hạn.', 'Còn hai hóa đơn chưa quá hạn.', 'Còn 2 hóa đơn chưa quá hạn 3 ngày.', 'Còn 2 hóa đơn chưa quá hạn nữa.', 'Không còn 2 hóa đơn chưa quá hạn.', 'Hết 2 hóa đơn chưa quá hạn.', '2 hóa đơn chưa quá hạn.',
      'Còn 02 hóa đơn chưa quá hạn.0', 'Còn 2 hóa đơn chưa quá hạn, 1 quá hạn.', '2 invoices are not overdue.', '2 invoices not overdue yet.', 'About 2 invoices not overdue.', '2 invoices, not overdue.', 'Còn 2 hóa đơn và 1 hóa đơn chưa quá hạn.',
    ]) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [fact], undefined, ['customer_receivable']), form).toBe(false);
    }
  });

  it('keeps the compound to the one exact sentence "Có M hóa đơn quá hạn, còn lại chưa quá hạn." for the overdue count of the line and a rest', () => {
    const fact = lineOf(3, 1);
    for (const sentence of [
      'Còn 1 hóa đơn quá hạn, còn lại chưa quá hạn.', 'Có 1 hóa đơn quá hạn và còn lại chưa quá hạn.', 'Có 1 hóa đơn quá hạn, còn lại đều chưa quá hạn.', 'Có 1 hóa đơn quá hạn, 2 chưa quá hạn.', 'Có 1 hóa đơn quá hạn; còn lại chưa quá hạn.',
      'Có 1 hóa đơn mở quá hạn, còn lại chưa quá hạn.', 'Có 1 quá hạn, còn lại chưa quá hạn.', 'Có 1 hóa đơn quá hạn, còn lại chưa quá hạn, 2 hóa đơn.', 'Có 1 hóa đơn quá hạn, còn lại chưa đến hạn.', 'Có 2 hóa đơn quá hạn, còn lại chưa quá hạn.',
    ]) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [fact], undefined, ['customer_receivable']), form).toBe(false);
    }
    // nothing is left when every open invoice is overdue
    for (const m of [1, 2, 4]) expect(briefFiguresPaired(`Có ${m} hóa đơn quá hạn, còn lại chưa quá hạn.`, [lineOf(m, m)], undefined, ['customer_receivable'])).toBe(false);
  });
});

describe('only one cited receivable line of the builder carries the count', () => {
  it('drops a true count without the kinds, with the kind of another line, with an unknown kind string and with an undefined kind', () => {
    for (const kind of [undefined, 'decision', 'item', 'deal', 'customer_invoice', 'supplier_bill', 'supplier_payable', 'sign_contract', 'sign_obligation', 'weird', '', 'constructor', '__proto__']) {
      expect(briefFiguresPaired(TRUE_COUNT(3, 1), [lineOf(3, 1)], undefined, [kind]), String(kind)).toBe(false);
    }
    expect(briefFiguresPaired(TRUE_COUNT(3, 1), [lineOf(3, 1)])).toBe(false);
    expect(briefFiguresPaired(TRUE_COUNT(3, 1), [lineOf(3, 1)], undefined, undefined)).toBe(false);
  });

  it('drops a true count when two labelled lines are cited, whatever they are (the sentence would belong to either)', () => {
    const sentence = TRUE_COUNT(3, 1);
    for (const [other, kind] of [[lineOf(3, 1), 'customer_receivable'], [lineOf(2, 0), 'customer_receivable'], [PAYABLE, 'supplier_payable'], [SIGN, 'sign_contract'], [OBLIGATION, 'sign_obligation']] as const) {
      expect(briefFiguresPaired(sentence, [lineOf(3, 1), other], undefined, ['customer_receivable', kind]), `${other.slice(0, 20)}`).toBe(false);
      expect(briefFiguresPaired(sentence, [other, lineOf(3, 1)], undefined, [kind, 'customer_receivable']), `${other.slice(0, 20)}`).toBe(false);
    }
  });

  it('drops the same words over a payable, an eSign line or an obligation, with their own kinds', () => {
    for (const [fact, kind] of [[PAYABLE, 'supplier_payable'], [SIGN, 'sign_contract'], [OBLIGATION, 'sign_obligation']] as const) {
      for (const sentence of ['Còn 4 hóa đơn chưa quá hạn.', 'Còn 2 hóa đơn chưa quá hạn.', 'Còn 3 hóa đơn chưa quá hạn.', '2 invoices not overdue.', 'Có 1 hóa đơn quá hạn, còn lại chưa quá hạn.']) {
        expect(briefFiguresPaired(sentence, [fact], undefined, [kind]), `${sentence} | ${kind}`).toBe(false);
      }
    }
  });

  it('drops a count over a receivable-looking line that is not the builder\'s line (a typed name that spells the counts, a line out of order, a count in the totals, a second count)', () => {
    const lines = [
      'Customer receivable for X; 3 open invoices; 1 overdue: 12.000.000 VND; 9 open invoices',
      'Customer receivable for Công ty A: 12.000.000 VND; 1 overdue; 3 open invoices',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 3 open invoices; 1 overdue',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 0 overdue',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 4 overdue',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 1 overdue; 2 overdue',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 1 overdue; unpaid 2 bills',
      'Customer receivable for Công ty A: 12.000.000 VND; 3 open invoices; 1 overdue; extra',
    ];
    for (const line of lines) for (const sentence of ['Còn 2 hóa đơn chưa quá hạn.', 'Còn 3 hóa đơn chưa quá hạn.', 'Có 1 hóa đơn quá hạn, còn lại chưa quá hạn.']) {
      expect(briefFiguresPaired(sentence, [line], undefined, ['customer_receivable']), `${sentence} | ${line}`).toBe(false);
    }
  });

  it('drops a count when a typed name spells the counts: without its typed piece the line is no line of the shape, and with the wrong piece too', () => {
    const name = 'X; 7 open invoices; 6 overdue';
    const fact = lineOf(3, 1, name);
    for (const sentence of ['Còn 2 hóa đơn chưa quá hạn.', 'Còn 1 hóa đơn chưa quá hạn.', 'Còn 6 hóa đơn chưa quá hạn.', 'Có 6 hóa đơn quá hạn, còn lại chưa quá hạn.', 'Còn 1 hóa đơn chưa quá hạn.']) {
      expect(briefFiguresPaired(sentence, [fact], undefined, ['customer_receivable']), sentence).toBe(false);
    }
    // the piece taken out is the name: the counts are the code's (N 3, M 1), so 6, 1 and "M = 6" are no counts of the line
    for (const sentence of ['Còn 6 hóa đơn chưa quá hạn.', 'Còn 1 hóa đơn chưa quá hạn.', 'Có 6 hóa đơn quá hạn, còn lại chưa quá hạn.', 'Có 7 hóa đơn quá hạn, còn lại chưa quá hạn.']) {
      expect(briefFiguresPaired(sentence, [fact], [[name]], ['customer_receivable']), sentence).toBe(false);
    }
    // a piece that is not in the line is a caller that does not match its line
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [fact], [['Một tên khác']], ['customer_receivable'])).toBe(false);
  });
});

describe('the count of the line is appended to the line of its own kind only (the brief), and the features that cite lines a person wrote keep nothing', () => {
  const RECEIVABLE = { kind: 'customer_receivable', text: lineOf(3, 1), typed: ['Công ty A'] };

  it('keeps a true count over a customer_receivable line and drops it over a line of any other kind that spells the same text, in the brief', () => {
    expect(checkBrief(answer(TRUE_COUNT(3, 1), [1]), [RECEIVABLE]).sentences.length).toBe(1);
    for (const kind of ['decision', 'item', 'deal', 'customer_invoice', 'supplier_bill', 'supplier_payable', 'sign_contract', 'sign_obligation', 'weird', undefined]) {
      expect(checkBrief(answer(TRUE_COUNT(3, 1), [1]), [{ kind, text: RECEIVABLE.text } as never]).sentences.length, String(kind)).toBe(0);
    }
    expect(checkBrief(answer(TRUE_COUNT(3, 1), [1]), [{ text: RECEIVABLE.text } as never]).sentences.length).toBe(0);
  });

  it('drops a count whose figure is not N - M of the line in the brief, and a count of a line that is not the one the sentence cites', () => {
    for (const k of [0, 1, 3, 4, 5]) expect(checkBrief(answer(`Còn ${k} hóa đơn chưa quá hạn.`, [1]), [RECEIVABLE]).sentences.length, String(k)).toBe(0);
    expect(checkBrief(answer(TRUE_COUNT(3, 1), [2]), [RECEIVABLE, { kind: 'decision', text: 'Decision of the last meeting: giữ hợp đồng' }]).sentences.length).toBe(0);
  });

  it('drops one sentence that would match the signing counts and the not-overdue counts when both kinds of line are cited, and each count goes to its own kind of line', () => {
    const sign = { kind: 'sign_contract', text: SIGN, typed: ['Công ty A', 'Hợp đồng dịch vụ'] };
    for (const text of ['Còn 2 người chưa ký.', TRUE_COUNT(3, 1)]) {
      expect(checkBrief(answer(text, [1, 2]), [RECEIVABLE, sign]).sentences.length, text).toBe(0);
      expect(checkBrief(answer(text, [2, 1]), [sign, RECEIVABLE]).sentences.length, text).toBe(0);
    }
    // each over its own line alone, in the same brief (the other line is not cited)
    expect(checkBrief(answer('Còn 2 người chưa ký.', [2]), [RECEIVABLE, sign]).sentences.length).toBe(1);
    expect(checkBrief(answer(TRUE_COUNT(3, 1), [1]), [RECEIVABLE, sign]).sentences.length).toBe(1);
    // a signing sentence over a receivable line and a receivable sentence over an eSign line keep nothing, with the kinds the other way round too
    expect(checkBrief(answer('Còn 2 người chưa ký.', [1]), [{ ...RECEIVABLE, kind: 'sign_contract' }]).sentences.length).toBe(0);
    expect(checkBrief(answer(TRUE_COUNT(3, 1), [1]), [{ ...sign, kind: 'customer_receivable' }]).sentences.length).toBe(0);
    expect(checkBrief(answer('Còn 2 người chưa ký.', [1]), [{ ...sign, kind: 'customer_receivable' }]).sentences.length).toBe(0);
  });

  it('keeps nothing for customer voice, project status and open focus over a line a person wrote that spells the receivable', () => {
    const written = lineOf(3, 1);
    for (const text of [TRUE_COUNT(3, 1), 'Còn 3 hóa đơn chưa quá hạn.', 'Có 1 hóa đơn quá hạn, còn lại chưa quá hạn.', '2 invoices not overdue.']) {
      expect(checkCustomerVoice(JSON.stringify({ themes: [{ text, cites: [1] }] }), [{ text: written }]).themes, text).toEqual([]);
      for (const kind of ['decision', 'summary', 'item'] as const) {
        const out = checkProjectStatus(JSON.stringify({ decided: [{ text, cites: [1] }], risks: [{ text, cites: [1] }] }), [{ kind, text: written }]);
        expect(out.decided, `${text} | ${kind}`).toEqual([]);
        expect(out.risks, `${text} | ${kind}`).toEqual([]);
      }
      expect(checkOpenFocus(JSON.stringify({ picks: [{ n: 1, reason: text }] }), [{ title: written, due: null, state: 'none', assigned: false }]).picks, text).toEqual([]);
    }
  });
});
