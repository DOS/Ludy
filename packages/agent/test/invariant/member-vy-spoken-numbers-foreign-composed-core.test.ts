// SPDX-License-Identifier: AGPL-3.0-only
// A mark that composes into a Latin letter of no Vietnamese word ("ẗ" of "mốẗ", "ḥ" of "ḥai", "ṉ" of "nghìṉ") is one character after NFKC, so it is no stray mark and the readings of #11907 / #11899 do not see it (#11961): a number word that carries one reads as another word
// and hid its number. A sentence is never grounded by such a text when the same pair with the marks of those letters taken off is not ("Có mười mốẗ vấn viên." is no "Có mười một người."). The rule is checked as a property over every Latin letter with every combining mark that
// composes into a non-Vietnamese letter, on the number words, and on the line of the issue. Drops only: what the plain pair grounds is not asked here. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../../src/member-vy/meeting-grounding.ts';

const TONES = ['', '\u0300', '\u0301', '\u0309', '\u0303', '\u0323'];
const VIETNAMESE = new Set<string>();
for (const base of ['a', '\u0103', '\u00e2', 'e', '\u00ea', 'i', 'o', '\u00f4', '\u01a1', 'u', '\u01b0', 'y']) for (const tone of TONES) {
  VIETNAMESE.add((base + tone).normalize('NFC'));
  VIETNAMESE.add((base.toUpperCase() + tone).normalize('NFC'));
}
// every Latin letter a-z with one combining mark that composes into a single non-Vietnamese letter
const FOREIGN: Record<string, string[]> = {};
for (const base of 'abcdefghijklmnopqrstuvwxyz') {
  for (let mark = 0x300; mark <= 0x36f; mark += 1) {
    const letter = (base + String.fromCodePoint(mark)).normalize('NFC');
    if ([...letter].length === 1 && letter !== base && !VIETNAMESE.has(letter)) (FOREIGN[base] ??= []).push(letter);
  }
}
const unfold = (text: string): string => [...text.normalize('NFKC')].map((char) => (/\p{Script=Latin}/u.test(char) && char.normalize('NFD').length > 1 && !VIETNAMESE.has(char) ? (char.normalize('NFD')[0] as string) : char)).join('');
const WORDS = ['một', 'mốt', 'hai', 'ba', 'bốn', 'tư', 'năm', 'lăm', 'sáu', 'bảy', 'tám', 'chín', 'mười', 'mươi', 'trăm', 'nghìn', 'triệu', 'tỷ'];
const variantsOf = (word: string): string[] => {
  const chars = [...word.normalize('NFC')];
  return chars.flatMap((char, at) => (FOREIGN[char.normalize('NFD')[0] as string] ?? []).map((letter) => chars.slice(0, at).join('') + letter + chars.slice(at + 1).join('')));
};

describe('a foreign composed letter on a number word never grounds more than the pair with its mark taken off', () => {
  it('drops the marked pair wherever the plain pair is dropped, for every number word and every foreign letter, on both sides, composed and decomposed', () => {
    let droppedOracle = 0;
    for (const word of WORDS) for (const variant of variantsOf(word)) for (const form of ['NFC', 'NFD'] as const) {
      const pairs: Array<readonly [string, string]> = [
        [`Có ${variant} vấn viên.`, `Có ${word} người.`],
        [`Có ${variant} người.`, `Có ${word} người.`],
        [`Có ${word} người.`, `Có ${variant} vấn viên.`],
        [`Có hai mươi ${variant} ngày.`, 'Có hai mươi bốn người.'],
        [`Có ${word} triệu.`, `Có hai mươi ${variant} triệu.`],
      ];
      for (const [sentence, cited] of pairs.map(([a, b]) => [a.normalize(form), b.normalize(form)] as const)) {
        if (numberWordsGrounded(unfold(sentence), unfold(cited))) continue;
        droppedOracle += 1;
        expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
      }
    }
    expect(droppedOracle).toBeGreaterThan(500);
  });

  it('drops the sentence of the issue, composed and decomposed', () => {
    for (const form of ['NFC', 'NFD'] as const) expect(numberWordsGrounded('Có mười mốẗ vấn viên.'.normalize(form), 'Có mười một người.'.normalize(form))).toBe(false);
  });
});
