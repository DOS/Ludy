// SPDX-License-Identifier: AGPL-3.0-only
// A cited "tư" (or "tỉ") after "mươi" that is followed by a variation selector, a combining mark that composes with nothing, a keycap or a stray invisible character and then the rest of a compound ("hai mươi tư\ufe0f vấn viên": twenty consultants) is no number: it grounds no "hai mươi bốn người" (#11517). Dev ended the number at the mark, so the compound read as the number 24. Same rule as #11684 for "tỉ": a mark ends a number only before a blank, the end of the text or a plain mark. Self-contained: it imports only the code under test and asserts only what must be dropped (the keeps and the linear rows are in meeting-grounding-tu-marks.test.ts).
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b', '\u200b\ufe0f', '\u0300\ufe0f', '\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '\u2800', '\u3164', '\u{e0020}'];
// words that start a compound with "tư" or "tỉ" (a word that is no unit and no mark: the number does not end there)
const COMPOUNDS = ['vấn viên', 'vấn', 'nhân', 'liệu', 'pháp', 'cách', 'duy', 'thế', 'bản', 'lệnh'];
const TENS = ['hai mươi', 'ba mươi', 'bốn mươi', 'năm mươi', 'sáu mươi', 'bảy mươi', 'tám mươi', 'chín mươi'];

describe('a cited "tư" before a compound is no number, whatever mark stands between them', () => {
  it('drops a count of people for a cited compound, with every mark, every compound and every tens word, composed and decomposed', () => {
    let tried = 0;
    for (const tens of TENS) for (const compound of COMPOUNDS) for (const mark of MARKS) for (const form of ['NFC', 'NFD'] as const) {
      const cited = `Có ${tens} tư${mark} ${compound}`.normalize(form);
      for (const sentence of [`Có ${tens} bốn người.`, `Có ${tens} bốn khách.`, `Có ${tens} bốn.`].map((s) => s.normalize(form))) {
        tried += 1;
        expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
      }
    }
    expect(tried).toBeGreaterThan(5_000);
  });

  it('drops a sentence that carries "tư" before another noun for a cited compound, marked or not ("Có hai mươi tư khách." for "hai mươi tư vấn viên")', () => {
    let tried = 0;
    for (const tens of TENS) for (const compound of COMPOUNDS) for (const mark of ['', ...MARKS]) for (const form of ['NFC', 'NFD'] as const) {
      const cited = `Có ${tens} tư${mark} ${compound}`.normalize(form);
      for (const noun of ['khách', 'bạn', 'học viên', 'chuyến xe']) {
        // the sentence's own "tư" is no number either (no unit follows it): the keys of both would match if they carried only the digit word
        if (compound.startsWith(noun)) continue;
        const sentence = `Có ${tens} tư ${noun}.`.normalize(form);
        tried += 1;
        expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
      }
    }
    expect(tried).toBeGreaterThan(5_000);
  });

  it('drops the lines of the issue', () => {
    for (const [sentence, cited] of [
      ['Có hai mươi bốn người.', 'Có hai mươi tư\ufe0f vấn viên.'],
      ['Có hai mươi bốn người.', 'Có hai mươi tư\u0308 vấn viên.'],
      ['Có ba mươi bốn người.', 'Có ba mươi tư\u20e3 nhân viên.'],
      ['Doanh thu năm tỷ.', 'Thứ năm tỉ\ufe0f giá tăng mạnh.'],
      ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u0301 giá tăng mạnh.'],
    ] as const) {
      for (const form of ['NFC', 'NFD'] as const) expect(numberWordsGrounded(sentence.normalize(form), cited.normalize(form)), JSON.stringify([sentence, cited])).toBe(false);
    }
  });
});
