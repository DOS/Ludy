// SPDX-License-Identifier: AGPL-3.0-only
// What stays grounded after #11899 / #11922: the pair that says the same words with the same mark on both sides (an echo), a pair with no mark, and a mark glued to a word that composes with it. A mark can only take a verdict away: "Có hai mươi bốn triệu." for a cited
// "Có hai mươi tư\ufe0f triệu." stays dropped as it was (the false drop that the text without the mark would not make is a read-more, not part of this change). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b'];
const FORMS = ['NFC', 'NFD'] as const;

describe('an echo and an unmarked pair are read as before', () => {
  it('keeps a sentence that repeats a cited number with the same unit, marked on both sides in the same way or not marked', () => {
    for (const mark of ['', ...MARKS]) for (const form of FORMS) for (const tail of [' ngày', ' tuần', ' người', ' triệu']) {
      const text = `Có hai mươi tư${mark}${tail}.`.normalize(form);
      expect(numberWordsGrounded(text, text), JSON.stringify(text)).toBe(true);
    }
  });

  it('keeps "Có hai mươi bốn người." for a cited "Có hai mươi tư người." and "Có hai mươi bốn triệu." for "Có hai mươi tư triệu." (no mark)', () => {
    for (const form of FORMS) {
      expect(numberWordsGrounded('Có hai mươi bốn người.'.normalize(form), 'Có hai mươi tư người.'.normalize(form))).toBe(true);
      expect(numberWordsGrounded('Có hai mươi bốn triệu.'.normalize(form), 'Có hai mươi tư triệu.'.normalize(form))).toBe(true);
    }
  });

  it('keeps a number with a mark glued to a word that composes with it (a precomposed letter is no stray mark)', () => {
    for (const form of FORMS) expect(numberWordsGrounded('Có hai mươi lăm người.'.normalize(form), 'Có hai mươi lăm người.'.normalize(form))).toBe(true);
  });
});

describe('a mark only takes a verdict away', () => {
  it('keeps "Có hai mươi bốn triệu." dropped for a cited "Có hai mươi tư\\ufe0f triệu." (as on dev)', () => {
    for (const form of FORMS) expect(numberWordsGrounded('Có hai mươi bốn triệu.'.normalize(form), 'Có hai mươi tư\ufe0f triệu.'.normalize(form))).toBe(false);
  });
});
