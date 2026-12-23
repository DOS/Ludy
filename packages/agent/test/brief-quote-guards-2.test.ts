// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #11928 and #11929: a plain quote of a person's line is still kept (a guard word in another clause, a word that only looks like one, a negator that does not open the line), and the new readings stay linear on lines of
// 200,000 and 400,000 characters. What must be dropped is in test/invariant/member-vy-figure-quote-guards-2-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

const CLAIMS: ReadonlyArray<readonly [string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
];
const LABELS: ReadonlyArray<(text: string) => string> = [
  (text) => `Decision of the last meeting: ${text}`,
  (text) => `Open item: ${text} (not given to anyone yet)`,
  (text) => `Open deal for Công ty A: ${text} (stage: Thương lượng)`,
];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);

describe('a plain quote of a person\'s line is kept', () => {
  it('keeps the quote in a line with no guard word, composed and decomposed, in a decision, an item and a deal', () => {
    for (const [sentence, words] of CLAIMS) {
      for (const text of [words, `${words}, cần nhắc khách`, `cần xem: ${words}`, `khách chưa trả, ${words} cần nhắc`, `ghi chú: ${words}; xử lý trước thứ sáu`, `báo cáo (tuần này) ${words}`]) {
        for (const label of LABELS) for (const line of [label(text), label(text).normalize('NFD')]) expect(kept(sentence, line), `${sentence} | ${text}`).toBe(true);
      }
    }
  });

  it('keeps the quote when a guard word stands in another clause after it, or is only part of another word', () => {
    for (const [sentence, words] of CLAIMS) {
      for (const text of [`${words}, không có gì khác`, `${words}. không cần nhắc nữa`, `${words}; sai số nhỏ`, `${words} koala`, `${words} khôngkhí`, `${words} chứng từ đủ`]) {
        for (const label of LABELS) expect(kept(sentence, label(text)), `${sentence} | ${text}`).toBe(true);
      }
    }
  });

  it('keeps a plain quote in the brief end to end', () => {
    const facts = [{ kind: 'decision', text: 'Decision of the last meeting: ghi chú: còn 2 hóa đơn chưa quá hạn, cần nhắc khách' }];
    expect(checkBrief(JSON.stringify({ sentences: [{ text: 'Còn 2 hóa đơn chưa quá hạn.', cites: [1] }] }), facts).sentences.length).toBe(1);
  });
});

describe('the readings stay linear', () => {
  it('reads lines of 200,000 and 400,000 characters with many quotes, brackets, guard words and negators once', () => {
    const words = 'còn 2 hóa đơn chưa quá hạn';
    const started = performance.now();
    for (const size of [200_000, 400_000]) {
      for (const text of [
        `${`${words} `.repeat(Math.floor(size / 28))}`,
        `${'(không nợ) '.repeat(Math.floor(size / 40))}${words} `,
        `${`${words} không `.repeat(Math.floor(size / 35))}`,
        `${`ko hông đâu có ${words} `.repeat(Math.floor(size / 45))}`,
        `không ${'khách '.repeat(Math.floor(size / 6))}, ${words}`,
        `${'('.repeat(Math.floor(size / 2))}${words}`,
        `${'(không nợ) '.repeat(Math.floor(size / 11))}${words}`,
        `${'không '.repeat(Math.floor(size / 6))}${words}`,
      ]) kept('Còn 2 hóa đơn chưa quá hạn.', `Decision of the last meeting: ${text}`);
    }
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

// The tone-insensitive reading of the guard words (#11930) was measured and not built, by decision of the Meetings PO: it drops 4% of the gold lines (real words such as "khống" and "sái" read as "không" and "sai") for a narrow
// class, a mark that composes into a Vietnamese letter ("nếu" and U+0301 are "nếú"). Today's behaviour is pinned so a change of it is seen and decided again.
describe('a guard word written with a mark that composes into a Vietnamese letter (#11930, not planned)', () => {
  it('reads "nếú" and "khống" as words of their own, so the quote under them stays a quote', () => {
    for (const [sentence, words] of CLAIMS) for (const guard of ['nếu\u0301', 'khống', 'sái']) expect(kept(sentence, `Decision of the last meeting: ${guard} ${words}`), `${sentence} | ${guard}`).toBe(true);
  });
});
