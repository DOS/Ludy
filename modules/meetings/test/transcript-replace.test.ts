// SPDX-License-Identifier: AGPL-3.0-only
// The matcher behind "Sửa ở mọi dòng" (#6190, slice 1): whole word, exactly as typed (case and tone marks), NFC and NFD read alike, no pattern language, and linear time on hostile input.
import { describe, expect, it } from 'vitest';
import {
  assertWordLookalikesVyReason,
  clockNow,
  lookalikesBodyBytes,
  matchDraftRowsBatch,
  replaceWordOccurrences,
  wordOccurrences,
  type DraftLine,
} from '../src/transcript-replace.ts';

describe('wordOccurrences', () => {
  it('finds a whole word, in Vietnamese and in English, in order', () => {
    expect(wordOccurrences('Crôp ra mắt hôm nay, Crôp rất tốt', 'Crôp')).toEqual([0, 21]);
    expect(wordOccurrences('We use Crove daily; Crove is fast.', 'Crove')).toEqual([7, 20]);
    expect(wordOccurrences('Crôp', 'Crôp')).toEqual([0]);
  });

  it('is exact: another tone mark, another case and the word inside a longer word are not matches', () => {
    expect(wordOccurrences('Anh Thành duyệt', 'Thanh')).toEqual([]);
    expect(wordOccurrences('Anh Thanh duyệt', 'Thành')).toEqual([]);
    expect(wordOccurrences('crôp viết thường', 'Crôp')).toEqual([]);
    expect(wordOccurrences('Crôpx và xCrôp và Crôp2 và 2Crôp', 'Crôp')).toEqual([]);
    expect(wordOccurrences('Crôp.', 'Crôp')).toEqual([0]);
  });

  it('ends a word at a letter, a digit or a combining mark, and at nothing else (a hyphen or a slash stays inside a name)', () => {
    expect(wordOccurrences('Crove-Pro và e-Invoice', 'Crove')).toEqual([0]);
    expect(wordOccurrences('e-Invoice', 'Invoice')).toEqual([2]);
    expect(wordOccurrences('Crové lạ', 'Crove')).toEqual([]);
    expect(wordOccurrences('A/Crove/B', 'Crove')).toEqual([2]);
  });

  it('reads NFC and NFD alike', () => {
    const composed = 'Crôp';
    const decomposed = 'Crôp';
    expect(wordOccurrences(`Gọi ${decomposed} nhé`, composed)).toEqual([4]);
    expect(wordOccurrences(`Gọi ${composed} nhé`, decomposed)).toEqual([4]);
    expect(wordOccurrences('Thành'.normalize('NFD'), 'Thành')).toEqual([0]);
  });

  it('builds no pattern from the word: a pattern character is just a character', () => {
    expect(wordOccurrences('giá (50%) và giá 50%', '50%')).toEqual([5, 17]);
    expect(wordOccurrences('a.c abc', 'a.c')).toEqual([0]);
    expect(wordOccurrences('abc', '.*')).toEqual([]);
    expect(wordOccurrences('x', '')).toEqual([]);
  });

  it('does not overlap and handles an astral character next to the word', () => {
    expect(wordOccurrences('aa aa', 'aa')).toEqual([0, 3]);
    expect(wordOccurrences('😀Crove😀', 'Crove')).toEqual([2]);
    expect(wordOccurrences('𝒜Crove', 'Crove')).toEqual([]);
  });

  it('never splits UTF-16 surrogate pairs when advancing past rejected matches or checking boundaries (#10552)', () => {
    // Adjacent astral letters reject at index 0 and 2, advancing by 2 UTF-16 units without landing inside a pair.
    expect(wordOccurrences('𝒜𝒜 𝒜', '𝒜')).toEqual([5]);
    expect(wordOccurrences('𝒜x 𝒜', '𝒜')).toEqual([4]);
    expect(wordOccurrences('😀 😀', '😀')).toEqual([0, 3]);
    expect(wordOccurrences('😀😀', '😀')).toEqual([0, 2]);
    // Lone surrogate needles must never match inside a valid surrogate pair.
    expect(wordOccurrences('𝒜', '\ud835')).toEqual([]);
    expect(wordOccurrences('𝒜', '\udc9c')).toEqual([]);
  });

  it('runs in linear time on hostile input', () => {
    const started = Date.now();
    expect(wordOccurrences('a'.repeat(4000), 'a'.repeat(80))).toEqual([]);
    expect(wordOccurrences('ab '.repeat(1333), 'ab').length).toBe(1333);
    expect(wordOccurrences(`${'a'.repeat(3990)} Crôp`, 'a'.repeat(79))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('replaceWordOccurrences', () => {
  it('writes every whole-word occurrence as the new word, as NFC, and counts them', () => {
    expect(replaceWordOccurrences('Crôp ra mắt, Crôp tốt, Crôpx lạ', 'Crôp', 'Crove')).toEqual({ text: 'Crove ra mắt, Crove tốt, Crôpx lạ', occurrences: 2 });
    expect(replaceWordOccurrences('Gọi Crôp nhé', 'Crôp', 'Crove')).toEqual({ text: 'Gọi Crove nhé', occurrences: 1 });
    expect(replaceWordOccurrences('Thành và Thanh', 'Thanh', 'Thạnh')).toEqual({ text: 'Thành và Thạnh', occurrences: 1 });
  });

  it('leaves a text with no occurrence as it is', () => {
    expect(replaceWordOccurrences('Không có từ đó', 'Crôp', 'Crove')).toEqual({ text: 'Không có từ đó', occurrences: 0 });
  });

  it('leaves words inside redaction markers untouched even when the same word also appears outside', () => {
    expect(wordOccurrences('Liên hệ [đã ẩn: email] nhé.', 'email')).toEqual([]);
    expect(replaceWordOccurrences('Liên hệ [đã ẩn: email] nhé.', 'email', 'thư')).toEqual({ text: 'Liên hệ [đã ẩn: email] nhé.', occurrences: 0 });
    expect(replaceWordOccurrences('Gửi email về [đã ẩn: email] nhé.', 'email', 'thư')).toEqual({ text: 'Gửi thư về [đã ẩn: email] nhé.', occurrences: 1 });
  });

  it('does not take $ patterns of String.replace for a replacement', () => {
    expect(replaceWordOccurrences('Crôp ra mắt', 'Crôp', '$&$1$$')).toEqual({ text: '$&$1$$ ra mắt', occurrences: 1 });
  });
});

describe('lookalikesBodyBytes (#10552)', () => {
  it('guards non-finite and negative start_seconds so clock never renders NaN:NaN', () => {
    const expected = Buffer.byteLength('[0:00] Lan: xin chào', 'utf8');
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -15]) {
      expect(lookalikesBodyBytes([{ start_seconds: bad, speaker_label: 'Lan', text: 'xin chào' }])).toBe(expected);
    }
    expect(lookalikesBodyBytes([{ start_seconds: 3661.9, speaker_label: 'Lan', text: 'ok' }])).toBe(
      Buffer.byteLength('[1:01:01] Lan: ok', 'utf8'),
    );
  });

  it('respects UTF-16 surrogate-pair boundaries when truncating speaker labels and text', () => {
    // 79 ASCII chars + astral emoji (2 UTF-16 units) -> truncated to 79 chars instead of splitting into lone \ud83d.
    const splitSpeaker = `${'a'.repeat(79)}😀`;
    expect(lookalikesBodyBytes([{ start_seconds: 0, speaker_label: splitSpeaker, text: 'hi' }])).toBe(
      Buffer.byteLength(`[0:00] ${'a'.repeat(79)}: hi`, 'utf8'),
    );
    // 78 ASCII chars + astral emoji fits within 80 UTF-16 units intact (4 UTF-8 bytes for the emoji).
    const fitSpeaker = `${'a'.repeat(78)}😀`;
    expect(lookalikesBodyBytes([{ start_seconds: 0, speaker_label: fitSpeaker, text: 'hi' }])).toBe(
      Buffer.byteLength(`[0:00] ${fitSpeaker}: hi`, 'utf8'),
    );
    // 3999 ASCII chars + astral emoji -> truncated to 3999 chars instead of leaving a trailing lone surrogate.
    const splitText = `${'a'.repeat(3999)}😀`;
    expect(lookalikesBodyBytes([{ start_seconds: 0, speaker_label: 'Lan', text: splitText }])).toBe(
      Buffer.byteLength(`[0:00] Lan: ${'a'.repeat(3999)}`, 'utf8'),
    );
  });
});

describe('matchDraftRowsBatch (#10552)', () => {
  it('deduplicates and caches scans per NFC-normalized token while preserving input tokens and truncation flag', () => {
    let textReads = 0;
    const makeRow = (id: string, rawText: string): DraftLine => ({
      id,
      stage: 'draft',
      version: '2026-12-20T00:00:00.000000Z',
      get text() {
        textReads += 1;
        return rawText;
      },
    });
    const rows: DraftLine[] = [
      makeRow('00000000-0000-4000-8000-000000000001', 'Crôp ra mắt cùng Crove'),
      makeRow('00000000-0000-4000-8000-000000000002', 'Bản Cro\u0302p thứ hai'),
    ];
    const results = matchDraftRowsBatch(rows, ['Crôp', 'Cro\u0302p', 'Crôp', 'Crove'], false);
    // Only 2 distinct NFC keys ('Crôp' and 'Crove') across 2 rows -> 4 row reads instead of 8.
    expect(textReads).toBe(4);
    expect(results.map((r) => r.token)).toEqual(['Crôp', 'Cro\u0302p', 'Crôp', 'Crove']);
    expect(results[0]?.matches).toEqual(results[1]?.matches);
    expect(results[0]?.matches).toEqual(results[2]?.matches);
    expect(results[0]?.matches.map((m) => m.segmentId)).toEqual([rows[0]!.id, rows[1]!.id]);
    expect(results[3]?.matches.map((m) => m.segmentId)).toEqual([rows[0]!.id]);
    expect(results.every((r) => r.capped === false)).toBe(true);

    const truncatedResults = matchDraftRowsBatch(rows, ['Crôp', 'Cro\u0302p'], true);
    expect(truncatedResults.every((r) => r.capped === true)).toBe(true);
  });
});

describe('clockNow and assertWordLookalikesVyReason (#10552)', () => {
  it('honors a valid ctx.now and falls back when absent or invalid', () => {
    const fixed = new Date('2026-12-20T03:00:00.000Z');
    const stubCtx = { trx: {} as never, orgId: '00000000-0000-4000-8000-000000000001' };
    expect(clockNow({ ...stubCtx, now: fixed })).toBe(fixed);
    const fallbackAbsent = clockNow(stubCtx);
    expect(fallbackAbsent).toBeInstanceOf(Date);
    expect(Number.isNaN(fallbackAbsent.getTime())).toBe(false);
    const fallbackInvalid = clockNow({ ...stubCtx, now: new Date('not-a-date') });
    expect(Number.isNaN(fallbackInvalid.getTime())).toBe(false);
  });

  it('maps non-null vyReason values to the expected DomainError codes', () => {
    expect(() => assertWordLookalikesVyReason(null)).not.toThrow();
    expect(() => assertWordLookalikesVyReason('forbidden')).toThrowError(expect.objectContaining({ code: 'VY_NOT_ALLOWED', status: 403 }));
    expect(() => assertWordLookalikesVyReason('paused')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
    expect(() => assertWordLookalikesVyReason('budget')).toThrowError(expect.objectContaining({ code: 'AI_BUDGET_EXHAUSTED', status: 422 }));
    expect(() => assertWordLookalikesVyReason('off')).toThrowError(expect.objectContaining({ code: 'SUMMARY_OFF', status: 422 }));
  });
});
