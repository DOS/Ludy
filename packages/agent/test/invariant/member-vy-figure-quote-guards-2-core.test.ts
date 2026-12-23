// SPDX-License-Identifier: AGPL-3.0-only
// More guards of the quote exception (#11928, #11929), the ones the Meetings PO chose after the honest-loss measurement on real text: a code-count wording ("Còn 2 hóa đơn chưa quá hạn.") is no plain quote of a person's line when the line
// opens with a negator and says the words in its second clause ("Không, còn 2 ...", "Sai: còn 2 ..."), when a negation in a bracket closes right before them ("Khách A (không nợ) còn 2 ..."), when a word of doubt or refusal follows them
// in their clause ("... không", "... sai", "... ko", "... hay ko", "... hay k", "... chứ") or when a word of negation stands before them in their clause ("ko", "đâu có", "làm gì có", "hông"). Only what must be dropped is here (what is kept is
// in test/brief-quote-guards-2.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

const CLAIMS: ReadonlyArray<readonly [string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
  ['2 open invoices, not overdue.', '2 open invoices, not overdue'],
];
// The lines the builder writes around the words of a person: a decision, an item, a deal.
const LABELS: ReadonlyArray<(text: string) => string> = [
  (text) => `Decision of the last meeting: ${text}`,
  (text) => `Open item: ${text} (not given to anyone yet)`,
  (text) => `Open deal for Công ty A: ${text} (stage: Thương lượng)`,
];
const filler = (length: number): string => {
  const words = 'khách hàng báo rằng công ty đã gửi các chứng từ cho kế toán ';
  let text = '';
  while (text.length < length) text += words;
  return text.slice(0, length).trim();
};
const forms = (text: string): string[] => [text, text.normalize('NFD')];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);
const allLabels = (text: string): string[] => LABELS.flatMap((label) => forms(label(text)));

describe('a line that opens with a negator and says the quote in its second clause', () => {
  for (const negator of ['không', 'sai', 'khác', 'nếu', 'đừng', 'chẳng', 'chả', 'no', 'not']) {
    it(`drops the quote after "${negator}" and a separator, also after a long first clause`, () => {
      for (const [sentence, words] of CLAIMS) for (const separator of [', ', ': ', ' | ', '; ', '. ']) {
        for (const text of [`${negator}${separator}${words}`, `${negator} ${filler(40)}${separator}${words}`, `${negator} ${filler(300)}${separator}${words}`]) {
          for (const line of allLabels(text)) expect(kept(sentence, line), `${sentence} | ${text.slice(0, 40)}`).toBe(false);
        }
      }
    });
  }
});

describe('a negation in a bracket that closes right before the quote', () => {
  it('drops the quote after "(không nợ)", "(sai)", "(khác)", "(đừng)", "(not paid)"', () => {
    for (const [sentence, words] of CLAIMS) for (const bracket of ['(không nợ)', '(sai)', '(khác)', '(đừng)', '(chẳng)', '(not paid)', '(không phải khách này)']) {
      for (const text of [`khách a ${bracket} ${words}`, `${bracket} ${words}`, `chốt: khách a ${bracket} ${words}`, `khách a, công ty b ${bracket} ${words}`, `khách a ${bracket}${words}`]) {
        for (const line of allLabels(text)) expect(kept(sentence, line), `${sentence} | ${text}`).toBe(false);
      }
    }
  });
});

describe('a word of doubt or refusal after the quote, in its clause', () => {
  for (const guard of ['không', 'sai', 'là sai', 'ko', 'hay ko', 'hay k', 'chứ']) {
    it(`drops the quote that "${guard}" follows`, () => {
      for (const [sentence, words] of CLAIMS) {
        for (const text of [`${words} ${guard}`, `cần xem: ${words} ${guard}`, `${words} ${filler(250)} ${guard}`, `${words} ${guard} cần nhắc`]) {
          for (const line of allLabels(text)) expect(kept(sentence, line), `${sentence} | ${text.slice(0, 50)}`).toBe(false);
        }
      }
    });
  }
});

describe('a word of negation before the quote, in its clause', () => {
  for (const guard of ['ko', 'đâu có', 'làm gì có', 'hông']) {
    it(`drops the quote that "${guard}" precedes`, () => {
      for (const [sentence, words] of CLAIMS) {
        for (const text of [`${guard} ${words}`, `cần xem: ${guard} ${words}`, `${guard} ${filler(250)} ${words}`, `anh ${guard} ${words}`]) {
          for (const line of allLabels(text)) expect(kept(sentence, line), `${sentence} | ${text.slice(0, 50)}`).toBe(false);
        }
      }
    });
  }
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief) and in the digest (checkDigest)', () => {
    const answer = (text: string, cite: number): string => JSON.stringify({ sentences: [{ text, cites: [cite] }] });
    const facts = [
      { kind: 'decision', text: 'Decision of the last meeting: giữ hợp đồng 2 năm, 2 triệu' },
      { kind: 'decision', text: 'Decision of the last meeting: không, còn 2 hóa đơn chưa quá hạn' },
      { kind: 'decision', text: 'Decision of the last meeting: khách a (không nợ) còn 2 hóa đơn chưa quá hạn' },
      { kind: 'decision', text: 'Decision of the last meeting: còn 2 hóa đơn chưa quá hạn hay ko' },
      { kind: 'decision', text: 'Decision of the last meeting: đâu có còn 2 hóa đơn chưa quá hạn' },
    ];
    for (const cite of [2, 3, 4, 5]) {
      expect(checkBrief(answer('Còn 2 hóa đơn chưa quá hạn.', cite), facts).sentences.length, `brief ${cite}`).toBe(0);
      expect(checkDigest(answer('Còn 2 hóa đơn chưa quá hạn.', cite), facts as never).sentences.length, `digest ${cite}`).toBe(0);
    }
  });
});
