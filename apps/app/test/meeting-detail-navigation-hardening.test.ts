// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for hardened transcript-focus and meeting-detail-tab helpers (#10935):
// Vietnamese NFC/NFD & invisible-char speaker matching, blank speaker fallback, finite non-negative
// timestamp bounds, inverted endSeconds rejection while preserving zero-width behavior, and
// URL/tab/seg/pathname/hash sanitization + getter-safe history.replaceState syncing.
import { describe, expect, it, vi } from 'vitest';
import {
  MEETING_DETAIL_TABS,
  buildMeetingDetailTabUrl,
  isMeetingDetailTab,
  parseMeetingDetailTab,
  syncMeetingDetailTabUrl,
  type MeetingDetailTab,
} from '../src/lib/meeting-detail-tab.ts';
import {
  activeTranscriptSegment,
  focusedSegment,
  type TranscriptFocus,
} from '../src/lib/transcript-focus.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000010935';
const SEG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaa10935';

describe('focusedSegment hardening (#10935)', () => {
  it('matches decomposed Vietnamese NFD and composed NFC speaker labels after stripping invisible/control/line-sep chars', () => {
    const haNfc = 'Hà Linh'.normalize('NFC');
    const haNfd = 'Hà Linh'.normalize('NFD');
    const splitAccent = `Ha\u200B\u0300\u2028Linh`;
    const segments = [
      { id: 's-other', startSeconds: 10.1, speakerLabel: 'Trần Bình' },
      { id: 's-nfd', startSeconds: 10.4, speakerLabel: `\uFEFF  ${haNfd}\u200B\u200E\u0007  ` },
      { id: 's-nfc', startSeconds: 20.2, speakerLabel: `  ${haNfc}\u202E\u{E0041}\uD800 ` },
      { id: 's-split', startSeconds: 30.6, speakerLabel: splitAccent },
    ];

    expect(focusedSegment(segments, { second: 10, speaker: haNfc, token: 1 })?.id).toBe('s-nfd');
    expect(focusedSegment(segments, { second: 20, speaker: `${haNfd}\u200C`, token: 2 })?.id).toBe('s-nfc');
    expect(focusedSegment(segments, { second: 30, speaker: 'Hà\tLinh', token: 3 })?.id).toBe('s-split');
    expect(focusedSegment(segments, { second: 30, speaker: 'Hà\u2029Linh', token: 4 })?.id).toBe('s-split');
  });

  it('treats blank, whitespace-only, invisible-only, or non-string focus.speaker as absent and falls back to atSecond[0]', () => {
    const segments = [
      { id: 'first-named', startSeconds: 12.1, speakerLabel: 'Lan' },
      { id: 'later-unlabeled', startSeconds: 12.6, speakerLabel: '' },
      { id: 'later-invisible', startSeconds: 12.9, speakerLabel: '\u200B  ' },
    ];

    expect(focusedSegment(segments, { second: 12, speaker: '', token: 1 })?.id).toBe('first-named');
    expect(focusedSegment(segments, { second: 12, speaker: '   \t\n  ', token: 2 })?.id).toBe('first-named');
    expect(focusedSegment(segments, { second: 12, speaker: '\u200B\u200C\u200D\u200E\u200F\u202E\uFEFF\u2028\u2029\u0007', token: 3 })?.id).toBe('first-named');
    expect(focusedSegment(segments, { second: 12, speaker: 123 as unknown as string, token: 4 })?.id).toBe('first-named');
  });

  it('floors fractional finite non-negative focus.second and rejects negative/non-finite timestamps and malformed inputs', () => {
    const segments = [
      { id: 'neg', startSeconds: -0.4, speakerLabel: 'Hà' },
      { id: 'nan', startSeconds: Number.NaN, speakerLabel: 'Hà' },
      { id: 'inf', startSeconds: Number.POSITIVE_INFINITY, speakerLabel: 'Hà' },
      { id: 'zero', startSeconds: 0.25, speakerLabel: 'An' },
      { id: 'ten-a', startSeconds: 10.1, speakerLabel: 'Bình' },
      { id: 'ten-b', startSeconds: 10.7, speakerLabel: 'Hà' },
      { id: 'non-str-speaker', startSeconds: 15.2, speakerLabel: null as unknown as string },
    ];

    expect(focusedSegment(segments, { second: 0.9, token: 1 })?.id).toBe('zero');
    expect(focusedSegment(segments, { second: 10.95, speaker: 'Hà'.normalize('NFD'), token: 2 })?.id).toBe('ten-b');
    expect(focusedSegment(segments, { second: 15.4, speaker: 'Hà', token: 3 })?.id).toBe('non-str-speaker');

    expect(focusedSegment(segments, { second: -0.1, token: 4 })).toBeUndefined();
    expect(focusedSegment(segments, { second: -1, speaker: 'Hà', token: 5 })).toBeUndefined();
    expect(focusedSegment(segments, { second: Number.NaN, token: 6 })).toBeUndefined();
    expect(focusedSegment(segments, { second: Number.POSITIVE_INFINITY, token: 7 })).toBeUndefined();
    expect(focusedSegment(segments, { second: Number.NEGATIVE_INFINITY, token: 8 })).toBeUndefined();
    expect(focusedSegment(segments, { second: '10' as unknown as number, token: 9 })).toBeUndefined();
    expect(focusedSegment(null as unknown as typeof segments, { second: 10, token: 10 })).toBeUndefined();
    expect(focusedSegment(segments, null as unknown as TranscriptFocus)).toBeUndefined();
  });
});

describe('activeTranscriptSegment hardening (#10935)', () => {
  it('skips segments with negative or non-finite startSeconds and corrupt inverted endSeconds < startSeconds', () => {
    const segments = [
      { id: 'neg-start', startSeconds: -2, endSeconds: 5 },
      { id: 'nan-start', startSeconds: Number.NaN, endSeconds: 5 },
      { id: 'inf-start', startSeconds: Number.POSITIVE_INFINITY, endSeconds: 10 },
      { id: 'valid-1', startSeconds: 0, endSeconds: 4 },
      { id: 'inverted-finite', startSeconds: 6, endSeconds: 3 },
      { id: 'inverted-neg-inf', startSeconds: 8, endSeconds: Number.NEGATIVE_INFINITY },
      { id: 'valid-2', startSeconds: 15, endSeconds: 20 },
    ];

    expect(activeTranscriptSegment(segments, 2)?.id).toBe('valid-1');
    // Corrupt inverted rows at 6..3 and 8..-Infinity must not become open-ended active highlights.
    expect(activeTranscriptSegment(segments, 7)).toBeUndefined();
    expect(activeTranscriptSegment(segments, 12)).toBeUndefined();
    expect(activeTranscriptSegment(segments, 17)?.id).toBe('valid-2');
    expect(activeTranscriptSegment(segments, 25)).toBeUndefined();
    expect(activeTranscriptSegment([{ id: 'only-neg', startSeconds: -1, endSeconds: 10 }], 2)).toBeUndefined();
  });

  it('does not let corrupt inverted segments poison maxStarted for earlier valid zero-width or open-ended segments', () => {
    const segments = [
      { id: 'zero-width', startSeconds: 5, endSeconds: 5 },
      { id: 'corrupt-later', startSeconds: 10, endSeconds: 4 },
      { id: 'valid-later', startSeconds: 20, endSeconds: 25 },
    ];

    expect(activeTranscriptSegment(segments, 5)?.id).toBe('zero-width');
    expect(activeTranscriptSegment(segments, 14)?.id).toBe('zero-width');
    expect(activeTranscriptSegment(segments, 22)?.id).toBe('valid-later');
    expect(activeTranscriptSegment(segments, 26)).toBeUndefined();
  });

  it('preserves open-ended, zero-width, overlapping, and runtime non-array/nullish segment safety', () => {
    const segments = [
      null as unknown as { id: string; startSeconds: number; endSeconds?: number | undefined },
      { id: 'outer', startSeconds: 0, endSeconds: 10 },
      { id: 'inner', startSeconds: 4, endSeconds: 7 },
      { id: 'open-ended', startSeconds: 12 },
    ];

    expect(activeTranscriptSegment(segments, 5)?.id).toBe('inner');
    expect(activeTranscriptSegment(segments, 9)?.id).toBe('outer');
    expect(activeTranscriptSegment(segments, 30)?.id).toBe('open-ended');
    expect(activeTranscriptSegment(segments, '5' as unknown as number)).toBeUndefined();
    expect(activeTranscriptSegment(null as unknown as typeof segments, 5)).toBeUndefined();
  });
});

describe('meeting-detail-tab sanitization and getter-safe sync (#10935)', () => {
  it('guards non-string inputs and strips whitespace/invisible/bidi/control chars in parseMeetingDetailTab', () => {
    expect(MEETING_DETAIL_TABS).toEqual(['summary', 'transcript', 'followup', 'settings']);
    expect(isMeetingDetailTab(' followup ')).toBe(false);
    expect(isMeetingDetailTab('followup\u200B')).toBe(false);

    // Blank or invisible ?seg= or seg argument must NOT hijack the tab to 'transcript'.
    expect(parseMeetingDetailTab('?seg=%20%20')).toBe('summary');
    expect(parseMeetingDetailTab('?seg=%E2%80%8B')).toBe('summary');
    expect(parseMeetingDetailTab('?seg=%E2%80%AE%09%0A')).toBe('summary');
    expect(parseMeetingDetailTab('', '   ')).toBe('summary');
    expect(parseMeetingDetailTab('', '\u200B\u200C\u200D\u200E\u202E\uFEFF\u2028\u2029\u0007')).toBe('summary');

    // Valid ?tab= with surrounding whitespace or invisible/control chars resolves cleanly.
    expect(parseMeetingDetailTab('?tab=%20followup%20')).toBe('followup');
    expect(parseMeetingDetailTab('?tab=settings%E2%80%8B')).toBe('settings');
    expect(parseMeetingDetailTab('?tab=%09transcript%0A')).toBe('transcript');
    expect(parseMeetingDetailTab(`?seg=${SEG_ID}&tab=%20summary%E2%80%8B`)).toBe('summary');

    // Valid ?seg= still opens 'transcript' when ?tab= is absent or invalid.
    expect(parseMeetingDetailTab(`?seg=%20${SEG_ID}%20`)).toBe('transcript');
    expect(parseMeetingDetailTab(`?tab=unknown&seg=${SEG_ID}`)).toBe('transcript');
    expect(parseMeetingDetailTab('', `  ${SEG_ID}\u200B `)).toBe('transcript');

    // Non-string runtime inputs never throw.
    expect(parseMeetingDetailTab(123 as unknown as string, 456 as unknown as string)).toBe('summary');
    expect(parseMeetingDetailTab({} as unknown as string, {} as unknown as string)).toBe('summary');
  });

  it('validates tab, normalizes hash, and rejects protocol-relative or control-char pathnames in buildMeetingDetailTabUrl', () => {
    // Invalid runtime tab falls back safely to 'summary' instead of writing ?tab=<invalid>.
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '?foo=1&tab=followup' },
        'evil-tab' as MeetingDetailTab,
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?foo=1`);
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: `?seg=${SEG_ID}` },
        '../admin' as MeetingDetailTab,
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?seg=${SEG_ID}&tab=summary`);

    // Blank/invisible ?seg= does not force ?tab=summary.
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '?seg=%20%20&tab=followup' },
        'summary',
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?seg=++`);

    // Hash missing a leading '#' is normalized so it never corrupts query params; bare '#' / invisible hashes are dropped.
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '?foo=1', hash: 'notes' },
        'transcript',
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?foo=1&tab=transcript#notes`);
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: '  notes\r\n\u200B  ' },
        'followup',
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?tab=followup#notes`);
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: '#' },
        'followup',
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?tab=followup`);
    expect(
      buildMeetingDetailTabUrl(
        { pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: ' \u200B\r\n ' },
        'followup',
      ),
    ).toBe(`/acme/meetings/${MEETING_ID}?tab=followup`);

    // Protocol-relative, backslash, control-char, missing-slash, query/hash-injected, and empty pathnames normalize safely.
    const hostilePaths = [
      ['//evil.com/x', '/evil.com/x'],
      ['///evil.com/x', '/evil.com/x'],
      ['/\\evil.com/x', '/evil.com/x'],
      ['\\\\evil.com/x', '/evil.com/x'],
      ['/\t/evil.com/x', '/evil.com/x'],
      ['\u200B//evil.com/x\u202E', '/evil.com/x'],
      [`/acme/meetings/${MEETING_ID}\r\nSet-Cookie: a=1`, `/acme/meetings/${MEETING_ID}Set-Cookie: a=1`],
      [`/acme/meetings/${MEETING_ID}?injected=1#bad`, `/acme/meetings/${MEETING_ID}`],
      [`acme/meetings/${MEETING_ID}`, `/acme/meetings/${MEETING_ID}`],
      ['   ', '/'],
      ['//', '/'],
    ] as const;

    for (const [rawPath, expectedPath] of hostilePaths) {
      const built = buildMeetingDetailTabUrl({ pathname: rawPath, search: '', hash: '' }, 'followup');
      expect(built).toBe(`${expectedPath}?tab=followup`);
      expect(built.startsWith('/')).toBe(true);
      expect(built.startsWith('//')).toBe(false);
      expect(new URL(built, 'https://app.ludy.vn').origin).toBe('https://app.ludy.vn');
    }

    expect(
      buildMeetingDetailTabUrl(null as unknown as { pathname: string }, 'settings'),
    ).toBe('/?tab=settings');
  });

  it('performs defensive getter-safe reads in syncMeetingDetailTabUrl without throwing or calling replaceState redundantly', () => {
    const savedWindow = (globalThis as { window?: unknown }).window;

    try {
      // 1. Throwing window.location or window.history getters must be caught cleanly.
      const throwingLocWindow = {};
      Object.defineProperty(throwingLocWindow, 'location', {
        get() {
          throw new Error('SecurityError: blocked location');
        },
      });
      (globalThis as { window?: unknown }).window = throwingLocWindow;
      expect(() => syncMeetingDetailTabUrl('transcript')).not.toThrow();

      const throwingHistWindow = { location: { pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: '' } };
      Object.defineProperty(throwingHistWindow, 'history', {
        get() {
          throw new Error('SecurityError: blocked history');
        },
      });
      (globalThis as { window?: unknown }).window = throwingHistWindow;
      expect(() => syncMeetingDetailTabUrl('transcript')).not.toThrow();

      // 2. Each location getter is read only once per sync, and unchanged URL skips replaceState.
      let pathnameReads = 0;
      let searchReads = 0;
      let hashReads = 0;
      let currentSearch = '?tab=followup';
      const replaceState = vi.fn((_state: unknown, _title: string, url: string) => {
        const qIdx = url.indexOf('?');
        currentSearch = qIdx >= 0 ? url.slice(qIdx) : '';
      });
      const countingLocation = {
        get pathname() {
          pathnameReads += 1;
          return `/acme/meetings/${MEETING_ID}`;
        },
        get search() {
          searchReads += 1;
          return currentSearch;
        },
        get hash() {
          hashReads += 1;
          return '';
        },
      };
      const throwingStateHistory = {
        get state() {
          throw new Error('SecurityError: blocked state');
        },
        replaceState,
      };
      (globalThis as { window?: unknown }).window = {
        location: countingLocation,
        history: throwingStateHistory,
      };

      syncMeetingDetailTabUrl('followup');
      expect(pathnameReads).toBe(1);
      expect(searchReads).toBe(1);
      expect(hashReads).toBe(1);
      expect(replaceState).not.toHaveBeenCalled();

      // When URL changes and history.state getter throws, falls back to null state and updates cleanly.
      syncMeetingDetailTabUrl('settings');
      expect(pathnameReads).toBe(2);
      expect(searchReads).toBe(2);
      expect(hashReads).toBe(2);
      expect(replaceState).toHaveBeenCalledTimes(1);
      expect(replaceState).toHaveBeenCalledWith(null, '', `/acme/meetings/${MEETING_ID}?tab=settings`);

      // Calling again with same tab does not call replaceState redundantly.
      syncMeetingDetailTabUrl('settings');
      expect(replaceState).toHaveBeenCalledTimes(1);

      // Invalid runtime tab falls back safely to 'summary' (never writes ?tab=evil).
      syncMeetingDetailTabUrl('evil' as MeetingDetailTab);
      expect(replaceState).toHaveBeenCalledTimes(2);
      expect(replaceState).toHaveBeenLastCalledWith(null, '', `/acme/meetings/${MEETING_ID}`);
    } finally {
      if (savedWindow !== undefined) (globalThis as { window?: unknown }).window = savedWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});
