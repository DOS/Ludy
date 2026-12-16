// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingListItem, Transcript } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildMeetingsTabUrl,
  EMPTY_MEETING_FILTER,
  filterAndSortMeetings,
  parseMeetingsTab,
  sliceMeetingRowBadges,
  syncMeetingsTabUrl,
} from '../src/lib/meetings-list.ts';
import { activeTranscriptSegment } from '../src/lib/transcript-focus.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  keepTranscriptPending: false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.transcript.get') {
                if (client.keepTranscriptPending) return new Promise(() => undefined);
                return { meetingId: 'm1', isRecorder: false, stage: 'none', segments: [] };
              }
              if (route === 'org.get') return { role: 'member', members: [] };
              if (route === 'meetings.list') return [];
              if (route === 'meetings.sample.status') return { dismissed: true };
              if (route === 'meetings.today.facts') return { enabled: false, totalMinutes: 0, items: [] };
              if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
              if (route === 'meetings.actionItems.openList') {
                return { rows: [], hasMore: false, totalOpen: 0, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] };
              }
              if (route === 'meetings.decisions.list') {
                return { rows: [], hasMore: false, series: [], rowSeries: [], dealOptions: [], projectOptions: [], capped: false };
              }
              if (route === 'meetings.ask.status' || route === 'meetings.assignee.status') {
                return { available: false, reason: 'off', estimate: null };
              }
              if (route === 'ai.meter') {
                return { aiOn: false, state: 'ok', resetAt: null, percent: null };
              }
              if (route === 'chart.get') {
                return { seats: [], units: [] };
              }
              if (route === 'meetingPlatform.recordings') return [];
              if (route === 'calendar.providers') return [];
              if (route === 'meetings.transcript.status') return { meetingId: 'm1', enabled: false, state: 'none', runId: null, errorCode: null };
              if (route === 'meetings.transcript.redactCandidates') return { candidates: [], truncated: false };
              if (route === 'meetings.highlight.list') return { highlights: [] };
              if (route === 'meetings.translation.transcriptStatus') {
                return { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null };
              }
              if (route === 'meetings.translation.transcriptGet') return { meetingId: 'm1', to: 'en', parts: [] };
              return {};
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }) }));
vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
  }),
}));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsPage } = await import('../src/routes/meetings.tsx');
const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');
const { handleExtraAddressKeyDown } = await import('../src/components/meeting-followup.tsx');

const makeSegment = (id: string, startSeconds: number, endSeconds: number, text: string): Transcript['segments'][number] => ({
  id,
  startSeconds,
  endSeconds,
  speakerLabel: 'Lan',
  text,
  stage: 'published',
  corrected: false,
  source: 'ludy',
});

const makeMeeting = (over: Partial<MeetingListItem> = {}): MeetingListItem => ({
  id: '00000000-0000-4000-8000-000000000001',
  title: 'Họp giao ban',
  language: 'vi',
  visibility: 'org',
  status: 'ready',
  recorderUserId: '11111111-1111-4111-8111-111111111111',
  startedAt: '2026-12-01T02:00:00.000Z',
  endedAt: '2026-12-01T02:30:00.000Z',
  lengthSeconds: 1800,
  keepVideo: false,
  liveNotes: false,
  summaryTemplate: 'general',
  place: null,
  audioRetentionDate: '2027-01-01',
  textRetentionDate: null,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: true,
  platform: 'meet',
  readersCount: 3,
  createdAt: '2026-12-01T02:00:00.000Z',
  updatedAt: '2026-12-01T02:30:00.000Z',
  labels: [],
  ...over,
});

describe('activeTranscriptSegment helper', () => {
  const segments = [
    makeSegment('s1', 0, 4, 'Mở đầu'),
    makeSegment('s2', 4, 10, 'Báo giá'),
    makeSegment('s3', 15, 22, 'Chốt hợp đồng'),
  ];

  it('returns undefined for missing, negative, or non-finite time and empty segment lists', () => {
    expect(activeTranscriptSegment(segments, null)).toBeUndefined();
    expect(activeTranscriptSegment(segments, undefined)).toBeUndefined();
    expect(activeTranscriptSegment(segments, -1)).toBeUndefined();
    expect(activeTranscriptSegment(segments, Number.NaN)).toBeUndefined();
    expect(activeTranscriptSegment(segments, Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(activeTranscriptSegment([], 5)).toBeUndefined();
  });

  it('picks the active segment within its time window and prefers the newer start at boundaries', () => {
    expect(activeTranscriptSegment(segments, 0)?.id).toBe('s1');
    expect(activeTranscriptSegment(segments, 3.5)?.id).toBe('s1');
    expect(activeTranscriptSegment(segments, 4)?.id).toBe('s2');
    expect(activeTranscriptSegment(segments, 9.9)?.id).toBe('s2');
    expect(activeTranscriptSegment(segments, 12)).toBeUndefined();
    expect(activeTranscriptSegment(segments, 18)?.id).toBe('s3');
    expect(activeTranscriptSegment(segments, 25)).toBeUndefined();
  });

  it('handles overlapping windows and zero-duration segments safely', () => {
    const overlapping = [
      makeSegment('o1', 0, 10, 'First'),
      makeSegment('o2', 5, 8, 'Nested'),
      makeSegment('o3', 12, 12, 'Zero width'),
      makeSegment('o4', 20, 25, 'Later'),
    ];
    expect(activeTranscriptSegment(overlapping, 6)?.id).toBe('o2');
    expect(activeTranscriptSegment(overlapping, 9)?.id).toBe('o1');
    expect(activeTranscriptSegment(overlapping, 14)?.id).toBe('o3');
    expect(activeTranscriptSegment(overlapping, 26)).toBeUndefined();
  });
});

describe('MeetingTranscript skeleton, active segment highlight, and autoFollow (#9218)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.keepTranscriptPending = false;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders layout-matched TranscriptSkeleton while transcript query is pending', () => {
    client.current.clear();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingTranscript meetingId="m1" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="meeting-transcript-skeleton"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
  });

  it('marks the active segment and scrolls with reduced-motion awareness when autoFollow is enabled', async () => {
    client.current.clear();
    client.current.setQueryData(['meetings', 'transcript', 'get', { meetingId: 'm1' }], {
      meetingId: 'm1',
      isRecorder: false,
      stage: 'published',
      segments: [
        makeSegment('s1', 0, 5, 'Câu một'),
        makeSegment('s2', 5, 10, 'Câu hai'),
      ],
    });
    client.current.setQueryData(['meetings', 'transcript', 'status', { meetingId: 'm1' }], { meetingId: 'm1', enabled: false, state: 'none', runId: null, errorCode: null });
    client.current.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: 'm1' }], { candidates: [], truncated: false });
    client.current.setQueryData(['meetings', 'highlight', 'list', { meetingId: 'm1' }], { meetingId: 'm1', highlights: [] });
    client.current.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: 'm1' }], { enabled: false, state: 'none', to: 'en', done: 0, total: 0, remaining: 0, errorCode: null });
    client.current.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: 'm1' }], { meetingId: 'm1', to: 'en', parts: [] });

    const scrollCalls: Array<{ text: string; options: ScrollIntoViewOptions | undefined }> = [];
    let reducedMotion = false;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const proto = FakeDomNode.prototype as unknown as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
    const savedScrollIntoView = proto.scrollIntoView;
    proto.scrollIntoView = function (this: FakeDomNode, options?: ScrollIntoViewOptions) {
      scrollCalls.push({ text: this.textContent, options });
    };
    (globalThis as unknown as { matchMedia: (query: string) => { matches: boolean } }).matchMedia = () => ({ matches: reducedMotion });

    try {
      const body = domHarness.installScopedDom();
      (globalThis as unknown as { location: { pathname: string; search: string } }).location = { pathname: '/acme/meetings/m1', search: '' };
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderAt = async (seconds: number, follow: boolean) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={client.current}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                <MeetingTranscript meetingId="m1" currentTimeSeconds={seconds} autoFollow={follow} />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      };

      await renderAt(2, true);
      const linesAt2 = container.querySelectorAll('[data-testid="transcript-line"]');
      expect(linesAt2).toHaveLength(2);
      expect(linesAt2[0]?.getAttribute('data-active-segment')).toBe('true');
      expect(linesAt2[1]?.getAttribute('data-active-segment')).toBeNull();
      expect(scrollCalls).toHaveLength(1);
      expect(scrollCalls[0]?.options).toEqual({ block: 'nearest', behavior: 'smooth' });

      reducedMotion = true;
      await renderAt(7, true);
      const linesAt7 = container.querySelectorAll('[data-testid="transcript-line"]');
      expect(linesAt7[0]?.getAttribute('data-active-segment')).toBeNull();
      expect(linesAt7[1]?.getAttribute('data-active-segment')).toBe('true');
      expect(scrollCalls).toHaveLength(2);
      expect(scrollCalls[1]?.options).toEqual({ block: 'nearest', behavior: 'auto' });

      await renderAt(3, false);
      expect(scrollCalls).toHaveLength(2);
    } finally {
      if (savedScrollIntoView) proto.scrollIntoView = savedScrollIntoView;
      else delete proto.scrollIntoView;
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('Vietnamese IME composition Enter guard (#9218)', () => {
  it('blocks Enter submission during IME composition (isComposing or keyCode 229)', () => {
    const onSubmit = vi.fn();
    const preventDefault = vi.fn();

    handleExtraAddressKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: true }, preventDefault }, onSubmit);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();

    handleExtraAddressKeyDown({ key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false }, preventDefault }, onSubmit);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();

    handleExtraAddressKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 229 }, preventDefault }, onSubmit);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();

    handleExtraAddressKeyDown({ key: 'a', keyCode: 65, nativeEvent: { isComposing: false }, preventDefault }, onSubmit);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();

    handleExtraAddressKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false }, preventDefault }, onSubmit);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('Meetings URL tab sync helpers and popstate (#9218)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('parses and formats meetingsTab query params while preserving unrelated params and hash', () => {
    expect(parseMeetingsTab('')).toBe('recorded');
    expect(parseMeetingsTab('?meetingsTab=today')).toBe('today');
    expect(parseMeetingsTab('?meetingsTab=actions')).toBe('actions');
    expect(parseMeetingsTab('?tab=decisions')).toBe('decisions');
    expect(parseMeetingsTab('?meetingsTab=unknown')).toBe('recorded');

    expect(buildMeetingsTabUrl({ pathname: '/acme/meetings', search: '?tool=digest', hash: '#top' }, 'upcoming')).toBe(
      '/acme/meetings?tool=digest&meetingsTab=upcoming#top',
    );
    expect(buildMeetingsTabUrl({ pathname: '/acme/meetings', search: '?tool=digest&meetingsTab=upcoming&tab=old' }, 'recorded')).toBe(
      '/acme/meetings?tool=digest',
    );
  });

  it('syncs active tab to window.history.replaceState on click and responds to popstate', async () => {
    client.current.clear();
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/acme/meetings', search: '?meetingsTab=decisions', hash: '' };
    const replaceCalls: string[] = [];
    const popListeners = new Set<() => void>();

    const origAdd = globalThis.addEventListener;
    globalThis.addEventListener = ((type: string, fn: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === 'popstate' && typeof fn === 'function') popListeners.add(fn as () => void);
      origAdd.call(globalThis, type, fn, options);
    }) as typeof globalThis.addEventListener;

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, url: string) => void } }).history = {
      state: { idx: 1 },
      replaceState: (_s, _t, url) => {
        replaceCalls.push(url);
        const qIdx = url.indexOf('?');
        loc.search = qIdx >= 0 ? url.slice(qIdx) : '';
      },
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={client.current}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const decisionsTab = container.querySelector('[data-testid="meetings-tab-decisions"]');
      expect(decisionsTab?.getAttribute('aria-selected')).toBe('true');

      const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
      await act(async () => {
        todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });

      expect(replaceCalls).toEqual(['/acme/meetings?meetingsTab=today']);
      expect(todayTab?.getAttribute('aria-selected')).toBe('true');

      loc.search = '?meetingsTab=actions';
      await act(async () => {
        for (const fn of popListeners) fn();
      });

      const actionsTab = container.querySelector('[data-testid="meetings-tab-actions"]');
      expect(actionsTab?.getAttribute('aria-selected')).toBe('true');

      syncMeetingsTabUrl('recorded');
      expect(loc.search).toBe('');
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('Meetings badge overflow slicing, decluttered rows, and non-mutating sorting (#9218)', () => {
  beforeEach(() => {
    client.current.clear();
  });

  it('slices badges cleanly to at most 2 inline and collects overflow', () => {
    expect(sliceMeetingRowBadges(['a', 'b'])).toEqual({ visible: ['a', 'b'], overflow: [], overflowCount: 0 });
    expect(sliceMeetingRowBadges(['a', 'b', 'c', 'd'])).toEqual({
      visible: ['a', 'b'],
      overflow: ['c', 'd'],
      overflowCount: 2,
    });
    expect(sliceMeetingRowBadges([], 2)).toEqual({ visible: [], overflow: [], overflowCount: 0 });
  });

  it('declutters rows with 3+ labels or entity links behind a +N popover trigger and defers rows after index 7', () => {
    const busyMeeting = makeMeeting({
      id: '00000000-0000-4000-8000-000000000099',
      title: 'Cuộc họp nhiều nhãn',
      startedAt: '2026-12-10T02:00:00.000Z',
      endedAt: '2026-12-10T02:30:00.000Z',
      createdAt: '2026-12-10T02:00:00.000Z',
      labels: ['Nhãn 1', 'Nhãn 2', 'Nhãn 3', 'Nhãn 4'],
      links: [
        { kind: 'party', id: 'p1', name: 'Khách A' },
        { kind: 'deal', id: 'd1', name: 'Cơ hội B' },
        { kind: 'project', id: 'pr1', name: 'Dự án C' },
      ],
    });
    const extraRows = Array.from({ length: 9 }, (_, i) =>
      makeMeeting({
        id: `00000000-0000-4000-8000-00000000001${i}`,
        title: `Cuộc họp ${i + 1}`,
        startedAt: `2026-12-0${Math.max(1, 9 - i)}T02:00:00.000Z`,
      }),
    );

    client.current.setQueryData(['meetings', 'list', { limit: 200 }], [busyMeeting, ...extraRows]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client.current}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );

    const firstRow = html.split('data-testid="meeting-row"')[1] ?? '';
    expect(firstRow.match(/data-testid="meeting-row-label"/g)).toHaveLength(2);
    expect(firstRow.match(/data-testid="meeting-row-entity-badge"/g)).toHaveLength(2);
    expect(firstRow).toContain('data-testid="meeting-row-more-badges"');
    expect(firstRow).toContain('>+3<');
    expect(firstRow).toContain('Toàn tổ chức · 3 người đọc');
    expect(firstRow).toContain('Âm thanh · Bản ghi lời');
    expect(html).toContain('meetings-tablist-scroll');

    // First 8 rows stay eager; rows at index >= 8 opt into content-visibility containment.
    const rows = html.split('<tr ').filter((chunk) => chunk.includes('data-testid="meeting-row"'));
    expect(rows).toHaveLength(10);
    expect(rows.slice(0, 8).every((r) => !r.includes('meetings-list-row'))).toBe(true);
    expect(rows.slice(8).every((r) => r.includes('meetings-list-row'))).toBe(true);
  });

  it('sorts meetings via toSorted without mutating the input array', () => {
    const a = makeMeeting({ id: 'a', title: 'Beta', startedAt: '2026-12-01T00:00:00Z', lengthSeconds: 100 });
    const b = makeMeeting({ id: 'b', title: 'Alpha', startedAt: '2026-12-03T00:00:00Z', lengthSeconds: 600 });
    const c = makeMeeting({ id: 'c', title: 'Gamma', startedAt: '2026-12-02T00:00:00Z', lengthSeconds: 300 });
    const input = [a, b, c] as const;

    expect(filterAndSortMeetings(input, EMPTY_MEETING_FILTER, 'started_desc').map((m) => m.id)).toEqual(['b', 'c', 'a']);
    expect(filterAndSortMeetings(input, EMPTY_MEETING_FILTER, 'started_asc').map((m) => m.id)).toEqual(['a', 'c', 'b']);
    expect(filterAndSortMeetings(input, EMPTY_MEETING_FILTER, 'title_asc').map((m) => m.id)).toEqual(['b', 'a', 'c']);
    expect(filterAndSortMeetings(input, EMPTY_MEETING_FILTER, 'duration_desc').map((m) => m.id)).toEqual(['b', 'c', 'a']);
    expect(input.map((m) => m.id)).toEqual(['a', 'b', 'c']);
  });
});
