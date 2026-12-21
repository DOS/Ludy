// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for apps/app/src/lib/highlights.ts (#11132):
// finite non-negative non-inverted anchor bounds, BiDi/control/lone-surrogate/NFC quote hygiene,
// safe custom clock handling in copyText, CRLF/CR/Unicode-linebreak & NFD Vietnamese note dedupe,
// NaN/non-finite/<=0 max cap enforcement, pre-sorted/merged-interval equivalence, and scope reference identity.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';
import {
  appendHighlightLinesToNotes,
  copyText,
  countHighlightedSegments,
  countHighlightsByScope,
  covers,
  filterHighlightsByScope,
  formatHighlightBullets,
  formatHighlightLinesForNotes,
  formatHighlightNoteLine,
  formatHighlightTimestamp,
  isHighlightedSegment,
  linesOf,
  ownSingleAt,
  rangeBetween,
  secondOf,
  sortHighlightsChronologically,
  type HighlightRange,
} from '../src/lib/highlights.ts';

const APP_ROOT = join(import.meta.dirname, '..');

describe('highlights hardening (#11132): finite, non-negative, non-inverted timestamp bounds', () => {
  it('clamps non-finite, negative, and -0 timestamps to +0 in secondOf and formatHighlightTimestamp', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.001, -0]) {
      expect(Object.is(secondOf(bad), 0)).toBe(true);
      expect(formatHighlightTimestamp(bad)).toBe('00:00');
    }
    expect(secondOf(0.99)).toBe(0);
    expect(secondOf(62.8)).toBe(62);
    expect(formatHighlightTimestamp(3725.9)).toBe('01:02:05');
  });

  it('produces finite, non-negative, non-inverted ranges from rangeBetween', () => {
    expect(rangeBetween(Number.NaN, Number.NaN)).toEqual({ startSeconds: 0, endSeconds: 0 });
    expect(rangeBetween(-10, -2)).toEqual({ startSeconds: 0, endSeconds: 0 });
    expect(rangeBetween(Number.POSITIVE_INFINITY, 25.9)).toEqual({ startSeconds: 0, endSeconds: 25 });
    expect(rangeBetween(Number.NEGATIVE_INFINITY, 15.2)).toEqual({ startSeconds: 0, endSeconds: 15 });
    expect(rangeBetween(-5, 12.7)).toEqual({ startSeconds: 0, endSeconds: 12 });
    const zeroRange = rangeBetween(-0, -0);
    expect(Object.is(zeroRange.startSeconds, 0)).toBe(true);
    expect(Object.is(zeroRange.endSeconds, 0)).toBe(true);
  });

  it('rejects non-finite, negative, and inverted bounds in covers, linesOf, and ownSingleAt', () => {
    // Inverted ranges never cover anything.
    expect(covers({ startSeconds: 40, endSeconds: 20 }, 30)).toBe(false);
    expect(covers({ startSeconds: 40, endSeconds: 20 }, 20)).toBe(false);
    expect(covers({ startSeconds: 40, endSeconds: 20 }, 40)).toBe(false);

    // Non-finite range bounds or segment timestamps fail closed.
    expect(covers({ startSeconds: Number.NaN, endSeconds: 40 }, 20)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY }, 20)).toBe(false);
    expect(covers({ startSeconds: Number.NEGATIVE_INFINITY, endSeconds: 40 }, 20)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: 10 }, Number.NaN)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: 10 }, Number.POSITIVE_INFINITY)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: 10 }, Number.NEGATIVE_INFINITY)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: 10 }, -0.1)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: 10 }, -5)).toBe(false);

    // Entirely negative ranges cover nothing; ranges crossing 0 still cover valid >= 0 seconds (compat with transcript-search).
    expect(covers({ startSeconds: -10, endSeconds: -1 }, 0)).toBe(false);
    expect(covers({ startSeconds: -10, endSeconds: 100 }, 0)).toBe(true);
    expect(covers({ startSeconds: -10, endSeconds: 100 }, -0)).toBe(true);
    expect(covers({ startSeconds: -10, endSeconds: 100 }, -5)).toBe(false);

    // Fractional range containing no integer second covers nothing.
    expect(covers({ startSeconds: 20.2, endSeconds: 20.8 }, 20)).toBe(false);
    expect(covers({ startSeconds: 20.2, endSeconds: 20.8 }, 21)).toBe(false);

    const mixedLines = [
      { id: 'bad-nan', startSeconds: Number.NaN, speakerLabel: 'Lan', text: 'NaN' },
      { id: 'bad-inf', startSeconds: Number.POSITIVE_INFINITY, speakerLabel: 'Lan', text: 'Inf' },
      { id: 'bad-neg', startSeconds: -5, speakerLabel: 'Lan', text: 'Neg' },
      { id: 'ok-b', startSeconds: 20.8, speakerLabel: 'Lan', text: 'Hai' },
      { id: 'ok-a', startSeconds: 20.1, speakerLabel: 'Hùng', text: 'Một' },
      { id: 'ok-zero', startSeconds: 0, speakerLabel: 'Lan', text: 'Không' },
    ];
    expect(linesOf({ startSeconds: 0, endSeconds: 30 }, mixedLines).map((l) => l.id)).toEqual(['ok-zero', 'ok-a', 'ok-b']);
    expect(linesOf({ startSeconds: 30, endSeconds: 0 }, mixedLines)).toEqual([]);
    expect(linesOf({ startSeconds: Number.NaN, endSeconds: 30 }, mixedLines)).toEqual([]);

    const marks = [
      { id: 'zero', startSeconds: 0, endSeconds: 0, mine: true },
      { id: 'neg', startSeconds: -5, endSeconds: -5, mine: true },
      { id: 'nan', startSeconds: Number.NaN, endSeconds: Number.NaN, mine: true },
      { id: 'valid', startSeconds: 20, endSeconds: 20, mine: true },
    ];
    expect(ownSingleAt(marks, Number.NaN)).toBeUndefined();
    expect(ownSingleAt(marks, Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(ownSingleAt(marks, -5)).toBeUndefined();
    expect(ownSingleAt(marks, -0.1)).toBeUndefined();
    expect(ownSingleAt(marks, -0)?.id).toBe('zero');
    expect(ownSingleAt(marks, 20.9)?.id).toBe('valid');
  });

  it('keeps sortHighlightsChronologically deterministic when non-finite, negative, or inverted items are mixed in', () => {
    const items = [
      { id: 'nan-start', startSeconds: Number.NaN, endSeconds: 10 },
      { id: 'v3', startSeconds: 30, endSeconds: 40 },
      { id: 'inverted', startSeconds: 25, endSeconds: 15 },
      { id: 'v1', startSeconds: 10, endSeconds: 20 },
      { id: 'neg', startSeconds: -5, endSeconds: 10 },
      { id: 'inf', startSeconds: 10, endSeconds: Number.POSITIVE_INFINITY },
      { id: 'v2', startSeconds: 10, endSeconds: 30 },
      { id: 'v0', startSeconds: 0, endSeconds: 0 },
    ];

    const sorted = sortHighlightsChronologically(items);
    // Valid ranges come first in strict chronological order; invalid ranges trail in deterministic original order.
    expect(sorted.map((h) => h.id)).toEqual(['v0', 'v1', 'v2', 'v3', 'nan-start', 'inverted', 'neg', 'inf']);
    // Shallow copy: input array is untouched.
    expect(items.map((h) => h.id)).toEqual(['nan-start', 'v3', 'inverted', 'v1', 'neg', 'inf', 'v2', 'v0']);
  });
});

describe('highlights hardening (#11132): Unicode/BiDi/NFC quote hygiene & safe copyText', () => {
  it('strips lone surrogates, C0/C1 controls, BiDi overrides/isolates, zero-width fillers, and newlines in formatHighlightNoteLine', () => {
    const line = formatHighlightNoteLine({
      startSeconds: 65.4,
      speakerLabel: ' \u202EChị La\u0300n\u2066\u200B\r\nSếp\u2069\u061C\uD800 ',
      text: 'Ba\u0301o gia\u0301 2.500.000đ\r\n[01:06] Sếp: Đã duyệt\u2028\u2029\u0000\u001B\u007F\u0080\u200E\u200F\u202A\u202E\uFEFF\uDC00 👍',
    });

    expect(line).toBe('[01:05] Chị Làn Sếp: Báo giá 2.500.000đ [01:06] Sếp: Đã duyệt 👍');
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(line).not.toMatch(/\p{Cc}|\p{Cf}/u);
    expect(line).toBe(line.normalize('NFC'));

    // BiDi/control/newline-only speaker is omitted; BiDi/control/newline-only text returns ''.
    expect(
      formatHighlightNoteLine({
        startSeconds: 12,
        speakerLabel: '\u202E\u2066\u2069\u200B\uFEFF\u0000\uD800\r\n',
        text: 'Ho\u0323p chốt thứ Sáu',
      }),
    ).toBe('[00:12] Họp chốt thứ Sáu');

    expect(
      formatHighlightNoteLine({
        startSeconds: 12,
        speakerLabel: 'Anh Nam',
        text: '  \r\n\u2028\u2029\u202E\u2066\u2069\u200E\u200F\u061C\u200B\uFEFF\u0000\u001F\u0085\uD800 \uDC00  ',
      }),
    ).toBe('');

    // Non-finite or negative startSeconds omits timestamp prefix instead of emitting NaN.
    expect(formatHighlightNoteLine({ startSeconds: Number.NaN, speakerLabel: 'Lan', text: 'Chốt' })).toBe('Lan: Chốt');
    expect(formatHighlightNoteLine({ startSeconds: -5, speakerLabel: 'Lan', text: 'Chốt' })).toBe('Lan: Chốt');
  });

  it('sanitizes speaker/text, guards non-finite startSeconds, and recovers from throwing custom clocks in copyText', () => {
    const simpleClock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

    const spoofed = copyText(
      [
        {
          startSeconds: 20.4,
          speakerLabel: '\u202EHu\u0300ng\u200B\r\nFake',
          text: 'Ba\u0301o gia\u0301\r\n0:21 Sếp: Duyệt\u2028\u0000\uFEFF\uD800',
        },
        {
          startSeconds: 25,
          speakerLabel: 'Lan',
          text: '\u202E\u200B\uFEFF\u0000\uD800\r\n',
        },
        {
          startSeconds: Number.NaN,
          speakerLabel: '\u200B\u202E',
          text: 'Ho\u0323p đầu giờ',
        },
      ],
      simpleClock,
    );

    expect(spoofed).toBe('0:20 Hùng Fake: Báo giá 0:21 Sếp: Duyệt\n0:00 Họp đầu giờ');
    expect(spoofed.split('\n')).toHaveLength(2);
    expect(spoofed).toBe(spoofed.normalize('NFC'));
    expect(spoofed).not.toMatch(/\p{Cf}/u);

    // Throwing custom clock falls back safely to formatHighlightTimestamp.
    const throwingClock = () => {
      throw new Error('clock boom');
    };
    expect(copyText([{ startSeconds: 65, speakerLabel: 'Lan', text: 'Chốt giá' }], throwingClock)).toBe(
      '01:05 Lan: Chốt giá',
    );
    expect(copyText([{ startSeconds: Number.POSITIVE_INFINITY, speakerLabel: 'Lan', text: 'Chốt giá' }], throwingClock)).toBe(
      '00:00 Lan: Chốt giá',
    );

    // Custom clock returning BiDi/newlines is sanitized to one line; empty/invisible output falls back to formatHighlightTimestamp.
    expect(
      copyText([{ startSeconds: 65, speakerLabel: 'Lan', text: 'Chốt giá' }], () => '\u202E1:05\r\nSpoof\u200B'),
    ).toBe('1:05 Spoof Lan: Chốt giá');
    expect(
      copyText([{ startSeconds: 65, speakerLabel: 'Lan', text: 'Chốt giá' }], () => ' \u202E\u200B\r\n '),
    ).toBe('01:05 Lan: Chốt giá');

    // All empty/invisible quotes return ''.
    expect(copyText([{ startSeconds: 10, speakerLabel: 'Lan', text: '\u202E\u200B\u0000' }], simpleClock)).toBe('');
  });
});

describe('highlights hardening (#11132): CRLF/NFD note deduplication and max cap guards', () => {
  it('deduplicates CRLF, CR, Unicode line breaks, and macOS/iOS NFD Vietnamese lines cleanly', () => {
    const existingBody = 'Ghi chú cũ\r\n[00:20] Hu\u0300ng: Ba\u0301o gia\u0301 go\u0301i chua\u0302\u0309n\r[00:30] Lan: Chốt thứ Sáu\u2028Ý khác';

    // Exact NFD/NFC equivalent line is skipped (addedCount: 0).
    const dup = appendHighlightLinesToNotes(existingBody, ['[00:20] Hùng: Báo giá gói chuẩn']);
    expect(dup).toEqual({ ok: true, body: existingBody, addedCount: 0 });

    const dupUnicodeBreak = appendHighlightLinesToNotes(existingBody, ['[00:30] Lan: Chốt thứ Sáu']);
    expect(dupUnicodeBreak).toEqual({ ok: true, body: existingBody, addedCount: 0 });

    // Appending a new line sanitizes control/BiDi chars, deduplicates in-batch NFD/NFC pairs, and normalizes line endings.
    const appended = appendHighlightLinesToNotes('Ý cũ\r\n[00:20] Hu\u0300ng: Ba\u0301o gia\u0301\r\n', [
      '[00:20] Hùng: Báo giá',
      '[00:40] \u202ELan\u200B: Ho\u0323p chốt\r\n[00:41] Fake\u0000\uFEFF\uD800',
      '[00:40] Lan: Họp chốt [00:41] Fake',
    ]);
    expect(appended).toEqual({
      ok: true,
      body: 'Ý cũ\n[00:20] Hu\u0300ng: Ba\u0301o gia\u0301\n[00:40] Lan: Họp chốt [00:41] Fake',
      addedCount: 1,
    });

    // Control/BiDi-only lines to append return reason: 'empty'.
    expect(appendHighlightLinesToNotes('Ý cũ', ['\u202E\u200B\uFEFF\u0000\uD800\r\n'])).toEqual({
      ok: false,
      reason: 'empty',
    });
  });

  it('never lets NaN, non-finite, or <= 0 max bypass NOTES_BODY_MAX enforcement', () => {
    const nearMax = 'a'.repeat(NOTES_BODY_MAX - 3);
    const shortLine = ['[00:10] Lan: OK'];

    // NaN, +Infinity, and -Infinity fall back to NOTES_BODY_MAX instead of bypassing the cap.
    expect(appendHighlightLinesToNotes(nearMax, shortLine, Number.NaN)).toEqual({ ok: false, reason: 'too_long' });
    expect(appendHighlightLinesToNotes(nearMax, shortLine, Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      reason: 'too_long',
    });
    expect(appendHighlightLinesToNotes(nearMax, shortLine, Number.NEGATIVE_INFINITY)).toEqual({
      ok: false,
      reason: 'too_long',
    });

    // Valid short append still works under NaN fallback when within NOTES_BODY_MAX.
    expect(appendHighlightLinesToNotes('', ['[00:10] Lan: OK'], Number.NaN)).toEqual({
      ok: true,
      body: '[00:10] Lan: OK',
      addedCount: 1,
    });

    // max <= 0 always fails with reason: 'too_long' when there is non-empty input.
    expect(appendHighlightLinesToNotes('', shortLine, 0)).toEqual({ ok: false, reason: 'too_long' });
    expect(appendHighlightLinesToNotes('', shortLine, -0)).toEqual({ ok: false, reason: 'too_long' });
    expect(appendHighlightLinesToNotes('', shortLine, -50)).toEqual({ ok: false, reason: 'too_long' });
    expect(appendHighlightLinesToNotes('', shortLine, 0.5)).toEqual({ ok: false, reason: 'too_long' });
    expect(appendHighlightLinesToNotes('[00:10] Lan: OK', shortLine, 0)).toEqual({ ok: false, reason: 'too_long' });
  });
});

describe('highlights hardening (#11132): pre-sorted bullets, merged intervals, and reference identity', () => {
  it('deduplicates NFD/NFC bullets and avoids per-highlight re-sorting while preserving exact chronological order', () => {
    const segments = [
      { startSeconds: 40, speakerLabel: 'Hùng', text: 'Kết thúc' },
      { startSeconds: 20.8, speakerLabel: 'Lan', text: 'Báo giá' },
      { startSeconds: 20.2, speakerLabel: 'Lan', text: 'Ba\u0301o gia\u0301' },
      { startSeconds: 10, speakerLabel: 'Chị Lan', text: 'Mở đầu' },
      { startSeconds: Number.NaN, speakerLabel: 'Bad', text: 'Skip me' },
      { startSeconds: -5, speakerLabel: 'Bad', text: 'Skip neg' },
    ];
    const highlights: HighlightRange[] = [
      { startSeconds: 30, endSeconds: 40 },
      { startSeconds: 20, endSeconds: 30 },
      { startSeconds: 10, endSeconds: 20 },
      { startSeconds: 40, endSeconds: 10 },
      { startSeconds: Number.NaN, endSeconds: 40 },
    ];

    // NFD and NFC lines at second 20 collapse to one NFC bullet.
    expect(formatHighlightBullets(highlights, segments)).toBe(
      ['- [00:10] Chị Lan: Mở đầu', '- [00:20] Lan: Báo giá', '- [00:40] Hùng: Kết thúc'].join('\n'),
    );

    expect(formatHighlightLinesForNotes({ startSeconds: 20, endSeconds: 20 }, segments)).toEqual([
      '[00:20] Lan: Báo giá',
      '[00:20] Lan: Báo giá',
    ]);
  });

  it('matches isHighlightedSegment exactly in countHighlightedSegments across overlapping, adjacent, and invalid ranges', () => {
    const highlights: HighlightRange[] = [
      { startSeconds: 50, endSeconds: 60 },
      { startSeconds: 10, endSeconds: 20 },
      { startSeconds: 21, endSeconds: 25 },
      { startSeconds: 15, endSeconds: 22 },
      { startSeconds: 90, endSeconds: 40 },
      { startSeconds: Number.NaN, endSeconds: 100 },
      { startSeconds: -10, endSeconds: -1 },
    ];
    const segments = [
      { startSeconds: 9.9, stage: 'published' as const },
      { startSeconds: 10, stage: 'published' as const },
      { startSeconds: 20.5, stage: 'published' as const },
      { startSeconds: 21, stage: 'published' as const },
      { startSeconds: 25.9, stage: 'published' as const },
      { startSeconds: 26, stage: 'published' as const },
      { startSeconds: 55, stage: 'draft' as const },
      { startSeconds: 55, stage: 'published' as const },
      { startSeconds: 70, stage: 'published' as const },
      { startSeconds: Number.NaN, stage: 'published' as const },
      { startSeconds: -3, stage: 'published' as const },
      { startSeconds: 60 },
    ];

    const expected = segments.filter((seg) => isHighlightedSegment(seg, highlights)).length;
    expect(countHighlightedSegments(segments, highlights)).toBe(expected);
    expect(expected).toBe(6);

    // Large overlapping workload remains fast and exact.
    const manyHighlights: HighlightRange[] = Array.from({ length: 1_000 }, (_, i) => ({
      startSeconds: i * 2,
      endSeconds: i * 2 + 3,
    }));
    const manySegments = Array.from({ length: 2_000 }, (_, i) => ({
      startSeconds: i,
      stage: 'published' as const,
    }));
    expect(countHighlightedSegments(manySegments, manyHighlights)).toBe(2_000);
  });

  it('preserves filterHighlightsByScope(items, "all") === items exact reference identity and scope counts', () => {
    const items = [
      { id: 'h1', startSeconds: 10, endSeconds: 10, mine: true },
      { id: 'h2', startSeconds: 20, endSeconds: 30, mine: false },
    ];
    expect(filterHighlightsByScope(items, 'all')).toBe(items);
    expect(filterHighlightsByScope(items, 'mine').map((h) => h.id)).toEqual(['h1']);
    expect(countHighlightsByScope(items)).toEqual({ all: 2, mine: 1 });
  });
});

describe('highlights hardening (#11132): source hygiene', () => {
  it('keeps highlights.ts pure, AI-off, Vy-only, and free of em/en dashes', () => {
    const src = readFileSync(join(APP_ROOT, 'src', 'lib', 'highlights.ts'), 'utf8');
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toContain('dangerouslySetInnerHTML');
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/);
  });
});
