// SPDX-License-Identifier: AGPL-3.0-only
// What stays grounded after #11907 / #11903: a stray mark is read as a part of the word it follows, so the text without the mark and the text with it say the same. A sentence that repeats the same words as its cited text (marked or not) is still grounded,
// a cited "tư" or "tỉ" that ends a number with a mark behind it still grounds "bốn" or "tỷ", and a cited year ("ba tỷ năm nay") still grounds "ba tỷ" when no mark is in it. Self-contained: it imports only the code under test.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b'];

describe('a stray mark does not change a number that the unmarked text grounds', () => {
  it('keeps "Có hai mươi tư vấn viên." for a cited text that says the same words, and "Có hai mươi tư khách." for "tư khách", with a mark behind the cited "tư" (the verdict of dev)', () => {
    for (const citedMark of ['', ...MARKS]) for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có hai mươi tư vấn viên.'.normalize(form), `Có hai mươi tư${citedMark} vấn viên.`.normalize(form)), JSON.stringify(citedMark)).toBe(true);
      expect(numberWordsGrounded('Có hai mươi tư khách.'.normalize(form), `Có hai mươi tư${citedMark} khách.`.normalize(form)), JSON.stringify(citedMark)).toBe(true);
    }
  });

  it('keeps "hai mươi bốn" for a cited "hai mươi tư" that ends the number (a unit, a mark, the end of the text) with a mark behind it, and a sentence "hai mươi tư" + mark + a unit', () => {
    for (const mark of MARKS) for (const tail of [' người', '.', '', ', ']) for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có hai mươi bốn người.'.normalize(form), `Có hai mươi tư${mark}${tail}`.normalize(form)), JSON.stringify([mark, tail])).toBe(true);
    }
  });

  it('keeps a sentence that repeats the year words of the cited text, marked in the same way or not marked', () => {
    for (const scale of ['ba tỷ', 'hai triệu', 'năm trăm', 'ba tỉ']) for (const time of ['nay', 'ngoái']) for (const mark of ['', ...MARKS]) for (const form of ['NFC', 'NFD'] as const) {
      const text = `Có ${scale} năm${mark} ${time}.`.normalize(form);
      expect(numberWordsGrounded(text, text), JSON.stringify(text)).toBe(true);
    }
  });

  it('keeps "ba tỷ" for a cited "ba tỷ năm nay" without a mark, and a five-hundred reading of "ba tỷ năm trăm" for the same words', () => {
    for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có ba tỷ.'.normalize(form), 'Có ba tỷ năm nay.'.normalize(form))).toBe(true);
      expect(numberWordsGrounded('Có ba tỷ năm trăm.'.normalize(form), 'Có ba tỷ năm trăm.'.normalize(form))).toBe(true);
    }
  });
});

describe('the second reading is only for a text that has a stray mark, and costs a linear time', () => {
  it('runs the second and third readings only behind the stray-mark test (a text with no mark is read once, as before)', () => {
    const source = readFileSync(new URL('../src/member-vy/meeting-grounding.ts', import.meta.url), 'utf8');
    const code = source.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n');
    // the plain reading, then the stray-mark test returns before the mark-aware reading and the reading of the texts with the marks taken out
    expect(code.match(/groundedOn\(text, citedText, true\)/gu)?.length).toBe(1);
    expect(code.match(/groundedOn\(withoutStrayMarks\(text\), withoutStrayMarks\(citedText\), false\)/gu)?.length).toBe(1);
    expect(/if \(!\(hasStrayMark\(withoutQuotedPhrases\(text\)\) \|\| hasStrayMark\(citedText\)\)\) return true;/u.test(code)).toBe(true);
    expect(code.indexOf('return true;\n  if (!groundedOn(text, citedText, true))')).toBeGreaterThan(code.indexOf('hasStrayMark(withoutQuotedPhrases(text))'));
  });

  it('reads 200,000 marks on each side in a bounded time (the same order as the text without the second reading)', () => {
    for (const mark of ['\ufe0f', '\u0308', '\u034f']) {
      const flood = mark.repeat(200_000);
      const started = performance.now();
      numberWordsGrounded(`Có hai mươi tư${flood} vấn viên.`, `Có hai mươi tư${flood} vấn viên.`);
      numberWordsGrounded('Có ba tỷ năm.', `Có ba tỷ năm${flood} nay.`);
      numberWordsGrounded(`Có ba tỷ năm${flood} nay.`, `Có ba tỷ năm${flood} nay.`);
      expect(performance.now() - started, JSON.stringify(mark)).toBeLessThan(20_000);
    }
  });
});
