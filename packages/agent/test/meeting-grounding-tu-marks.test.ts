// SPDX-License-Identifier: AGPL-3.0-only
// What the cited-side end test for "tư" (#11517) keeps: a cited "hai mươi tư" before a unit, a mark or the end of the text with a stray variation selector or combining mark in front of it still grounds "hai mươi bốn", as the same text without the mark does; every pair is compared with the text without the mark. The rows that must be dropped are in invariant/member-vy-spoken-numbers-tu-marks-core.test.ts.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b', '\u200b\ufe0f'];

describe('a stray mark after a cited "tư" that ends a number keeps it (#11517)', () => {
  it('keeps "hai mươi bốn" for a cited "hai mươi tư" + a mark + a unit, a mark or the end of the text, as without the mark', () => {
    for (const mark of MARKS) for (const tail of [' người', ' ngày', '.', '', ', ']) for (const form of ['NFC', 'NFD'] as const) {
      const cited = `Có hai mươi tư${mark}${tail}`.normalize(form);
      const plain = `Có hai mươi tư${tail}`.normalize(form);
      const sentence = 'Có hai mươi bốn người.'.normalize(form);
      // the end of the number does not change with the mark: the same verdict as for the text without it (and the text without it is grounded here)
      expect(numberWordsGrounded(sentence, plain), JSON.stringify(plain)).toBe(true);
      expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(true);
    }
  });

  it('keeps a number that is no "tư" at all, with a mark behind it', () => {
    for (const mark of MARKS) for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có hai mươi lăm người.'.normalize(form), `Có hai mươi lăm${mark} người.`.normalize(form))).toBe(true);
      expect(numberWordsGrounded('Có ba trăm người.'.normalize(form), `Có ba trăm${mark} người.`.normalize(form))).toBe(true);
    }
  });
});

describe('a sentence that repeats the same compound is still grounded by it (#11517)', () => {
  it('keeps "Có hai mươi tư khách." for a cited "Có hai mươi tư khách", and "hai mươi tư vấn viên" for the same words, marked or not', () => {
    for (const mark of ['', ...MARKS]) for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có hai mươi tư khách.'.normalize(form), `Có hai mươi tư${mark} khách`.normalize(form)), JSON.stringify(mark)).toBe(true);
      expect(numberWordsGrounded('Có hai mươi tư vấn viên.'.normalize(form), `Có hai mươi tư${mark} vấn viên`.normalize(form)), JSON.stringify(mark)).toBe(true);
    }
  });
});

describe('"mốt" is always a number after a scale or tens word, so it is never held with the next word (#11517)', () => {
  it('keeps "Có một trăm mốt khách." for a cited "Có một trăm mốt người." (the same verdict as dev), with no mark or a zero-width one behind "mốt"', () => {
    for (const mark of ['', '\u200b']) for (const form of ['NFC', 'NFD'] as const) {
      expect(numberWordsGrounded('Có một trăm mốt khách.'.normalize(form), `Có một trăm mốt${mark} người.`.normalize(form)), JSON.stringify(mark)).toBe(true);
      expect(numberWordsGrounded('Có hai mươi mốt khách.'.normalize(form), `Có hai mươi mốt${mark} người.`.normalize(form)), JSON.stringify(mark)).toBe(true);
    }
  });
});

describe('the cited end test is linear (#11517)', () => {
  it.each([
    ['a row of "tư" and variation selectors', 'hai mươi tư\ufe0f '.repeat(25_000)],
    ['a flood of variation selectors after "tư"', `hai mươi tư${'\ufe0f'.repeat(300_000)} vấn viên`],
    ['a flood of combining marks and blanks after "tư"', `hai mươi tư${'\u0308 '.repeat(100_000)}vấn`],
  ])('takes well under a second on %s', (_name, text) => {
    const started = performance.now();
    numberWordsGrounded('Có hai mươi bốn người.', text);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

// Not asserted on purpose (a test must not pin a weakness): a variation selector or combining mark BETWEEN two number words of one number splits the cited run on dev ("hai mươi tư\ufe0f triệu" reads as "hai mươi bốn" and "triệu"), so it grounds "hai mươi bốn người" (a false keep: the cited text says 24 million) and drops "hai mươi bốn triệu" (a false drop). A hidden character that is a format character is a blank and joins the run. Left for a separate issue (the same text with the mark as a blank would be read exactly like the text without it).
describe('what the cited reading leaves (#11517)', () => {
  it.todo('drops "Có hai mươi bốn người." for a cited "Có hai mươi tư\ufe0f triệu" and keeps "Có hai mươi bốn triệu." for it: a mark between two number words splits the run');
});

// Not asserted on purpose (a test must not pin a weakness): a mark on the SENTENCE side defeats the compound reading, so "Có hai mươi tư\ufe0f vấn viên." (the sentence says twenty consultants) is grounded by a cited "Có hai mươi bốn người." (24 people): the sentence's own run ends at the mark and reads as 24. Dev reads it the same way (#11907).
describe('what the sentence side leaves (#11517)', () => {
  it.todo('drops "Có hai mươi tư\ufe0f vấn viên." for a cited "Có hai mươi bốn người.": a mark on the sentence side ends the run and "tư" reads as "bốn"');
});

// Not asserted on purpose (a test must not pin a weakness): a cited "tư" run is held with the word that follows it, so a sentence that carries "tư" before another word is no longer grounded by it, although dev keeps the pair: "Có hai mươi tư khách." for a cited "Chi hai mươi tư cho khách." (an honest 24 guests, and the cited line says "tư" before "cho"). It fails closed (a drop, LOW). It is the price of closing "tư khách" against "tư vấn viên" (a false keep on dev); a narrower rule would tag only where "tư" + the following word is a known compound ("tư vấn", "tư nhân", "tư liệu", "tư pháp", "tư cách", "tư duy").
describe('what the "tư" tag drops beyond the false keeps (#11517)', () => {
  it.todo('keeps "Có hai mươi tư khách." for a cited "Chi hai mươi tư cho khách.": tag a cited "tư" with the following word only where the pair is a known compound');
});
