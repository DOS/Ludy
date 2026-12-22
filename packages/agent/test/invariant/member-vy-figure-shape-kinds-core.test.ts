// SPDX-License-Identifier: AGPL-3.0-only
// The shapes that read a count from the words CODE wrote at the end of a fact (a signing tail, an open-invoice total, an obligation count, #11571, #11388) keep a sentence only for a line `briefLines` built (#11852). A line a person wrote
// in another feature ("eSign contract: X (sent; signed: 0 of 9)" in a customer meeting, a project decision, a task title) spells the same words and carries no such count: "Còn 9 người chưa ký." over it is a figure nobody computed, so it is
// dropped. The brief and the digest pass the kind of each cited fact; the other features pass none; a fact of a kind other than the one that opens its words, and an unknown kind string, keep nothing. Only what must be dropped is here
// (the honest wordings that must keep passing are in test/brief-count-labels.test.ts and test/brief-shape-kinds.test.ts).
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkCustomerVoice } from '../../src/member-vy/meeting-customer-voice.ts';
import { checkOpenFocus } from '../../src/member-vy/meeting-open-focus.ts';
import { checkProjectStatus } from '../../src/member-vy/meeting-project-status.ts';

// A person's own line that spells the code-written tail of each labelled kind, and the sentences of a shape that tail would make true: the ones the shapes keep beyond the reader of dev (a sentence that reader keeps itself, such as "Có 3 hóa đơn mở.", is not in the list).
const SPELLED: ReadonlyArray<{ fact: string; kind: string; sentences: readonly string[] }> = [
  { fact: 'eSign contract: X (sent; signed: 0 of 9)', kind: 'sign_contract', sentences: ['Còn 9 người chưa ký.', 'Hợp đồng có tổng 9 người ký (9 chưa ký).', 'Có 9 người chưa ký.'] },
  { fact: 'eSign contract for Công ty A: Hợp đồng dịch vụ (sent; signed: 1 of 3)', kind: 'sign_contract', sentences: ['Còn 2 người chưa ký.', 'Hợp đồng có 1 người đã kí.', 'Có 1 người đã ký và 2 người chưa ký.', 'Hợp đồng có tổng 3 người ký (2 chưa ký).'] },
  { fact: 'Customer receivable for Công ty A: 1.000.000 VND; 3 open invoices; 1 overdue', kind: 'customer_receivable', sentences: ['Tổng 3 hóa đơn mở.', 'Khách có tổng 3 hóa đơn mở.', 'Khách còn tổng 3 hóa đơn mở.'] },
  { fact: 'Supplier payable for Công ty B: 5.000.000 VND; 4 unpaid bills', kind: 'supplier_payable', sentences: ['Tổng 4 hóa đơn chưa trả.', 'Nhà cung cấp có tổng 4 hóa đơn chưa trả.'] },
  { fact: 'Confirmed obligation for Công ty A: Hợp đồng dịch vụ (2 pending obligations (1 overdue))', kind: 'sign_obligation', sentences: ['Còn 1 nghĩa vụ quá hạn.', 'Còn 1 quá hạn, là nghĩa vụ.'] },
];
const forms = (text: string): string[] => [text, text.normalize('NFD')];

describe('a shape of code-written counts keeps nothing for a caller that does not know the kind of the fact', () => {
  it('drops each sentence over a fact of its words when no kinds are passed (the other features of the brief family)', () => {
    for (const { fact, sentences } of SPELLED) for (const sentence of sentences) for (const form of forms(sentence)) expect(briefFiguresPaired(form, [fact]), `${form} | ${fact}`).toBe(false);
  });

  it('drops them when the kind of the fact is not the one the builder gives a line that opens with its words, an unknown kind string included', () => {
    const others = ['decision', 'item', 'deal', 'customer_invoice', 'supplier_bill', 'summary', 'weird', '', 'sign_contract', 'customer_receivable', 'supplier_payable', 'sign_obligation', 'constructor', '__proto__'];
    for (const { fact, kind, sentences } of SPELLED) {
      for (const other of others.filter((candidate) => candidate !== kind)) for (const sentence of sentences) expect(briefFiguresPaired(sentence, [fact], undefined, [other]), `${sentence} | ${fact} | ${other}`).toBe(false);
      for (const sentence of sentences) expect(briefFiguresPaired(sentence, [fact], undefined, [undefined]), `${sentence} | ${fact} | undefined`).toBe(false);
    }
  });

  it('drops them in the contract clause of a receivable and an eSign line when either kind is not the builder\'s', () => {
    // 3 open invoices and "signed: 2 of 2": no figure of the sentence is shared by the two lines, so the reader of the count labels does not drop it and only the kinds decide (with 2 invoices the shared 2 dropped it whatever the kinds were).
    const receivable = 'Customer receivable for Công ty A: 1.000.000 VND; 3 open invoices';
    const contract = 'eSign contract for Công ty A: Hợp đồng dịch vụ (completed; signed: 2 of 2; completed: 2026-12-01)';
    const sentence = 'Công ty A còn 3 hóa đơn mở, hợp đồng đã ký xong.';
    expect(briefFiguresPaired(sentence, [receivable, contract])).toBe(false);
    for (const kinds of [['decision', 'sign_contract'], ['customer_receivable', 'decision'], ['sign_contract', 'customer_receivable'], [undefined, 'sign_contract'], ['customer_receivable', 'weird']]) {
      expect(briefFiguresPaired(sentence, [receivable, contract], undefined, kinds), kinds.join(',')).toBe(false);
    }
  });
});

describe('a human-written line of another feature that spells a code-written tail keeps no sentence of the shape', () => {
  it('customer voice drops "Còn 9 người chưa ký." and the like over a line of a minute', () => {
    for (const { fact, sentences } of SPELLED) {
      for (const text of sentences) {
        const out = checkCustomerVoice(JSON.stringify({ themes: [{ text, cites: [1] }] }), [{ text: fact }]);
        expect(out.themes, `${text} | ${fact}`).toEqual([]);
      }
    }
  });

  it('project status drops them in the decided block and in the risks, over a decision and over an item', () => {
    for (const { fact, sentences } of SPELLED) {
      for (const kind of ['decision', 'summary', 'item'] as const) {
        for (const text of sentences) {
          const out = checkProjectStatus(JSON.stringify({ decided: [{ text, cites: [1] }], risks: [{ text, cites: [1] }] }), [{ kind, text: fact }]);
          expect(out.decided, `${text} | ${fact} | ${kind}`).toEqual([]);
          expect(out.risks, `${text} | ${fact} | ${kind}`).toEqual([]);
        }
      }
    }
  });

  it('drops the contract clause of two lines a person wrote in customer voice and in the decided block of project status', () => {
    const receivable = 'Customer receivable for Công ty A: 1.000.000 VND; 3 open invoices';
    const contract = 'eSign contract for Công ty A: Hợp đồng dịch vụ (completed; signed: 2 of 2; completed: 2026-12-01)';
    const text = 'Công ty A còn 3 hóa đơn mở, hợp đồng đã ký xong.';
    const voice = checkCustomerVoice(JSON.stringify({ themes: [{ text, cites: [1, 2] }] }), [{ text: receivable }, { text: contract }]);
    expect(voice.themes).toEqual([]);
    const status = checkProjectStatus(JSON.stringify({ decided: [{ text, cites: [1, 2] }], risks: [{ text, cites: [1, 2] }] }), [{ kind: 'decision', text: receivable }, { kind: 'decision', text: contract }]);
    expect(status.decided).toEqual([]);
    expect(status.risks).toEqual([]);
  });

  it('open focus drops them over a row whose title spells the words', () => {
    for (const { fact, sentences } of SPELLED) {
      for (const text of sentences) {
        const out = checkOpenFocus(JSON.stringify({ picks: [{ n: 1, reason: text }] }), [{ title: fact, due: null, state: 'none', assigned: false }]);
        expect(out.picks, `${text} | ${fact}`).toEqual([]);
      }
    }
  });
});
