// SPDX-License-Identifier: AGPL-3.0-only
// What stays grounded after #11961: a pair with the same words on both sides (an echo, with or without a foreign composed letter), text in another script (Hangul, Greek, Cyrillic, CJK: no Latin letter is folded, so no verdict changes) and Vietnamese text with its own marks.
// A foreign composed letter can only take a verdict away: "Có hai người." for a cited "Có ḥai người." stays dropped as it was (a person who typed the mark by mistake is not read as the plain word; the change is drops only). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';

const FORMS = ['NFC', 'NFD'] as const;

describe('text that holds no foreign composed Latin letter is read as before', () => {
  it('grounds a sentence that repeats a cited number next to Hangul, Greek, Cyrillic, CJK, Thai, Arabic or Hindi text, composed and decomposed', () => {
    for (const other of ['한국어 회의에서', '오늘 회의는', 'Επί', 'Привет', '東京', 'สวัสดี', 'مرحبا', 'नमस्ते']) for (const form of FORMS) {
      const text = `${other} hai mươi người.`.normalize(form);
      expect(numberWordsGrounded(text, text), JSON.stringify(text)).toBe(true);
      expect(numberWordsGrounded(`${other} ba triệu.`.normalize(form), `Có ba triệu và ${other}.`.normalize(form))).toBe(true);
    }
  });

  it('drops what the plain text drops next to such scripts (the same verdict with and without them)', () => {
    for (const other of ['한국어', 'Επί', 'Привет', '東京']) for (const form of FORMS) {
      expect(numberWordsGrounded(`${other} Có hai mươi người.`.normalize(form), 'Có ba mươi người.'.normalize(form))).toBe(false);
    }
  });

  it('keeps Vietnamese text with its own marks and tones as before', () => {
    for (const form of FORMS) {
      expect(numberWordsGrounded('Có hai mươi tư vấn viên.'.normalize(form), 'Có hai mươi tư vấn viên.'.normalize(form))).toBe(true);
      expect(numberWordsGrounded('Có ba tỷ năm nay, sáu người ở đây ạ.'.normalize(form), 'Có ba tỷ năm nay, sáu người ở đây ạ.'.normalize(form))).toBe(true);
    }
  });
});

describe('a foreign composed letter only takes a verdict away', () => {
  it('grounds an echo that holds the same foreign letter on both sides', () => {
    for (const form of FORMS) for (const text of ['Có ḥai người.', 'Có mười mốẗ vấn viên.', 'Có nghìṉ đồng.']) expect(numberWordsGrounded(text.normalize(form), text.normalize(form)), text).toBe(true);
  });

  it('keeps "Có hai người." dropped for a cited "Có ḥai người." (a known false drop, already on dev, not recovered by a drops-only change)', () => {
    for (const form of FORMS) expect(numberWordsGrounded('Có hai người.'.normalize(form), 'Có ḥai người.'.normalize(form))).toBe(false);
  });
});
