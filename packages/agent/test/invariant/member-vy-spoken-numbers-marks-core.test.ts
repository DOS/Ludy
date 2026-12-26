// SPDX-License-Identifier: AGPL-3.0-only
// A stray mark (a variation selector, a combining mark that composes with nothing, a keycap, a stray invisible character) must not change what a number in words says (#11907, #11903; the cited side of "tư" is #11517). (1) On the SENTENCE's side a mark
// glued to a "tư" before the rest of a compound ("Có hai mươi tư\ufe0f vấn viên.": twenty consultants) does not end the number: the sentence is no "hai mươi bốn" and is not grounded by a cited "Có hai mươi bốn người." (2) On the CITED side a mark between
// "năm" and "nay" or "ngoái" does not hide the year rule: a cited "Có ba tỷ năm\ufe0f nay." is three billion, this year, and grounds no "ba tỷ năm". Both are drops only. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b', '\u200b\ufe0f', '\u0300\ufe0f', '\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u2800', '\u3164'];
const COMPOUNDS = ['vấn viên', 'vấn', 'nhân', 'liệu', 'pháp', 'cách', 'duy', 'thế', 'bản', 'lệnh'];
const TENS = ['hai mươi', 'ba mươi', 'bốn mươi', 'năm mươi', 'sáu mươi', 'bảy mươi', 'tám mươi', 'chín mươi'];
const SCALES = ['ba tỷ', 'hai triệu', 'bốn nghìn', 'năm trăm', 'ba tỉ', 'sáu ngàn'];

describe('a mark on the sentence side does not end a number before a compound with "tư" (#11907)', () => {
  it('drops a sentence that says a compound with a marked "tư" for a cited count of people, every mark, compound and tens word, composed and decomposed', () => {
    let tried = 0;
    for (const tens of TENS) for (const compound of COMPOUNDS) for (const mark of MARKS) for (const form of ['NFC', 'NFD'] as const) {
      const sentence = `Có ${tens} tư${mark} ${compound}.`.normalize(form);
      for (const cited of [`Có ${tens} bốn người.`, `Có ${tens} bốn khách.`, `Có ${tens} bốn.`].map((s) => s.normalize(form))) {
        tried += 1;
        expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
      }
    }
    expect(tried).toBeGreaterThan(5_000);
  });

  it('drops the sentence of the issue', () => {
    for (const form of ['NFC', 'NFD'] as const) expect(numberWordsGrounded('Có hai mươi tư\ufe0f vấn viên.'.normalize(form), 'Có hai mươi bốn người.'.normalize(form))).toBe(false);
  });
});

describe('a mark between "năm" and its time word does not hide the year rule of the cited text (#11903)', () => {
  it('drops "X năm" for a cited "X năm<mark> nay" or "ngoái", every scale word and mark, composed and decomposed', () => {
    let tried = 0;
    for (const scale of SCALES) for (const time of ['nay', 'ngoái']) for (const mark of MARKS) for (const form of ['NFC', 'NFD'] as const) {
      const cited = `Có ${scale} năm${mark} ${time}.`.normalize(form);
      const sentence = `Có ${scale} năm.`.normalize(form);
      tried += 1;
      expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
    }
    expect(tried).toBeGreaterThan(300);
  });

  it('drops the sentence of the issue', () => {
    for (const form of ['NFC', 'NFD'] as const) expect(numberWordsGrounded('Có ba tỷ năm.'.normalize(form), 'Có ba tỷ năm\ufe0f nay.'.normalize(form))).toBe(false);
  });
});
