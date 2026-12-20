// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for hardened meeting-insights-workbench helpers (#10687):
// complete Unicode sanitization + Vietnamese NFD->NFC normalization, resilient clipboard fallback,
// NaN/Infinity/negative-safe member sorting, search summary/grouping/quote invariants,
// and finite metric bounds + timestamp deduplication for trackers and weekly load summaries.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoadMember, LoadSeries, LoadWeek, MeetingSearchHit, TrackerHits, TrackerWeek, TranscriptSegment } from '@ludy/kernel-contract';
import {
  copyInsightsText,
  filterSearchHits,
  filterTrackerTerms,
  formatMeetingTrackerHits,
  formatSearchQuote,
  formatWeeklyLoadSummary,
  formatWeeklyTrackerReport,
  groupSearchHitsByMeeting,
  sortLoadMembers,
  summarizeSearchHits,
} from '../src/lib/meeting-insights-workbench.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000010681';
const MEETING_2 = '00000000-0000-4000-8000-000000010682';
const SEG_1 = '10000000-0000-4000-8000-000000010681';
const TERM_1 = '20000000-0000-4000-8000-000000010681';
const USER_1 = '30000000-0000-4000-8000-000000010681';
const USER_2 = '30000000-0000-4000-8000-000000010682';
const SERIES_1 = '40000000-0000-4000-8000-000000010681';

const clock = (seconds: number): string => {
  const safe = Math.max(0, Math.floor(seconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
};

const makeHit = (overrides: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_1,
  meetingTitle: 'Họp báo giá Q1',
  heldAt: '2026-12-10T03:00:00.000Z',
  segmentId: SEG_1,
  startSeconds: 72,
  speakerLabel: 'Chị Lan',
  text: 'Chốt giá ưu đãi',
  stage: 'published',
  ...overrides,
});

const makeSeries = (overrides: Partial<LoadSeries> = {}): LoadSeries => ({
  seriesId: SERIES_1,
  latestMeetingId: MEETING_1,
  title: 'Giao ban tuần',
  meetings: 4,
  averageMinutes: 30,
  soloMeetings: 2,
  withMinutes: 1,
  openItems: [3, 3],
  signals: ['few_people'],
  ...overrides,
});

describe('meeting-insights-workbench Unicode sanitization and NFC normalization (#10687)', () => {
  it('strips Cc, Cf, zero-width, line/paragraph separators, Unicode tags, lone surrogates, and normalizes Vietnamese NFD to NFC in quotes and groups', () => {
    const nfdTitle = 'Họp báo giá'.normalize('NFD');
    const nfdSpeaker = 'Chị Lan'.normalize('NFD');
    const nfdLine = 'Thống nhất chiết khấu'.normalize('NFD');
    const obfuscatedUuid = `${MEETING_1.slice(0, 9)}\u200B${MEETING_1.slice(9)}`;
    const dirtyHit = makeHit({
      meetingTitle: `${nfdTitle}\u200B\u200C\u200D\u2060\uFEFF\u00AD\u{E0001}\u{E0041}\uDC00\uD800  (${obfuscatedUuid})`,
      speakerLabel: `\u202E${nfdSpeaker}\u2066\u061C\u0007\uDC00`,
      text: `${nfdLine}\u2028cho\u2029quý\u0000\t1  📌`,
    });

    const quote = formatSearchQuote(dirtyHit, clock);
    expect(quote).toBe('Họp báo giá [1:12] Chị Lan: Thống nhất chiết khấu cho quý 1 📌');
    expect(quote).toBe(quote.normalize('NFC'));
    expect(quote).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u);
    expect(quote).not.toContain(MEETING_1);

    const groups = groupSearchHitsByMeeting([dirtyHit]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.meetingTitle).toBe('Họp báo giá');
    expect(groups[0]?.meetingTitle).toBe('Họp báo giá'.normalize('NFC'));
  });

  it('normalizes NFD and strips invisible/tag/surrogate characters across tracker reports and weekly load summaries', () => {
    const nfdTerm = 'Chiết khấu'.normalize('NFD');
    const nfdMeeting = 'Họp khách hàng'.normalize('NFD');
    const report = formatWeeklyTrackerReport(
      { cut: true },
      [
        {
          id: TERM_1,
          term: `${nfdTerm}\u200B\u{E0001}\uD800`,
          count: 2,
          meetings: [{ meetingId: MEETING_1, title: `${nfdMeeting}\u2028mới\uFEFF\u00AD`, count: 2 }],
          moreMeetings: 0,
        },
      ],
      {
        title: 'Từ khóa'.normalize('NFD') + '\u2060',
        range: 'Tuần này\u202907/12',
        times: (n) => `${n} lần`,
        inMeeting: (n) => `${n} lần`,
        moreMeetings: (n) => `và ${n} cuộc họp nữa`,
        cut: 'Còn thêm\u200C',
      },
    );
    expect(report).toContain('Từ khóa\nTuần này 07/12');
    expect(report).toContain('- Chiết khấu (2 lần)');
    expect(report).toContain('* Họp khách hàng mới (2 lần)');
    expect(report).toContain('Còn thêm');
    expect(report).toBe(report.normalize('NFC'));
    expect(report).not.toMatch(/[\p{Cf}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u);

    const summary = formatWeeklyLoadSummary(
      {
        meetings: 2,
        personMinutes: 90,
        members: [{ userId: USER_1, meetings: 2, minutes: 90 }],
        series: [makeSeries({ title: `${nfdMeeting}\u200B\u{E0001}\uDC00` })],
        seriesCut: false,
        readCut: false,
      },
      {
        sortBy: 'minutes',
        memberNameOf: () => 'Chị Lan'.normalize('NFD') + '\u200B\uD800',
        formatDuration: (m) => `${m} phút`,
        formatSignal: (_s, sig) => `${sig}\u2028ok`,
        labels: {
          title: 'Thời gian họp'.normalize('NFD'),
          range: 'Tuần này',
          total: 'Cả nhóm',
          meetingsCount: (n) => `${n} cuộc họp`,
          someone: 'Một thành viên',
          noMembers: 'Không có',
          trimTitle: 'Có thể bớt',
          trimNone: 'Chưa có',
          trimCount: (s) => `${s.meetings} cuộc họp`,
          seriesCut: 'Cắt bớt',
          readCut: 'Thiếu số liệu',
        },
      },
    );
    expect(summary).toContain('- Chị Lan: 2 cuộc họp, 90 phút');
    expect(summary).toContain('- Họp khách hàng (4 cuộc họp)');
    expect(summary).toContain('* few_people ok');
    expect(summary).toBe(summary.normalize('NFC'));
    expect(summary).not.toMatch(/[\p{Cf}\p{Cs}\u2028\u2029\u{E0000}-\u{E007F}]/u);
  });
});

describe('copyInsightsText resilient clipboard fallback (#10687)', () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

  function restoreGlobals(): void {
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    if (originalDocument) {
      Object.defineProperty(globalThis, 'document', originalDocument);
    } else {
      Reflect.deleteProperty(globalThis, 'document');
    }
  }

  function installFakeExecCommandDocument(execResult: boolean) {
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const previousFocus = vi.fn();
    const textareaFocus = vi.fn();
    const textareaSelect = vi.fn();
    const setAttribute = vi.fn();
    const createdTextarea = {
      value: '',
      setAttribute,
      style: { position: '', left: '', top: '' },
      focus: textareaFocus,
      select: textareaSelect,
    };
    const execCommand = vi.fn(() => execResult);
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        activeElement: { focus: previousFocus },
        body: {
          appendChild: (node: unknown) => {
            appended.push(node);
            return node;
          },
          removeChild: (node: unknown) => {
            removed.push(node);
            return node;
          },
        },
        createElement: vi.fn(() => createdTextarea),
        execCommand,
      },
    });
    return { appended, removed, previousFocus, textareaFocus, textareaSelect, setAttribute, createdTextarea, execCommand };
  }

  afterEach(() => {
    restoreGlobals();
  });

  it('rejects non-string, empty, whitespace-only, and invisible-only text immediately without calling clipboard or execCommand', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    const doc = installFakeExecCommandDocument(true);

    expect(await copyInsightsText('')).toBe(false);
    expect(await copyInsightsText('   \t\n\r  ')).toBe(false);
    expect(await copyInsightsText('\u200B\u2060\uFEFF\u00AD\u2028\u2029\u{E0001}\uD800')).toBe(false);
    expect(await copyInsightsText(null as unknown as string)).toBe(false);
    expect(await copyInsightsText(undefined as unknown as string)).toBe(false);
    expect(await copyInsightsText(42 as unknown as string)).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(doc.execCommand).not.toHaveBeenCalled();
  });

  it('uses navigator.clipboard.writeText once and succeeds without touching execCommand', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    const doc = installFakeExecCommandDocument(true);

    expect(await copyInsightsText('Báo giá tuần\n- giá (2 lần)')).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('Báo giá tuần\n- giá (2 lần)');
    expect(doc.execCommand).not.toHaveBeenCalled();
  });

  it('falls back to execCommand when clipboard.writeText rejects without double-invoking writeText', async () => {
    const writeText = vi.fn(async () => {
      throw new Error('NotAllowedError');
    });
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    const doc = installFakeExecCommandDocument(true);

    expect(await copyInsightsText('Chốt giá')).toBe(true);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(doc.execCommand).toHaveBeenCalledTimes(1);
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
    expect(doc.createdTextarea.value).toBe('Chốt giá');
    expect(doc.setAttribute).toHaveBeenCalledWith('readonly', '');
    expect(doc.textareaFocus).toHaveBeenCalledTimes(1);
    expect(doc.textareaSelect).toHaveBeenCalledTimes(1);
    expect(doc.appended).toHaveLength(1);
    expect(doc.removed).toHaveLength(1);
    expect(doc.previousFocus).toHaveBeenCalledTimes(1);
  });

  it('survives a throwing navigator.clipboard getter (sandboxed frame SecurityError) and falls back cleanly', async () => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        get clipboard() {
          throw new Error('SecurityError');
        },
      },
    });
    const doc = installFakeExecCommandDocument(true);

    expect(await copyInsightsText('Nội dung họp')).toBe(true);
    expect(doc.execCommand).toHaveBeenCalledTimes(1);

    installFakeExecCommandDocument(false);
    expect(await copyInsightsText('Nội dung họp')).toBe(false);

    Reflect.deleteProperty(globalThis, 'document');
    expect(await copyInsightsText('Nội dung họp')).toBe(false);
  });
});

describe('sortLoadMembers NaN/Infinity/negative safety (#10687)', () => {
  it('produces a deterministic total order with NaN, Infinity, negative values, null entries, and throwing labelOf', () => {
    const rawMembers = [
      null,
      { userId: 'u-nan', meetings: Number.NaN, minutes: Number.NaN },
      { userId: 'u-inf', meetings: Number.POSITIVE_INFINITY, minutes: Number.POSITIVE_INFINITY },
      { userId: 'u-neg', meetings: -5, minutes: -120 },
      { userId: 'u-valid-low', meetings: 1, minutes: 30 },
      { userId: 'u-valid-high', meetings: 4, minutes: 120 },
      undefined,
    ] as unknown as LoadMember[];

    const labelOf = (id: string): string => {
      if (id === 'u-nan') throw new Error('label boom');
      if (id === 'u-inf') return 'Bình';
      if (id === 'u-neg') return 'An';
      return id;
    };

    const byMinutes = sortLoadMembers(rawMembers, 'minutes', labelOf);
    expect(byMinutes.map((m) => m.userId)).toEqual(['u-valid-high', 'u-valid-low', 'u-nan', 'u-neg', 'u-inf']);

    const byMeetings = sortLoadMembers(rawMembers, 'meetings', labelOf);
    expect(byMeetings.map((m) => m.userId)).toEqual(['u-valid-high', 'u-valid-low', 'u-nan', 'u-neg', 'u-inf']);

    // Reversed input order produces the exact same sorted order for distinct keys/labels.
    const reversed = [...rawMembers].reverse();
    expect(sortLoadMembers(reversed, 'minutes', labelOf).map((m) => m.userId)).toEqual([
      'u-valid-high',
      'u-valid-low',
      'u-nan',
      'u-neg',
      'u-inf',
    ]);

    expect(sortLoadMembers(null as unknown as LoadMember[], 'minutes')).toEqual([]);
  });
});

describe('search summary, grouping, and quote edge-case hardening (#10687)', () => {
  it('summarizeSearchHits ignores null entries, empty meetingIds, and unknown stages so all === published + draft', () => {
    const hits = [
      null,
      makeHit({ meetingId: MEETING_1, stage: 'published' }),
      makeHit({ meetingId: `  ${MEETING_1}  `, stage: 'draft' }),
      makeHit({ meetingId: '   ', stage: 'published' }),
      makeHit({ meetingId: '', stage: 'draft' }),
      makeHit({ meetingId: MEETING_2, stage: 'archived' as unknown as MeetingSearchHit['stage'] }),
      undefined,
    ] as unknown as MeetingSearchHit[];

    const summary = summarizeSearchHits(hits);
    expect(summary).toEqual({
      counts: { all: 4, published: 2, draft: 2 },
      meetingCount: 1,
    });
    expect(summary.counts.all).toBe(summary.counts.published + summary.counts.draft);
    expect(summarizeSearchHits(null as unknown as MeetingSearchHit[])).toEqual({
      counts: { all: 0, published: 0, draft: 0 },
      meetingCount: 0,
    });
    expect(filterSearchHits(hits, 'all')).toHaveLength(4);
    expect(filterSearchHits(hits, 'published')).toHaveLength(2);
    expect(filterSearchHits(hits, 'draft')).toHaveLength(2);
    expect(filterSearchHits(null as unknown as MeetingSearchHit[], 'all')).toEqual([]);
  });

  it('groupSearchHitsByMeeting skips null entries and empty/whitespace meetingIds while sanitizing titles', () => {
    const hits = [
      null,
      makeHit({ meetingId: '', meetingTitle: 'Ignored empty' }),
      makeHit({ meetingId: '   ', meetingTitle: 'Ignored spaces' }),
      makeHit({ meetingId: ` ${MEETING_1} `, meetingTitle: `\u202E ${MEETING_1}` }),
      makeHit({ meetingId: MEETING_1, meetingTitle: 'Họp báo giá\u200B'.normalize('NFD') }),
      makeHit({ meetingId: MEETING_2, meetingTitle: `Họp tuần\u{E0001} (${MEETING_2})` }),
    ] as unknown as MeetingSearchHit[];

    const groups = groupSearchHitsByMeeting(hits);
    expect(groups.map((g) => ({ id: g.meetingId, title: g.meetingTitle, count: g.hits.length }))).toEqual([
      { id: MEETING_1, title: 'Họp báo giá', count: 2 },
      { id: MEETING_2, title: 'Họp tuần', count: 1 },
    ]);
    expect(groupSearchHitsByMeeting(null as unknown as MeetingSearchHit[])).toEqual([]);
  });

  it('formatSearchQuote clamps NaN, Infinity, and negative startSeconds to 0 before calling formatTime', () => {
    const seen: number[] = [];
    const spyClock = (seconds: number): string => {
      seen.push(seconds);
      return clock(seconds);
    };

    expect(formatSearchQuote(makeHit({ startSeconds: Number.NaN }), spyClock)).toBe('Họp báo giá Q1 [0:00] Chị Lan: Chốt giá ưu đãi');
    expect(formatSearchQuote(makeHit({ startSeconds: Number.POSITIVE_INFINITY }), spyClock)).toBe('Họp báo giá Q1 [0:00] Chị Lan: Chốt giá ưu đãi');
    expect(formatSearchQuote(makeHit({ startSeconds: -42 }), spyClock)).toBe('Họp báo giá Q1 [0:00] Chị Lan: Chốt giá ưu đãi');
    expect(formatSearchQuote(makeHit({ startSeconds: -0 }), spyClock)).toBe('Họp báo giá Q1 [0:00] Chị Lan: Chốt giá ưu đãi');
    expect(formatSearchQuote(makeHit({ startSeconds: 65 }), spyClock)).toBe('Họp báo giá Q1 [1:05] Chị Lan: Chốt giá ưu đãi');
    expect(seen).toEqual([0, 0, 0, 0, 65]);
    expect(Object.is(seen[3], 0)).toBe(true);

    expect(formatSearchQuote(null as unknown as MeetingSearchHit, spyClock)).toBe('');
    expect(
      formatSearchQuote(makeHit(), () => {
        throw new Error('clock boom');
      }),
    ).toBe('Họp báo giá Q1 Chị Lan: Chốt giá ưu đãi');
  });
});

describe('tracker and weekly load finite bounds and timestamp deduplication (#10687)', () => {
  it('filters tracker terms across invisible Unicode characters and null entries safely', () => {
    const items = [null, { term: 'Đa\u0323i Viê\u0323t\u200B' }, { term: 'giá' }] as unknown as Array<{ term: string }>;
    expect(filterTrackerTerms(items, 'dai\u2060 viet')).toHaveLength(1);
    expect(filterTrackerTerms(null as unknown as Array<{ term: string }>, 'gia')).toEqual([]);
  });

  it('formatMeetingTrackerHits rejects negative/NaN targets and segments, clamps count, and deduplicates normalized seconds', () => {
    const segments: Array<Pick<TranscriptSegment, 'startSeconds' | 'speakerLabel' | 'text'>> = [
      { startSeconds: -5, speakerLabel: 'Wrong Neg', text: 'Should never match second 0' },
      { startSeconds: Number.NaN, speakerLabel: 'Wrong NaN', text: 'Should never match second 0' },
      { startSeconds: Number.POSITIVE_INFINITY, speakerLabel: 'Wrong Inf', text: 'Should never match' },
      { startSeconds: 12.6, speakerLabel: 'Chị Lan', text: 'Cần xem lại giá gói năm.' },
    ];
    const hits = [
      null,
      {
        id: TERM_1,
        term: 'giá',
        count: Number.NaN,
        seconds: [-10, Number.NaN, Number.POSITIVE_INFINITY, 0, 12, 12.4, 12.9, 12],
        more: false,
      },
    ] as unknown as TrackerHits['hits'];

    const formatted = formatMeetingTrackerHits(hits, segments, clock, {
      title: 'Từ khóa',
      times: (n) => `${n} lần`,
      more: 'và các dòng khác',
    });

    expect(formatted).toContain('- giá (0 lần)');
    expect(formatted).not.toContain('NaN');
    expect(formatted).not.toContain('Infinity');
    expect(formatted).not.toContain('Wrong Neg');
    expect(formatted).not.toContain('Wrong NaN');
    expect(formatted).not.toContain('Wrong Inf');
    // Second 0 has no valid segment at 0, so it falls back to [0:00]; second 12 matches once despite 4 duplicate inputs.
    expect(formatted).toContain('  [0:12] Chị Lan: Cần xem lại giá gói năm.');
    expect(formatted.split('[0:12]').length - 1).toBe(1);
    expect(formatted).toContain('  [0:00]');
  });

  it('formatWeeklyTrackerReport clamps entry.count, meeting.count, and entry.moreMeetings to finite non-negative integers', () => {
    const terms = [
      null,
      {
        id: TERM_1,
        term: 'giá',
        count: Number.POSITIVE_INFINITY,
        meetings: [
          null,
          { meetingId: MEETING_1, title: 'Họp A', count: -4 },
          { meetingId: MEETING_2, title: 'Họp B', count: Number.NaN },
        ],
        moreMeetings: Number.POSITIVE_INFINITY,
      },
      {
        id: '20000000-0000-4000-8000-000000010682',
        term: 'hợp đồng',
        count: 3.9,
        meetings: [{ meetingId: MEETING_1, title: 'Họp C', count: 2.8 }],
        moreMeetings: -2,
      },
    ] as unknown as TrackerWeek['terms'];

    const report = formatWeeklyTrackerReport({ cut: false }, terms, {
      title: 'Báo cáo từ khóa',
      range: 'Tuần này',
      times: (n) => `${n} lần`,
      inMeeting: (n) => `${n} lần`,
      moreMeetings: (n) => `và ${n} cuộc họp nữa`,
      cut: 'Cắt bớt',
    });

    expect(report).toContain('- giá (0 lần)');
    expect(report).toContain('  * Họp A (0 lần)');
    expect(report).toContain('  * Họp B (0 lần)');
    expect(report).toContain('- hợp đồng (3 lần)');
    expect(report).toContain('  * Họp C (2 lần)');
    expect(report).not.toContain('Infinity');
    expect(report).not.toContain('NaN');
    expect(report).not.toContain('cuộc họp nữa');
  });

  it('formatWeeklyLoadSummary clamps non-finite/negative metrics and guards non-array/null series and signals', () => {
    const malformedWeek = {
      meetings: Number.POSITIVE_INFINITY,
      personMinutes: -90,
      members: [
        null,
        { userId: USER_1, meetings: Number.NaN, minutes: Number.POSITIVE_INFINITY },
        { userId: USER_2, meetings: -3, minutes: 45.7 },
      ],
      series: [
        null,
        makeSeries({
          title: 'Giao ban A',
          meetings: Number.NaN,
          averageMinutes: Number.POSITIVE_INFINITY,
          soloMeetings: -1,
          withMinutes: Number.NaN,
          openItems: [Number.NaN, -2],
          signals: null as unknown as LoadSeries['signals'],
        }),
        makeSeries({
          title: 'Giao ban B',
          meetings: 5,
          averageMinutes: 40,
          signals: [null, 'few_people', undefined, '   '] as unknown as LoadSeries['signals'],
        }),
      ],
      seriesCut: false,
      readCut: false,
    } as unknown as Pick<LoadWeek, 'meetings' | 'personMinutes' | 'members' | 'series' | 'seriesCut' | 'readCut'>;

    const summary = formatWeeklyLoadSummary(malformedWeek, {
      sortBy: 'minutes',
      memberNameOf: (id) => {
        if (id === USER_1) throw new Error('lookup failed');
        return 'Anh Hùng';
      },
      formatDuration: (m) => `${m} phút`,
      formatSignal: (_s, sig) => `Lý do ${sig}`,
      labels: {
        title: 'Thời gian họp',
        range: 'Tuần này',
        total: 'Cả nhóm',
        meetingsCount: (n) => `${n} cuộc họp`,
        someone: 'Một thành viên',
        noMembers: 'Không có',
        trimTitle: 'Họp lặp lại',
        trimNone: 'Chưa có',
        trimCount: (s) => `${s.meetings} cuộc họp, TB ${s.averageMinutes} phút`,
        seriesCut: 'Cắt nhóm',
        readCut: 'Thiếu dữ liệu',
      },
    });

    expect(summary).toContain('Cả nhóm: 0 cuộc họp, 0 phút');
    expect(summary).toContain('- Anh Hùng: 0 cuộc họp, 45 phút');
    expect(summary).toContain('- Một thành viên: 0 cuộc họp, 0 phút');
    expect(summary).toContain('- Giao ban A (0 cuộc họp, TB 0 phút)');
    expect(summary).toContain('- Giao ban B (5 cuộc họp, TB 40 phút)');
    expect(summary).toContain('  * Lý do few_people');
    expect(summary).not.toContain('Infinity');
    expect(summary).not.toContain('NaN');
    expect(summary).not.toContain('-90');
    expect(summary).not.toContain('-3');
  });
});
