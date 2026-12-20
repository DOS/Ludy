// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regression tests for Web transcript search utilities (#10883):
// Vietnamese NFD-safe tokenization, bounded & deduplicated parseSearchTerms, finite integer stepMatchIndex,
// normalized speaker aggregation/filtering, preFoldedWords & startSeconds validation (preserving #7712
// unfiltered reference stability), and clipboard quote spoofing sanitization.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { HighlightRange } from '../src/lib/highlights.ts';
import type { LineFilter } from '../src/lib/transcript-filters.ts';
import {
  aggregateSpeakers,
  copyTranscriptQuote,
  filterTranscriptSegments,
  foldSegmentWords,
  formatTranscriptQuote,
  markMatches,
  parseSearchTerms,
  stepMatchIndex,
  textMatchesQuery,
  TRANSCRIPT_SEARCH_MAX_QUERY_CHARS,
  TRANSCRIPT_SEARCH_MAX_TERMS,
} from '../src/lib/transcript-search.ts';

const APP_ROOT = join(import.meta.dirname, '..');

describe('web transcript-search hardening (#10883): NFD tokenization & bounded parseSearchTerms', () => {
  it('keeps NFD Vietnamese words and non-precomposed combining marks intact as single tokens', () => {
    // NFD "họp" ("ho\u0323p") must not split on combining dot below into ["ho", "p"].
    expect(parseSearchTerms('ho\u0323p')).toEqual(['hop']);
    expect(foldSegmentWords('Buổi ho\u0323p đo\u0302\u0300ng y\u0301')).toEqual(['buoi', 'hop', 'dong', 'y']);

    expect(textMatchesQuery('Buổi ho\u0323p hôm nay', 'họp')).toBe(true);
    expect(textMatchesQuery('Buổi họp hôm nay', 'ho\u0323p')).toBe(true);
    expect(textMatchesQuery('Buổi ho\u0323p hôm nay', 'hop')).toBe(true);
    // Regression guard: splitting "ho\u0323p" previously caused "p" to falsely match.
    expect(textMatchesQuery('Buổi ho\u0323p hôm nay', 'p')).toBe(false);

    // Combining marks without precomposed NFC codepoints still attach to the base letter via \p{M}.
    expect(parseSearchTerms('d\u0301a\u0300\u0301t')).toEqual(['dat']);
    expect(foldSegmentWords('d\u0301a\u0300\u0301t')).toEqual(['dat']);

    // Orphan combining marks alone do not emit empty tokens.
    expect(parseSearchTerms('\u0301 \u0323')).toEqual([]);
    expect(foldSegmentWords('\u0301 \u0323')).toEqual([]);
  });

  it('strips lone UTF-16 surrogates, C0/C1 controls, bidi/zero-width/format chars, and splits on whitespace controls', () => {
    const poisoned =
      'ba\u200B\u0301o\t\u202Egia\u0301\r\n\u2066ho\uD800\u0323p\u2069\u0000\u001B\u007F\u0080\uDB40\uDC01\u0085đo\u0302\u0300ng\uDC00\u2028mới\u2029xong';
    expect(parseSearchTerms(poisoned)).toEqual(['bao', 'gia', 'hop', 'dong', 'moi', 'xong']);
    expect(foldSegmentWords(poisoned)).toEqual(['bao', 'gia', 'hop', 'dong', 'moi', 'xong']);

    // Valid emoji surrogate pairs stay intact and do not corrupt surrounding tokens.
    expect(parseSearchTerms('chốt 👍 báo giá')).toEqual(['chot', 'bao', 'gia']);
    expect(foldSegmentWords('chốt 👍 báo giá')).toEqual(['chot', 'bao', 'gia']);

    // Non-string inputs fail closed.
    expect(parseSearchTerms(null as unknown as string)).toEqual([]);
    expect(parseSearchTerms(undefined as unknown as string)).toEqual([]);
    expect(foldSegmentWords(null as unknown as string)).toEqual([]);
  });

  it('deduplicates repeated terms before slicing to TRANSCRIPT_SEARCH_MAX_TERMS and caps raw query length', () => {
    const repeated = 'báo bao ba\u0301o BÁO báo bao báo bao giá hợp đồng mới gửi thứ sáu khách thêm';
    expect(parseSearchTerms(repeated)).toEqual(['bao', 'gia', 'hop', 'dong', 'moi', 'gui', 'thu', 'sau']);
    expect(parseSearchTerms(repeated)).toHaveLength(TRANSCRIPT_SEARCH_MAX_TERMS);

    // Oversized pasted query is capped at TRANSCRIPT_SEARCH_MAX_QUERY_CHARS before scanning.
    const filler = ' '.repeat(TRANSCRIPT_SEARCH_MAX_QUERY_CHARS);
    expect(parseSearchTerms(`${filler}bao gia`)).toEqual([]);

    // Boundary slice splitting a valid surrogate pair drops the trailing lone high surrogate cleanly.
    const emojiAtBoundary = `${'a'.repeat(TRANSCRIPT_SEARCH_MAX_QUERY_CHARS - 1)}👍 trailing`;
    const parsed = parseSearchTerms(emojiAtBoundary);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toBe('a'.repeat(TRANSCRIPT_SEARCH_MAX_QUERY_CHARS - 1));
  });

  it('aligns markMatches highlighting with NFD tokenization, invisible scrubbing, and deduplicated terms', () => {
    const joined = (parts: ReturnType<typeof markMatches>) => parts.map((p) => (p.mark ? `[${p.text}]` : p.text)).join('');

    // NFD "ho\u0323p" highlights as a single word for "hop" and never falsely highlights trailing "p".
    expect(joined(markMatches('Buổi ho\u0323p hôm nay', 'hop'))).toBe('Buổi [ho\u0323p] hôm nay');
    expect(markMatches('Buổi ho\u0323p hôm nay', 'p')).toEqual([{ text: 'Buổi ho\u0323p hôm nay', mark: false }]);

    // Invisible/bidi/surrogate chars inside a word do not break marking and original raw slices are preserved verbatim.
    const rawInvisible = 'Gửi ba\u200B\u0301o \u202Egia\u0301\u2069 và ho\uD800\u0323p';
    const markedInvisible = markMatches(rawInvisible, 'bao gia hop');
    expect(joined(markedInvisible)).toBe('Gửi [ba\u200B\u0301o] \u202E[gia\u0301]\u2069 và [ho\uD800\u0323p]');
    expect(markedInvisible.map((p) => p.text).join('')).toBe(rawInvisible);

    // Deduplicated query beyond 8 repeated words highlights subsequent distinct terms identically to filtering.
    expect(joined(markMatches('Báo giá chốt hôm nay', 'bao bao bao bao bao bao bao bao chot'))).toBe(
      '[Báo] giá [chốt] hôm nay',
    );
  });
});

describe('web transcript-search hardening (#10883): finite integer stepMatchIndex', () => {
  it('guards total and current against NaN, Infinity, -Infinity, fractional, negative, and -0 values', () => {
    for (const badTotal of [0, -1, -100, 0.9, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const forward = stepMatchIndex(0, 1, badTotal);
      const backward = stepMatchIndex(-0, -1, badTotal);
      expect(Object.is(forward, 0)).toBe(true);
      expect(Object.is(backward, 0)).toBe(true);
    }

    // Never returns -0 when wrapping onto index 0.
    expect(Object.is(stepMatchIndex(-0, -1, 1), 0)).toBe(true);
    expect(Object.is(stepMatchIndex(-0, 1, 1), 0)).toBe(true);
    expect(Object.is(stepMatchIndex(1, -1, 3), 0)).toBe(true);
    expect(Object.is(stepMatchIndex(2, 1, 3), 0)).toBe(true);

    // Truncates fractional total and current to clean integers.
    expect(stepMatchIndex(1.9, 1, 3.9)).toBe(2);
    expect(stepMatchIndex(2.9, 1, 3.9)).toBe(0);
    expect(stepMatchIndex(-1.8, 1, 3.9)).toBe(0);

    // Non-finite current falls back to base 0.
    expect(stepMatchIndex(Number.NaN, 1, 3)).toBe(1);
    expect(stepMatchIndex(Number.POSITIVE_INFINITY, -1, 3)).toBe(2);
    expect(stepMatchIndex(Number.NEGATIVE_INFINITY, 1, 3)).toBe(1);

    // Overflow-safe at MAX_SAFE_INTEGER and ultra-large non-safe totals > 2^53.
    expect(stepMatchIndex(Number.MAX_SAFE_INTEGER - 1, 1, Number.MAX_SAFE_INTEGER)).toBe(0);
    expect(stepMatchIndex(0, -1, Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER - 1);
    expect(Object.is(stepMatchIndex(-1, -1, 1e20), 0)).toBe(true);

    // Defensive guard on invalid runtime delta.
    const badDelta = stepMatchIndex(-0, Number.NaN as unknown as 1, 3);
    expect(Object.is(badDelta, 0)).toBe(true);
  });
});

describe('web transcript-search hardening (#10883): speaker normalization & filtering', () => {
  it('normalizes whitespace, NFC/NFD, control, bidi, zero-width, and lone-surrogate chars in aggregateSpeakers', () => {
    const segments = [
      { speakerLabel: 'An', text: 'Một' },
      { speakerLabel: 'An ', text: 'Hai' },
      { speakerLabel: '  An\t', text: 'Ba' },
      { speakerLabel: 'An\u200B', text: 'Bốn' },
      { speakerLabel: '\u202EAn\u2069\uD800', text: 'Năm' },
      { speakerLabel: 'A\u0301n', text: 'Sáu' },
      { speakerLabel: 'Án ', text: 'Bảy' },
      { speakerLabel: 'Anh\nNam', text: 'Tám' },
      { speakerLabel: 'Anh\u00A0  Nam\uFEFF', text: 'Chín' },
      { speakerLabel: '   \u200B\u202E\r\n  ', text: 'Bỏ qua' },
    ];

    expect(aggregateSpeakers(segments)).toEqual([
      { label: 'An', count: 5 },
      { label: 'Án', count: 2 },
      { label: 'Anh Nam', count: 2 },
    ]);

    // Fails closed on malformed inputs.
    expect(aggregateSpeakers(null as unknown as { speakerLabel: string }[])).toEqual([]);
    expect(aggregateSpeakers([null as unknown as { speakerLabel: string }])).toEqual([]);
  });

  it('matches normalized speakers across NFD/NFC, trailing spaces, and invisible characters in filterTranscriptSegments', () => {
    const segments = [
      { id: 's1', speakerLabel: 'An ', text: 'Chốt ho\u0323p hôm nay', startSeconds: 10, stage: 'published' as const },
      { id: 's2', speakerLabel: 'A\u0301n\u200B', text: 'Gửi ba\u0301o gia\u0301 2.500.000đ', startSeconds: 20, stage: 'published' as const },
      { id: 's3', speakerLabel: '\u202EÁn\u2069', text: 'Hẹn thứ Sáu', startSeconds: 30, stage: 'published' as const },
    ];

    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: 'An', query: 'họp' }).map((s) => s.id),
    ).toEqual(['s1']);

    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: 'Án', query: '' }).map((s) => s.id),
    ).toEqual(['s2', 's3']);

    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: ' A\u0301n\u202E ', query: 'bao gia' }).map((s) => s.id),
    ).toEqual(['s2']);
  });
});

describe('web transcript-search hardening (#10883): filterTranscriptSegments validation & #7712 contract', () => {
  it('preserves the #7712 unfiltered reference-stability fast path and treats invisible-only speaker filter as unfiltered', () => {
    const segments = [
      { id: 's1', speakerLabel: 'An', text: 'Xin chào', startSeconds: 0, stage: 'published' as const },
    ];
    expect(filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: '' })).toBe(segments);
    expect(filterTranscriptSegments(segments, { lineFilter: null, speaker: '  \u200B\u202E ', query: '   ' })).toBe(segments);
    expect(filterTranscriptSegments(null as unknown as typeof segments, { lineFilter: null, speaker: null, query: 'x' })).toEqual([]);
  });

  it('validates preFoldedWords length and element shapes, falling back to foldSegmentWords on mismatch or corruption', () => {
    const segments = [
      { id: 's1', speakerLabel: 'An', text: 'Buổi ho\u0323p đầu tuần' },
      { id: 's2', speakerLabel: 'Bình', text: 'Gửi ba\u0301o gia\u0301 mới' },
    ];

    // Mismatched length (too short / too long) falls back safely instead of trusting wrong indices.
    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: 'bao gia' }, [['wrong']]).map((s) => s.id),
    ).toEqual(['s2']);
    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: 'hop' }, [['wrong'], ['wrong'], ['extra']]).map((s) => s.id),
    ).toEqual(['s1']);

    // Corrupted inner entries (non-array, sparse hole, non-string element) fall back per segment.
    const sparse: (readonly string[])[] = [['hop']];
    sparse.length = 2;
    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: 'bao' }, sparse).map((s) => s.id),
    ).toEqual(['s2']);

    const corruptedEntries = [null, ['bao', 123]] as unknown as readonly (readonly string[])[];
    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: 'bao gia' }, corruptedEntries).map((s) => s.id),
    ).toEqual(['s2']);

    // Non-array preFoldedWords object falls back cleanly.
    const fakeArray = { length: 2, 0: ['wrong'], 1: ['wrong'] } as unknown as readonly (readonly string[])[];
    expect(
      filterTranscriptSegments(segments, { lineFilter: null, speaker: null, query: 'hop' }, fakeArray).map((s) => s.id),
    ).toEqual(['s1']);
  });

  it('validates finite non-negative startSeconds and highlights array before calling isHighlightedSegment', () => {
    const ranges: HighlightRange[] = [{ startSeconds: -10, endSeconds: 100 }];
    const segments = [
      { id: 'valid-zero', speakerLabel: 'An', text: 'Đầu buổi', startSeconds: 0, stage: 'published' as const },
      { id: 'valid-neg-zero', speakerLabel: 'An', text: 'Đầu buổi 2', startSeconds: -0, stage: 'published' as const },
      { id: 'valid-pos', speakerLabel: 'An', text: 'Chốt giá', startSeconds: 25, stage: 'published' as const },
      { id: 'draft', speakerLabel: 'An', text: 'Nháp', startSeconds: 25, stage: 'draft' as const },
      { id: 'neg', speakerLabel: 'An', text: 'Âm', startSeconds: -5, stage: 'published' as const },
      { id: 'nan', speakerLabel: 'An', text: 'NaN', startSeconds: Number.NaN, stage: 'published' as const },
      { id: 'inf', speakerLabel: 'An', text: 'Inf', startSeconds: Number.POSITIVE_INFINITY, stage: 'published' as const },
      { id: 'ninf', speakerLabel: 'An', text: '-Inf', startSeconds: Number.NEGATIVE_INFINITY, stage: 'published' as const },
      { id: 'missing', speakerLabel: 'An', text: 'Không có mốc', stage: 'published' as const },
    ];

    expect(
      filterTranscriptSegments(segments, {
        lineFilter: null,
        speaker: null,
        query: '',
        highlightsOnly: true,
        highlights: ranges,
      }).map((s) => s.id),
    ).toEqual(['valid-zero', 'valid-neg-zero', 'valid-pos']);

    // Non-array highlights fails closed.
    expect(
      filterTranscriptSegments(segments, {
        lineFilter: null,
        speaker: null,
        query: '',
        highlightsOnly: true,
        highlights: 'not-an-array' as unknown as HighlightRange[],
      }),
    ).toEqual([]);

    // Unknown or prototype lineFilter fails closed.
    expect(
      filterTranscriptSegments(segments, {
        lineFilter: '__proto__' as unknown as LineFilter,
        speaker: null,
        query: '',
      }),
    ).toEqual([]);
  });
});

describe('web transcript-search hardening (#10883): quote sanitization & clipboard guards', () => {
  it('strips newlines, control chars, bidi overrides/isolates, zero-width chars, and lone surrogates, and normalizes to NFC', () => {
    const spoofed = {
      startSeconds: 65.4,
      speakerLabel: ' \u202EChị La\u0300n\u2066\u200B\r\nSếp\u2069\uD800 ',
      text: 'Ba\u0301o gia\u0301 2.500.000đ\r\n[01:06] Sếp: Đã duyệt\u0000\u001B\u007F\u0080\u202E\uFEFF\uDB40\uDC01\u034F\u3164\uDC00 👍',
    };

    const quote = formatTranscriptQuote(spoofed);
    expect(quote).toBe('[01:05] Chị Làn Sếp: Báo giá 2.500.000đ [01:06] Sếp: Đã duyệt 👍');
    expect(quote).not.toMatch(/[\r\n\u2028\u2029]/);
    expect(quote).not.toMatch(/\p{Cc}|\p{Cf}/u);
    expect(quote).toBe(quote.normalize('NFC'));
  });

  it('omits empty/invisible speakers and returns empty string when sanitized quote text is empty', () => {
    expect(
      formatTranscriptQuote({
        startSeconds: 12,
        speakerLabel: '\u202E\u200B\r\n\uD800',
        text: 'Ho\u0323p chốt thứ Sáu',
      }),
    ).toBe('[00:12] Họp chốt thứ Sáu');

    expect(
      formatTranscriptQuote({
        startSeconds: 12,
        speakerLabel: 'Anh Nam',
        text: '  \r\n\u202E\u2066\u2069\u200B\u0000\uD800  ',
      }),
    ).toBe('');

    expect(formatTranscriptQuote(null as unknown as { startSeconds: number; speakerLabel: string; text: string })).toBe('');
  });

  it('rejects empty text and throwing clipboard getters safely in copyTranscriptQuote', async () => {
    const written: string[] = [];
    expect(await copyTranscriptQuote('', { writeText: async (t) => void written.push(t) })).toBe(false);
    expect(written).toEqual([]);

    const throwingClipboard = {
      get writeText(): Clipboard['writeText'] {
        throw new Error('getter denied');
      },
    };
    expect(await copyTranscriptQuote('[00:05] An: OK', throwingClipboard)).toBe(false);
  });
});

describe('web transcript-search hardening (#10883): source hygiene', () => {
  it('keeps transcript-search.ts pure, AI-off, Vy-only, and free of em/en dashes', () => {
    const src = readFileSync(join(APP_ROOT, 'src', 'lib', 'transcript-search.ts'), 'utf8');
    expect(src).not.toMatch(/[\u2013\u2014]/);
    expect(src).not.toContain('dangerouslySetInnerHTML');
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/);
  });
});
