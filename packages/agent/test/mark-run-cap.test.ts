// SPDX-License-Identifier: AGPL-3.0-only
// A long run of combining marks makes `normalize` quadratic (#11717): every normalisation of text the checks did not write goes through `safeNormalize`, which cuts a run to eight marks, and the grounding checks refuse a flood.
import { describe, expect, it } from 'vitest';
import { hasObfuscatedContactOrLink, numberWordsIn, readsLikeInstruction } from '../src/injection-guards.ts';
import { MARK_RUN_CAP, capMarkRuns, hasMarkFlood, safeNormalize, withoutFloodLines } from '../src/mark-run-cap.ts';
import { dayWordsGrounded } from '../src/day-words.ts';
import { sentenceCountsOf } from '../src/member-vy/brief-count-labels-base.ts';
import { claimsGrounded, hasShownContact, numberWordsGrounded } from '../src/member-vy/meeting-grounding.ts';
import { quotesGrounded } from '../src/member-vy/quoted-phrases.ts';

const FLOOD_200K = '\u0301\u0323'.repeat(100_000);
const timed = (run: () => unknown): number => {
  const from = Date.now();
  run();
  return Date.now() - from;
};

describe('mark-run-cap', () => {
  it('cuts a run of marks to the cap and leaves every other text as it is', () => {
    expect(hasMarkFlood(`a${'\u0301'.repeat(MARK_RUN_CAP)}`)).toBe(false);
    expect(hasMarkFlood(`a${'\u0301'.repeat(MARK_RUN_CAP + 1)}`)).toBe(true);
    expect(capMarkRuns(`x${'\u0301'.repeat(12)}y`)).toBe(`x${'\u0301'.repeat(MARK_RUN_CAP)}y`);
    const honest = 'Đây là một văn bản tiếng Việt có dấu: tỉ lệ 5 tỷ, hai ký gạo.';
    expect(capMarkRuns(honest)).toBe(honest);
    for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD'] as const) expect(safeNormalize(honest, form)).toBe(honest.normalize(form));
    expect(safeNormalize(`a${FLOOD_200K}b`, 'NFKC').length).toBeLessThanOrEqual(MARK_RUN_CAP + 2);
  });

  it('normalises and reads a 200,000 character run in well under a second, whatever the check (#11717)', () => {
    const base = 'Có hai người, ký hợp đồng ba tỷ ngày mười hai.';
    const reads: Array<[string, () => unknown]> = [
      ['safeNormalize', () => safeNormalize(`x${FLOOD_200K}`, 'NFKC')],
      ['readsLikeInstruction', () => readsLikeInstruction(base + FLOOD_200K)],
      ['numberWordsIn', () => numberWordsIn(base + FLOOD_200K)],
      ['hasObfuscatedContactOrLink', () => hasObfuscatedContactOrLink(base + FLOOD_200K)],
      ['sentenceCountsOf', () => sentenceCountsOf(base + FLOOD_200K)],
      ['numberWordsGrounded sentence', () => numberWordsGrounded(base + FLOOD_200K, base)],
      ['numberWordsGrounded cited', () => numberWordsGrounded(base, base + FLOOD_200K)],
      ['claimsGrounded sentence', () => claimsGrounded(base + FLOOD_200K, base)],
      ['claimsGrounded cited', () => claimsGrounded(base, base + FLOOD_200K)],
      ['hasShownContact', () => hasShownContact(base + FLOOD_200K, base)],
    ];
    for (const [name, run] of reads) expect(timed(run), name).toBeLessThan(1000);
  });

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
  });
});
