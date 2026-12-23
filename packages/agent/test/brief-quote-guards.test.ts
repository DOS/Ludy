// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11910: a plain quote of a person's line is still kept, however long the clause is and whatever else the line says outside the quote's own clause, and the readings that drop more stay linear.
// What must be dropped is in test/invariant/member-vy-figure-quote-guards-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const CLAIMS: ReadonlyArray<readonly [string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
  ['2 open invoices, not overdue.', '2 open invoices, not overdue'],
];
const filler = (length: number): string => {
  const words = 'khách hàng báo rằng công ty đã gửi các chứng từ cho kế toán ';
  let text = '';
  while (text.length < length) text += words;
  return `${text.slice(0, length).trim()} `;
};
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);

describe('a plain quote of a person\'s line is kept', () => {
  it('keeps the quote in a long clause with no guard word, before and after it, composed and decomposed', () => {
    for (const [sentence, words] of CLAIMS) for (const length of [0, 150, 250, 600, 1500]) {
      for (const text of [`${filler(length)}${words}`, `${words} ${filler(length)}`, `${filler(length)}${words} ${filler(length)}cần nhắc`]) {
        for (const form of [text, text.normalize('NFD')]) expect(kept(sentence, decision(form)), `${sentence} | ${length}`).toBe(true);
      }
    }
  });

  it('keeps the quote after a long clause that a stop, a comma, a colon or a semicolon ends, and before a long note', () => {
    for (const [sentence, words] of CLAIMS) for (const length of [250, 600, 1500]) {
      for (const text of [`${filler(length)}. ${words}`, `${filler(length)}, ${words}`, `${filler(length)}: ${words}`, `${filler(length)}; ${words} xử lý trước thứ sáu`, `${words}, ${filler(length)}`, `${words}; ${filler(length)}`]) {
        for (const form of [text, text.normalize('NFD')]) expect(kept(sentence, decision(form)), `${sentence} | ${length}`).toBe(true);
      }
    }
  });

  it('keeps a plain quote in the brief end to end', () => {
    const facts = [{ kind: 'decision', text: decision(`${filler(300)}còn 2 hóa đơn chưa quá hạn, cần nhắc khách`) }];
    expect(checkBrief(JSON.stringify({ sentences: [{ text: 'Còn 2 hóa đơn chưa quá hạn.', cites: [1] }] }), facts).sentences.length).toBe(1);
  });

  it('keeps a sentence that carries no invisible character, as before', () => {
    expect(kept('Còn 2 hóa đơn chưa quá hạn.', decision('còn 2 hóa đơn chưa quá hạn'))).toBe(true);
  });
});

describe('the whole-clause readings stay linear', () => {
  it('reads a long line with many quotes, many guard words and many marks of question once', () => {
    const started = performance.now();
    const words = 'còn 2 hóa đơn chưa quá hạn';
    for (const line of [
      decision(`${words} `.repeat(7_000)),
      decision(`không ${words} `.repeat(5_000)),
      decision(`${'không '.repeat(100_000)}${words}`),
      decision(`${'é\u0301\u0301ǵ'.repeat(40_000)}${words}`),
      decision(`${'ǵ'.repeat(200_000)} ${words}`),
      decision(`${words} ${'khách '.repeat(30_000)}\u061f`),
      decision(`${`${words} \u061f `.repeat(7_000)}`),
    ]) kept('Còn 2 hóa đơn chưa quá hạn.', line);
    for (const sentence of [`Còn 2 hóa đơn chưa quá hạn.${'\u200d'.repeat(1_000_000)}`, [...'Còn 2 hóa đơn chưa quá hạn.'].join('\u200d')]) kept(sentence, decision(words));
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  // A mark that composes into a Vietnamese letter ("nếu" and U+0301 are "nếú") is a different letter, so the guard word is not read (a stray mark would have to be told from a tone, and "sái", "chạ" are words): a known residual.
  it.todo('drops a quote under "nếu" written with a mark that composes into a Vietnamese letter ("Nếu\u0301 còn 2 hóa đơn chưa quá hạn")');
  // The first clause of a line is not read for a guard word in a clause before the quote's own (items 1 and 3 of #11910 are issues of their own, with the honest loss stated first).
  it.todo('drops a quote after a negation in an earlier clause ("Không, còn 2 hóa đơn chưa quá hạn"), see the follow-up issue of item 1');
});
