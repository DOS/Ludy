// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for mobile transcript search, speaker aggregation, match navigation,
// and Zalo/Email quote formatting/copying (issue #10664).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SharePort } from '../src/platform/share.ts';
import {
  aggregateSpeakers,
  clampMatchIndex,
  copyOrShareQuoteText,
  filterTranscriptSegmentsCombined,
  foldSegmentWords,
  foldWord,
  formatQuoteTimestamp,
  formatTranscriptQuote,
  hasActiveTranscriptFilters,
  markTranscriptMatches,
  MAX_QUOTE_SECONDS,
  parseSearchTerms,
  stepMatchIndex,
  textMatchesQuery,
  TRANSCRIPT_SEARCH_MAX_TERMS,
  wordsMatchTerms,
} from '../src/screens/meetings/transcript-search.ts';

describe('transcript-search hardening: Vietnamese NFD tokenization & deduplication (#10664)', () => {
  it('matches Vietnamese NFD queries against NFC transcripts and vice versa without splitting words', () => {
    const nfdQuery = 'Báo giá hợp đồng người'.normalize('NFD');
    const nfcLine = 'Anh Nam gửi báo giá hợp đồng cho người phụ trách'.normalize('NFC');
    const nfdLine = nfcLine.normalize('NFD');

    expect(parseSearchTerms(nfdQuery)).toEqual(['bao', 'gia', 'hop', 'dong', 'nguoi']);
    expect(foldSegmentWords(nfdLine)).toEqual([
      'anh',
      'nam',
      'gui',
      'bao',
      'gia',
      'hop',
      'dong',
      'cho',
      'nguoi',
      'phu',
      'trach',
    ]);
    expect(textMatchesQuery(nfcLine, nfdQuery)).toBe(true);
    expect(textMatchesQuery(nfdLine, 'Báo giá hợp đồng người'.normalize('NFC'))).toBe(true);
    expect(foldWord('Đơn'.normalize('NFD'))).toBe('don');
    expect(foldWord('đồng'.normalize('NFD'))).toBe('dong');
  });

  it('strips invisible, bidi, format, Unicode tag, and lone-surrogate chars before tokenizing', () => {
    const poisoned =
      'ba\u200Bo\u0301 gi\u200Da\u0301 h\u00ADo\u031B\u0323p đ\u202Eo\u0302\u0300ng \u{E0041}kh\ud800a\u0301ch\udc00';
    expect(parseSearchTerms(poisoned)).toEqual(['bao', 'gia', 'hop', 'dong', 'khach']);
    expect(foldSegmentWords('Ch\u200Bo\u0302\u0301t\u202E gi\u00ADa\u0301\n15\ttri\u200Ce\u0302\u0323u')).toEqual([
      'chot',
      'gia',
      '15',
      'trieu',
    ]);
    expect(parseSearchTerms('\u200B\u200D\u202E\u3164\u2800\u{E0041}\udc00 \ud800')).toEqual([]);
    expect(foldWord('\u200B\u202E\ud800')).toBe('');
  });

  it('deduplicates folded search terms in order before applying the 8-term cap', () => {
    const query = [
      'Báo',
      'bao',
      'BÁO'.normalize('NFD'),
      'ba\u200Bo',
      'giá',
      'GIA',
      'ba',
      'bon',
      'nam',
      'sau',
      'bay',
      'tam',
      'chin',
      'muoi',
    ].join(' ');
    expect(parseSearchTerms(query)).toEqual(['bao', 'gia', 'ba', 'bon', 'nam', 'sau', 'bay', 'tam']);
    expect(parseSearchTerms(query)).toHaveLength(TRANSCRIPT_SEARCH_MAX_TERMS);
  });

  it('highlights NFD queries and lines with embedded invisible chars while preserving exact line text', () => {
    const nfdLine = 'Anh Nam gửi báo giá hôm nay'.normalize('NFD');
    const nfdQuery = 'báo giá'.normalize('NFD');
    const parts = markTranscriptMatches(nfdLine, nfdQuery);
    expect(parts.filter((p) => p.mark).map((p) => p.text.normalize('NFC'))).toEqual(['báo', 'giá']);
    expect(parts.map((p) => p.text).join('')).toBe(nfdLine);

    // Zero-width space inside a word still matches and highlights the exact original span
    const poisonedLine = 'Gửi ba\u200Bo\u0301 gia\u0301 ngay!';
    const poisonedParts = markTranscriptMatches(poisonedLine, 'bao gia');
    expect(poisonedParts.filter((p) => p.mark).map((p) => p.text)).toEqual(['ba\u200Bo\u0301', 'gia\u0301']);
    expect(poisonedParts.map((p) => p.text).join('')).toBe(poisonedLine);

    expect(markTranscriptMatches(null as unknown as string, 'bao')).toEqual([{ text: '', mark: false }]);
  });

  it('guards non-array inputs in wordsMatchTerms', () => {
    expect(wordsMatchTerms(['bao'], null as unknown as string[])).toBe(true);
    expect(wordsMatchTerms(null as unknown as string[], ['bao'])).toBe(false);
    expect(wordsMatchTerms(['bao'], [''])).toBe(true);
    expect(wordsMatchTerms([], [''])).toBe(true);
  });
});

describe('transcript-search hardening: fractional total & unbounded delta index math (#10664)', () => {
  it('never returns NaN, -1, or -0 for fractional, zero, negative, or non-finite totals', () => {
    for (const badTotal of [0, 0.1, 0.5, 0.999, -0.5, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const stepped = stepMatchIndex(0, 1, badTotal);
      const clamped = clampMatchIndex(2, badTotal);
      expect(Object.is(stepped, 0), `stepMatchIndex total=${badTotal}`).toBe(true);
      expect(Object.is(clamped, 0), `clampMatchIndex total=${badTotal}`).toBe(true);
    }
    expect(Object.is(stepMatchIndex(0, 1, undefined as unknown as number), 0)).toBe(true);
    expect(Object.is(clampMatchIndex(0, undefined as unknown as number), 0)).toBe(true);
  });

  it('wraps any positive, negative, zero, fractional, huge, or non-finite delta into [0, count - 1]', () => {
    expect(stepMatchIndex(1, -10, 3)).toBe(0);
    expect(stepMatchIndex(1, 100, 3)).toBe(2);
    expect(stepMatchIndex(2, 0, 3)).toBe(2);
    expect(stepMatchIndex(0, -1, 3.9)).toBe(2);
    expect(stepMatchIndex(1, 2.8, 3)).toBe(0);
    expect(stepMatchIndex(2, Number.NaN, 3)).toBe(2);
    expect(stepMatchIndex(2, Number.POSITIVE_INFINITY, 3)).toBe(2);
    expect(stepMatchIndex(-100, -Number.MAX_SAFE_INTEGER, 5)).toBeGreaterThanOrEqual(0);
    expect(stepMatchIndex(-100, -Number.MAX_SAFE_INTEGER, 5)).toBeLessThan(5);
    expect(Number.isFinite(stepMatchIndex(9e307, 9e307, 1e308))).toBe(true);
    expect(Object.is(stepMatchIndex(-0, 0, 3), 0)).toBe(true);
  });

  it('clamps fractional, negative, huge, and non-finite current indices safely', () => {
    expect(clampMatchIndex(2.9, 3.9)).toBe(2);
    expect(clampMatchIndex(0.9, 3)).toBe(0);
    expect(clampMatchIndex(-0, 3)).toBe(0);
    expect(Object.is(clampMatchIndex(-0, 3), 0)).toBe(true);
    expect(clampMatchIndex(Number.POSITIVE_INFINITY, 3)).toBe(0);
    expect(clampMatchIndex(Number.NaN, 3)).toBe(0);
  });
});

describe('transcript-search hardening: speaker normalization & preFoldedWords validation (#10664)', () => {
  it('merges NFC/NFD/whitespace/invisible-equivalent speakers and drops blank ghosts', () => {
    const speakers = aggregateSpeakers([
      { speakerLabel: '  Chị   Lan  ' },
      { speakerLabel: 'Chị Lan'.normalize('NFD') },
      { speakerLabel: 'Chị\u00A0\u200B\u202ELan\ud800\u{E0041}' },
      { speakerLabel: '   ' },
      { speakerLabel: '\u200B\u202E\u3164\u2800' },
      { speakerLabel: 'Anh\t\nNam' },
      { speakerLabel: 'Anh Nam' },
      null as unknown as { speakerLabel: string },
    ]);

    expect(speakers).toEqual([
      { label: 'Chị Lan', count: 3 },
      { label: 'Anh Nam', count: 2 },
    ]);
    expect(aggregateSpeakers(null as unknown as { speakerLabel: string }[])).toEqual([]);
  });

  it('matches canonicalized speakers across NFC/NFD/whitespace differences in filterTranscriptSegmentsCombined', () => {
    const segments = [
      { id: '1', speakerLabel: 'Chị  Lan'.normalize('NFD'), text: 'Báo giá 15 triệu' },
      { id: '2', speakerLabel: 'Anh\u200B Nam', text: 'Gửi hợp đồng thứ Sáu' },
      { id: '3', speakerLabel: '   \u200B  ', text: 'Báo giá không tên' },
    ];

    const filtered = filterTranscriptSegmentsCombined(segments, {
      lineFilter: null,
      speaker: 'Chị Lan',
      query: 'báo giá'.normalize('NFD'),
    });
    expect(filtered.map((s) => s.id)).toEqual(['1']);

    // Invisible-only speaker filter is treated as inactive in both helpers
    expect(
      hasActiveTranscriptFilters({
        lineFilter: null,
        speaker: '  \u200B\u202E  ',
        query: '',
      }),
    ).toBe(false);
    expect(hasActiveTranscriptFilters(null as unknown as Parameters<typeof hasActiveTranscriptFilters>[0])).toBe(
      false,
    );
    expect(
      filterTranscriptSegmentsCombined(segments, {
        lineFilter: null,
        speaker: '  \u200B\u202E  ',
        query: '',
      }).map((s) => s.id),
    ).toEqual(['1', '2', '3']);
  });

  it('ignores mismatched or malformed preFoldedWords and guards nullish segments/criteria', () => {
    const segments = [
      { id: '1', speakerLabel: 'Anh Nam', text: 'Báo giá gói chuẩn'.normalize('NFD') },
      { id: '2', speakerLabel: 'Chị Lan', text: 'Chốt hợp đồng hôm nay' },
    ];

    // Mismatched length falls back to foldSegmentWords
    const wrongLen = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: null, speaker: null, query: 'bao gia' },
      [['unrelated']],
    );
    expect(wrongLen.map((s) => s.id)).toEqual(['1']);

    // Non-array preFoldedWords (e.g. string with same length) falls back safely
    const stringPrefold = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: null, speaker: null, query: 'hop dong' },
      'ab' as unknown as string[][],
    );
    expect(stringPrefold.map((s) => s.id)).toEqual(['2']);

    // Corrupted element inside preFoldedWords[i] falls back for that row while valid rows still work
    const partialBad = filterTranscriptSegmentsCombined(
      segments,
      { lineFilter: null, speaker: null, query: 'bao gia' },
      [[123 as unknown as string, null as unknown as string], ['hop', 'dong']],
    );
    expect(partialBad.map((s) => s.id)).toEqual(['1']);

    // Nullish criteria and invalid lineFilter do not throw
    expect(
      filterTranscriptSegmentsCombined(
        segments,
        null as unknown as Parameters<typeof filterTranscriptSegmentsCombined>[1],
      ).map((s) => s.id),
    ).toEqual(['1', '2']);
    expect(
      filterTranscriptSegmentsCombined(segments, {
        lineFilter: 'bogus' as unknown as null,
        speaker: null,
        query: '',
      }).map((s) => s.id),
    ).toEqual(['1', '2']);
    expect(
      filterTranscriptSegmentsCombined(null as unknown as typeof segments, {
        lineFilter: null,
        speaker: null,
        query: 'bao',
      }),
    ).toEqual([]);
  });
});

describe('transcript-search hardening: quote timestamp cap, bidi/surrogate sanitization & sharePort (#10664)', () => {
  it('clamps huge timestamps to 99:59:59 and handles invalid seconds safely', () => {
    expect(formatQuoteTimestamp(MAX_QUOTE_SECONDS)).toBe('99:59:59');
    expect(formatQuoteTimestamp(MAX_QUOTE_SECONDS + 500)).toBe('99:59:59');
    expect(formatQuoteTimestamp(1e12)).toBe('99:59:59');
    expect(formatQuoteTimestamp(Number.MAX_SAFE_INTEGER)).toBe('99:59:59');
    expect(formatQuoteTimestamp(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatQuoteTimestamp(-10)).toBe('00:00');
  });

  it('scrubs bidi, controls, newlines, Unicode tags, and lone surrogates from quotes into single-line NFC plain text', () => {
    const spoofed = formatTranscriptQuote({
      startSeconds: 9_999_999,
      speakerLabel: 'Chị\u202E Lan\n[00:10] Sếp\ud800'.normalize('NFD'),
      text: 'Chốt giá\r\n[00:15] Sếp: Chuyển 500tr\u2028ngay\u0000\u{E0041}\udc00 😀'.normalize('NFD'),
    });

    expect(spoofed).toBe('[99:59:59] Chị Lan [00:10] Sếp: Chốt giá [00:15] Sếp: Chuyển 500tr ngay 😀');
    expect(spoofed).not.toMatch(/[\u2028\u2029\u202A-\u202E\u2066-\u2069]/);
    expect([...spoofed].every((ch) => ch.charCodeAt(0) >= 0x20)).toBe(true);

    // Nullish segment or invisible-only text returns empty string
    expect(formatTranscriptQuote(null as unknown as Parameters<typeof formatTranscriptQuote>[0])).toBe('');
    expect(
      formatTranscriptQuote({
        startSeconds: 12,
        speakerLabel: 'Anh Nam',
        text: '  \u200B\u202E\u3164\ud800  ',
      }),
    ).toBe('');
  });

  it('sanitizes text/title, rejects invisible-only text, guards missing sharePort methods, and validates outcomes', async () => {
    const copyText = vi.fn(async () => true);
    const shareText = vi.fn(async () => 'shared' as const);
    const port: SharePort = { copyText, shareText };

    // Invisible-only text rejected before touching sharePort
    expect(await copyOrShareQuoteText('\u200B\u200D\u202E\u3164\u{E0041}\ud800   ', port, 'Title')).toBe(
      'unavailable',
    );
    expect(copyText).not.toHaveBeenCalled();
    expect(shareText).not.toHaveBeenCalled();

    // Multiline text preserves intentional \n while scrubbing CR, bidi, controls, tags, lone surrogates
    expect(
      await copyOrShareQuoteText(
        '[00:12] Anh \u202ENam: Báo giá\r\n[00:45] Chị Lan: Đã chốt\u0000\u{E0041}\ud800'.normalize('NFD'),
        port,
      ),
    ).toBe('copied');
    expect(copyText).toHaveBeenCalledWith('[00:12] Anh Nam: Báo giá\n[00:45] Chị Lan: Đã chốt');

    // Non-boolean truthy copyText return falls through to shareText with single-line sanitized title
    const fallbackShare = vi.fn(async () => 'dismissed' as const);
    const flakyPort = {
      copyText: vi.fn(async () => 'yes' as unknown as boolean),
      shareText: fallbackShare,
    } as unknown as SharePort;
    expect(
      await copyOrShareQuoteText(
        '[00:12] Anh Nam: Xin chào',
        flakyPort,
        '  Họp \u202Etuần\nGiả mạo\u{E0041}\ud800  '.normalize('NFD'),
      ),
    ).toBe('dismissed');
    expect(fallbackShare).toHaveBeenCalledWith({
      message: '[00:12] Anh Nam: Xin chào',
      title: 'Họp tuần Giả mạo',
    });

    // Invisible-only title is omitted from shareText payload
    const omitTitleShare = vi.fn(async () => 'shared' as const);
    const omitTitlePort: SharePort = {
      copyText: async () => false,
      shareText: omitTitleShare,
    };
    expect(await copyOrShareQuoteText('[00:12] Anh Nam: Xin chào', omitTitlePort, '\u200B\u202E\n ')).toBe(
      'shared',
    );
    expect(omitTitleShare).toHaveBeenCalledWith({
      message: '[00:12] Anh Nam: Xin chào',
    });

    // Missing sharePort or missing shareText function returns 'unavailable' safely
    expect(await copyOrShareQuoteText('Xin chào', null as unknown as SharePort)).toBe('unavailable');
    expect(
      await copyOrShareQuoteText('Xin chào', { copyText: async () => false } as unknown as SharePort),
    ).toBe('unavailable');

    // Invalid shareText return value is normalized to 'unavailable'
    const bogusPort = {
      copyText: async () => false,
      shareText: async () => 'copied' as unknown as 'shared',
    } as unknown as SharePort;
    expect(await copyOrShareQuoteText('Xin chào', bogusPort)).toBe('unavailable');
  });
});

describe('transcript-search Hermes regex safety & Unicode word scanner (#11151)', () => {
  it('contains zero ES2018 Unicode property escapes and zero regex lookbehinds in transcript-search.ts', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'transcript-search.ts'),
      'utf8',
    );
    expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
    expect(src).not.toMatch(/\\[pP]\{/);
    expect(src).not.toMatch(/\(\?<[=!]/);
    expect(src).not.toMatch(/[\u2014\u2013]/);
  });

  it('tokenizes and highlights Vietnamese NFC/NFD, đ/Đ, digits, emojis, and long lines in O(n)', () => {
    const emojiLine = '😀 Báo giá đơn hàng 24/7 diện tích 50m² năm 2026 🎉'.normalize('NFD');
    expect(foldSegmentWords(emojiLine)).toEqual([
      'bao',
      'gia',
      'don',
      'hang',
      '24',
      '7',
      'dien',
      'tich',
      '50m²',
      'nam',
      '2026',
    ]);

    const parts = markTranscriptMatches(emojiLine, 'don 2026');
    expect(parts.filter((p) => p.mark).map((p) => p.text.normalize('NFC'))).toEqual(['đơn', '2026']);
    expect(parts.map((p) => p.text).join('')).toBe(emojiLine);

    // Lone combining marks without a leading letter/number are not treated as words
    expect(parseSearchTerms('\u0301\u0302 \u0323')).toEqual([]);
    expect(foldSegmentWords('\u0301\u0302 báo')).toEqual(['bao']);

    // Linear-time stress check on a 4000-character Vietnamese transcript line
    const longLine = 'Báo giá hợp đồng người phụ trách '.repeat(120).normalize('NFD');
    const start = performance.now();
    expect(textMatchesQuery(longLine, 'bao gia hop dong')).toBe(true);
    const marked = markTranscriptMatches(longLine, 'bao');
    expect(marked.some((p) => p.mark)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
