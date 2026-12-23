// SPDX-License-Identifier: AGPL-3.0-only
// More guards of the quote exception (#11928, #11929), the ones the Meetings PO chose after the honest-loss measurement on real text and narrowed after the review of the first head: a code-count wording ("Còn 2 hóa đơn chưa quá hạn.", "Có 2 hóa đơn mở.")
// is no plain quote of a person's line when the opening clause of the line is only a negator and the words come in its second clause ("Không, còn 2 ...", "Sai: có 2 ..."), when a negation in a bracket closes right before the words or their verb
// ("Khách A (không nợ) có 2 ..."), when "không", "sai", "ko", "hay ko", "hay k" or "chứ" ENDS their clause or is the clause after it ("... không?", "..., sai"; "là sai" anywhere after them in their clause), or when "ko", "hông", "đâu có" or
// "làm gì có" stands right before the words or their verb ("đâu có 2 hóa đơn mở"). Only what must be dropped is here (what is kept is in test/brief-quote-guards-2.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

// The sentence, the words of a person that say it, and the count phrase without its verb (the generic wordings are quoted by either).
const WORDINGS: ReadonlyArray<readonly [string, string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn', '2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở', '3 hóa đơn mở'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký', '2 người chưa ký'],
  ['Có 2 hóa đơn mở.', 'có 2 hóa đơn mở', '2 hóa đơn mở'],
  ['Có 2 hóa đơn chưa trả.', 'có 2 hóa đơn chưa trả', '2 hóa đơn chưa trả'],
  ['Có 1 nghĩa vụ.', 'có 1 nghĩa vụ', '1 nghĩa vụ'],
  ['Hợp đồng có 1 người đã kí.', 'hợp đồng có 1 người đã kí', '1 người đã kí'],
  ['Còn 1 nghĩa vụ quá hạn.', 'còn 1 nghĩa vụ quá hạn', '1 nghĩa vụ quá hạn'],
];
// The lines the builder writes around the words of a person: a decision, an item, a deal.
const LABELS: ReadonlyArray<(text: string) => string> = [
  (text) => `Decision of the last meeting: ${text}`,
  (text) => `Open item: ${text} (not given to anyone yet)`,
  (text) => `Open deal for Công ty A: ${text} (stage: Thương lượng)`,
];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);
// Every label, composed and decomposed.
const lines = (text: string): string[] => LABELS.flatMap((label) => [label(text), label(text).normalize('NFD')]);
const expectDropped = (sentence: string, text: string): void => {
  for (const line of lines(text)) expect(kept(line === line.normalize('NFC') ? sentence : sentence.normalize('NFD'), line), `${sentence} | ${text}`).toBe(false);
};

describe('a line whose opening clause is only a negator', () => {
  for (const negator of ['không', 'không phải', 'sai', 'chẳng', 'chả', 'ko', 'đừng', 'no', 'not']) {
    it(`drops the words in the second clause, after "${negator}" and a separator`, () => {
      for (const [sentence, words] of WORDINGS) for (const separator of [', ', ': ', ' | ', '; ', '. ']) expectDropped(sentence, `${negator}${separator}${words}`);
    });
  }
});

describe('a negation in a bracket that closes right before the words or their verb', () => {
  it('drops the words (or the phrase after their verb) after "(không nợ)", "(sai)", "(khác)", "(đừng)", "(not paid)"', () => {
    for (const [sentence, words] of WORDINGS) for (const bracket of ['(không nợ)', '(sai)', '(khác)', '(đừng)', '(chẳng)', '(not paid)', '(không phải khách này)']) {
      for (const text of [`khách a ${bracket} ${words}`, `${bracket} ${words}`, `chốt: khách a ${bracket} ${words}`, `khách a, công ty b ${bracket} ${words}`]) expectDropped(sentence, text);
    }
  });
});

describe('a word of doubt or refusal that ends the clause of the words or is the clause after it', () => {
  for (const guard of ['không', 'sai', 'ko', 'hay ko', 'hay k', 'chứ']) {
    it(`drops the words that "${guard}" ends or follows as a clause of its own`, () => {
      for (const [sentence, words] of WORDINGS) {
        for (const text of [`${words} ${guard}`, `${words} ${guard}?`, `${words} ${guard}.`, `${words} ${guard}!`, `${words}, ${guard}`, `${words}, ${guard}.`, `cần xem: ${words} ${guard}`, `${words} ${guard}; cần nhắc`]) expectDropped(sentence, text);
      }
    });
  }
  it('drops the words that "là sai" follows anywhere in their clause', () => {
    for (const [sentence, words] of WORDINGS) for (const text of [`${words} là sai`, `${words} là sai cần nhắc`, `${words} chắc là sai số`]) expectDropped(sentence, text);
  });
});

describe('a word of negation right before the words or their verb', () => {
  for (const guard of ['ko', 'đâu có', 'làm gì có', 'hông']) {
    it(`drops the words (or the phrase after their verb) that "${guard}" precedes`, () => {
      for (const [sentence, words, phrase] of WORDINGS) {
        for (const text of [`${guard} ${words}`, `${guard} ${phrase}`, `cần xem: ${guard} ${words}`, `anh ${guard} ${words}`, `${guard}  ${words}`.replace('  ', ' ')]) expectDropped(sentence, text);
      }
    });
  }
  it('drops "có 2 hóa đơn mở" under "đâu có" and "làm gì có", whose last word is the verb of the wording', () => {
    for (const [sentence, words] of WORDINGS.filter(([, w]) => /^(?:hợp đồng )?(?:có|còn) /u.test(w))) for (const guard of ['đâu có', 'làm gì có']) expectDropped(sentence, `${guard} ${words.replace(/^(?:hợp đồng )?(?:có|còn) /u, '')}`);
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief) and in the digest (checkDigest)', () => {
    const answer = (text: string, cite: number): string => JSON.stringify({ sentences: [{ text, cites: [cite] }] });
    const facts = [
      { kind: 'decision', text: 'Decision of the last meeting: giữ hợp đồng 2 năm, 2 triệu' },
      { kind: 'decision', text: 'Decision of the last meeting: không, còn 2 hóa đơn chưa quá hạn' },
      { kind: 'decision', text: 'Decision of the last meeting: khách a (không nợ) có 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: có 2 hóa đơn mở hay ko' },
      { kind: 'decision', text: 'Decision of the last meeting: đâu có 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: làm gì có 2 hóa đơn mở' },
    ];
    for (const [text, cite] of [['Còn 2 hóa đơn chưa quá hạn.', 2], ['Có 2 hóa đơn mở.', 3], ['Có 2 hóa đơn mở.', 4], ['Có 2 hóa đơn mở.', 5], ['Có 2 hóa đơn mở.', 6]] as const) {
      expect(checkBrief(answer(text, cite), facts).sentences.length, `brief ${text} ${cite}`).toBe(0);
      expect(checkDigest(answer(text, cite), facts as never).sentences.length, `digest ${text} ${cite}`).toBe(0);
    }
  });
});
