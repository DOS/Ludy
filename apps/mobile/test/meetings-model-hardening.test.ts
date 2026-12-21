// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for mobile Meetings model.ts (issue #11131):
// Hermes-safe Unicode helpers (zero \p{...}/\P{...} escapes or lookbehinds),
// search query sanitization, debouncer/pagination numeric bounds, and strict sanitizeAgendaNext.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicChatRecap,
  buildDigestNumberedLines,
  buildMeetingListInput,
  buildTranscriptSearchInput,
  cleanMeetingPlaceText,
  cleanMeetingTitleText,
  createMeetingSearchDebouncer,
  foldSearchWord,
  foldSpeakerName,
  formatFollowupPlainTextEmail,
  formatMeetingBriefPrepPlainText,
  hasDisallowedTranscriptWordChars,
  hasMinutesVersionHiddenChars,
  MEETING_SEARCH_DEBOUNCE_MS,
  MEETING_SEARCH_HITS_MAX,
  MEETING_SEARCH_MAX,
  MEETING_SEARCH_PAGE_LIMIT,
  MEETING_SEARCH_PAGE_MAX,
  MEETINGS_PAGE_LIMIT,
  nextTranscriptSearchOffset,
  normalizeMeetingSearchQuery,
  normalizeSpeakerDisplayText,
  sanitizeAgendaNext,
  splitMatchedSnippetParts,
  validateChapterTitle,
  validateMeetingLabel,
  validateTrackerTermInput,
  type DigestFacts,
  type MeetingBriefFacts,
  type MeetingResults,
  type MeetingSearchHit,
} from '../src/screens/meetings/model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const MODEL_SOURCE_PATH = join(MOBILE_ROOT, 'src', 'screens', 'meetings', 'model.ts');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

function makeSearchHit(segmentId: string): MeetingSearchHit {
  return {
    meetingId: UUID_1,
    meetingTitle: 'Họp tuần',
    heldAt: '2026-12-08T08:00:00.000Z',
    segmentId,
    startSeconds: 12,
    speakerLabel: 'Anh Nam',
    text: 'Chốt báo giá 15.000.000 đồng trước thứ Sáu',
    stage: 'published',
  };
}

function makePublishedResults(
  decisions: string[],
  summary = 'Tóm tắt buổi họp tuần',
): MeetingResults {
  return {
    meetingId: UUID_1,
    isRecorder: true,
    draft: null,
    published: {
      id: UUID_2,
      feature: 'manual',
      stage: 'published',
      summary,
      decisions,
      tainted: false,
    },
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  };
}

describe('mobile meetings model.ts Hermes regex safety (#11131)', () => {
  it('contains zero ES2018 Unicode property escapes and zero regex lookbehinds in model.ts', () => {
    const source = readFileSync(MODEL_SOURCE_PATH, 'utf8');
    expect(source).not.toMatch(/\\[pP]\{/);
    expect(source).not.toMatch(/\(\?<[=!]/);
  });
});

describe('mobile meetings model.ts Hermes-safe Vietnamese search, validation, and scrubbing (#11131)', () => {
  it('folds Vietnamese NFC/NFD diacritics and highlights snippet matches cleanly', () => {
    expect(foldSearchWord('Chiết')).toBe('chiet');
    expect(foldSearchWord('Đơn')).toBe('don');
    expect(foldSearchWord('đồng'.normalize('NFD'))).toBe('dong');
    expect(foldSearchWord('Nguyễn Văn Đạt'.normalize('NFD'))).toBe('nguyen van dat');
    expect(foldSearchWord('')).toBe('');

    const nfdLine = 'Chốt chiết khấu đơn hàng Q4 2026'.normalize('NFD');
    const nfcParts = splitMatchedSnippetParts(nfdLine, 'chiet don 202');
    expect(nfcParts.filter((p) => p.mark).map((p) => p.text.normalize('NFC'))).toEqual([
      'chiết',
      'đơn',
      '2026',
    ]);
    expect(nfcParts.map((p) => p.text).join('')).toBe(nfdLine);

    const nfdQuery = 'báo giá'.normalize('NFD');
    const mixedParts = splitMatchedSnippetParts('Gửi báo giá mới cho khách', nfdQuery);
    expect(mixedParts.filter((p) => p.mark).map((p) => p.text)).toEqual(['báo', 'giá']);
    expect(mixedParts.map((p) => p.text).join('')).toBe('Gửi báo giá mới cho khách');

    expect(splitMatchedSnippetParts('Không khớp', 'xyz')).toEqual([
      { text: 'Không khớp', mark: false },
    ]);
  });

  it('sanitizes speaker names, meeting titles, meeting places, and chapter titles without lookbehinds', () => {
    expect(normalizeSpeakerDisplayText('  Chị\u200b  Lan\u202e\ud800  \u0007\udc00')).toBe('Chị Lan');
    expect(normalizeSpeakerDisplayText('Anh\u{E0041}Nam\u061C')).toBe('Anh Nam');
    expect(foldSpeakerName('Nguyễn  Văn  Đạt'.normalize('NFD'))).toBe('nguyen van dat');

    expect(cleanMeetingTitleText('Họp\ud800 tuần\u200b\udc00 quý 4')).toBe('Họp tuần quý 4');
    expect(cleanMeetingPlaceText('Phòng\u202e A1\ud800 tầng 3\udc00')).toBe('Phòng A1 tầng 3');

    expect(validateChapterTitle('Kickoff 🚀 mục tiêu')).toBeNull();
    expect(validateChapterTitle('Hidden\u200bChar')).toBe('control');
    expect(validateChapterTitle('Bidi\u202eOverride')).toBe('control');
    expect(validateChapterTitle('LoneHigh\ud800End')).toBe('control');
    expect(validateChapterTitle('LoneLow\udc00End')).toBe('control');
    expect(validateChapterTitle('Tag\u{E0041}Hidden')).toBe('control');

    expect(hasMinutesVersionHiddenChars('Dòng 1\n\tDòng 2\r\n')).toBe(false);
    expect(hasMinutesVersionHiddenChars('Dòng 1\u200b')).toBe(true);
    expect(hasMinutesVersionHiddenChars('Dòng 1\u0007')).toBe(true);
  });

  it('enforces label digit limits, transcript word character rules, and tracker term validation', () => {
    expect(validateMeetingLabel('Khách Hoa Sen')).toBeNull();
    expect(validateMeetingLabel('Sprint 123456')).toBeNull();
    expect(validateMeetingLabel('Gọi 0912 345 678')).toBe('digits');
    expect(validateMeetingLabel('Mã ０９１２３４５')).toBe('digits');
    expect(validateMeetingLabel('Số ٠٩١٢٣٤٥')).toBe('digits');

    expect(hasDisallowedTranscriptWordChars('Crôp')).toBe(false);
    expect(hasDisallowedTranscriptWordChars('Hợp đồng')).toBe(false);
    expect(hasDisallowedTranscriptWordChars('[đã ẩn: email]')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('【Crove】')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\u200b')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\uE000')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\ud800')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\udc00')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\u2028')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\u034f')).toBe(true);
    expect(hasDisallowedTranscriptWordChars('Crove\ufe0f')).toBe(true);

    expect(validateTrackerTermInput('chiết khấu')).toEqual({ ok: true, term: 'chiết khấu' });
    expect(validateTrackerTermInput('HD1234')).toEqual({ ok: true, term: 'HD1234' });
    expect(validateTrackerTermInput('東京プラン')).toEqual({ ok: true, term: '東京プラン' });
    expect(validateTrackerTermInput('1234')).toEqual({ ok: false, reason: 'no-letter' });
    expect(validateTrackerTermInput('---')).toEqual({ ok: false, reason: 'no-letter' });
    expect(validateTrackerTermInput('HD12345')).toEqual({ ok: false, reason: 'too-many-digits' });
    expect(validateTrackerTermInput('HD１２３４５')).toEqual({ ok: false, reason: 'too-many-digits' });
    expect(validateTrackerTermInput('HD٠١٢٣٤')).toEqual({ ok: false, reason: 'too-many-digits' });
  });

  it('scrubs format/control chars in chat recap, currency detection, email, digest, and brief formatters', () => {
    const recap = buildDeterministicChatRecap({
      title: 'Họp\u200b báo\u0007 giá',
      locale: 'vi',
      results: makePublishedResults([
        'Chốt ngân sách 1.234.567 đồng cho quý 4',
        'Chốt đơn 2.500.123 đ trước thứ Sáu',
        'Liên hệ 0912\u200b 345 678 để xác nhận',
        'Mã 1.234.567đồngbộ bị lọc vì ký tự sau đồng là chữ cái',
      ]),
    });
    expect(recap.ready).toBe(true);
    expect(recap.text).toContain('1.234.567 đồng');
    expect(recap.text).toContain('2.500.123 đ');
    expect(recap.text).not.toContain('0912');
    expect(recap.text).not.toContain('1.234.567đồngbộ');
    expect(recap.omittedContactCount).toBe(2);

    const email = formatFollowupPlainTextEmail({
      style: 'personal_note',
      lang: 'vi',
      subject: 'Biên\u200b bản\u202e họp \u2014 quý 4',
      noteBody: 'Cảm\u200b ơn\u{E0041} anh chị.\r\n\r\n\r\nĐã chốt.',
    });
    expect(email).toContain('Tiêu đề: Biên bản họp - quý 4');
    expect(email).toContain('Cảm ơn anh chị.\n\nĐã chốt.');
    expect(email).not.toContain('\u200b');
    expect(email).not.toContain('\u202e');

    const digestFacts: DigestFacts = {
      days: 7,
      meetings: [
        {
          meetingId: UUID_1,
          title: 'Họp\u200b\u2028kế hoạch 🚀\u0007tuần',
          startedAt: '2026-12-08T08:00:00.000Z',
          decisions: ['Chốt\u202e\u2029giá mới'],
          items: [],
        },
      ],
      cut: false,
      empty: false,
    };
    const digestLines = buildDigestNumberedLines(digestFacts);
    expect(digestLines).toHaveLength(1);
    expect(digestLines[0]?.meeting).toBe('Họp kế hoạch 🚀 tuần');
    expect(digestLines[0]?.text).toBe('Chốt giá mới');

    const briefFacts: MeetingBriefFacts = {
      empty: false,
      previous: {
        meetingId: UUID_1,
        title: 'Họp\u200b tuần\u2028trước',
        startedAt: '2026-12-01T08:00:00.000Z',
      },
      decisions: ['Dòng 1\u2028Dòng\u200b\u0007 2\u2029Dòng 3'],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
    };
    const briefText = formatMeetingBriefPrepPlainText(briefFacts, {
      locale: 'vi',
      meetingTitle: 'Họp\u202e chốt\u0007 đơn',
    });
    expect(briefText).toContain('Chuẩn bị cho buổi họp: Họp chốt đơn');
    expect(briefText).toContain('Họp tuần trước');
    expect(briefText).toContain('- [1] Dòng 1\n  Dòng 2\n  Dòng 3');
    expect(briefText).not.toContain('\u200b');
    expect(briefText).not.toContain('\u0007');
    expect(briefText).not.toContain('\u2028');
  });
});

describe('mobile meetings model.ts search query, debouncer, and pagination bounds (#11131)', () => {
  it('strips C0/C1/BiDi/format controls and lone surrogates, collapses whitespace, NFC-normalizes, and caps UTF-16 safely', () => {
    const poisoned =
      '  ba\u200b\u0301o\u202e\u0007\t\n  gia\uFEFF\u0301\u0085\u2028\u2029mơ\u0301i\u{E0041}\udc00\ud800  ';
    expect(normalizeMeetingSearchQuery(poisoned)).toBe('báo giá mới');
    expect(normalizeMeetingSearchQuery('  \u0000Họp   tuần\u0000 ')).toBe('Họp tuần');
    expect(normalizeMeetingSearchQuery('\u200b\u202e\u0000\u009b\t\n ')).toBe('');
    expect(normalizeMeetingSearchQuery(null as unknown as string)).toBe('');

    const overMaxEmoji = `${'a'.repeat(MEETING_SEARCH_MAX - 1)}😀tail`;
    const capped = normalizeMeetingSearchQuery(overMaxEmoji);
    expect(capped.length).toBe(MEETING_SEARCH_MAX - 1);
    expect(capped).not.toMatch(/[\ud800-\udfff]/);
  });

  it('clamps non-finite, negative, and oversized delayMs safely in createMeetingSearchDebouncer', () => {
    const scheduledDelays: number[] = [];
    const makePort = () => ({
      setTimeout: (fn: () => void, ms: number) => {
        scheduledDelays.push(ms);
        return fn as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => undefined,
    });

    const nanDebouncer = createMeetingSearchDebouncer(Number.NaN, makePort());
    nanDebouncer.schedule('chiết khấu', () => undefined);
    expect(scheduledDelays.at(-1)).toBe(MEETING_SEARCH_DEBOUNCE_MS);
    expect(Number.isFinite(scheduledDelays.at(-1))).toBe(true);

    const posInfDebouncer = createMeetingSearchDebouncer(Number.POSITIVE_INFINITY, makePort());
    posInfDebouncer.schedule('chiết khấu', () => undefined);
    expect(scheduledDelays.at(-1)).toBe(MEETING_SEARCH_DEBOUNCE_MS);

    const negInfDebouncer = createMeetingSearchDebouncer(Number.NEGATIVE_INFINITY, makePort());
    negInfDebouncer.schedule('chiết khấu', () => undefined);
    expect(scheduledDelays.at(-1)).toBe(MEETING_SEARCH_DEBOUNCE_MS);

    const hugeDebouncer = createMeetingSearchDebouncer(999_999, makePort());
    hugeDebouncer.schedule('chiết khấu', () => undefined);
    expect(scheduledDelays.at(-1)).toBe(60_000);

    const firedImmediate: string[] = [];
    const negDebouncer = createMeetingSearchDebouncer(-50, makePort());
    const countBefore = scheduledDelays.length;
    negDebouncer.schedule('  chiết   khấu ', (q) => firedImmediate.push(q));
    expect(scheduledDelays.length).toBe(countBefore);
    expect(firedImmediate).toEqual(['chiết khấu']);
  });

  it('guards NaN, Infinity, and negative bounds in buildTranscriptSearchInput, buildMeetingListInput, and nextTranscriptSearchOffset', () => {
    expect(
      buildTranscriptSearchInput({
        q: 'chiết khấu',
        limit: Number.NaN,
        offset: Number.NaN,
      }),
    ).toEqual({
      q: 'chiết khấu',
      limit: MEETING_SEARCH_PAGE_LIMIT,
      offset: 0,
    });

    expect(
      buildTranscriptSearchInput({
        q: 'chiết khấu',
        limit: Number.POSITIVE_INFINITY,
        offset: Number.NEGATIVE_INFINITY,
      }),
    ).toEqual({
      q: 'chiết khấu',
      limit: MEETING_SEARCH_PAGE_LIMIT,
      offset: 0,
    });

    expect(
      buildTranscriptSearchInput({
        q: 'chiết khấu',
        limit: -10,
        offset: -20,
      }),
    ).toEqual({
      q: 'chiết khấu',
      limit: 1,
      offset: 0,
    });

    expect(
      buildTranscriptSearchInput({
        q: 'chiết khấu',
        limit: 999,
        offset: 999,
      }),
    ).toEqual({
      q: 'chiết khấu',
      limit: MEETING_SEARCH_PAGE_MAX,
      offset: MEETING_SEARCH_HITS_MAX,
    });

    expect(buildMeetingListInput({ limit: Number.NaN })).toEqual({ limit: MEETINGS_PAGE_LIMIT });
    expect(buildMeetingListInput({ limit: Number.POSITIVE_INFINITY })).toEqual({
      limit: MEETINGS_PAGE_LIMIT,
    });
    expect(buildMeetingListInput({ limit: Number.NEGATIVE_INFINITY })).toEqual({
      limit: MEETINGS_PAGE_LIMIT,
    });
    expect(buildMeetingListInput({ limit: -5 })).toEqual({ limit: 1 });
    expect(buildMeetingListInput({ limit: 0 })).toEqual({ limit: 1 });
    expect(buildMeetingListInput({ limit: 999 })).toEqual({ limit: 200 });

    const page = { hits: [makeSearchHit(UUID_1), makeSearchHit(UUID_2)], hasMore: true, capped: false };
    expect(nextTranscriptSearchOffset(Number.NaN, page)).toBeUndefined();
    expect(nextTranscriptSearchOffset(Number.POSITIVE_INFINITY, page)).toBeUndefined();
    expect(nextTranscriptSearchOffset(Number.NEGATIVE_INFINITY, page)).toBeUndefined();
    expect(nextTranscriptSearchOffset(-5, page)).toBe(2);
    expect(nextTranscriptSearchOffset(1.9, page)).toBe(3);
    expect(nextTranscriptSearchOffset(MEETING_SEARCH_HITS_MAX - 2, page)).toBeUndefined();
  });
});

describe('mobile meetings model.ts sanitizeAgendaNext hardening (#11131)', () => {
  it('accepts strict ISO timestamps with endsAt >= startsAt and rejects loose, impossible, or inverted timestamps', () => {
    const result = sanitizeAgendaNext({
      enabled: true,
      events: [
        {
          id: UUID_1,
          title: 'Họp đầu tuần',
          startsAt: '2026-12-08T08:00:00.000Z',
          endsAt: '2026-12-08T09:00:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: UUID_2,
          title: 'Họp năm nhuận cùng múi giờ',
          startsAt: '2024-02-29T15:00:00+07:00',
          endsAt: '2024-02-29T15:00:00+07:00',
          joinHost: 'zoom.us',
        },
        // Loose Date.parse-accepted non-ISO strings
        {
          id: UUID_3,
          title: 'Loose English date',
          startsAt: 'Dec 8, 2026',
          endsAt: 'Dec 8, 2026',
          joinHost: null,
        },
        {
          title: 'Date only without time',
          startsAt: '2026-12-08',
          endsAt: '2026-12-09',
          joinHost: null,
        },
        {
          title: 'Missing timezone offset',
          startsAt: '2026-12-08T08:00:00',
          endsAt: '2026-12-08T09:00:00',
          joinHost: null,
        },
        // Impossible Gregorian dates that Date.parse would silently roll over
        {
          title: 'Impossible Feb 30',
          startsAt: '2026-02-30T08:00:00Z',
          endsAt: '2026-02-30T09:00:00Z',
          joinHost: null,
        },
        {
          title: 'Non-leap Feb 29',
          startsAt: '2025-02-29T08:00:00Z',
          endsAt: '2025-02-29T09:00:00Z',
          joinHost: null,
        },
        {
          title: 'Year 0000',
          startsAt: '0000-01-01T08:00:00Z',
          endsAt: '0000-01-01T09:00:00Z',
          joinHost: null,
        },
        {
          title: 'Invalid offset',
          startsAt: '2026-12-08T08:00:00+25:00',
          endsAt: '2026-12-08T09:00:00+25:00',
          joinHost: null,
        },
        // Inverted ranges (same tz, cross-tz, and sub-millisecond)
        {
          title: 'Inverted same tz',
          startsAt: '2026-12-08T10:00:00Z',
          endsAt: '2026-12-08T09:00:00Z',
          joinHost: null,
        },
        {
          title: 'Inverted cross tz',
          startsAt: '2026-12-08T09:00:00Z',
          endsAt: '2026-12-08T15:30:00+07:00',
          joinHost: null,
        },
        {
          title: 'Inverted sub-millisecond',
          startsAt: '2026-12-08T08:00:00.000900Z',
          endsAt: '2026-12-08T08:00:00.000100Z',
          joinHost: null,
        },
      ],
    });

    expect(result).toEqual({
      enabled: true,
      events: [
        {
          id: UUID_1,
          title: 'Họp đầu tuần',
          startsAt: '2026-12-08T08:00:00.000Z',
          endsAt: '2026-12-08T09:00:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: UUID_2,
          title: 'Họp năm nhuận cùng múi giờ',
          startsAt: '2024-02-29T15:00:00+07:00',
          endsAt: '2024-02-29T15:00:00+07:00',
          joinHost: 'zoom.us',
        },
      ],
    });
  });

  it('slices joinHost UTF-16 safely at 100 code units without splitting surrogate pairs and strips controls', () => {
    const result = sanitizeAgendaNext({
      enabled: true,
      events: [
        {
          id: UUID_1,
          title: 'Surrogate joinHost',
          startsAt: '2026-12-08T08:00:00Z',
          endsAt: '2026-12-08T09:00:00Z',
          joinHost: `${'a'.repeat(99)}😀.example.com`,
        },
        {
          id: UUID_2,
          title: 'Control-only joinHost',
          startsAt: '2026-12-08T08:00:00Z',
          endsAt: '2026-12-08T09:00:00Z',
          joinHost: '\u0007\u200b\u202e   ',
        },
        {
          id: UUID_3,
          title: 'BiDi-poisoned joinHost',
          startsAt: '2026-12-08T08:00:00Z',
          endsAt: '2026-12-08T09:00:00Z',
          joinHost: 'meet\u200b.google\u202e.com\u0007',
        },
      ],
    });

    expect(result?.events).toHaveLength(3);
    expect(result?.events[0]?.joinHost).toBe('a'.repeat(99));
    expect(result?.events[0]?.joinHost).not.toMatch(/[\ud800-\udfff]/);
    expect(result?.events[1]?.joinHost).toBeNull();
    expect(result?.events[2]?.joinHost).toBe('meet.google.com');
  });
});
