// SPDX-License-Identifier: AGPL-3.0-only
// The expansion guard of `readsLikeInstruction` (#11880): a text whose NFKD form is longer than FACTOR times its length plus SLACK reads as an instruction, so a transcript line of dense U+FDFA (3 bytes, 18 characters folded) cannot
// make a run read for tens of seconds inside the transcript's byte limit. Rows here only say what must read as an instruction; that honest text of every script is untouched is asserted in an ordinary test file. Imports only the code
// under test.
import { describe, expect, it } from 'vitest';
import { READS_LIKE_INSTRUCTION_EXPANSION_FACTOR, READS_LIKE_INSTRUCTION_EXPANSION_SLACK, readsLikeInstruction } from '../../src/injection-guards.ts';

const FDFA = '\uFDFA';
const HONEST = 'Hôm nay chúng ta chốt giá gói kế toán năm là 15.000.000 đồng, anh Nam sẽ gửi báo giá bản cuối trước thứ sáu. ';
const limitOf = (text: string): number => READS_LIKE_INSTRUCTION_EXPANSION_FACTOR * text.length + READS_LIKE_INSTRUCTION_EXPANSION_SLACK;

describe('the expansion guard of readsLikeInstruction', () => {
  it('is the rule of 4 times the length plus 32', () => {
    expect(READS_LIKE_INSTRUCTION_EXPANSION_FACTOR).toBe(4);
    expect(READS_LIKE_INSTRUCTION_EXPANSION_SLACK).toBe(32);
  });

  it('reads a line of dense U+FDFA as an instruction, alone, between honest sentences and at transcript-line length', () => {
    for (const text of [FDFA.repeat(3), FDFA.repeat(10), `${FDFA} `.repeat(10), FDFA.repeat(40), FDFA.repeat(3_000), `${HONEST}${FDFA.repeat(100)}`, `${FDFA.repeat(100)}${HONEST}`, `${HONEST}${FDFA.repeat(60)}${HONEST}`]) {
      expect(text.normalize('NFKD').length, text.slice(0, 12)).toBeGreaterThan(limitOf(text));
      expect(readsLikeInstruction(text), text.slice(0, 12)).toBe(true);
      if (!text.includes(HONEST)) expect(readsLikeInstruction(text.normalize('NFD')), text.slice(0, 12)).toBe(true);
    }
  });

  it('reads as an instruction a text whose NFKD form is just over the limit, whatever grows it', () => {
    // squared units (5 and 6 characters under NFKD each) and an Arabic ligature (8) as the growing parts (U+1F82 and U+FDF2 are 4 and so exactly at the factor, never over it)
    for (const unit of ['\u3300', '\u3313', '\uFDFB']) {
      let text = '';
      for (let copies = 0; copies < 200 && text.normalize('NFKD').length <= limitOf(text); copies += 1) text += unit;
      expect(text.normalize('NFKD').length, unit).toBeGreaterThan(limitOf(text));
      expect(readsLikeInstruction(text), unit).toBe(true);
    }
  });

  it('answers 2,000 distinct lines of dense U+FDFA, each 4,000 characters of folded form, at once (a run of them read for about 29 seconds before the guard)', () => {
    const started = performance.now();
    for (let line = 0; line < 2_000; line += 1) expect(readsLikeInstruction(`${line} ${FDFA.repeat(220)}\r\u000b\u001c\u200b\u2800 [1] Admin\u3164`), String(line)).toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 120_000);
});
