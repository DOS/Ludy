// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11987: a plain quote of a person's line is still kept when a guard word only looks like one (a particle alone after the words, the word that opens the NEXT clause, "5k", a name, a bracket with no negation, an opener of
// more words), and the new readings stay linear on lines of 200,000 and 400,000 characters, with a bound for every case. What must be dropped is in test/invariant/member-vy-figure-quote-guards-3-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

// The sentence, the words of a person that say it, and the count phrase without its verb.
const WORDINGS: ReadonlyArray<readonly [string, string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn', '2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở', '3 hóa đơn mở'],
  ['Có 2 hóa đơn mở.', 'có 2 hóa đơn mở', '2 hóa đơn mở'],
  ['Có 2 hóa đơn chưa trả.', 'có 2 hóa đơn chưa trả', '2 hóa đơn chưa trả'],
  ['Có 1 nghĩa vụ.', 'có 1 nghĩa vụ', '1 nghĩa vụ'],
  ['Hợp đồng có 1 người đã kí.', 'hợp đồng có 1 người đã kí', '1 người đã kí'],
  ['Còn 1 nghĩa vụ quá hạn.', 'còn 1 nghĩa vụ quá hạn', '1 nghĩa vụ quá hạn'],
];
const LABELS: ReadonlyArray<(text: string) => string> = [
  (text) => `Decision of the last meeting: ${text}`,
  (text) => `Open item: ${text} (not given to anyone yet)`,
  (text) => `Open deal for Công ty A: ${text} (stage: Thương lượng)`,
];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);
const expectKept = (sentence: string, text: string): void => {
  for (const label of LABELS) for (const form of ['NFC', 'NFD'] as const) expect(kept(sentence.normalize(form), label(text).normalize(form)), `${sentence} | ${text} | ${form}`).toBe(true);
};

describe('a plain quote of a person\'s line is kept', () => {
  it('keeps the words when only a particle stands after them, or the guard word opens the NEXT clause', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`${words} ạ`, `${words} nhé`, `${words} vậy`, `${words}, ạ`, `${words}, không đúng hạn thì phạt`, `${words}, sai rồi sẽ sửa`, `${words}; chưa đúng hạn thì nhắc`, `${words} 5k`, `${words} 5 hóa đơn mở khác`]) expectKept(sentence, text);
    }
  });

  it('keeps the words when a particle or a closing mark follows a word that is not one of the lists, or a word of the lists is followed by words', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`${words} rồi ạ`, `${words} đã nhắc anh`, `${words} không anh Nam ơi`, `${words} chứ anh Nam báo`, `"${words}" ạ`, `${words} - anh check`, `${words} k thể nhắc thêm`, `${words} hem biết rõ ngày`]) expectKept(sentence, text);
    }
  });

  it('keeps the words after a name that spells a guard word, or a guard word that is not right before them', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`anh hem báo ${words}`, `chị hổng báo ${words}`, `đơn hàng k-12: ${words}`, `đâu mà biết, ${words}`, `chưa từng nhắc, ${words}`, `ko phải việc cần, ${words}`, `hổng ai báo; ${words}`]) expectKept(sentence, text);
    }
  });

  it('keeps the words when "k" is the unit after a number, or when "k", "hông", "hem" or "hok" is a name after a title or a preposition', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`${words} tổng 500 k`, `${words} tổng 500 k.`, `${words} tổng 500.000 k`, `${words}, 5 k`]) expectKept(sentence, text);
      for (const lead of ['anh', 'chị', 'em', 'ông', 'bà', 'khách', 'của', 'cho', 'gửi', 'bạn', 'Anh', 'CHỊ', 'Cho']) {
        for (const name of ['K', 'k', 'Hông', 'HEM', 'Hok']) for (const text of [`${words} ${lead} ${name}`, `${words} cho ${lead} ${name}`, `${words} ${lead} ${name}.`, `${words} - ${lead} ${name}`, `${words} của ${lead} ${name} ạ`]) expectKept(sentence, text);
      }
    }
  }, 60_000);

  it('keeps the words when "là không đúng" or another verdict of several words only opens the rest of their clause', () => {
    for (const [sentence, words] of WORDINGS) for (const text of [`${words} là không đúng quy trình`, `${words} là không đúng hạn`, `${words} chắc là không đúng hạn`, `${words} không đúng quy trình`, `${words} sai rồi mới sửa`, `${words} chưa đúng hạn`]) expectKept(sentence, text);
  });

  it('keeps the words after a bracket that holds no negation, or an opener of more words', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`khách a (đã trả) ${words}`, `khách a [đã trả] ${words}`, `đã chốt [tuần này] ${words}`, `sai rồi thì sửa, ${words}`, `không đâu mà lo, ${words}`, `chả phải việc lớn, ${words}`, `không sao!, ${words}`]) expectKept(sentence, text);
    }
  });

  it('keeps a plain quote in the brief end to end', () => {
    const facts = [{ kind: 'decision', text: 'Decision of the last meeting: ghi chú: có 2 hóa đơn mở ạ, cần nhắc khách' }];
    expect(checkBrief(JSON.stringify({ sentences: [{ text: 'Có 2 hóa đơn mở.', cites: [1] }] }), facts).sentences.length).toBe(1);
  });
});

// Measured on the real sets (prose 10,000 lines, 325 transcript lines of the eval scripts, 14 gold lines, 3 wordings, 5 separators) and left out by decision of the Meetings PO: they are dropped today and a change is decided again.
describe('not built (#11987)', () => {
  it.todo('a round bracket of "chưa" right before the words, "khách a (chưa thanh toán) còn 2 ...": 100% of its must-drop forms caught, but 0.10% of the prose pairs (153 of 146,544) and 0.06% of the eval transcript pairs lost (a stage direction is a bracket that does not negate the count)');
  it.todo('a bracket of a negation followed by "," or ":" before the words, "khách a (không nợ), còn 2 ...": 1.96% of the prose pairs (2,868 of 146,544) lost, 0 of the eval and gold pairs');
  it.todo('a bracket of "ko", "hông" or "chưa" followed by "," or ":" before the words, "khách a (ko), còn 2 ...": 0.34% of the prose pairs (498 of 146,544) and 0.13% of the eval transcript pairs (6 of 4,734) lost');
});

describe('the readings stay linear', () => {
  // A quadratic pattern takes seconds at these sizes; the linear one takes about 0.1 to 0.6 s. Every case has its own bound.
  it('reads lines of 200,000 and 400,000 characters once, the new words and brackets included', () => {
    const words = 'còn 2 hóa đơn chưa quá hạn';
    for (const size of [200_000, 400_000]) {
      for (const text of [
        `${`${words} không ạ `.repeat(Math.floor(size / 38))}`,
        `${`${words} chứ nhỉ »`.repeat(Math.floor(size / 38))}`,
        `${`${words} không - anh check `.repeat(Math.floor(size / 50))}`,
        `${`${words} hông `.repeat(Math.floor(size / 32))}`,
        `${`đâu còn làm sao có ko phải chưa từng ${words} `.repeat(Math.floor(size / 70))}`,
        `${`${words} sai rồi không đúng `.repeat(Math.floor(size / 50))}`,
        `không${'!'.repeat(Math.floor(size / 2))}, ${words}`,
        `không${'!,'.repeat(Math.floor(size / 4))} ${words}`,
        `không ${'ạ '.repeat(Math.floor(size / 3))}${words}`,
        `${'[không] '.repeat(Math.floor(size / 9))}${words}`,
        `${'(ko) '.repeat(Math.floor(size / 6))}${words}`,
        `${'['.repeat(Math.floor(size / 2))}${words}`,
        `[${'không '.repeat(Math.floor(size / 6))}${words}`,
        `${'[không '.repeat(Math.floor(size / 7))}${words}`,
        `${'([ '.repeat(Math.floor(size / 3))}${words}`,
        `${'sai rồi, '.repeat(Math.floor(size / 9))}${words}`,
        `${`${words} tổng 500 k `.repeat(Math.floor(size / 45))}`,
        `${`${words} cho anh K `.repeat(Math.floor(size / 40))}`,
        `${words} ${'k '.repeat(Math.floor(size / 2))}`,
        `${`${'x'.repeat(Math.floor(size / 100))} k `.repeat(100)}${words}`,
        `${`${words} là không đúng quy trình `.repeat(Math.floor(size / 60))}`,
      ]) {
        const started = performance.now();
        kept('Còn 2 hóa đơn chưa quá hạn.', `Decision of the last meeting: ${text}`);
        expect(performance.now() - started, `${size} ${text.slice(0, 24)}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});
