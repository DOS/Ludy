// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11928 and #11929: a plain quote of a person's line is still kept when a guard word only looks like one (in the middle of the clause, as part of another word, not adjacent to the words, in a clause that is more than a negator),
// and the new readings stay linear on lines of 200,000 and 400,000 characters, an unclosed-bracket flood included, with a bound for every case. What must be dropped is in test/invariant/member-vy-figure-quote-guards-2-core.test.ts.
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
  it('keeps the words in a line with no guard word, in a decision, an item and a deal, composed and decomposed', () => {
    for (const [sentence, words] of WORDINGS) for (const text of [words, `${words}, cần nhắc khách`, `cần xem: ${words}`, `khách chưa trả, ${words} cần nhắc`, `ghi chú: ${words}; xử lý trước thứ sáu`, `báo cáo (tuần này) ${words}`]) expectKept(sentence, text);
  });

  it('keeps the words when a word of the lists is only in the middle of their clause, or part of another word', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`${words} không cần nhắc thêm`, `${words} không có tranh chấp`, `${words} chứ không phải 3`, `${words} chứ không nhiều`, `${words} sai lệch 2%`, `kế toán xác nhận ${words.toUpperCase()} sai số nhỏ`, `${words} koala`, `${words} khôngkhí`, `${words} chứng từ đủ`]) expectKept(sentence, text);
    }
  });

  it('keeps the phrase of a generic wording (without its verb) when "không" stands in the middle of its clause', () => {
    for (const [sentence, , phrase] of WORDINGS.slice(2)) expectKept(sentence, `khách a: ${phrase} không quá hạn`);
  });

  it('keeps the words when a word that negates is not right before them or their verb', () => {
    for (const [sentence, words] of WORDINGS) for (const text of [`đơn hàng ko-12 ${words}`, `anh hông báo ${words}`, `ko biết rõ, ${words}`.replace('ko biết rõ, ', 'báo ko-3: ')]) expectKept(sentence, text);
  });

  it('keeps the words when the opening clause is more than a negator, or the guard word is not in the clause right before them', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`không có vấn đề, ${words}`, `không sao, ${words}`, `không có gì mới, ${words}`, `không ai phản đối; ${words}`, `khác với tuần trước, ${words}`, `nếu cần thì gọi, ${words}`, `sai sót đã sửa xong, ${words}`]) expectKept(sentence, text);
    }
  });

  it('keeps a guard word that stands in another clause after the words, with other words in it', () => {
    for (const [sentence, words] of WORDINGS) for (const text of [`${words}, không có gì khác`, `${words}. không cần nhắc nữa`, `${words}; sai số nhỏ`]) expectKept(sentence, text);
  });

  it('keeps a plain quote in the brief end to end', () => {
    const facts = [{ kind: 'decision', text: 'Decision of the last meeting: ghi chú: có 2 hóa đơn mở, cần nhắc khách' }];
    expect(checkBrief(JSON.stringify({ sentences: [{ text: 'Có 2 hóa đơn mở.', cites: [1] }] }), facts).sentences.length).toBe(1);
  });
});

describe('the readings stay linear', () => {
  // A quadratic pattern takes seconds at these sizes (7 s at 150,000 characters for an unclosed bracket and many negators); the linear one takes about 0.1 to 0.6 s. Every case has its own bound.
  it('reads lines of 200,000 and 400,000 characters, an unclosed-bracket flood included, once', () => {
    const words = 'còn 2 hóa đơn chưa quá hạn';
    for (const size of [200_000, 400_000]) {
      for (const text of [
        `${`${words} `.repeat(Math.floor(size / 28))}`,
        `${'(không nợ) '.repeat(Math.floor(size / 40))}${words} `,
        `${`${words} không `.repeat(Math.floor(size / 35))}`,
        `${`ko hông đâu có ${words} `.repeat(Math.floor(size / 45))}`,
        `không ${'khách '.repeat(Math.floor(size / 6))}, ${words}`,
        `${'('.repeat(Math.floor(size / 2))}${words}`,
        `${'(không nợ) '.repeat(Math.floor(size / 11))}${words}`,
        `(${'không '.repeat(Math.floor(size / 6))}${words}`,
        `${'(không '.repeat(Math.floor(size / 7))}${words}`,
        `${'không '.repeat(Math.floor(size / 6))}${words}`,
      ]) {
        const started = performance.now();
        kept('Còn 2 hóa đơn chưa quá hạn.', `Decision of the last meeting: ${text}`);
        expect(performance.now() - started, `${size} ${text.slice(0, 20)}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});

// The tone-insensitive reading of the guard words (#11930) was measured and not built, by decision of the Meetings PO: it drops 4% of the gold lines (real words such as "khống" and "sái" read as "không" and "sai") for a narrow
// class, a mark that composes into a Vietnamese letter ("nếu" and U+0301 are "nếú"). Today's behaviour is pinned so a change of it is seen and decided again.
describe('a guard word written with a mark that composes into a Vietnamese letter (#11930, not planned)', () => {
  it('reads "nếú" and "khống" as words of their own, so the quote under them stays a quote', () => {
    for (const [sentence, words] of WORDINGS.slice(0, 3)) for (const guard of ['nếu\u0301', 'khống', 'sái']) expect(kept(sentence, `Decision of the last meeting: ${guard} ${words}`), `${sentence} | ${guard}`).toBe(true);
  });
});
