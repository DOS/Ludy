// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Cross-Meeting Search, Keyword Trackers & Weekly Load
// Insights Workbench (#9757): search stage filtering/counts, flat vs group-by-meeting toggle, per-hit quote
// copy with stale-async guard and timer cleanup, IME-safe Escape clear, diacritic-insensitive tracker term
// filtering, tracker hits & weekly report copy, weekly load summary copy & stable member table sort,
// bidi/control & raw UUID sanitization, >= 44px phone touch targets, and vi/en message parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadWeek, MeetingSearchHit, MeetingSearchResult, TrackerHits, TrackerWeek, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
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
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009751';
const MEETING_2 = '00000000-0000-4000-8000-000000009752';
const SEG_1 = '10000000-0000-4000-8000-000000009751';
const SEG_2 = '10000000-0000-4000-8000-000000009752';
const SEG_3 = '10000000-0000-4000-8000-000000009753';
const TERM_1 = '20000000-0000-4000-8000-000000009751';
const TERM_2 = '20000000-0000-4000-8000-000000009752';
const USER_LAN = '30000000-0000-4000-8000-000000009751';
const USER_HUNG = '30000000-0000-4000-8000-000000009752';
const USER_UNKNOWN = '30000000-0000-4000-8000-000000009753';
const SERIES_1 = '40000000-0000-4000-8000-000000009751';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  queryFetches: [] as string[],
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
  useFormat: () => ({ date: (v: string) => v.slice(0, 10) }),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    [key: string]: unknown;
  }) => {
    const hrefBase = (to ?? '')
      .replace('$slug', params?.slug ?? '')
      .replace('$id', params?.id ?? '');
    const href = search?.seg ? `${hrefBase}?seg=${search.seg}` : hrefBase;
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSearch, SearchResults } = await import('../src/components/meeting-search.tsx');
const { MeetingTrackerHits, TrackersWeek } = await import('../src/components/meeting-trackers.tsx');
const { MeetingLoad } = await import('../src/components/meeting-load.tsx');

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

const sampleHit = (over: Partial<MeetingSearchHit> = {}): MeetingSearchHit => ({
  meetingId: MEETING_1,
  meetingTitle: 'Họp báo giá Q1',
  heldAt: '2026-12-10T03:00:00.000Z',
  segmentId: SEG_1,
  startSeconds: 72,
  speakerLabel: 'Chị Lan',
  text: 'Anh Tuấn đề nghị chiết khấu 5% cho đơn đầu',
  stage: 'published',
  ...over,
});

const SAMPLE_HITS: MeetingSearchHit[] = [
  sampleHit(),
  sampleHit({
    segmentId: SEG_2,
    meetingId: MEETING_2,
    meetingTitle: 'Họp đối tác Đà Nẵng',
    heldAt: '2026-12-11T04:00:00.000Z',
    startSeconds: 185,
    speakerLabel: 'Anh Hùng',
    text: 'Thống nhất chiết khấu vận chuyển',
    stage: 'draft',
  }),
  sampleHit({
    segmentId: SEG_3,
    meetingId: MEETING_1,
    startSeconds: 3725,
    speakerLabel: 'Chị Lan',
    text: 'Gửi bảng chiết khấu trước thứ Sáu',
    stage: 'published',
  }),
];

const SAMPLE_TRACKER_HITS: TrackerHits = {
  meetingId: MEETING_1,
  tracked: 2,
  hits: [
    { id: TERM_1, term: 'giá', count: 3, seconds: [12, 72], more: true },
    { id: TERM_2, term: 'Đại Việt', count: 1, seconds: [125], more: false },
  ],
};

const SAMPLE_TRANSCRIPT: Transcript = {
  meetingId: MEETING_1,
  isRecorder: true,
  stage: 'published',
  segments: [
    {
      id: SEG_1,
      startSeconds: 12.4,
      endSeconds: 18,
      speakerLabel: 'Chị Lan',
      text: 'Cần xem lại giá gói năm trước khi gửi.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_2,
      startSeconds: 72.1,
      endSeconds: 79,
      speakerLabel: USER_UNKNOWN,
      text: `Báo giá mới đã cập nhật\u202E ${MEETING_1}`,
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: SEG_3,
      startSeconds: 125.0,
      endSeconds: 132,
      speakerLabel: 'Anh Hùng',
      text: 'Bên Đại Việt hẹn phản hồi chiều mai.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
  ],
};

const SAMPLE_TRACKER_WEEK: TrackerWeek = {
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  tracked: 2,
  meetings: 2,
  cut: true,
  terms: [
    {
      id: TERM_1,
      term: 'giá',
      count: 5,
      meetings: [
        { meetingId: MEETING_1, title: `Họp báo giá ${MEETING_1}`, count: 4 },
        { meetingId: MEETING_2, title: 'Họp triển khai\u202E', count: 1 },
      ],
      moreMeetings: 2,
    },
    {
      id: TERM_2,
      term: 'Đại Việt',
      count: 1,
      meetings: [{ meetingId: MEETING_2, title: 'Họp đối tác', count: 1 }],
      moreMeetings: 0,
    },
  ],
};

const SAMPLE_LOAD_WEEK: LoadWeek = {
  weeksBack: 0,
  weekStart: '2026-12-07',
  weekEnd: '2026-12-13',
  meetings: 6,
  personMinutes: 300,
  members: [
    { userId: USER_LAN, meetings: 2, minutes: 180 },
    { userId: USER_HUNG, meetings: 5, minutes: 90 },
    { userId: USER_UNKNOWN, meetings: 2, minutes: 30 },
  ],
  series: [
    {
      seriesId: SERIES_1,
      latestMeetingId: MEETING_1,
      title: `Giao ban tuần\u202E ${SERIES_1}`,
      meetings: 4,
      averageMinutes: 45,
      soloMeetings: 2,
      withMinutes: 1,
      openItems: [4, 3],
      signals: ['few_people', 'no_minutes', 'items_piling'],
    },
  ],
  seriesCut: false,
  readCut: true,
};

describe('meeting-insights-workbench pure helpers (#9757)', () => {
  it('summarizes stage counts, filters hits by stage, and groups hits by meeting preserving order', () => {
    expect(summarizeSearchHits(SAMPLE_HITS)).toEqual({
      counts: { all: 3, published: 2, draft: 1 },
      meetingCount: 2,
    });
    expect(filterSearchHits(SAMPLE_HITS, 'all').map((h) => h.segmentId)).toEqual([SEG_1, SEG_2, SEG_3]);
    expect(filterSearchHits(SAMPLE_HITS, 'published').map((h) => h.segmentId)).toEqual([SEG_1, SEG_3]);
    expect(filterSearchHits(SAMPLE_HITS, 'draft').map((h) => h.segmentId)).toEqual([SEG_2]);

    const groups = groupSearchHitsByMeeting(SAMPLE_HITS);
    expect(groups.map((g) => ({ id: g.meetingId, count: g.hits.length }))).toEqual([
      { id: MEETING_1, count: 2 },
      { id: MEETING_2, count: 1 },
    ]);
  });

  it('formats search quotes safely while stripping bidi/control characters and raw UUIDs', () => {
    const clean = formatSearchQuote(
      sampleHit({
        meetingTitle: `Họp báo giá\tQ1\u202E (${MEETING_1})`,
        startSeconds: 72,
        speakerLabel: `Chị Lan\u200F`,
        text: `Chiết khấu 5%\ncho ${USER_LAN}`,
      }),
      () => '1:12',
    );
    expect(clean).toBe('Họp báo giá Q1 [1:12] Chị Lan: Chiết khấu 5% cho');
    expect(clean).not.toContain('\u202E');
    expect(clean).not.toContain('\u200F');
    expect(clean).not.toContain(MEETING_1);
    expect(clean).not.toContain(USER_LAN);

    const uuidSpeaker = formatSearchQuote(
      sampleHit({ speakerLabel: USER_UNKNOWN, text: 'Chốt giá' }),
      () => '0:45',
    );
    expect(uuidSpeaker).toBe('Họp báo giá Q1 [0:45]: Chốt giá');
    expect(uuidSpeaker).not.toContain(USER_UNKNOWN);

    expect(formatSearchQuote(sampleHit({ text: ` \u202E ${USER_UNKNOWN} ` }), () => '0:01')).toBe('');
  });

  it('filters tracker terms with Vietnamese diacritic-insensitive matching', () => {
    expect(filterTrackerTerms(SAMPLE_TRACKER_HITS.hits, 'dai viet').map((h) => h.id)).toEqual([TERM_2]);
    expect(filterTrackerTerms(SAMPLE_TRACKER_HITS.hits, 'GIA').map((h) => h.id)).toEqual([TERM_1]);
    expect(filterTrackerTerms(SAMPLE_TRACKER_HITS.hits, '   ')).toHaveLength(2);
    expect(filterTrackerTerms(SAMPLE_TRACKER_HITS.hits, 'khong co')).toEqual([]);
  });

  it('formats meeting tracker hits with timestamped excerpts when transcript is loaded and timestamp fallback otherwise', () => {
    const clockFn = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    const withExcerpts = formatMeetingTrackerHits(SAMPLE_TRACKER_HITS.hits, SAMPLE_TRANSCRIPT.segments, clockFn, {
      title: 'Từ khóa theo dõi',
      times: (n) => `${n} lần`,
      more: 'và các dòng khác',
    });
    expect(withExcerpts).toContain('Từ khóa theo dõi');
    expect(withExcerpts).toContain('- giá (3 lần)');
    expect(withExcerpts).toContain('[0:12] Chị Lan: Cần xem lại giá gói năm trước khi gửi.');
    expect(withExcerpts).toContain('[1:12] Báo giá mới đã cập nhật');
    expect(withExcerpts).toContain('(và các dòng khác)');
    expect(withExcerpts).toContain('[2:05] Anh Hùng: Bên Đại Việt hẹn phản hồi chiều mai.');
    expect(withExcerpts).not.toContain(USER_UNKNOWN);
    expect(withExcerpts).not.toContain(MEETING_1);
    expect(withExcerpts).not.toContain('\u202E');

    const fallback = formatMeetingTrackerHits(SAMPLE_TRACKER_HITS.hits, [], clockFn, {
      title: 'Tracked words',
      times: (n) => (n === 1 ? '1 time' : `${n} times`),
      more: 'and more lines',
    });
    expect(fallback).toContain('- giá (3 times): 0:12, 1:12 (and more lines)');
    expect(fallback).toContain('- Đại Việt (1 time): 2:05');
  });

  it('formats weekly tracker report without raw UUIDs or bidi characters', () => {
    const report = formatWeeklyTrackerReport(SAMPLE_TRACKER_WEEK, SAMPLE_TRACKER_WEEK.terms, {
      title: 'Từ khóa theo dõi',
      range: '2026-12-07 đến 2026-12-13. Số cuộc họp được đếm: 2',
      times: (n) => `${n} lần`,
      inMeeting: (n) => `${n} lần`,
      moreMeetings: (n) => `và ${n} cuộc họp nữa`,
      cut: 'Tuần này có nhiều cuộc họp hơn số được đếm ở đây.',
    });
    expect(report).toContain('Từ khóa theo dõi');
    expect(report).toContain('- giá (5 lần)');
    expect(report).toContain('* Họp báo giá (4 lần)');
    expect(report).toContain('* Họp triển khai (1 lần)');
    expect(report).toContain('* và 2 cuộc họp nữa');
    expect(report).toContain('- Đại Việt (1 lần)');
    expect(report).toContain('Tuần này có nhiều cuộc họp hơn số được đếm ở đây.');
    expect(report).not.toContain(MEETING_1);
    expect(report).not.toContain(TERM_1);
    expect(report).not.toContain('\u202E');
  });

  it('sorts weekly load members deterministically by minutes or meetings with stable tie-breaking', () => {
    const members = [
      { userId: 'u-b', meetings: 3, minutes: 90 },
      { userId: 'u-a', meetings: 3, minutes: 90 },
      { userId: 'u-c', meetings: 1, minutes: 150 },
      { userId: 'u-d', meetings: 5, minutes: 60 },
    ];
    const labels: Record<string, string> = { 'u-a': 'An', 'u-b': 'Bình', 'u-c': 'Chi', 'u-d': 'Dũng' };
    const byMinutes = sortLoadMembers(members, 'minutes', (id) => labels[id] ?? id);
    expect(byMinutes.map((m) => m.userId)).toEqual(['u-c', 'u-a', 'u-b', 'u-d']);

    const byMeetings = sortLoadMembers(members, 'meetings', (id) => labels[id] ?? id);
    expect(byMeetings.map((m) => m.userId)).toEqual(['u-d', 'u-a', 'u-b', 'u-c']);
    // Original array is never mutated.
    expect(members.map((m) => m.userId)).toEqual(['u-b', 'u-a', 'u-c', 'u-d']);
  });

  it('formats weekly load summary with totals, member breakdown, and trim candidates without raw UUIDs', () => {
    const names: Record<string, string> = {
      [USER_LAN]: 'Chị Lan',
      [USER_HUNG]: 'Anh Hùng',
      [USER_UNKNOWN]: USER_UNKNOWN,
    };
    const text = formatWeeklyLoadSummary(SAMPLE_LOAD_WEEK, {
      sortBy: 'meetings',
      memberNameOf: (id) => names[id] ?? 'Một thành viên',
      formatDuration: (m) => `${m} phút`,
      formatSignal: (_s, sig) => `Signal ${sig}`,
      labels: {
        title: 'Thời gian họp',
        range: 'Từ 2026-12-07 đến 2026-12-13',
        total: 'Cả nhóm',
        meetingsCount: (n) => `${n} cuộc họp`,
        someone: 'Một thành viên',
        noMembers: 'Không có',
        trimTitle: 'Họp lặp lại có thể bớt',
        trimNone: 'Chưa có',
        trimCount: (s) => `${s.meetings} cuộc họp, trung bình ${s.averageMinutes} phút`,
        seriesCut: 'Chỉ hiện các nhóm đáng xem nhất.',
        readCut: 'Số liệu có thể còn thiếu.',
      },
    });
    expect(text).toContain('Thời gian họp\nTừ 2026-12-07 đến 2026-12-13');
    expect(text).toContain('Cả nhóm: 6 cuộc họp, 300 phút');
    // Sorted by meetings desc: Anh Hùng (5) before Chị Lan (2) before fallback member (2, 30m).
    const hungPos = text.indexOf('- Anh Hùng: 5 cuộc họp, 90 phút');
    const lanPos = text.indexOf('- Chị Lan: 2 cuộc họp, 180 phút');
    const fallbackPos = text.indexOf('- Một thành viên: 2 cuộc họp, 30 phút');
    expect(hungPos).toBeGreaterThan(-1);
    expect(lanPos).toBeGreaterThan(hungPos);
    expect(fallbackPos).toBeGreaterThan(lanPos);
    expect(text).toContain('- Giao ban tuần (4 cuộc họp, trung bình 45 phút)');
    expect(text).toContain('* Signal few_people');
    expect(text).toContain('Số liệu có thể còn thiếu.');
    expect(text).not.toContain(USER_UNKNOWN);
    expect(text).not.toContain(SERIES_1);
    expect(text).not.toContain('\u202E');
  });
});

describe('Meeting Insights Workbench mounted DOM & a11y flows (#9757)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.queryFetches.length = 0;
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

  it('supports SearchResults stage filtering, flat vs group-by-meeting toggle, per-hit quote copy with stale-async guard, and unmount timer cleanup', async () => {
    vi.useFakeTimers();
    let resolveFirst!: () => void;
    let resolveThird!: () => void;
    let callIdx = 0;
    const writeText = vi.fn((_text: string) => {
      callIdx += 1;
      if (callIdx === 1) {
        return new Promise<void>((res) => {
          resolveFirst = res;
        });
      }
      if (callIdx === 2) {
        return Promise.reject(new Error('denied'));
      }
      if (callIdx === 3) {
        return new Promise<void>((res) => {
          resolveThird = res;
        });
      }
      return Promise.resolve();
    });
    stubClipboard(writeText);

    const result: MeetingSearchResult = { hits: SAMPLE_HITS, hasMore: false, capped: false };
    const { container, render, root } = mount(
      <SearchResults slug="acme" result={result} typed="chiet khau" page={1} onPage={() => undefined} />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="meeting-search-summary"]')?.textContent).toContain('3 kết quả trong 2 cuộc họp');
    const allStageBtn = container.querySelector('[data-testid="meeting-search-stage-all"]');
    const pubStageBtn = container.querySelector('[data-testid="meeting-search-stage-published"]');
    const draftStageBtn = container.querySelector('[data-testid="meeting-search-stage-draft"]');
    expect(allStageBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(allStageBtn?.className).toContain('max-md:min-h-11');
    expect(pubStageBtn?.textContent).toContain('2');
    expect(draftStageBtn?.textContent).toContain('1');
    expect(container.querySelector('[data-testid="meeting-search-stage-filter"]')?.getAttribute('role')).toBe('group');
    expect(container.querySelector('[data-testid="meeting-search-view-mode"]')?.getAttribute('role')).toBe('group');

    // Filter to draft hits (0 extra RPCs).
    await act(async () => {
      clickNode(draftStageBtn);
    });
    expect(draftStageBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="meeting-search-hit"]')).toHaveLength(1);
    expect(state.queryFetches).toEqual([]);

    // Switch back to all and toggle Group by meeting.
    await act(async () => {
      clickNode(allStageBtn);
    });
    const groupBtn = container.querySelector('[data-testid="meeting-search-view-meeting"]');
    await act(async () => {
      clickNode(groupBtn);
    });
    expect(groupBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(groupBtn?.className).toContain('max-md:min-h-11');
    expect(container.querySelectorAll('[data-testid="meeting-search-group"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid="meeting-search-hit"]')).toHaveLength(3);

    // Click copy on first hit (pending), then click copy on second hit (rejects immediately): stale first resolve must not overwrite failure.
    const copyButtons = container.querySelectorAll('[data-testid="meeting-search-copy-quote"]');
    expect(copyButtons).toHaveLength(3);
    expect(copyButtons[0]?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(copyButtons[0]);
      clickNode(copyButtons[1]);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect((writeText.mock.calls[0] as unknown as [string])[0]).toBe(
      'Họp báo giá Q1 [1:12] Chị Lan: Anh Tuấn đề nghị chiết khấu 5% cho đơn đầu',
    );
    const status = container.querySelector('[data-testid="meeting-search-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.contentSearch.copyQuoteFailed);

    await act(async () => {
      resolveFirst();
      await flushMicrotasks();
    });
    expect(status?.textContent).toBe(viMessages.meetings.contentSearch.copyQuoteFailed);

    // Success-then-success race across two different hits: newer click resolves first, older resolves last -> newer stays copied.
    await act(async () => {
      clickNode(copyButtons[0]);
      clickNode(copyButtons[1]);
      await flushMicrotasks();
    });
    expect(copyButtons[1]?.textContent).toContain(viMessages.meetings.contentSearch.copiedQuote);
    expect(copyButtons[0]?.textContent).toContain(viMessages.meetings.contentSearch.copyQuote);
    expect(status?.textContent).toBe(viMessages.meetings.contentSearch.copiedQuoteStatus);
    await act(async () => {
      resolveThird();
      await flushMicrotasks();
    });
    expect(copyButtons[1]?.textContent).toContain(viMessages.meetings.contentSearch.copiedQuote);
    expect(copyButtons[0]?.textContent).toContain(viMessages.meetings.contentSearch.copyQuote);

    // Empty-filter reset path on a published-only page.
    await render(
      <SearchResults
        slug="acme"
        result={{ hits: [sampleHit()], hasMore: false, capped: false }}
        typed="chiet khau"
        page={1}
        onPage={() => undefined}
      />,
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-search-stage-draft"]'));
    });
    expect(container.querySelector('[data-testid="meeting-search-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-search-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="meeting-search-hit"]')).toHaveLength(1);

    // Unmount before feedback timer elapses: no timer leaks or state updates after unmount.
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('clears MeetingSearch input on Escape while respecting IME composition', async () => {
    const { container, render } = mount(<MeetingSearch slug="acme" />, 'vi');
    await render();

    const input =
      container.querySelector('[data-testid="meeting-content-search"]')?.querySelector('input[type="search"]') ?? null;
    expect(input).not.toBeNull();
    await act(async () => {
      setFieldValue(input!, 'chiết khấu');
    });
    expect(input?.value).toBe('chiết khấu');

    // Escape while composing must not clear the input.
    await act(async () => {
      input!.dispatchEvent({ type: 'compositionstart', bubbles: true });
      input!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(input?.value).toBe('chiết khấu');

    // Plain Escape after composition ends clears the input with zero RPCs.
    await act(async () => {
      input!.dispatchEvent({ type: 'compositionend', bubbles: true });
      input!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(input?.value).toBe('');
    expect(state.queryFetches).toEqual([]);
  });

  it('supports diacritic-insensitive quick-filter and 1-click report copy in MeetingTrackerHits and TrackersWeek with 0 extra RPCs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    state.client.setQueryData(['meetings', 'tracker', 'hits'], SAMPLE_TRACKER_HITS);
    state.client.setQueryData(['meetings', 'transcript', 'get'], SAMPLE_TRANSCRIPT);
    state.client.setQueryData(['meetings', 'tracker', 'week'], SAMPLE_TRACKER_WEEK);
    state.client.setQueryData(['org', 'get'], { role: 'member', members: [] });

    const { container, render, root } = mount(
      <div>
        <MeetingTrackerHits meetingId={MEETING_1} onJump={() => undefined} />
        <TrackersWeek slug="acme" />
      </div>,
      'vi',
    );
    await render();
    state.queryFetches.length = 0;

    // MeetingTrackerHits quick-filter (diacritic-insensitive) + empty-filter reset + copy hits.
    const hitsFilter = container.querySelector('[data-testid="tracker-hits-filter"]');
    expect(hitsFilter).not.toBeNull();
    await act(async () => {
      setFieldValue(hitsFilter!, 'dai viet');
    });
    expect(container.querySelectorAll('[data-testid="tracker-hit"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="tracker-hit"]')?.textContent).toContain('Đại Việt');

    const hitsCopyBtn = container.querySelector('[data-testid="tracker-hits-copy"]');
    expect(hitsCopyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(hitsCopyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedHits = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedHits).toContain('Đại Việt');
    expect(copiedHits).toContain('[2:05] Anh Hùng: Bên Đại Việt hẹn phản hồi chiều mai.');
    expect(copiedHits).not.toContain('giá');

    const hitsStatus = container.querySelector('[data-testid="tracker-hits-copy-status"]');
    expect(hitsStatus?.getAttribute('role')).toBe('status');
    expect(hitsStatus?.getAttribute('aria-live')).toBe('polite');
    expect(hitsStatus?.textContent).toBe(viMessages.meetings.trackers.copiedHitsStatus);

    // Non-matching filter shows reset button and restores hits.
    await act(async () => {
      setFieldValue(hitsFilter!, 'khong ton tai');
    });
    expect(container.querySelector('[data-testid="tracker-hits-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="tracker-hits-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="tracker-hit"]')).toHaveLength(2);

    // TrackersWeek quick-filter + Escape clear + 1-click weekly report copy.
    const weekFilter = container.querySelector('[data-testid="trackers-week-filter"]');
    expect(weekFilter).not.toBeNull();
    await act(async () => {
      setFieldValue(weekFilter!, 'gia');
    });
    expect(container.querySelectorAll('[data-testid="trackers-term"]')).toHaveLength(1);

    await act(async () => {
      weekFilter!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(container.querySelectorAll('[data-testid="trackers-term"]')).toHaveLength(2);

    const weekCopyBtn = container.querySelector('[data-testid="trackers-week-copy"]');
    expect(weekCopyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(weekCopyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    const copiedWeek = (writeText.mock.calls[1] as unknown as [string])[0];
    expect(copiedWeek).toContain('2026-12-07');
    expect(copiedWeek).toContain('- giá (5 lần)');
    expect(copiedWeek).toContain('- Đại Việt (1 lần)');
    expect(copiedWeek).not.toContain(MEETING_1);
    expect(copiedWeek).not.toContain(TERM_1);
    expect(copiedWeek).not.toContain('\u202E');

    const weekStatus = container.querySelector('[data-testid="trackers-week-copy-status"]');
    expect(weekStatus?.getAttribute('role')).toBe('status');
    expect(weekStatus?.getAttribute('aria-live')).toBe('polite');
    expect(weekStatus?.textContent).toBe(viMessages.meetings.trackers.copiedWeekReportStatus);
    expect(state.queryFetches).toEqual([]);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('supports MeetingLoad member sorting toggle and 1-click weekly load summary copy without raw UUIDs', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    state.client.setQueryData(['org', 'get'], {
      role: 'owner',
      members: [
        { userId: USER_LAN, displayName: 'Chị Lan', email: 'lan@example.test' },
        { userId: USER_HUNG, displayName: 'Anh Hùng', email: 'hung@example.test' },
      ],
    });
    state.client.setQueryData(['meetings', 'load', 'week'], SAMPLE_LOAD_WEEK);

    const { container, render, root } = mount(<MeetingLoad slug="acme" />, 'vi');
    await render();
    state.queryFetches.length = 0;

    const sortGroup = container.querySelector('[data-testid="load-member-sort"]');
    expect(sortGroup?.getAttribute('role')).toBe('group');
    const minutesBtn = container.querySelector('[data-testid="load-sort-minutes"]');
    const meetingsBtn = container.querySelector('[data-testid="load-sort-meetings"]');
    expect(minutesBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(meetingsBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(minutesBtn?.className).toContain('max-md:min-h-11');
    expect(meetingsBtn?.className).toContain('max-md:min-h-11');

    // Default sort (minutes desc): Chị Lan (180m) first, Anh Hùng (90m) second.
    const rowsBefore = container.querySelectorAll('[data-testid="load-member-row"]');
    expect(rowsBefore[0]?.textContent).toContain('Chị Lan');
    expect(rowsBefore[1]?.textContent).toContain('Anh Hùng');

    // Switch sort to meetings desc: Anh Hùng (5) first, Chị Lan (2) second.
    await act(async () => {
      clickNode(meetingsBtn);
    });
    expect(meetingsBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(minutesBtn?.getAttribute('aria-pressed')).toBe('false');
    const rowsAfter = container.querySelectorAll('[data-testid="load-member-row"]');
    expect(rowsAfter[0]?.textContent).toContain('Anh Hùng');
    expect(rowsAfter[1]?.textContent).toContain('Chị Lan');
    expect(state.queryFetches).toEqual([]);

    // Copy weekly load summary reflects current sort order and omits raw UUIDs/bidi chars.
    const copyBtn = container.querySelector('[data-testid="load-copy-summary"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedLoad = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedLoad).toContain('Thời gian họp');
    expect(copiedLoad).toContain('Cả nhóm (cộng của mọi người): 6 cuộc họp, 5 giờ');
    expect(copiedLoad.indexOf('Anh Hùng')).toBeLessThan(copiedLoad.indexOf('Chị Lan'));
    expect(copiedLoad).toContain('Giao ban tuần');
    expect(copiedLoad).not.toContain(USER_LAN);
    expect(copiedLoad).not.toContain(USER_UNKNOWN);
    expect(copiedLoad).not.toContain(SERIES_1);
    expect(copiedLoad).not.toContain('\u202E');

    const status = container.querySelector('[data-testid="load-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.load.copiedSummaryStatus);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('keeps deep vi/en message parity with zero em dashes across search, trackers, and load', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => {
        const next = prefix ? `${prefix}.${k}` : k;
        return typeof v === 'object' && v !== null ? collectKeys(v as Record<string, unknown>, next) : [next];
      });
    const collectValues = (obj: Record<string, unknown>): string[] =>
      Object.entries(obj).flatMap(([, v]) =>
        typeof v === 'object' && v !== null ? collectValues(v as Record<string, unknown>) : [String(v)],
      );

    for (const section of ['contentSearch', 'trackers', 'load'] as const) {
      const viSection = viMessages.meetings[section] as unknown as Record<string, unknown>;
      const enSection = en.meetings[section] as unknown as Record<string, unknown>;
      expect(collectKeys(viSection).sort()).toEqual(collectKeys(enSection).sort());
      for (const val of [...collectValues(viSection), ...collectValues(enSection)]) {
        expect(val).not.toContain('—');
      }
    }
  });
});
