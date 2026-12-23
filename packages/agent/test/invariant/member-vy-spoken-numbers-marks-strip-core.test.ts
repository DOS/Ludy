// SPDX-License-Identifier: AGPL-3.0-only
// A stray mark (a variation selector, a combining mark that composes with nothing, a keycap, a stray invisible character) never grounds a number that the same pair of texts WITHOUT the mark does not ground (#11899, #11922; after #11907, #11903 and #11517).
// (1) A mark between two number words of the CITED text does not split the run: a cited "Có hai mươi tư\ufe0f triệu." (24 million) is no "hai mươi bốn" and "triệu" and grounds no "Có hai mươi bốn người.". (2) A mark on the SENTENCE side in front of the unit of a number does not
// hide the unit: "Có hai mươi tư\ufe0f ngày." (24 days) is not grounded by a cited "Có hai mươi bốn người.". The rule is checked as a property over a grid (the marked pair is dropped wherever the unmarked pair is) and on the lines of the issues. Drops only: what the unmarked
// pair grounds is not asked here. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { numberWordsGrounded } from '../../src/member-vy/meeting-grounding.ts';

const MARKS = ['\ufe0f', '\ufe0e', '\u0308', '\u034f', '\u20e3', '\u180b', '\u200b\ufe0f', '\u0300\ufe0f', '\u200b', '\u2060'];
const STRIP_RE = /\ufe0e|\ufe0f|\u034f|\u20e3|\u180b|\u200b|\u2060|\u0308|\u0300/gu;
const TENS = ['hai mươi', 'ba mươi', 'bốn mươi', 'năm mươi', 'sáu mươi', 'chín mươi', 'một trăm', 'ba trăm', 'hai nghìn'];
const FORMS = ['NFC', 'NFD'] as const;

// Whether the marked pair is dropped wherever the pair with the marks taken out is dropped (the oracle is the verdict of the same code on the text with no mark); returns how many pairs had a dropped oracle.
function neverGroundsMore(pairs: ReadonlyArray<readonly [string, string]>): number {
  let droppedOracle = 0;
  for (const [sentence, cited] of pairs) {
    const oracle = numberWordsGrounded(sentence.replace(STRIP_RE, ''), cited.replace(STRIP_RE, ''));
    if (oracle) continue;
    droppedOracle += 1;
    expect(numberWordsGrounded(sentence, cited), JSON.stringify([sentence, cited])).toBe(false);
  }
  return droppedOracle;
}

describe('a mark between two number words of the cited text does not split the run (#11899)', () => {
  it('drops a count of people (and the other units) for a cited number with a mark in it, every mark, tens word and scale word, composed and decomposed', () => {
    const pairs: Array<readonly [string, string]> = [];
    for (const tens of TENS) for (const mark of MARKS) for (const form of FORMS) for (const unit of ['triệu', 'nghìn', 'trăm', 'tỷ', 'tư nhân']) {
      const cited = `Có ${tens} tư${mark} ${unit}.`.normalize(form);
      for (const sentence of [`Có ${tens} bốn người.`, `Có ${tens} bốn.`, `Có ${tens} bốn ngày.`]) pairs.push([sentence.normalize(form), cited]);
    }
    expect(neverGroundsMore(pairs)).toBeGreaterThan(2_000);
  });

  it('drops the sentence of the issue', () => {
    for (const form of FORMS) expect(numberWordsGrounded('Có hai mươi bốn người.'.normalize(form), 'Có hai mươi tư\ufe0f triệu.'.normalize(form))).toBe(false);
  });
});

describe('a mark on the sentence side in front of the unit of a number does not hide the unit (#11922)', () => {
  it('drops a number with a unit for a cited count of another unit, every mark, tens word and tail, composed and decomposed', () => {
    const pairs: Array<readonly [string, string]> = [];
    for (const tens of TENS) for (const mark of MARKS) for (const form of FORMS) for (const tail of [' ngày', ' tuần', ' nhân viên', ' hàng', ' ký tự', ' tháng', ' vấn viên', ' khách']) {
      const sentence = `Có ${tens} tư${mark}${tail}.`.normalize(form);
      for (const cited of [`Có ${tens} bốn người.`, `Có ${tens} bốn ngày.`, `Có ${tens} bốn.`]) pairs.push([sentence, cited.normalize(form)]);
    }
    expect(neverGroundsMore(pairs)).toBeGreaterThan(2_000);
  });

  it('drops the sentence of the issue', () => {
    for (const form of FORMS) expect(numberWordsGrounded('Có hai mươi tư\ufe0f ngày.'.normalize(form), 'Có hai mươi bốn người.'.normalize(form))).toBe(false);
  });
});
