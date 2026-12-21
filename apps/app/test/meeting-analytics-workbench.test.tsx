// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Meeting Detail Chapters, Speaker Analytics & Reader Catch-Up
// Workbench (#9766): chapter duration spans, diacritic-insensitive chapter quick-filter (>= 4 chapters) with
// IME-safe Escape clear and empty-filter reset, timestamped TOC copy, factual Talk-Time & Speaking-Style
// client-side sort toggles and plain-text copy (zero scoring/judgment, zero raw UUIDs), Vietnam UTC+7 catch-up
// urgency badges & AI-off/Vy checklist copy, meetingId state resets, >= 44px phone touch targets, and vi/en parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  vietnamToday,
  type CatchUpAnswer,
  type CatchUpStatus,
  type Chapter,
  type Chapters,
  type SpeakerFigure,
  type SpeakerStyle,
  type SpeakingStyle,
  type Transcript,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  classifyCatchUpUrgency,
  computeChapterSpans,
  copyAnalyticsText,
  filterChapters,
  formatCatchUpChecklist,
  formatChapterSpan,
  formatChaptersToc,
  formatSpeakingStyleSummary,
  formatTalkTimeSummary,
  isValidIsoDay,
  sanitizeInlineText,
  sortSpeakingStyleSpeakers,
  sortTalkTimeSpeakers,
  transcriptDurationSeconds,
} from '../src/lib/meeting-analytics-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009761';
const MEETING_2 = '00000000-0000-4000-8000-000000009762';
const CHAP_1 = '10000000-0000-4000-8000-000000009761';
const CHAP_2 = '10000000-0000-4000-8000-000000009762';
const CHAP_3 = '10000000-0000-4000-8000-000000009763';
const CHAP_4 = '10000000-0000-4000-8000-000000009764';
const CHAP_5 = '10000000-0000-4000-8000-000000009765';
const ITEM_1 = '20000000-0000-4000-8000-000000009761';
const ITEM_2 = '20000000-0000-4000-8000-000000009762';
const ITEM_3 = '20000000-0000-4000-8000-000000009763';
const TASK_1 = '30000000-0000-4000-8000-000000009761';
const USER_UUID = '40000000-0000-4000-8000-000000009761';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  queryFetches: [] as string[],
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  catchUpWriteImpl: null as ((input: unknown) => Promise<CatchUpAnswer>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const inputKey = opts?.input ? JSON.stringify(opts.input) : '';
            const key = inputKey ? [...path, inputKey] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                state.queryFetches.push(route);
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            state.mutationCalls.push({ route, input });
            if (route === 'meetings.catchUp.write' && state.catchUpWriteImpl) {
              return state.catchUpWriteImpl(input);
            }
            return Promise.reject(new Error(`unexpected mutation: ${route}`));
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return () => path;
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    number: (n: number) => String(n),
    aiAmount: (v: string) => v,
  }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingChapters } = await import('../src/components/meeting-chapters.tsx');
const { MeetingTalkTime } = await import('../src/components/meeting-talk-time.tsx');
const { MeetingSpeakingStyle } = await import('../src/components/meeting-speaking-style.tsx');
const { MeetingCatchUp } = await import('../src/components/meeting-catch-up.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function seedRoute(path: string[], input: Record<string, unknown>, data: unknown): void {
  state.client.setQueryData([...path, JSON.stringify(input)], data);
}

const makeChapter = (id: string, position: number, title: string, startSeconds: number): Chapter => ({
  id,
  position,
  title,
  startSeconds,
  tainted: false,
});

const FOUR_CHAPTERS: Chapter[] = [
  makeChapter(CHAP_1, 1, 'Mở đầu', 0),
  makeChapter(CHAP_2, 2, 'Báo giá Đợt 1', 300),
  makeChapter(CHAP_3, 3, 'Kế hoạch giao hàng', 900),
  makeChapter(CHAP_4, 4, `Chốt điều khoản\u202E (${MEETING_1})`, 3725),
];

const SECOND_MEETING_CHAPTERS: Chapter[] = [
  makeChapter(CHAP_5, 1, 'Tổng kết quý', 0),
  makeChapter(CHAP_2, 2, 'Ngân sách mới', 120),
  makeChapter(CHAP_3, 3, 'Nhân sự', 420),
  makeChapter(CHAP_4, 4, 'Hỏi đáp', 720),
];

const makeSegment = (
  id: string,
  speakerLabel: string,
  startSeconds: number,
  endSeconds: number,
  text: string,
): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds,
  speakerLabel,
  text,
  stage: 'published',
  corrected: false,
  source: 'ludy',
});

const TALK_TRANSCRIPT_1: Transcript = {
  meetingId: MEETING_1,
  isRecorder: false,
  stage: 'published',
  segments: [
    // Chị Lan: 180s talk, 1 turn, 1 question
    makeSegment('s1', 'Chị Lan', 0, 180, 'Chị gửi báo giá rồi đúng không?'),
    // Anh Hùng: 90s talk, 3 turns, 3 questions
    makeSegment('s2', 'Anh Hùng', 180, 210, 'Bên đó chốt chưa?'),
    makeSegment('s3', 'Chị Mai', 210, 240, 'Đang chờ xác nhận.'),
    makeSegment('s4', 'Anh Hùng', 240, 270, 'Bao nhiêu ngày giao hàng?'),
    makeSegment('s5', 'Chị Mai', 270, 300, 'Khoảng ba ngày.'),
    makeSegment('s6', 'Anh Hùng', 300, 330, 'Còn chiết khấu thì sao?'),
    // Chị Mai: 60s talk total (2 turns, 0 questions), plus one UUID-named speaker to verify scrubbing
    makeSegment('s7', USER_UUID, 330, 360, 'Đã ghi nhận.'),
  ],
};

const TALK_TRANSCRIPT_2: Transcript = {
  meetingId: MEETING_2,
  isRecorder: false,
  stage: 'published',
  segments: [
    makeSegment('t1', 'Anh Dũng', 0, 120, 'Bắt đầu buổi họp.'),
    makeSegment('t2', 'Chị Hoa', 120, 180, 'Hôm nay chốt mấy việc?'),
  ],
};

const makeStyle = (speaker: string, over: Partial<SpeakerStyle> = {}): SpeakerStyle => ({
  speaker,
  seconds: 120,
  words: 240,
  wordsPerMinute: 120,
  fillerWords: 6,
  fillerShare: 6 / 240,
  fillerTop: [{ word: 'ờ', count: 4 }],
  longestStretchSeconds: 45,
  ...over,
});

const STYLE_DATA_1: SpeakingStyle = {
  meetingId: MEETING_1,
  stage: 'published',
  speakers: [
    makeStyle('Chị Lan', {
      wordsPerMinute: 145,
      fillerWords: 2,
      fillerShare: 0.01,
      fillerTop: [{ word: 'à', count: 2 }],
      longestStretchSeconds: 60,
    }),
    makeStyle('Anh Hùng', {
      wordsPerMinute: 105,
      fillerWords: 12,
      fillerShare: 0.08,
      fillerTop: [
        { word: 'ờ', count: 7 },
        { word: 'kiểu như', count: 5 },
      ],
      longestStretchSeconds: 185,
    }),
    makeStyle(USER_UUID, {
      seconds: 25,
      words: 30,
      wordsPerMinute: null,
      fillerWords: 1,
      fillerShare: 0.033,
      fillerTop: [{ word: 'ừm', count: 1 }],
      longestStretchSeconds: 20,
    }),
  ],
};

const STYLE_DATA_2: SpeakingStyle = {
  meetingId: MEETING_2,
  stage: 'published',
  speakers: [
    makeStyle('Anh Dũng', { wordsPerMinute: 130, fillerWords: 1, fillerShare: 0.01, longestStretchSeconds: 50 }),
    makeStyle('Chị Hoa', { wordsPerMinute: 110, fillerWords: 5, fillerShare: 0.05, longestStretchSeconds: 95 }),
  ],
};

const CATCH_UP_STATUS_OFF: CatchUpStatus = {
  meetingId: MEETING_1,
  available: false,
  reason: 'off',
  estimate: null,
  yourItems: [
    {
      itemId: ITEM_1,
      title: `Gửi hợp đồng cho khách A\u202E ${ITEM_1}`,
      who: 'Chị Lan',
      when: 'hôm qua',
      whenDate: '2026-12-17',
      status: 'accepted',
      taskId: TASK_1,
      matchedBy: 'user_id',
    },
    {
      itemId: ITEM_2,
      title: 'Kiểm tra tồn kho kho Bắc',
      who: 'Chị Lan',
      when: 'hôm nay',
      whenDate: '2026-12-18',
      status: 'suggested',
      taskId: null,
      matchedBy: 'name',
    },
    {
      itemId: ITEM_3,
      title: 'Gửi lịch họp tuần sau',
      who: 'Chị Lan',
      when: 'tuần sau',
      whenDate: '2026-12-22',
      status: 'suggested',
      taskId: null,
      matchedBy: 'user_id',
    },
  ],
};

const CATCH_UP_STATUS_ON_M1: CatchUpStatus = {
  ...CATCH_UP_STATUS_OFF,
  available: true,
  reason: null,
  estimate: { inputTokens: 1800, outputTokens: 350, cost: '0.0042' },
};

const CATCH_UP_STATUS_ON_M2: CatchUpStatus = {
  meetingId: MEETING_2,
  available: true,
  reason: null,
  estimate: { inputTokens: 1200, outputTokens: 250, cost: null },
  yourItems: [
    {
      itemId: ITEM_3,
      title: 'Xác nhận lịch giao hàng đợt 2',
      who: 'Chị Lan',
      when: 'ngày mai',
      whenDate: '2026-12-19',
      status: 'accepted',
      taskId: null,
      matchedBy: 'user_id',
    },
  ],
};

describe('meeting-analytics-workbench pure helpers (#9766)', () => {
  it('computes chapter duration spans from next chapter start and optional meeting duration without mutating input', () => {
    const unsorted = [FOUR_CHAPTERS[2]!, FOUR_CHAPTERS[0]!, FOUR_CHAPTERS[1]!];
    const withTotal = computeChapterSpans(unsorted, 1500);
    expect(withTotal.map((c) => [c.id, c.spanSeconds])).toEqual([
      [CHAP_1, 300],
      [CHAP_2, 600],
      [CHAP_3, 600],
    ]);
    // Input array is untouched.
    expect(unsorted.map((c) => c.id)).toEqual([CHAP_3, CHAP_1, CHAP_2]);

    // Without total duration, last chapter span is null.
    const withoutTotal = computeChapterSpans(FOUR_CHAPTERS, null);
    expect(withoutTotal.map((c) => c.spanSeconds)).toEqual([300, 600, 2825, null]);

    // Transcript helper extracts max endSeconds for the requested stage.
    expect(transcriptDurationSeconds(TALK_TRANSCRIPT_1.segments, 'published')).toBe(360);
    expect(transcriptDurationSeconds(TALK_TRANSCRIPT_1.segments, 'draft')).toBeNull();
  });

  it('formats chapter spans, filters Vietnamese diacritics, and formats timestamped TOC without UUIDs or bidi chars', () => {
    const viSpan = (s: number | null) =>
      formatChapterSpan(s, {
        seconds: (n) => `${n} giây`,
        minutes: (n) => `${n} phút`,
        hours: (h) => `${h} giờ`,
        hoursMinutes: (h, m) => `${h} giờ ${m} phút`,
      });
    expect(viSpan(null)).toBeNull();
    expect(viSpan(0)).toBeNull();
    expect(viSpan(45)).toBe('45 giây');
    expect(viSpan(300)).toBe('5 phút');
    expect(viSpan(3600)).toBe('1 giờ');
    expect(viSpan(3725)).toBe('1 giờ 2 phút');

    expect(filterChapters(FOUR_CHAPTERS, 'bao gia dot 1').map((c) => c.id)).toEqual([CHAP_2]);
    expect(filterChapters(FOUR_CHAPTERS, 'chot dieu khoan').map((c) => c.id)).toEqual([CHAP_4]);
    expect(filterChapters(FOUR_CHAPTERS, '   ')).toHaveLength(4);
    expect(filterChapters(FOUR_CHAPTERS, 'khong ton tai')).toEqual([]);

    const withSpans = computeChapterSpans(FOUR_CHAPTERS, 4025);
    const toc = formatChaptersToc(withSpans, { formatSpan: viSpan });
    expect(toc).toBe(
      [
        '00:00 Mở đầu (5 phút)',
        '05:00 Báo giá Đợt 1 (10 phút)',
        '15:00 Kế hoạch giao hàng (47 phút)',
        '1:02:05 Chốt điều khoản (5 phút)',
      ].join('\n'),
    );
    expect(toc).not.toContain(MEETING_1);
    expect(toc).not.toContain('\u202E');
    expect(toc).not.toContain('\u2014');
  });

  it('sorts Talk-Time speakers deterministically and formats strictly factual summaries without scores or UUIDs', () => {
    const speakers: SpeakerFigure[] = [
      { speaker: 'Chị Lan', seconds: 180, share: 0.6, turns: 2, longestMonologue: 120, questions: 1, questionsPer10Min: 3.3 },
      { speaker: 'Anh Hùng', seconds: 90, share: 0.3, turns: 5, longestMonologue: 30, questions: 4, questionsPer10Min: 26.7 },
      { speaker: USER_UUID, seconds: 30, share: 0.1, turns: 2, longestMonologue: 20, questions: 1, questionsPer10Min: null },
    ];
    expect(sortTalkTimeSpeakers(speakers, 'talkMs').map((s) => s.speaker)).toEqual(['Chị Lan', 'Anh Hùng', USER_UUID]);
    expect(sortTalkTimeSpeakers(speakers, 'questions').map((s) => s.speaker)).toEqual(['Anh Hùng', 'Chị Lan', USER_UUID]);
    expect(sortTalkTimeSpeakers(speakers, 'turns').map((s) => s.speaker)).toEqual(['Anh Hùng', 'Chị Lan', USER_UUID]);
    // Input array is never mutated.
    expect(speakers.map((s) => s.speaker)).toEqual(['Chị Lan', 'Anh Hùng', USER_UUID]);

    const sorted = sortTalkTimeSpeakers(speakers, 'questions');
    const text = formatTalkTimeSummary(sorted, {
      percentsBySpeaker: new Map([
        ['Chị Lan', 60],
        ['Anh Hùng', 30],
        [USER_UUID, 10],
      ]),
      formatTime: (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
      formatRate: (v) => (v === null ? '-' : String(v).replace('.', ',')),
      labels: {
        title: 'Ai đã nói',
        speakerFallback: 'Người nói',
        turns: (n) => `${n} lượt`,
        longest: (t) => `đoạn dài nhất ${t}`,
        questions: (n) => `${n} câu hỏi`,
        per10Min: (r) => `${r} mỗi 10 phút`,
        factualNote: viMessages.meetings.talkTime.copyFactualNote,
      },
    });
    expect(text).toContain('Ai đã nói');
    expect(text.indexOf('Anh Hùng')).toBeLessThan(text.indexOf('Chị Lan'));
    expect(text).toContain('- Anh Hùng: 30% (1:30), 5 lượt, đoạn dài nhất 0:30, 4 câu hỏi (26,7 mỗi 10 phút)');
    expect(text).toContain('- Người nói: 10% (0:30), 2 lượt, đoạn dài nhất 0:20, 1 câu hỏi');
    expect(text).not.toContain(USER_UUID);
    expect(text.toLowerCase()).not.toMatch(/\b(score|grade|rank|rating|điểm|xếp hạng)\b/);
    expect(text).not.toContain('\u2014');
  });

  it('sorts Speaking-Style speakers with null WPM last and formats strictly factual summaries without scores or UUIDs', () => {
    const byWpm = sortSpeakingStyleSpeakers(STYLE_DATA_1.speakers, 'wpm');
    expect(byWpm.map((s) => s.speaker)).toEqual(['Chị Lan', 'Anh Hùng', USER_UUID]);

    const byFiller = sortSpeakingStyleSpeakers(STYLE_DATA_1.speakers, 'fillerShare');
    expect(byFiller.map((s) => s.speaker)).toEqual(['Anh Hùng', USER_UUID, 'Chị Lan']);

    const byStretch = sortSpeakingStyleSpeakers(STYLE_DATA_1.speakers, 'longestStretch');
    expect(byStretch.map((s) => s.speaker)).toEqual(['Anh Hùng', 'Chị Lan', USER_UUID]);

    const summary = formatSpeakingStyleSummary(byFiller, {
      formatPercent: (share) => `${(share * 100).toFixed(1).replace('.', ',')}%`,
      formatTime: (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
      labels: {
        title: 'Cách nói',
        speakerFallback: 'Người nói',
        pace: (wpm) => `${wpm} từ/phút`,
        paceNone: viMessages.meetings.speakingStyle.copyPaceNone,
        fillers: (c, p) => `${c} từ đệm (${p})`,
        topFillers: (list) => `hay dùng: ${list}`,
        stretch: (t) => `nói liền dài nhất ${t}`,
        factualNote: viMessages.meetings.speakingStyle.copyFactualNote,
      },
    });
    expect(summary).toContain('Cách nói');
    expect(summary).toContain('- Anh Hùng: 105 từ/phút, 12 từ đệm (8,0%) (hay dùng: ờ ×7, kiểu như ×5), nói liền dài nhất 3:05');
    expect(summary).toContain(`- Người nói: ${viMessages.meetings.speakingStyle.copyPaceNone}`);
    expect(summary).toContain(viMessages.meetings.speakingStyle.copyFactualNote);
    expect(summary).not.toContain(USER_UUID);
    expect(summary.toLowerCase()).not.toMatch(/\b(score|grade|rank|rating|điểm|xếp hạng)\b/);
    expect(summary).not.toContain('\u2014');
  });

  it('classifies Vietnam UTC+7 catch-up urgency across midnight boundary and formats AI-off and Vy checklists safely', () => {
    // 2026-12-17T16:59:59Z is 2026-12-17 23:59:59 in UTC+7.
    const beforeMidnightVn = vietnamToday(new Date('2026-12-17T16:59:59.000Z'));
    // 2026-12-17T17:00:00Z is 2026-12-18 00:00:00 in UTC+7.
    const atMidnightVn = vietnamToday(new Date('2026-12-17T17:00:00.000Z'));
    expect(beforeMidnightVn).toBe('2026-12-17');
    expect(atMidnightVn).toBe('2026-12-18');

    expect(classifyCatchUpUrgency({ whenDate: '2026-12-17' }, beforeMidnightVn)).toBe('today');
    expect(classifyCatchUpUrgency({ whenDate: '2026-12-17' }, atMidnightVn)).toBe('overdue');
    expect(classifyCatchUpUrgency({ whenDate: '2026-12-18' }, atMidnightVn)).toBe('today');
    expect(classifyCatchUpUrgency({ whenDate: '2026-12-19' }, atMidnightVn)).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: null }, atMidnightVn)).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: 'thứ sáu' }, atMidnightVn)).toBe('none');

    const viCatalog = catalog('vi');
    const labels = {
      title: viCatalog.meetings.catchUp.title,
      yourItemsTitle: viCatalog.meetings.catchUp.yourItemsTitle,
      overdue: viCatalog.meetings.catchUp.urgencyOverdue,
      today: viCatalog.meetings.catchUp.urgencyToday,
      duePrefix: viCatalog.meetings.catchUp.copyDuePrefix,
      statusAccepted: viCatalog.meetings.catchUp.itemAccepted,
      statusSuggested: viCatalog.meetings.catchUp.itemSuggested,
      vyTitle: viCatalog.meetings.catchUp.copyVyTitle,
      vyNote: viCatalog.meetings.catchUp.taintedNote,
      citeDecision: (idx: number) => `Quyết định ${idx}`,
      citeItem: viCatalog.meetings.catchUp.citeItem,
    };

    // AI off: formats yourItems deterministically without Vy section or raw UUIDs.
    const aiOff = formatCatchUpChecklist(CATCH_UP_STATUS_OFF.yourItems, {
      todayIso: '2026-12-18',
      labels,
    });
    expect(aiOff).toContain('- [ ] Gửi hợp đồng cho khách A (Quá hạn | Hạn: 2026-12-17 | Chị Lan | Đã tạo việc)');
    expect(aiOff).toContain('- [ ] Kiểm tra tồn kho kho Bắc (Hôm nay | Hạn: 2026-12-18 | Chị Lan | Chờ tạo việc)');
    expect(aiOff).toContain('- [ ] Gửi lịch họp tuần sau (Hạn: 2026-12-22 | Chị Lan | Chờ tạo việc)');
    expect(aiOff).not.toContain(viCatalog.meetings.catchUp.copyVyTitle);
    expect(aiOff).not.toContain(ITEM_1);
    expect(aiOff).not.toContain(TASK_1);
    expect(aiOff).not.toContain('\u202E');

    // With current-session Vy lines written: appends clearly labeled Vy section with sanitized lines.
    const withVy = formatCatchUpChecklist(CATCH_UP_STATUS_OFF.yourItems, {
      todayIso: '2026-12-18',
      vyAnswer: {
        state: 'written',
        errorCode: null,
        dropped: 0,
        lines: [
          { text: `Nhóm chốt giá gói năm\u202E ${MEETING_1}`, cite: { kind: 'decision', index: 1 } },
          { text: 'Bạn cần gửi hợp đồng sớm.', cite: { kind: 'item', itemId: ITEM_1 } },
        ],
      },
      labels,
    });
    expect(withVy).toContain(viCatalog.meetings.catchUp.copyVyTitle);
    expect(withVy).toContain('- Nhóm chốt giá gói năm (Quyết định 1)');
    expect(withVy).toContain('- Bạn cần gửi hợp đồng sớm. (Xem việc)');
    expect(withVy).not.toContain(MEETING_1);
    expect(withVy).not.toContain(ITEM_1);
    expect(withVy).not.toContain('\u202E');
  });

  it('rejects impossible Gregorian dates and invalid citation indices in catch-up helpers (#10642)', () => {
    expect(isValidIsoDay('2026-12-18')).toBe(true);
    expect(isValidIsoDay('2024-02-29')).toBe(true);
    expect(isValidIsoDay('0052-02-29')).toBe(true);
    expect(isValidIsoDay('2026-02-29')).toBe(false);
    expect(isValidIsoDay('2026-02-31')).toBe(false);
    expect(isValidIsoDay('2026-13-45')).toBe(false);
    expect(isValidIsoDay('2026-00-00')).toBe(false);
    expect(isValidIsoDay('0000-01-01')).toBe(false);
    expect(isValidIsoDay('2026-04-31')).toBe(false);

    // Impossible dates must never be misclassified as overdue or today.
    expect(classifyCatchUpUrgency({ whenDate: '2026-02-31' }, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-13-45' }, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-00-00' }, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-02-29' }, '2026-12-18')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-02-31' }, '2026-02-31')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2026-12-17' }, '2026-02-31')).toBe('none');
    expect(classifyCatchUpUrgency({ whenDate: '2024-02-29' }, '2026-12-18')).toBe('overdue');

    const viCatalog = catalog('vi');
    const labels = {
      title: viCatalog.meetings.catchUp.title,
      yourItemsTitle: viCatalog.meetings.catchUp.yourItemsTitle,
      overdue: viCatalog.meetings.catchUp.urgencyOverdue,
      today: viCatalog.meetings.catchUp.urgencyToday,
      duePrefix: viCatalog.meetings.catchUp.copyDuePrefix,
      statusAccepted: viCatalog.meetings.catchUp.itemAccepted,
      statusSuggested: viCatalog.meetings.catchUp.itemSuggested,
      vyTitle: viCatalog.meetings.catchUp.copyVyTitle,
      vyNote: viCatalog.meetings.catchUp.taintedNote,
      citeDecision: (idx: number) => `Quyết định ${idx}`,
      citeItem: viCatalog.meetings.catchUp.citeItem,
    };

    const checklist = formatCatchUpChecklist(
      [
        {
          itemId: ITEM_1,
          title: 'Kiểm tra ngày sai 1',
          who: 'Chị Lan',
          when: '',
          whenDate: '2026-02-31',
          status: 'accepted',
          taskId: null,
          matchedBy: 'user_id',
        },
        {
          itemId: ITEM_2,
          title: 'Kiểm tra ngày sai 2',
          who: 'Chị Lan',
          when: '2026-13-45',
          whenDate: '2026-00-00',
          status: 'suggested',
          taskId: null,
          matchedBy: 'name',
        },
        {
          itemId: ITEM_3,
          title: 'Kiểm tra fallback tự nhiên',
          who: 'Chị Lan',
          when: 'thứ sáu',
          whenDate: '2026-02-31',
          status: 'suggested',
          taskId: null,
          matchedBy: 'user_id',
        },
      ],
      {
        todayIso: '2026-12-18',
        vyAnswer: {
          state: 'written',
          errorCode: null,
          dropped: 0,
          lines: [
            { text: 'Dòng hợp lệ số 0', cite: { kind: 'decision', index: 0 } },
            { text: 'Dòng hợp lệ số 2', cite: { kind: 'decision', index: 2 } },
            { text: 'Dòng chỉ số âm', cite: { kind: 'decision', index: -1 } },
            { text: 'Dòng chỉ số NaN', cite: { kind: 'decision', index: Number.NaN } },
            { text: 'Dòng chỉ số Infinity', cite: { kind: 'decision', index: Number.POSITIVE_INFINITY } },
            { text: 'Dòng chỉ số lẻ', cite: { kind: 'decision', index: 1.5 } },
          ],
        },
        labels,
      },
    );

    const checklistLines = checklist.split('\n');
    expect(checklistLines).toContain('- [ ] Kiểm tra ngày sai 1 (Chị Lan | Đã tạo việc)');
    expect(checklistLines).toContain('- [ ] Kiểm tra ngày sai 2 (Chị Lan | Chờ tạo việc)');
    expect(checklistLines).toContain('- [ ] Kiểm tra fallback tự nhiên (Hạn: thứ sáu | Chị Lan | Chờ tạo việc)');
    expect(checklist).not.toContain('2026-02-31');
    expect(checklist).not.toContain('2026-13-45');
    expect(checklist).not.toContain('2026-00-00');
    expect(checklist).not.toContain(viCatalog.meetings.catchUp.urgencyOverdue);
    expect(checklist).not.toContain(viCatalog.meetings.catchUp.urgencyToday);
    expect(checklistLines).toContain('- Dòng hợp lệ số 0 (Quyết định 0)');
    expect(checklistLines).toContain('- Dòng hợp lệ số 2 (Quyết định 2)');
    expect(checklistLines).toContain('- Dòng chỉ số âm');
    expect(checklistLines).toContain('- Dòng chỉ số NaN');
    expect(checklistLines).toContain('- Dòng chỉ số Infinity');
    expect(checklistLines).toContain('- Dòng chỉ số lẻ');
    expect(checklist).not.toContain('Quyết định -1');
    expect(checklist).not.toContain('Quyết định NaN');
    expect(checklist).not.toContain('Quyết định Infinity');
    expect(checklist).not.toContain('Quyết định 1.5');
  });

  it('strips lone surrogates, Unicode separators, invisible/format/tag chars, and normalizes NFD to NFC (#10642)', () => {
    const nfdVietnamese = 'Tiếng Việt'.normalize('NFD');
    const dirty = [
      '  ',
      nfdVietnamese,
      '\uD800',
      '\u2028',
      '\uDC00',
      'họp\u00AD\u034F\u200B\u200C\u200D\u2060\u2061\u2062\u2063\u2064',
      '\u2029',
      '\u2800\u3164\uFFA0\uFEFF\uFFF9\uFFFA\uFFFB',
      '\u{E0001}\u{E0041}\u{E007F}',
      'tuần\u202E  này  👍 ',
      `00000000-0000-\u200B4000-8000-000000009761`,
    ].join('');

    const cleaned = sanitizeInlineText(dirty);
    expect(cleaned).toBe('Tiếng Việt họp tuần này 👍');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(cleaned).not.toContain('\uFFFD');
    expect(cleaned).not.toContain('\u2028');
    expect(cleaned).not.toContain('\u2029');
    expect(cleaned).not.toContain('\u200B');
    expect(cleaned).not.toContain('\u{E0001}');
    expect(cleaned).not.toContain(MEETING_1);

    // Invisible-only inputs collapse to empty string.
    expect(sanitizeInlineText('\u2800\u3164\uFFA0\uFEFF\u200B\uD800\u{E007F}\u2028')).toBe('');

    // Chapter filtering ignores invisible characters in both title and query.
    const hiddenChapters = [makeChapter(CHAP_1, 1, 'Báo\u200B giá\u202E Đợt 1', 0)];
    expect(filterChapters(hiddenChapters, 'bao\u2060 gia dot 1').map((c) => c.id)).toEqual([CHAP_1]);
  });

  it('guards non-finite and negative chapter startSeconds without emitting NaN or Infinity spans (#10642)', () => {
    const mixed: Chapter[] = [
      makeChapter(CHAP_1, 1, 'NaN start', Number.NaN),
      makeChapter(CHAP_2, 2, 'Second valid', 300),
      makeChapter(CHAP_3, 3, 'Infinity start', Number.POSITIVE_INFINITY),
      makeChapter(CHAP_4, 4, 'First valid', 0),
      makeChapter(CHAP_5, 5, 'Negative start', -45),
    ];

    const withTotal = computeChapterSpans(mixed, 600);
    expect(withTotal.map((c) => [c.id, c.spanSeconds])).toEqual([
      [CHAP_4, 300],
      [CHAP_2, 300],
      [CHAP_1, null],
      [CHAP_3, null],
      [CHAP_5, null],
    ]);

    // Without totalDurationSeconds, valid last chapter followed by Infinity chapter gets null (never Infinity).
    const withoutTotal = computeChapterSpans(mixed, null);
    expect(withoutTotal.map((c) => [c.id, c.spanSeconds])).toEqual([
      [CHAP_4, 300],
      [CHAP_2, null],
      [CHAP_1, null],
      [CHAP_3, null],
      [CHAP_5, null],
    ]);

    // Non-finite totalDurationSeconds is ignored safely.
    const badTotal = computeChapterSpans([makeChapter(CHAP_1, 1, 'Only', 60)], Number.POSITIVE_INFINITY);
    expect(badTotal[0]?.spanSeconds).toBeNull();

    // Input array is never mutated.
    expect(mixed.map((c) => c.id)).toEqual([CHAP_1, CHAP_2, CHAP_3, CHAP_4, CHAP_5]);

    const toc = formatChaptersToc(
      [
        { title: 'Valid', startSeconds: 65, spanSeconds: Number.POSITIVE_INFINITY },
        { title: 'Broken', startSeconds: Number.NaN, spanSeconds: Number.NaN },
      ],
      { formatSpan: (s) => (s === null ? null : `${s}s`) },
    );
    expect(toc).toBe('01:05 Valid\n00:00 Broken');
    expect(toc).not.toContain('NaN');
    expect(toc).not.toContain('Infinity');
  });

  it('guards Talk-Time and Speaking-Style sorting/formatting against non-finite/negative metrics and NFD speaker map keys (#10642)', () => {
    const nfdLan = 'Chị Lan'.normalize('NFD');
    const talkSpeakers: SpeakerFigure[] = [
      {
        speaker: 'Broken Metric A',
        seconds: Number.NaN,
        share: Number.NaN,
        turns: Number.NaN,
        longestMonologue: Number.NaN,
        questions: Number.NaN,
        questionsPer10Min: Number.NaN,
      },
      {
        speaker: 'Broken Metric B',
        seconds: Number.POSITIVE_INFINITY,
        share: Number.POSITIVE_INFINITY,
        turns: -4,
        longestMonologue: -20,
        questions: Number.POSITIVE_INFINITY,
        questionsPer10Min: Number.POSITIVE_INFINITY,
      },
      {
        speaker: nfdLan,
        seconds: 120,
        share: 0.4,
        turns: 3,
        longestMonologue: 60,
        questions: 2,
        questionsPer10Min: 10,
      },
      {
        speaker: 'Anh Hùng',
        seconds: 180,
        share: 1.5,
        turns: 4,
        longestMonologue: 90,
        questions: 5,
        questionsPer10Min: -2,
      },
    ];

    expect(sortTalkTimeSpeakers(talkSpeakers, 'talkMs').map((s) => s.speaker)).toEqual([
      'Anh Hùng',
      nfdLan,
      'Broken Metric A',
      'Broken Metric B',
    ]);
    expect(sortTalkTimeSpeakers(talkSpeakers, 'questions').map((s) => s.speaker)).toEqual([
      'Anh Hùng',
      nfdLan,
      'Broken Metric A',
      'Broken Metric B',
    ]);
    expect(sortTalkTimeSpeakers(talkSpeakers, 'turns').map((s) => s.speaker)).toEqual([
      'Anh Hùng',
      nfdLan,
      'Broken Metric A',
      'Broken Metric B',
    ]);

    // Deterministic index tie-breaking when speakers share the same name and invalid metrics.
    const tiedTalk: SpeakerFigure[] = [
      { speaker: 'Trùng tên', seconds: Number.NaN, share: 0, turns: 0, longestMonologue: 0, questions: Number.NaN, questionsPer10Min: null },
      { speaker: 'Trùng tên', seconds: Number.POSITIVE_INFINITY, share: 0, turns: 0, longestMonologue: 0, questions: Number.POSITIVE_INFINITY, questionsPer10Min: null },
    ];
    expect(sortTalkTimeSpeakers(tiedTalk, 'talkMs')).toEqual([tiedTalk[0], tiedTalk[1]]);
    expect(sortTalkTimeSpeakers(tiedTalk, 'questions')).toEqual([tiedTalk[0], tiedTalk[1]]);

    const talkSummary = formatTalkTimeSummary(talkSpeakers, {
      percentsBySpeaker: new Map([
        ['Chị Lan', 62],
        ['Broken Metric A', Number.NaN],
        ['Broken Metric B', -15],
      ]),
      formatTime: (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`,
      formatRate: (v) => (v === null ? '-' : String(v)),
      labels: {
        title: 'Ai đã nói',
        speakerFallback: 'Người nói',
        turns: (n) => `${n} lượt`,
        longest: (t) => `đoạn dài nhất ${t}`,
        questions: (n) => `${n} câu hỏi`,
        per10Min: (r) => `${r} mỗi 10 phút`,
        factualNote: '',
      },
    });

    const talkLines = talkSummary.split('\n');
    // NFD speaker matches NFC percentsBySpeaker entry (62%, not 40% share fallback).
    expect(talkLines).toContain('- Chị Lan: 62% (2:00), 3 lượt, đoạn dài nhất 1:00, 2 câu hỏi (10 mỗi 10 phút)');
    // Share > 1 clamps to 100%, negative questionsPer10Min rate is suppressed.
    expect(talkLines).toContain('- Anh Hùng: 100% (3:00), 4 lượt, đoạn dài nhất 1:30, 5 câu hỏi');
    expect(talkSummary).not.toContain('-2 mỗi 10 phút');
    // NaN/Infinity/negative values clamp to 0 without emitting NaN% or Infinity.
    expect(talkLines).toContain('- Broken Metric A: 0% (0:00), 0 lượt, đoạn dài nhất 0:00, 0 câu hỏi');
    expect(talkLines).toContain('- Broken Metric B: 0% (0:00), 0 lượt, đoạn dài nhất 0:00, 0 câu hỏi');
    expect(talkSummary).not.toContain('NaN');
    expect(talkSummary).not.toContain('Infinity');

    // NFC speaker also matches an NFD key in percentsBySpeaker.
    const reverseNfcSummary = formatTalkTimeSummary(
      [{ speaker: 'Chị Lan', seconds: 60, share: 0.1, turns: 1, longestMonologue: 30, questions: 0, questionsPer10Min: null }],
      {
        percentsBySpeaker: new Map([[nfdLan, 75]]),
        formatTime: (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`,
        formatRate: (v) => (v === null ? '-' : String(v)),
        labels: {
          title: 'Ai đã nói',
          speakerFallback: 'Người nói',
          turns: (n) => `${n} lượt`,
          longest: (t) => `đoạn dài nhất ${t}`,
          questions: (n) => `${n} câu hỏi`,
          per10Min: (r) => `${r} mỗi 10 phút`,
          factualNote: '',
        },
      },
    );
    expect(reverseNfcSummary).toContain('- Chị Lan: 75% (1:00)');

    const styleSpeakers: SpeakerStyle[] = [
      makeStyle('Broken A', {
        seconds: Number.NaN,
        wordsPerMinute: Number.NaN,
        fillerWords: Number.NaN,
        fillerShare: Number.NaN,
        fillerTop: [
          { word: 'ờ', count: Number.NaN },
          { word: 'à', count: -3 },
        ],
        longestStretchSeconds: Number.NaN,
      }),
      makeStyle('Broken B', {
        seconds: Number.POSITIVE_INFINITY,
        wordsPerMinute: Number.POSITIVE_INFINITY,
        fillerWords: -5,
        fillerShare: 1.8,
        fillerTop: [{ word: 'ừm', count: Number.POSITIVE_INFINITY }],
        longestStretchSeconds: -10,
      }),
      makeStyle('Anh Minh', {
        seconds: 120,
        wordsPerMinute: 130,
        fillerWords: 4,
        fillerShare: 0.05,
        fillerTop: [{ word: 'kiểu', count: 4 }],
        longestStretchSeconds: 50,
      }),
      makeStyle('Chị Hoa', {
        seconds: 100,
        wordsPerMinute: -20,
        fillerWords: 2,
        fillerShare: -0.2,
        fillerTop: [{ word: 'nha', count: 2 }],
        longestStretchSeconds: 80,
      }),
    ];

    expect(sortSpeakingStyleSpeakers(styleSpeakers, 'wpm').map((s) => s.speaker)).toEqual([
      'Anh Minh',
      'Chị Hoa',
      'Broken A',
      'Broken B',
    ]);
    expect(sortSpeakingStyleSpeakers(styleSpeakers, 'fillerShare').map((s) => s.speaker)).toEqual([
      'Broken B',
      'Anh Minh',
      'Chị Hoa',
      'Broken A',
    ]);
    expect(sortSpeakingStyleSpeakers(styleSpeakers, 'longestStretch').map((s) => s.speaker)).toEqual([
      'Chị Hoa',
      'Anh Minh',
      'Broken A',
      'Broken B',
    ]);

    const tiedStyle: SpeakerStyle[] = [
      makeStyle('Trùng tên', { seconds: Number.NaN, wordsPerMinute: Number.NaN, fillerShare: Number.NaN, fillerWords: Number.NaN, longestStretchSeconds: Number.NaN }),
      makeStyle('Trùng tên', { seconds: Number.POSITIVE_INFINITY, wordsPerMinute: Number.POSITIVE_INFINITY, fillerShare: Number.POSITIVE_INFINITY, fillerWords: Number.POSITIVE_INFINITY, longestStretchSeconds: Number.POSITIVE_INFINITY }),
    ];
    expect(sortSpeakingStyleSpeakers(tiedStyle, 'wpm')).toEqual([tiedStyle[0], tiedStyle[1]]);
    expect(sortSpeakingStyleSpeakers(tiedStyle, 'fillerShare')).toEqual([tiedStyle[0], tiedStyle[1]]);
    expect(sortSpeakingStyleSpeakers(tiedStyle, 'longestStretch')).toEqual([tiedStyle[0], tiedStyle[1]]);

    const styleSummary = formatSpeakingStyleSummary(styleSpeakers, {
      formatPercent: (share) => `${(share * 100).toFixed(1)}%`,
      formatTime: (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`,
      labels: {
        title: 'Cách nói',
        speakerFallback: 'Người nói',
        pace: (wpm) => `${wpm} wpm`,
        paceNone: 'Chưa đủ dữ liệu tốc độ',
        fillers: (c, p) => `${c} từ đệm (${p})`,
        topFillers: (list) => `hay dùng: ${list}`,
        stretch: (t) => `nói liền ${t}`,
        factualNote: '',
      },
    });

    const styleLines = styleSummary.split('\n');
    expect(styleLines).toContain('- Broken A: Chưa đủ dữ liệu tốc độ, 0 từ đệm (0.0%), nói liền 0:00');
    expect(styleLines).toContain('- Broken B: Chưa đủ dữ liệu tốc độ, 0 từ đệm (100.0%), nói liền 0:00');
    expect(styleLines).toContain('- Anh Minh: 130 wpm, 4 từ đệm (5.0%) (hay dùng: kiểu ×4), nói liền 0:50');
    expect(styleLines).toContain('- Chị Hoa: Chưa đủ dữ liệu tốc độ, 2 từ đệm (0.0%) (hay dùng: nha ×2), nói liền 1:20');
    expect(styleSummary).not.toContain('NaN');
    expect(styleSummary).not.toContain('Infinity');
    expect(styleSummary).not.toContain('-20 wpm');
  });

  it('rejects whitespace-only clipboard copy and falls back to copyTextWithFallback when Clipboard API rejects (#10642)', async () => {
    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      const writeText = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      const execCommand = vi.fn(() => true);
      const createdAreas: Array<{ value: string; focused: boolean; selected: boolean; removed: boolean }> = [];

      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { clipboard: { writeText } },
      });
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: (tag: string) => {
            expect(tag).toBe('textarea');
            const area = {
              value: '',
              style: {} as Record<string, string>,
              focused: false,
              selected: false,
              removed: false,
              setAttribute: vi.fn(),
              focus: () => {
                area.focused = true;
              },
              select: () => {
                area.selected = true;
              },
            };
            createdAreas.push(area);
            return area;
          },
          body: {
            appendChild: vi.fn(),
            removeChild: vi.fn((node: { removed?: boolean }) => {
              node.removed = true;
            }),
          },
          execCommand,
        },
      });

      // Empty and whitespace-only strings return false immediately without touching clipboard or fallback.
      expect(await copyAnalyticsText('')).toBe(false);
      expect(await copyAnalyticsText('   \t\n  ')).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();

      // When navigator.clipboard.writeText rejects, falls back to copyTextWithFallback (execCommand).
      expect(await copyAnalyticsText('00:00 Mở đầu')).toBe(true);
      expect(writeText).toHaveBeenCalled();
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(createdAreas).toHaveLength(1);
      expect(createdAreas[0]?.value).toBe('00:00 Mở đầu');
      expect(createdAreas[0]?.focused).toBe(true);
      expect(createdAreas[0]?.selected).toBe(true);
      expect(createdAreas[0]?.removed).toBe(true);

      // Returns false cleanly when both clipboard writeText and execCommand fallback fail.
      execCommand.mockReturnValueOnce(false);
      expect(await copyAnalyticsText('00:05 Tiếp theo')).toBe(false);
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'navigator');
      }
      if (originalDocumentDescriptor) {
        Object.defineProperty(globalThis, 'document', originalDocumentDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });
});

describe('Meeting Analytics & Catch-Up Workbench mounted DOM & a11y flows (#9766)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.queryFetches.length = 0;
    state.mutationCalls.length = 0;
    state.catchUpWriteImpl = null;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('supports MeetingChapters spans, diacritic-insensitive filter (>= 4 chapters) with IME-safe Escape, Copy TOC, and meetingId reset with 0 extra RPCs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const chaptersM1: Chapters = { meetingId: MEETING_1, draft: [], published: FOUR_CHAPTERS };
    const chaptersM2: Chapters = { meetingId: MEETING_2, draft: [], published: SECOND_MEETING_CHAPTERS };
    seedRoute(['meetings', 'results', 'chaptersGet'], { meetingId: MEETING_1 }, chaptersM1);
    seedRoute(['meetings', 'results', 'chaptersGet'], { meetingId: MEETING_2 }, chaptersM2);

    // Fewer than 4 chapters hides the quick-filter input while keeping spans and Copy TOC.
    seedRoute(
      ['meetings', 'results', 'chaptersGet'],
      { meetingId: 'short-meeting' },
      { meetingId: 'short-meeting', draft: [], published: FOUR_CHAPTERS.slice(0, 3) },
    );

    const { container, render, root } = mount(
      <MeetingChapters meetingId="short-meeting" isRecorder={false} onJump={() => undefined} totalDurationSeconds={1200} />,
      'vi',
    );
    await render();
    expect(container.querySelector('[data-testid="chapters-filter"]')).toBeNull();
    expect(container.querySelector('[data-testid="chapters-copy-toc"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelectorAll('[data-testid="chapter-span"]').map((n) => n.textContent)).toEqual([
      '5 phút',
      '10 phút',
      '5 phút',
    ]);

    // Mount MEETING_1 with 4 chapters: filter input appears, 0 extra RPCs (even without cached transcript).
    await render(
      <MeetingChapters meetingId={MEETING_1} isRecorder={false} onJump={() => undefined} totalDurationSeconds={4025} />,
    );
    state.queryFetches.length = 0;

    const filterInput = container.querySelector('[data-testid="chapters-filter"]');
    expect(filterInput).not.toBeNull();
    expect(filterInput?.className).toContain('max-md:min-h-11');
    expect(container.querySelectorAll('[data-testid="chapter-span"]').map((n) => n.textContent)).toEqual([
      '5 phút',
      '10 phút',
      '47 phút',
      '5 phút',
    ]);

    // Diacritic-insensitive filtering keeps true duration span (10 phút) of the matched chapter.
    await act(async () => {
      setFieldValue(filterInput!, 'bao gia dot 1');
    });
    expect(container.querySelectorAll('[data-testid="chapter-span"]').map((n) => n.textContent)).toEqual(['10 phút']);

    // IME-safe Escape: ignored while composing, clears after composition ends.
    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionstart', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('bao gia dot 1');

    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionend', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('');
    expect(container.querySelectorAll('[data-testid="chapter-span"]')).toHaveLength(4);

    // Non-matching filter shows empty-filter reset button and restores full list.
    await act(async () => {
      setFieldValue(filterInput!, 'khong co trong muc luc');
    });
    expect(container.querySelector('[data-testid="chapters-filter-empty"]')).not.toBeNull();
    const resetBtn = container.querySelector('[data-testid="chapters-filter-reset"]');
    expect(resetBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelectorAll('[data-testid="chapter-span"]')).toHaveLength(4);

    // Copy TOC copies clean timestamped lines without UUID/bidi and announces in polite live region.
    const copyBtn = container.querySelector('[data-testid="chapters-copy-toc"]');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('00:00 Mở đầu (5 phút)');
    expect(copied).toContain('05:00 Báo giá Đợt 1 (10 phút)');
    expect(copied).toContain('1:02:05 Chốt điều khoản (5 phút)');
    expect(copied).not.toContain(MEETING_1);
    expect(copied).not.toContain('\u202E');
    const status = container.querySelector('[data-testid="chapters-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.chapters.copiedTocStatus);

    // Switch meetingId without parent key: filter query and copy feedback reset cleanly.
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="chapters-filter"]')!, 'mo dau');
    });
    await render(<MeetingChapters meetingId={MEETING_2} isRecorder={false} onJump={() => undefined} />);
    expect(container.querySelector('[data-testid="chapters-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="chapters-copy-status"]')?.textContent).toBe('');
    expect(state.queryFetches).toEqual([]);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('supports MeetingTalkTime and MeetingSpeakingStyle sort toggles, factual copy, and meetingId reset with 0 extra RPCs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, TALK_TRANSCRIPT_1);
    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_2 }, TALK_TRANSCRIPT_2);
    seedRoute(['meetings', 'speakingStyle', 'get'], { meetingId: MEETING_1 }, STYLE_DATA_1);
    seedRoute(['meetings', 'speakingStyle', 'get'], { meetingId: MEETING_2 }, STYLE_DATA_2);

    const { container, render, root } = mount(
      <div>
        <MeetingTalkTime meetingId={MEETING_1} />
        <MeetingSpeakingStyle meetingId={MEETING_1} />
      </div>,
      'vi',
    );
    await render();
    state.queryFetches.length = 0;

    // TalkTime sort toggle group + a11y + phone touch target.
    const ttSortGroup = container.querySelector('[data-testid="talk-time-sort"]');
    expect(ttSortGroup?.getAttribute('role')).toBe('group');
    const ttTalkBtn = container.querySelector('[data-testid="talk-time-sort-talkMs"]');
    const ttQuestionsBtn = container.querySelector('[data-testid="talk-time-sort-questions"]');
    const ttTurnsBtn = container.querySelector('[data-testid="talk-time-sort-turns"]');
    expect(ttTalkBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(ttQuestionsBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(ttTalkBtn?.className).toContain('max-md:min-h-11');
    expect(ttQuestionsBtn?.className).toContain('max-md:min-h-11');
    expect(ttTurnsBtn?.className).toContain('max-md:min-h-11');

    // Default sort (talkMs): Chị Lan (180s) first.
    expect(container.querySelectorAll('[data-testid="talk-time-row"]')[0]?.textContent).toContain('Chị Lan');

    // Sort by questions: Anh Hùng (3 questions) moves first.
    await act(async () => {
      clickNode(ttQuestionsBtn);
    });
    expect(ttQuestionsBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(ttTalkBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelectorAll('[data-testid="talk-time-row"]')[0]?.textContent).toContain('Anh Hùng');

    // Copy talk-time summary reflects active sort order, is strictly factual, and scrubs UUIDs.
    const ttCopyBtn = container.querySelector('[data-testid="talk-time-copy"]');
    expect(ttCopyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(ttCopyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedTalkTime = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedTalkTime.indexOf('Anh Hùng')).toBeLessThan(copiedTalkTime.indexOf('Chị Lan'));
    expect(copiedTalkTime).not.toContain(USER_UUID);
    expect(copiedTalkTime.toLowerCase()).not.toMatch(/\b(score|grade|rank|rating|điểm|xếp hạng)\b/);
    const ttStatus = container.querySelector('[data-testid="talk-time-copy-status"]');
    expect(ttStatus?.getAttribute('role')).toBe('status');
    expect(ttStatus?.getAttribute('aria-live')).toBe('polite');
    expect(ttStatus?.textContent).toBe(viMessages.meetings.talkTime.copiedSummaryStatus);

    // SpeakingStyle sort toggle group + a11y + phone touch target.
    const ssSortGroup = container.querySelector('[data-testid="speaking-style-sort"]');
    expect(ssSortGroup?.getAttribute('role')).toBe('group');
    const ssWpmBtn = container.querySelector('[data-testid="speaking-style-sort-wpm"]');
    const ssFillerBtn = container.querySelector('[data-testid="speaking-style-sort-fillerShare"]');
    const ssStretchBtn = container.querySelector('[data-testid="speaking-style-sort-longestStretch"]');
    expect(ssWpmBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(ssFillerBtn?.className).toContain('max-md:min-h-11');
    expect(ssStretchBtn?.className).toContain('max-md:min-h-11');

    // Default WPM sort: Chị Lan (145) first, null-pace speaker last.
    const ssRowsBefore = container.querySelectorAll('[data-testid="speaking-style-row"]');
    expect(ssRowsBefore[0]?.textContent).toContain('Chị Lan');
    expect(ssRowsBefore[2]?.textContent).toContain(USER_UUID);

    // Sort by fillerShare: Anh Hùng (8%) moves first.
    await act(async () => {
      clickNode(ssFillerBtn);
    });
    expect(ssFillerBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="speaking-style-row"]')[0]?.textContent).toContain('Anh Hùng');

    // Copy speaking-style summary reflects active sort order, is strictly factual, and scrubs UUIDs.
    const ssCopyBtn = container.querySelector('[data-testid="speaking-style-copy"]');
    expect(ssCopyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(ssCopyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    const copiedStyle = (writeText.mock.calls[1] as unknown as [string])[0];
    expect(copiedStyle.indexOf('Anh Hùng')).toBeLessThan(copiedStyle.indexOf('Chị Lan'));
    expect(copiedStyle).toContain(viMessages.meetings.speakingStyle.copyFactualNote);
    expect(copiedStyle).not.toContain(USER_UUID);
    expect(copiedStyle.toLowerCase()).not.toMatch(/\b(score|grade|rank|rating|điểm|xếp hạng)\b/);
    const ssStatus = container.querySelector('[data-testid="speaking-style-copy-status"]');
    expect(ssStatus?.getAttribute('role')).toBe('status');
    expect(ssStatus?.getAttribute('aria-live')).toBe('polite');
    expect(ssStatus?.textContent).toBe(viMessages.meetings.speakingStyle.copiedSummaryStatus);

    // Switch meetingId: both components reset sort selection and copy status cleanly with 0 extra RPCs.
    await render(
      <div>
        <MeetingTalkTime meetingId={MEETING_2} />
        <MeetingSpeakingStyle meetingId={MEETING_2} />
      </div>,
    );
    expect(container.querySelector('[data-testid="talk-time-sort-talkMs"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="talk-time-copy-status"]')?.textContent).toBe('');
    expect(container.querySelector('[data-testid="speaking-style-sort-wpm"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="speaking-style-copy-status"]')?.textContent).toBe('');
    expect(state.queryFetches).toEqual([]);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('supports MeetingCatchUp UTC+7 urgency badges, 1-click AI-off and Vy checklist copy, and meetingId reset', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    seedRoute(['meetings', 'catchUp', 'status'], { meetingId: MEETING_1 }, CATCH_UP_STATUS_OFF);

    const { container, render, root } = mount(<MeetingCatchUp meetingId={MEETING_1} today="2026-12-18" />, 'vi');
    await render();
    state.queryFetches.length = 0;

    // Works 100% with AI off: Quá hạn + Hôm nay badges and Copy checklist button visible.
    expect(container.querySelector('[data-testid="catch-up-button"]')).toBeNull();
    expect(container.querySelectorAll('[data-testid="catch-up-urgency-overdue"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="catch-up-urgency-today"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="catch-up-urgency-overdue"]')?.textContent).toBe('Quá hạn');
    expect(container.querySelector('[data-testid="catch-up-urgency-today"]')?.textContent).toBe('Hôm nay');

    const copyBtn = container.querySelector('[data-testid="catch-up-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedOff = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedOff).toContain('Gửi hợp đồng cho khách A (Quá hạn | Hạn: 2026-12-17');
    expect(copiedOff).toContain('Kiểm tra tồn kho kho Bắc (Hôm nay | Hạn: 2026-12-18');
    expect(copiedOff).not.toContain(ITEM_1);
    expect(copiedOff).not.toContain(TASK_1);
    expect(copiedOff).not.toContain('\u202E');
    const status = container.querySelector('[data-testid="catch-up-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.catchUp.copiedChecklistStatus);
    expect(state.queryFetches).toEqual([]);

    // Now enable Vy on MEETING_1, run Vy catch-up, and verify checklist includes labeled Vy lines.
    seedRoute(['meetings', 'catchUp', 'status'], { meetingId: MEETING_1 }, CATCH_UP_STATUS_ON_M1);
    seedRoute(['meetings', 'catchUp', 'status'], { meetingId: MEETING_2 }, CATCH_UP_STATUS_ON_M2);
    state.catchUpWriteImpl = async () => ({
      state: 'written',
      errorCode: null,
      dropped: 0,
      lines: [{ text: `Nhóm chốt giá mới\u202E ${MEETING_1}`, cite: { kind: 'decision', index: 1 } }],
    });
    await render(<MeetingCatchUp meetingId={MEETING_1} today="2026-12-18" />);

    const vyBtn = container.querySelector('[data-testid="catch-up-button"]');
    expect(vyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(vyBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="catch-up-result"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="catch-up-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    const copiedWithVy = (writeText.mock.calls[1] as unknown as [string])[0];
    expect(copiedWithVy).toContain(catalog('vi').meetings.catchUp.copyVyTitle);
    expect(copiedWithVy).toContain('- Nhóm chốt giá mới (Quyết định 1)');
    expect(copiedWithVy).not.toContain(MEETING_1);
    expect(copiedWithVy).not.toContain('\u202E');

    // Switch meetingId to MEETING_2: Vy lines from MEETING_1 and copy status must reset cleanly.
    await render(<MeetingCatchUp meetingId={MEETING_2} today="2026-12-18" />);
    expect(container.querySelector('[data-testid="catch-up-result"]')).toBeNull();
    expect(container.querySelector('[data-testid="catch-up-copy-status"]')?.textContent).toBe('');

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('keeps deep vi/en message parity with zero em dashes across chapters, talkTime, speakingStyle, and catchUp', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => {
        const next = prefix ? `${prefix}.${k}` : k;
        return typeof v === 'object' && v !== null ? collectKeys(v as Record<string, unknown>, next) : [next];
      });
    const collectValues = (obj: Record<string, unknown>): string[] =>
      Object.entries(obj).flatMap(([, v]) =>
        typeof v === 'object' && v !== null ? collectValues(v as Record<string, unknown>) : [String(v)],
      );

    for (const section of ['chapters', 'talkTime', 'speakingStyle', 'catchUp'] as const) {
      const viSection = viMessages.meetings[section] as unknown as Record<string, unknown>;
      const enSection = en.meetings[section] as unknown as Record<string, unknown>;
      expect(collectKeys(viSection).sort()).toEqual(collectKeys(enSection).sort());
      for (const val of [...collectValues(viSection), ...collectValues(enSection)]) {
        expect(val).not.toContain('\u2014');
      }
    }
  });
});
