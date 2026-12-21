// SPDX-License-Identifier: AGPL-3.0-only
// AI Meeting Notes Web UI/UX Overhaul M2b (#9221): URL ?tab= persistence + ?seg= precedence,
// sticky synced mini-player throttling/seeking/transcript sync, layout-matched detail skeleton,
// 2-column desktop workspace, and accessible CSS smooth disclosures.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createRef, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BriefFacts, MeetingDetail, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MEETING_DETAIL_TABS,
  buildMeetingDetailTabUrl,
  isMeetingDetailTab,
  parseMeetingDetailTab,
  syncMeetingDetailTabUrl,
} from '../src/lib/meeting-detail-tab.ts';
import type { PlaybackRate } from '../src/lib/playback.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000001';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const SEG_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SEG_2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  keepMeetingPending: false,
  meetingId: '00000000-0000-4000-8000-000000000001',
  seg: undefined as string | undefined,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.get' && state.keepMeetingPending) {
                return new Promise(() => undefined);
              }
              return new Promise(() => undefined);
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob(['audio-bytes'], { type: 'audio/webm' }) })),
    fetchVideoTicket: vi.fn(async () => 'ticket-1'),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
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
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme', id: state.meetingId }),
    useSearch: () => (state.seg ? { seg: state.seg } : {}),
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

const { MeetingDetailPage, MeetingDetailSkeleton } = await import('../src/routes/meeting-detail.tsx');
const {
  MeetingMiniPlayer,
  SEEK_STEP_SECONDS,
  TIME_UPDATE_THROTTLE_MS,
  clampSeekSeconds,
  createTimeUpdateThrottler,
  formatMiniPlayerTime,
  sliderProgressPercent,
} = await import('../src/components/meeting-mini-player.tsx');
const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');
const { SmoothDisclosure } = await import('../src/components/smooth-disclosure.tsx');
const { TodayAgenda } = await import('../src/components/meeting-agenda.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setFakeRangeValue(node: FakeDomNode, nextValue: string): void {
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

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

const makeMeetingDetail = (over: Partial<MeetingDetail> = {}): MeetingDetail => ({
  id: MEETING_ID,
  title: 'Họp giao ban tuần',
  language: 'vi',
  visibility: 'org',
  status: 'ready',
  recorderUserId: RECORDER_ID,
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
  consentMethod: 'told_at_start',
  consentConfirmedBy: RECORDER_ID,
  consentConfirmedAt: '2026-12-01T01:59:00.000Z',
  consentNoticeVersion: 'v1',
  recordingStopReason: null,
  platformTranscriptCut: false,
  readers: [],
  videoRetentionDate: null,
  isRecorder: false,
  minutesTemplate: null,
  ...over,
});

function seedMeetingDetailQueries(meeting: MeetingDetail, segments: Transcript['segments'] = []): void {
  state.meetingId = meeting.id;
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['org', 'get'], { role: 'member', name: 'Acme', members: [{ userId: RECORDER_ID, displayName: 'Lan', email: 'lan@example.com', role: 'member' }] });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: segments.length > 0 ? 'published' : 'none',
    segments,
  });
  state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], { candidates: [], truncated: false });
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], { meetingId: meeting.id, highlights: [] });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: meeting.id }], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: meeting.id }], { meetingId: meeting.id, to: 'en', parts: [] });
}

describe('Meeting Detail URL tab parsing and sync helpers (#9221)', () => {
  it('validates known tab names and resolves ?tab= with ?seg= precedence', () => {
    expect(MEETING_DETAIL_TABS).toEqual(['summary', 'transcript', 'followup', 'settings']);
    expect(isMeetingDetailTab('summary')).toBe(true);
    expect(isMeetingDetailTab('transcript')).toBe(true);
    expect(isMeetingDetailTab('unknown')).toBe(false);
    expect(isMeetingDetailTab(null)).toBe(false);

    expect(parseMeetingDetailTab('')).toBe('summary');
    expect(parseMeetingDetailTab('?tab=followup')).toBe('followup');
    expect(parseMeetingDetailTab('?tab=settings')).toBe('settings');
    expect(parseMeetingDetailTab('?tab=invalid')).toBe('summary');
    expect(parseMeetingDetailTab(`?seg=${SEG_1_ID}`)).toBe('transcript');
    expect(parseMeetingDetailTab('', SEG_1_ID)).toBe('transcript');
    // Explicit ?tab= wins over ?seg= when user clicks another tab while seg stays in URL.
    expect(parseMeetingDetailTab(`?seg=${SEG_1_ID}&tab=summary`, SEG_1_ID)).toBe('summary');
  });

  it('builds tab URLs while keeping ?seg=, unrelated params, and hashes intact', () => {
    expect(buildMeetingDetailTabUrl({ pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: '#notes' }, 'transcript')).toBe(
      `/acme/meetings/${MEETING_ID}?tab=transcript#notes`,
    );
    expect(buildMeetingDetailTabUrl({ pathname: `/acme/meetings/${MEETING_ID}`, search: '?foo=1&tab=transcript' }, 'summary')).toBe(
      `/acme/meetings/${MEETING_ID}?foo=1`,
    );
    // Keep explicit tab=summary when ?seg= is still present so returning to summary is durable.
    expect(buildMeetingDetailTabUrl({ pathname: `/acme/meetings/${MEETING_ID}`, search: `?seg=${SEG_1_ID}` }, 'summary')).toBe(
      `/acme/meetings/${MEETING_ID}?seg=${SEG_1_ID}&tab=summary`,
    );
  });

  it('syncs history.replaceState safely and avoids redundant calls', () => {
    const savedWindow = (globalThis as { window?: unknown }).window;
    const replaceCalls: string[] = [];
    const loc = { pathname: `/acme/meetings/${MEETING_ID}`, search: '', hash: '' };
    (globalThis as unknown as { window: { location: typeof loc; history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void } } }).window = {
      location: loc,
      history: {
        state: { idx: 2 },
        replaceState: (_s, _t, url) => {
          replaceCalls.push(url);
          const idx = url.indexOf('?');
          loc.search = idx >= 0 ? url.slice(idx) : '';
        },
      },
    };
    try {
      syncMeetingDetailTabUrl('summary');
      expect(replaceCalls).toEqual([]);
      syncMeetingDetailTabUrl('followup');
      expect(replaceCalls).toEqual([`/acme/meetings/${MEETING_ID}?tab=followup`]);
      syncMeetingDetailTabUrl('followup');
      expect(replaceCalls).toHaveLength(1);
    } finally {
      if (savedWindow !== undefined) (globalThis as { window?: unknown }).window = savedWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('MeetingMiniPlayer pure utilities and 250ms throttler (#9221)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clamps seek timestamps, computes slider percentages, and formats clock times cleanly', () => {
    expect(SEEK_STEP_SECONDS).toBe(10);
    expect(clampSeekSeconds(-5, 120)).toBe(0);
    expect(clampSeekSeconds(Number.NaN, 120)).toBe(0);
    expect(clampSeekSeconds(150, 120)).toBe(120);
    expect(clampSeekSeconds(42, null)).toBe(42);
    expect(clampSeekSeconds(42, Number.POSITIVE_INFINITY)).toBe(42);

    expect(sliderProgressPercent(30, 120)).toBe(25);
    expect(sliderProgressPercent(150, 120)).toBe(100);
    expect(sliderProgressPercent(10, 0)).toBe(0);

    expect(formatMiniPlayerTime(null)).toBe('0:00');
    expect(formatMiniPlayerTime(undefined, '--:--')).toBe('--:--');
    expect(formatMiniPlayerTime(-3, '0:00')).toBe('0:00');
    expect(formatMiniPlayerTime(65)).toBe('1:05');
    expect(formatMiniPlayerTime(3665)).toBe('1:01:05');
  });

  it('throttles high-frequency timeupdate calls to ~250ms and supports immediate flush & cancel', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));

    const emitted: number[] = [];
    const throttler = createTimeUpdateThrottler((seconds) => emitted.push(seconds), TIME_UPDATE_THROTTLE_MS);

    throttler.push(1.0);
    expect(emitted).toEqual([1.0]);

    vi.advanceTimersByTime(50);
    throttler.push(2.0);
    vi.advanceTimersByTime(50);
    throttler.push(3.5);
    expect(emitted).toEqual([1.0]);

    vi.advanceTimersByTime(200);
    expect(emitted).toEqual([1.0, 3.5]);

    // Immediate discrete flush ignores throttle window and drops stale pending updates.
    vi.advanceTimersByTime(40);
    throttler.push(4.0);
    throttler.flush(15.0);
    expect(emitted).toEqual([1.0, 3.5, 15.0]);
    vi.advanceTimersByTime(300);
    expect(emitted).toEqual([1.0, 3.5, 15.0]);

    throttler.push(16.0);
    vi.advanceTimersByTime(20);
    throttler.push(17.0);
    throttler.cancel();
    vi.advanceTimersByTime(500);
    expect(emitted).toEqual([1.0, 3.5, 15.0, 16.0]);
  });
});

describe('MeetingDetailSkeleton layout-matched loading state (#9221)', () => {
  it('renders layout-matched 2-column skeleton proportions with accessible loading label', () => {
    const html = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <MeetingDetailSkeleton label="Đang tải..." />
      </IntlProvider>,
    );
    expect(html).toContain('data-testid="meeting-detail-skeleton"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]');
    expect(html).toContain('Đang tải...');
  });
});

describe('MeetingMiniPlayer synced controls, scrub bar, and MeetingTranscript wiring (#9221)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    seedMeetingDetailQueries(makeMeetingDetail(), [
      makeSegment(SEG_1_ID, 0, 5, 'Mở đầu cuộc họp'),
      makeSegment(SEG_2_ID, 5, 12, 'Chốt kế hoạch'),
    ]);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('syncs Play/Pause, +/-10s step clamp, scrub slider, Follow Transcript toggle, and real audio events with MeetingTranscript', async () => {
    const body = domHarness.installScopedDom();
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    (globalThis as unknown as { matchMedia: (query: string) => { matches: boolean } }).matchMedia = () => ({ matches: true });

    const playCalls: number[] = [];
    const pauseCalls: number[] = [];
    const seekCalls: number[] = [];

    function Harness() {
      const audioRef = createRef<HTMLAudioElement>();
      const videoRef = createRef<HTMLVideoElement>();
      const [currentTime, setCurrentTime] = useState<number | null>(null);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);

      return (
        <div>
          <audio ref={audioRef} data-testid="test-audio" src="blob:audio" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow}
            isPlaying={isPlaying}
            rate={rate}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={(sec) => {
              seekCalls.push(sec);
              if (audioRef.current) audioRef.current.currentTime = sec;
              setCurrentTime(sec);
            }}
            onAutoFollowChange={setAutoFollow}
            onRateChange={setRate}
          />
          <MeetingTranscript
            meetingId={MEETING_ID}
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow && isPlaying}
          />
        </div>
      );
    }

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <Harness />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const audio = container.querySelector('[data-testid="test-audio"]') as unknown as FakeDomNode & {
        paused: boolean;
        ended: boolean;
        duration: number;
        currentTime: number;
        play: () => Promise<void>;
        pause: () => void;
      };
      audio.paused = true;
      audio.ended = false;
      audio.duration = 120;
      audio.currentTime = 0;
      audio.play = async () => {
        playCalls.push(1);
        audio.paused = false;
        audio.dispatchEvent({ type: 'play', bubbles: false });
      };
      audio.pause = () => {
        pauseCalls.push(1);
        audio.paused = true;
        audio.dispatchEvent({ type: 'pause', bubbles: false });
      };

      await act(async () => {
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });

      const timeDisplay = container.querySelector('[data-testid="mini-player-time"]');
      const seekRange = container.querySelector('[data-testid="mini-player-seek"]');
      expect(timeDisplay?.textContent).toBe('0:00 / 2:00');
      expect(seekRange?.disabled).toBe(false);
      expect(seekRange?.getAttribute('max')).toBe('120');

      const playBtn = container.querySelector('[data-testid="mini-player-play-toggle"]');
      await act(async () => {
        playBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(playCalls).toHaveLength(1);
      expect(playBtn?.getAttribute('aria-pressed')).toBe('true');

      // Advance timeupdate past the initial throttle window and verify segment 2 highlights.
      await act(async () => {
        audio.currentTime = 7;
        audio.dispatchEvent({ type: 'seeked', bubbles: false });
      });
      expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toBe('0:07 / 2:00');
      const lines = container.querySelectorAll('[data-testid="transcript-line"]');
      expect(lines).toHaveLength(2);
      expect(lines[0]?.getAttribute('data-active-segment')).toBeNull();
      expect(lines[1]?.getAttribute('data-active-segment')).toBe('true');

      // Forward +10s jumps to 17s; rewind -10s steps back to 7s; another rewind clamps at 0s.
      const forwardBtn = container.querySelector('[data-testid="mini-player-forward"]');
      const rewindBtn = container.querySelector('[data-testid="mini-player-rewind"]');
      await act(async () => {
        forwardBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(17);

      await act(async () => {
        rewindBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(7);

      await act(async () => {
        rewindBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(0);

      // Scrub via range input updates position clamped cleanly.
      await act(async () => {
        if (seekRange) setFakeRangeValue(seekRange, '95');
      });
      expect(seekCalls.at(-1)).toBe(95);
      expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toBe('1:35 / 2:00');

      // Toggle Follow Transcript off and back on.
      const followBtn = container.querySelector('[data-testid="mini-player-follow-toggle"]');
      expect(followBtn?.getAttribute('aria-pressed')).toBe('true');
      await act(async () => {
        followBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(followBtn?.getAttribute('aria-pressed')).toBe('false');

      // Pause button pauses audio cleanly.
      await act(async () => {
        playBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(pauseCalls).toHaveLength(1);
      expect(playBtn?.getAttribute('aria-pressed')).toBe('false');
    } finally {
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
    }
  });
});

describe('MeetingDetailPage workspace, URL persistence, skeleton, and disclosures (#9221)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.keepMeetingPending = false;
    state.seg = undefined;
    state.meetingId = MEETING_ID;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('shows layout-matched MeetingDetailSkeleton while meeting query is pending', async () => {
    state.client.clear();
    state.keepMeetingPending = true;
    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingDetailPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="meeting-detail-skeleton"');
    expect(html).toContain('aria-busy="true"');
  });

  it('uses 2-column desktop workspace on summary, persists ?tab= with ?seg= precedence, and mounts sticky mini-player + smooth disclosures', async () => {
    state.client.clear();
    state.keepMeetingPending = false;
    state.seg = SEG_2_ID;
    seedMeetingDetailQueries(makeMeetingDetail(), [
      makeSegment(SEG_1_ID, 0, 5, 'Câu một'),
      makeSegment(SEG_2_ID, 5, 12, 'Câu hai'),
    ]);

    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    const loc = { pathname: `/acme/meetings/${MEETING_ID}`, search: `?seg=${SEG_2_ID}`, hash: '' };
    const replaceCalls: string[] = [];
    const popListeners = new Set<() => void>();
    const mediaListeners = new Set<() => void>();
    let isLgViewport = true;

    (globalThis as unknown as {
      matchMedia: (query: string) => {
        matches: boolean;
        media: string;
        addEventListener: (_t: string, fn: () => void) => void;
        removeEventListener: (_t: string, fn: () => void) => void;
      };
    }).matchMedia = (query: string) => ({
      get matches() {
        return query === '(min-width: 64rem)' ? isLgViewport : false;
      },
      media: query,
      addEventListener: (_t, fn) => {
        if (query === '(min-width: 64rem)') mediaListeners.add(fn);
      },
      removeEventListener: (_t, fn) => {
        if (query === '(min-width: 64rem)') mediaListeners.delete(fn);
      },
    });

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
        const idx = url.indexOf('?');
        loc.search = idx >= 0 ? url.slice(idx) : '';
      },
    };
    URL.createObjectURL = () => 'blob:mock-meeting-audio';
    URL.revokeObjectURL = () => undefined;

    const savedCreateElement = document.createElement.bind(document);
    (document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement = (tag: string) => {
      const node = savedCreateElement(tag) as unknown as FakeDomNode;
      const styles = new Map<string, string>();
      (
        node as unknown as {
          style: Record<string, unknown> & {
            setProperty: (prop: string, val: string) => void;
            removeProperty: (prop: string) => string;
            getPropertyValue: (prop: string) => string;
          };
        }
      ).style = Object.assign(Object.create(null) as Record<string, unknown>, {
        setProperty: (prop: string, val: string) => {
          styles.set(prop, val);
        },
        removeProperty: (prop: string) => {
          const prev = styles.get(prop) ?? '';
          styles.delete(prop);
          return prev;
        },
        getPropertyValue: (prop: string) => styles.get(prop) ?? '',
      });
      return node;
    };

    let deferAudioResolve: (() => void) | null = null;
    const apiModule = await import('../src/lib/api.ts');
    const apiFetchSpy = apiModule.apiFetch as unknown as ReturnType<typeof vi.fn>;
    const origImpl = apiFetchSpy.getMockImplementation();
    apiFetchSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          deferAudioResolve = () => resolve({ blob: async () => new Blob(['audio-bytes'], { type: 'audio/webm' }) });
        }),
    );

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingDetailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      // While audio fetch is in-flight, mini-player placeholder reserves vertical space (CLS = 0).
      expect(container.querySelector('[data-testid="meeting-mini-player-loading"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="meeting-mini-player"]')).toBeNull();

      await act(async () => {
        deferAudioResolve?.();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      // ?seg= opens transcript tab initially in single-column workspace with sticky focus clearance.
      const workspace = container.querySelector('[data-testid="meeting-detail-workspace"]');
      const mediaPane = container.querySelector('[data-testid="meeting-detail-media-pane"]');
      expect(container.querySelector('[data-testid="meeting-detail-tab-transcript"]')?.getAttribute('aria-selected')).toBe('true');
      expect(workspace?.getAttribute('data-layout')).toBe('single');
      expect(container.querySelector('[data-testid="meeting-mini-player"]')).not.toBeNull();
      expect(mediaPane?.getAttribute('data-has-mini-player')).toBe('true');
      expect(mediaPane?.style.getPropertyValue('scroll-padding-top')).toBe('');
      expect(mediaPane?.style.getPropertyValue('--meetings-mini-player-scroll-margin')).toBe('56px');
      // Native player remains accessible alongside the mini-player without duplicate PlaybackSpeed groups.
      expect(container.querySelectorAll('audio')).toHaveLength(1);
      expect(container.querySelectorAll('[data-testid="playback-speed"]')).toHaveLength(1);

      // Switching to Summary activates 2-column desktop split layout, records ?tab=summary, and moves clearance to side-pane scroll-padding-top.
      const summaryTab = container.querySelector('[data-testid="meeting-detail-tab-summary"]');
      await act(async () => {
        summaryTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(summaryTab?.getAttribute('aria-selected')).toBe('true');
      expect(workspace?.getAttribute('data-layout')).toBe('split');
      expect(replaceCalls.at(-1)).toBe(`/acme/meetings/${MEETING_ID}?seg=${SEG_2_ID}&tab=summary`);
      expect(mediaPane?.style.getPropertyValue('scroll-padding-top')).toBe('48px');
      expect(mediaPane?.style.getPropertyValue('--meetings-mini-player-scroll-margin')).toBe('0px');

      // Resizing Summary view below lg (mobile/tablet) switches sticky clearance back to root-scroller margin.
      isLgViewport = false;
      await act(async () => {
        for (const fn of mediaListeners) fn();
      });
      expect(mediaPane?.style.getPropertyValue('scroll-padding-top')).toBe('');
      expect(mediaPane?.style.getPropertyValue('--meetings-mini-player-scroll-margin')).toBe('56px');

      // Resizing back to lg+ restores desktop split container scroll-padding-top.
      isLgViewport = true;
      await act(async () => {
        for (const fn of mediaListeners) fn();
      });
      expect(mediaPane?.style.getPropertyValue('scroll-padding-top')).toBe('48px');
      expect(mediaPane?.style.getPropertyValue('--meetings-mini-player-scroll-margin')).toBe('0px');

      // Smooth disclosure on native player toggles expanded state without unmounting <audio>.
      const mediaToggle = container.querySelector('[data-testid="meeting-media-disclosure-toggle"]');
      const mediaPanel = container.querySelector('[data-testid="meeting-media-disclosure-panel"]');
      expect(mediaToggle?.getAttribute('aria-expanded')).toBe('true');
      await act(async () => {
        mediaToggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(mediaToggle?.getAttribute('aria-expanded')).toBe('false');
      expect(mediaPanel?.getAttribute('aria-hidden')).toBe('true');
      expect(container.querySelectorAll('audio')).toHaveLength(1);

      // Popstate switches tab cleanly (e.g. browser back to Follow-up) and cleans scroll clearance while hidden.
      loc.search = '?tab=followup';
      await act(async () => {
        for (const fn of popListeners) fn();
      });
      expect(container.querySelector('[data-testid="meeting-detail-tab-followup"]')?.getAttribute('aria-selected')).toBe('true');
      expect(workspace?.getAttribute('data-layout')).toBe('single');
      expect(mediaPane?.hasAttribute('hidden')).toBe(true);
      expect(mediaPane?.style.getPropertyValue('scroll-padding-top')).toBe('');
      expect(mediaPane?.style.getPropertyValue('--meetings-mini-player-scroll-margin')).toBe('');
    } finally {
      if (origImpl) apiFetchSpy.mockImplementation(origImpl);
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('SmoothDisclosure and Pre-Meeting Prep smooth disclosure in TodayAgenda (#9221)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('toggles aria-expanded, data-open, aria-hidden, and inert cleanly', async () => {
    const closedMarkup = renderToStaticMarkup(
      <SmoothDisclosure defaultOpen={false} openLabel="Hide prep" closedLabel="Show prep">
        <p>Prep facts</p>
      </SmoothDisclosure>,
    );
    const openMarkup = renderToStaticMarkup(
      <SmoothDisclosure defaultOpen openLabel="Hide prep" closedLabel="Show prep">
        <p>Prep facts</p>
      </SmoothDisclosure>,
    );
    expect(closedMarkup).toContain(' inert=""');
    expect(openMarkup).not.toContain(' inert=""');

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <SmoothDisclosure
          defaultOpen={false}
          openLabel="Hide prep"
          closedLabel="Show prep"
          testId="disc-root"
          toggleTestId="disc-toggle"
          contentTestId="disc-panel"
        >
          <p>Prep facts</p>
        </SmoothDisclosure>,
      );
    });

    const discRoot = container.querySelector('[data-testid="disc-root"]');
    const toggle = container.querySelector('[data-testid="disc-toggle"]');
    const panel = container.querySelector('[data-testid="disc-panel"]');
    const isInert = (node: FakeDomNode | null) =>
      Boolean(node && (node.hasAttribute('inert') || (node as unknown as { inert?: boolean }).inert === true));

    expect(discRoot?.getAttribute('data-open')).toBe('false');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(panel?.getAttribute('aria-hidden')).toBe('true');
    expect(isInert(panel)).toBe(true);

    await act(async () => {
      toggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(discRoot?.getAttribute('data-open')).toBe('true');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(panel?.getAttribute('aria-hidden')).toBeNull();
    expect(isInert(panel)).toBe(false);
  });

  it('renders Pre-Meeting Prep in TodayAgenda inside SmoothDisclosure open by default and toggles cleanly', async () => {
    state.client.clear();
    const brief: BriefFacts = {
      previous: { meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d', title: 'Giao ban tuần trước', startedAt: '2026-11-10T02:00:00.000Z' },
      decisions: ['Chốt báo giá'],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
      empty: false,
    };
    state.client.setQueryData(['meetings', 'today', 'facts'], {
      enabled: true,
      totalMinutes: 60,
      items: [
        {
          event: {
            id: 'a1',
            title: 'Họp với khách A',
            startsAt: '2026-12-16T02:00:00.000Z',
            endsAt: '2026-12-16T03:00:00.000Z',
            timeZone: 'Asia/Ho_Chi_Minh',
            joinUrl: null,
            invitees: 2,
            meetingId: null,
          },
          brief,
        },
      ],
    });
    state.client.setQueryData(['meetings', 'brief', 'status'], { enabled: false, reason: 'off', estimate: null });
    state.client.setQueryData(['calendar', 'providers'], ['google_calendar']);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <TodayAgenda slug="acme" />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const briefToggle = container.querySelector('[data-testid="meeting-agenda-brief-toggle"]');
    const briefPanel = container.querySelector('[data-testid="meeting-agenda-brief-panel"]');
    expect(briefToggle?.getAttribute('aria-expanded')).toBe('true');
    const describedId = briefToggle?.getAttribute('aria-describedby') ?? '';
    expect(describedId).toBeTruthy();
    expect(container.querySelector(`[id="${describedId}"]`)?.textContent).toBe('Họp với khách A');
    expect(container.querySelector('[data-testid="brief-fact"]')).not.toBeNull();

    await act(async () => {
      briefToggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(briefToggle?.getAttribute('aria-expanded')).toBe('false');
    expect(briefPanel?.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('M2b i18n message catalog additions (#9221)', () => {
  it('keeps vi and en meetings.detail miniPlayer and disclosure keys in parity without em or en dashes', () => {
    expect(Object.keys(viMessages.meetings.detail.miniPlayer).sort()).toEqual(
      Object.keys(en.meetings.detail.miniPlayer).sort(),
    );
    for (const key of ['mediaPlayerToggleShow', 'mediaPlayerToggleHide', 'linksToggleShow', 'linksToggleHide'] as const) {
      expect(viMessages.meetings.detail[key].trim().length).toBeGreaterThan(0);
      expect(en.meetings.detail[key].trim().length).toBeGreaterThan(0);
    }
  });
});
