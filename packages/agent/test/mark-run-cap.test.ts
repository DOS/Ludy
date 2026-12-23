// SPDX-License-Identifier: AGPL-3.0-only
// A long run of combining marks makes `normalize` quadratic (#11717): every normalisation of text the checks did not write goes through `safeNormalize`, which cuts a run to eight marks, and the grounding checks refuse a flood.
import { describe, expect, it } from 'vitest';
import { nameGuard, wordsOf } from '../src/added-names.ts';
import { dayWordsGrounded } from '../src/day-words.ts';
import { hasObfuscatedContactOrLink, numberWordsIn, readsLikeInstruction, readsLikeInstructionUncapped } from '../src/injection-guards.ts';
import { MARK_RUN_CAP, capMarkRuns, hasMarkFlood, isFloodSentence, safeNormalize, withoutFloodLines } from '../src/mark-run-cap.ts';
import { datesIn, weekdaysIn } from '../src/meeting-translation-dates.ts';
import { negationFlipped } from '../src/translation-negation.ts';
import { sentenceCountsOf } from '../src/member-vy/brief-count-labels-base.ts';
import { claimsGrounded, hasShownContact, numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';
import { plainName } from '../src/member-vy/meeting-summary.ts';
import { quotesGrounded } from '../src/member-vy/quoted-phrases.ts';

// Two shapes of 200,000 characters: alternating combining marks, and half-width voiced sound marks (U+FF9E, category Lm, which NFKC turns into combining marks) with a combining mark.
const FLOODS_200K: ReadonlyArray<readonly [name: string, flood: string]> = [
  ['marks', '\u0301\u0323'.repeat(100_000)],
  ['half-width voiced marks', '\uFF9E\u0301'.repeat(100_000)],
];
const timed = (run: () => unknown): number => {
  const from = Date.now();
  run();
  return Date.now() - from;
};

describe('mark-run-cap', () => {
  it('cuts a run of marks to the cap and leaves every other text as it is', () => {
    expect(hasMarkFlood(`a${'\u0301'.repeat(MARK_RUN_CAP)}`)).toBe(false);
    expect(hasMarkFlood(`a${'\u0301'.repeat(MARK_RUN_CAP + 1)}`)).toBe(true);
    expect(hasMarkFlood(`a${'\uFF9E'.repeat(MARK_RUN_CAP)}`)).toBe(false);
    expect(hasMarkFlood(`a${'\uFF9E'.repeat(MARK_RUN_CAP + 1)}`)).toBe(true);
    expect(capMarkRuns(`x${'\uFF9E\u0301'.repeat(12)}y`)).toBe(`x${'\uFF9E\u0301'.repeat(MARK_RUN_CAP / 2)}y`);
    expect(capMarkRuns(`x${'\u0301'.repeat(12)}y`)).toBe(`x${'\u0301'.repeat(MARK_RUN_CAP)}y`);
    const honest = 'Đây là một văn bản tiếng Việt có dấu: tỉ lệ 5 tỷ, hai ký gạo.';
    expect(capMarkRuns(honest)).toBe(honest);
    for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD'] as const) expect(safeNormalize(honest, form)).toBe(honest.normalize(form));
    for (const [, flood] of FLOODS_200K) expect(safeNormalize(`a${flood}b`, 'NFKC').length).toBeLessThan(MARK_RUN_CAP + 3);
  });

  it('normalises and reads a 200,000 character run in well under a second, whatever the check and the shape of the run (#11717)', () => {
    const base = 'Có hai người, ký hợp đồng ba tỷ ngày mười hai, anh Nguyễn Văn Nam gửi.';
    for (const [shape, flood] of FLOODS_200K) {
      const reads: Array<[string, () => unknown]> = [
        ['safeNormalize', () => safeNormalize(`x${flood}`, 'NFKC')],
        ['readsLikeInstructionUncapped', () => readsLikeInstructionUncapped(base + flood)],
        ['numberWordsIn', () => numberWordsIn(base + flood)],
        ['hasObfuscatedContactOrLink', () => hasObfuscatedContactOrLink(base + flood)],
        ['sentenceCountsOf', () => sentenceCountsOf(base + flood)],
        ['numberWordsGrounded sentence', () => numberWordsGrounded(base + flood, base)],
        ['numberWordsGrounded cited', () => numberWordsGrounded(base, base + flood)],
        ['claimsGrounded sentence', () => claimsGrounded(base + flood, base)],
        ['claimsGrounded cited', () => claimsGrounded(base, base + flood)],
        ['hasShownContact', () => hasShownContact(base + flood, base)],
        ['wordsOf', () => wordsOf(base + flood)],
        ['nameGuard', () => nameGuard([base], { prose: true })(base + flood)],
        ['datesIn', () => datesIn(base + flood)],
        ['weekdaysIn', () => weekdaysIn(base + flood)],
        ['negationFlipped', () => negationFlipped(base, base + flood)],
        ['plainName', () => plainName(base + flood)],
      ];
      for (const [name, run] of reads) expect(timed(run), `${shape}: ${name}`).toBeLessThan(1000);
    }
  });

  it('reads a flood as an instruction in linear time, and leaves a few marks alone (#11730)', () => {
    // up to the cap of marks on a letter is honest (Vietnamese needs two); the line is judged as before
    for (const line of ['Biên bản họp: anh Nam báo giá ba tỷ, chị Lan xác nhận hạn giao thứ sáu.', `Họp xong a${'\u0301'.repeat(MARK_RUN_CAP)} rồi.`, 'Nguyễn Văn Nam'.normalize('NFD'), 'Họp xong ạ'.normalize('NFD')]) {
      expect(readsLikeInstruction(line), line).toBe(false);
    }
    // a run longer than the cap is read, whatever the shape of the run, at 800,000 characters in well under a second
    for (const [shape, flood] of [
      ['marks', '\u0301\u0323'.repeat(400_000)],
      ['half-width voiced marks', '\uFF9E\u0301'.repeat(400_000)],
      ['marks joined by zero-width characters', '\u0301\u200b\u0323\u200b'.repeat(200_000)],
    ] as const) {
      const text = `Có hai ${flood} người.`;
      expect(readsLikeInstructionUncapped(text), shape).toBe(true);
      expect(timed(() => readsLikeInstructionUncapped(text)), shape).toBeLessThan(1000);
    }
  }, 60_000);

  it('fails closed on a flood: a sentence with one is not grounded, a cited line with one grounds nothing', () => {
    const flood = '\u0301\u0323'.repeat(5);
    expect(numberWordsGrounded(`Giao hai kg gạo.${flood}`, 'Giao hai kg gạo.')).toBe(false);
    expect(claimsGrounded(`Giao hai kg gạo.${flood}`, 'Giao hai kg gạo.')).toBe(false);
    expect(quotesGrounded(`Khách nói "đồng ý".${flood}`, ['Khách nói đồng ý.'])).toBe(false);
    expect(dayWordsGrounded(`Họp thứ năm.${flood}`, 'Họp thứ năm.')).toBe(false);
    expect(hasShownContact(`Giao hai kg gạo.${flood}`, 'Giao hai kg gạo.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', `Giao hai kg gạo.${flood}`)).toBe(false);
    expect(quotesGrounded('Khách nói "đồng ý".', [`Khách nói đồng ý.${flood}`])).toBe(false);
    // the other lines of a cited text still ground, and a flooded line is a lower case line (a weight before it is no weight)
    expect(numberWordsGrounded('Giao hai kg gạo.', `Giao hai kg gạo.\nGiá ba tỷ.${flood}`)).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', `Giao hai ký\nhiệu.${flood}`)).toBe(false);
    expect(withoutFloodLines('một\nhai')).toBe('một\nhai');
    // the placeholder of a flooded line is no part of an honest sentence: a quote cannot span it
    expect(isFloodSentence('Anh nói "chốt \u0250 giá".')).toBe(true);
    expect(quotesGrounded('Anh nói "chốt \u0250 giá".', [`chốt\nxyz${'\u0301'.repeat(12)}\ngiá`])).toBe(false);
    expect(claimsGrounded('Anh nói "chốt \u0250 giá".', `chốt\nxyz${'\u0301'.repeat(12)}\ngiá`)).toBe(false);
  });
});
