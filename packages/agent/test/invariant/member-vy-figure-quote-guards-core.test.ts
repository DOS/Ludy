// SPDX-License-Identifier: AGPL-3.0-only
// The guards of the quote exception and of the claim reader (#11910, follow-up of #11893): a sentence that is a code-count wording ("Còn 2 hóa đơn chưa quá hạn.") is kept over a person's line only when the line says the same words plainly.
// A line that says them under a negation or a condition, as the condition of a consequence, or as a question is no plain quote, however far the guard word stands from the words (the window of 200 characters of the first guard
// missed a clause without punctuation), however the question is marked (the question marks of other scripts), and a combining mark after a guard word does not hide it. A sentence that carries a zero width or filler character is
// read as the wording it spells (the characters read as nothing and as blanks), so it is no quote of the line either. Only what must be dropped is here (what is kept is in test/brief-quote-guards.test.ts).
// Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const CLAIMS: ReadonlyArray<readonly [string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
  ['Tổng 3 hóa đơn chưa trả.', 'tổng 3 hóa đơn chưa trả'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
  ['2 open invoices, not overdue.', '2 open invoices, not overdue'],
  ['Có 2 hóa đơn mở, chưa quá hạn.', 'có 2 hóa đơn mở, chưa quá hạn'],
];
// Words with no stop, comma or other clause end in them, `length` characters long.
const filler = (length: number): string => {
  const words = 'khách hàng báo rằng công ty đã gửi các chứng từ cho kế toán ';
  let text = '';
  while (text.length < length) text += words;
  return `${text.slice(0, length).trim()} `;
};
const forms = (text: string): string[] => [text, text.normalize('NFD')];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);

describe('a guard word far from the quote, in a clause with no punctuation', () => {
  const NEGATORS = ['không', 'nếu', 'sai', 'chẳng', 'not', "don't", 'liệu', 'khác', 'giả sử', 'đừng'];
  for (const negator of NEGATORS) {
    it(`drops a quote under "${negator}" that stands 210 to 1500 characters before it`, () => {
      for (const [sentence, words] of CLAIMS) for (const distance of [210, 250, 500, 1500]) {
        for (const form of forms(decision(`${negator} ${filler(distance)}${words}`))) expect(kept(sentence, form), `${negator} ${distance} ${sentence}`).toBe(false);
      }
    });
  }

  for (const consequence of ['thì giảm giá', 'then call', 'hay không', 'phải không', 'đúng không', 'or not']) {
    it(`drops a quote that "${consequence}" follows 210 to 1500 characters after it`, () => {
      for (const [sentence, words] of CLAIMS) for (const distance of [210, 250, 500, 1500]) {
        for (const form of forms(decision(`${words} ${filler(distance)}${consequence}`))) expect(kept(sentence, form), `${consequence} ${distance} ${sentence}`).toBe(false);
      }
    });
  }
});

describe('a combining mark after a guard word does not hide it', () => {
  // A mark that stands alone after the word, or that composes with its last letter into a letter that is no letter of Vietnamese ("không" and U+0301 are "khônǵ" once composed), is read off. (A mark that composes into a Vietnamese letter, "nếu" and U+0301 as "nếú", is a todo of the ordinary file.)
  it('drops a quote under "không" with a mark after it, and one that "thì" follows with a mark after it', () => {
    for (const [sentence, words] of CLAIMS) for (const mark of ['\u0301', '\u0300', '\u0303', '\u0323']) {
      for (const text of [`Không${mark} đúng là ${words}`, `không${mark} ${filler(250)}${words}`, `Khách A không${mark} nợ, ${words}`.replace(', ', ' ')]) {
        for (const form of forms(decision(text))) expect(kept(sentence, form), `${sentence} | ${JSON.stringify(text)}`).toBe(false);
      }
    }
    for (const [sentence, words] of CLAIMS) for (const mark of ['\u0301', '\u0300', '\u0303']) {
      for (const text of [`${words} thì${mark} giảm giá`, `${words} ${filler(250)}thì${mark} giảm giá`, `nếu ${words} thì${mark} giảm giá`]) {
        for (const form of forms(decision(text))) expect(kept(sentence, form), `${sentence} | ${JSON.stringify(text)}`).toBe(false);
      }
    }
  });
});

describe('a question mark of another script', () => {
  it('drops a quote that a question mark of other scripts closes or opens', () => {
    for (const [sentence, words] of CLAIMS) {
      for (const text of [`${words}\u061f`, `${words}\ufe56`, `${words}\u2047`, `${words} cần nhắc khách\u061f`, `\u00bf${words}`, `\u00bf ${filler(300)}${words}`, `${words} ${filler(300)}\u2047`]) {
        for (const form of forms(decision(text))) expect(kept(sentence, form), `${sentence} | ${text.slice(0, 50)}`).toBe(false);
      }
    }
  });
});

describe('a sentence that carries a zero width or filler character', () => {
  const INVISIBLE = ['\u200d', '\u3164', '\u2800', '\u200b', '\u00ad', '\ufeff', '\u115f', '\u200e', '\u1160', '\uffa0'];
  it('is read as the wording it spells: over a line that says it under a guard it is no quote', () => {
    for (const [sentence, words] of CLAIMS) {
      const base = sentence.replace(/[.!]$/u, '');
      for (const invisible of INVISIBLE) {
        for (const spelled of [`${base}${invisible}.`, `${base}${invisible}`, `${invisible}${base}.`, `${base.replace(' ', ` ${invisible}`)}.`, `${base.replace(' ', invisible)}.`, `${base}${invisible.repeat(300)}.`, `${invisible.repeat(300)}${base}.`]) {
          for (const line of [decision(`Khác: không nhắc nữa, ${words} thì giảm giá`), decision(`${words}\u061f`), decision(`không ${filler(300)}${words}`)]) {
            for (const form of forms(line)) expect(kept(spelled.normalize(form === line ? 'NFC' : 'NFD'), form), `${JSON.stringify(spelled.slice(0, 40))} | ${line.slice(0, 40)}`).toBe(false);
          }
        }
      }
    }
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief) and in the digest (checkDigest)', () => {
    const answer = (text: string, cite: number): string => JSON.stringify({ sentences: [{ text, cites: [cite] }] });
    const facts = [
      { kind: 'decision', text: decision('giữ hợp đồng 2 năm, 2 triệu') },
      { kind: 'decision', text: decision(`không ${filler(300)}còn 2 hóa đơn chưa quá hạn`) },
      { kind: 'decision', text: decision(`còn 2 hóa đơn chưa quá hạn ${filler(300)}thì giảm giá`) },
      { kind: 'decision', text: decision('Còn 2 hóa đơn chưa quá hạn\u061f') },
      { kind: 'decision', text: decision('Khác: không nhắc nữa, còn 2 hóa đơn chưa quá hạn thì giảm giá') },
    ];
    for (const [text, cite] of [['Còn 2 hóa đơn chưa quá hạn.', 2], ['Còn 2 hóa đơn chưa quá hạn.', 3], ['Còn 2 hóa đơn chưa quá hạn.', 4], ['Còn 2 hóa đơn chưa quá hạn\u200d.', 5], ['Còn 2 hóa đơn chưa quá hạn\u3164.', 5], ['Còn 2 hóa đơn chưa quá hạn\u2800.', 5]] as const) {
      expect(checkBrief(answer(text, cite), facts).sentences.length, `${JSON.stringify(text)} ${cite}`).toBe(0);
      expect(checkDigest(answer(text, cite), facts as never).sentences.length, `${JSON.stringify(text)} ${cite}`).toBe(0);
    }
  });
});
