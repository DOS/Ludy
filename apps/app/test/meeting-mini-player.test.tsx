// SPDX-License-Identifier: AGPL-3.0-only
// Meeting Detail sticky mini-player (#9649): chapter scrub markers, active chapter readout,
// Prev/Next chapter stepping, and WCAG 2.1.4-scoped playback keyboard shortcuts.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Chapters, MeetingDetail, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { PlaybackRate } from '../src/lib/playback.ts';
import type { MiniPlayerChapter } from '../src/components/meeting-mini-player.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000099';
const OTHER_MEETING_ID = '00000000-0000-4000-8000-000000000088';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const SEG_1_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SEG_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const SEG_3_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';
const CH_1_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const CH_2_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const CH_3_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
const CH_DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  meetingId: '00000000-0000-4000-8000-000000000099',
  chaptersGetCalls: 0,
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
              if (path.join('.') === 'meetings.results.chaptersGet') {
                state.chaptersGetCalls += 1;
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
    useSearch: () => ({}),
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

const { MeetingDetailPage } = await import('../src/routes/meeting-detail.tsx');
const {
  CHAPTER_MARKER_MIN_GAP_PERCENT,
  MeetingMiniPlayer,
  computeChapterMarkers,
  findActiveChapterIndex,
  normalizeMiniPlayerChapters,
  resolveChapterStepTarget,
  resolveMiniPlayerShortcut,
  selectVisibleMiniPlayerChapters,
  stepPlaybackRate,
} = await import('../src/components/meeting-mini-player.tsx');
const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');

const SAMPLE_CHAPTERS: MiniPlayerChapter[] = [
  { id: CH_1_ID, title: 'Mở đầu & mục tiêu', startSeconds: 10 },
  { id: CH_2_ID, title: 'Chốt báo giá & chiết khấu', startSeconds: 60 },
  { id: CH_3_ID, title: 'Phân công việc cần làm', startSeconds: 150 },
];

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
  title: 'Họp chốt báo giá khách hàng',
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

function seedQueries(meeting: MeetingDetail, chapters?: Chapters): void {
  state.meetingId = meeting.id;
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['org', 'get'], {
    role: 'member',
    name: 'Acme',
    members: [{ userId: RECORDER_ID, displayName: 'Lan', email: 'lan@example.com', role: 'member' }],
  });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: 'published',
    segments: [
      makeSegment(SEG_1_ID, 10, 45, 'Mở đầu cuộc họp'),
      makeSegment(SEG_2_ID, 60, 110, 'Thống nhất báo giá'),
      makeSegment(SEG_3_ID, 150, 190, 'Phân công gửi hợp đồng'),
    ],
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
  if (chapters) {
    state.client.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId: meeting.id }], chapters);
  }
}

function attachFakeAudio(node: FakeDomNode, duration = 200, readyState = 4) {
  const playCalls: number[] = [];
  const pauseCalls: number[] = [];
  const audio = node as unknown as FakeDomNode & {
    paused: boolean;
    ended: boolean;
    readyState: number;
    duration: number;
    currentTime: number;
    play: () => Promise<void>;
    pause: () => void;
  };
  audio.paused = true;
  audio.ended = false;
  audio.readyState = readyState;
  audio.duration = duration;
  audio.currentTime = 0;
  audio.play = async () => {
    playCalls.push(1);
    audio.paused = false;
    audio.ended = false;
    audio.dispatchEvent({ type: 'play', bubbles: false });
  };
  audio.pause = () => {
    pauseCalls.push(1);
    audio.paused = true;
    audio.dispatchEvent({ type: 'pause', bubbles: false });
  };
  return { audio, playCalls, pauseCalls };
}

describe('Mini-player chapter visibility, normalization, markers, and stepping helpers (#9649)', () => {
  it('enforces published-only chapter visibility for non-recorders and meetingId matching', () => {
    const payload: Chapters = {
      meetingId: MEETING_ID,
      draft: [{ id: CH_DRAFT_ID, position: 1, title: 'Bản nháp bí mật', startSeconds: 20, tainted: true }],
      published: [{ id: CH_1_ID, position: 1, title: 'Chương đã chia sẻ', startSeconds: 10, tainted: false }],
    };

    // Non-recorder strictly receives published chapters even if draft array is populated.
    expect(selectVisibleMiniPlayerChapters(payload, false, MEETING_ID)).toEqual([
      { id: CH_1_ID, title: 'Chương đã chia sẻ', startSeconds: 10 },
    ]);
    // Recorder receives active draft when present, else published.
    expect(selectVisibleMiniPlayerChapters(payload, true, MEETING_ID)).toEqual([
      { id: CH_DRAFT_ID, title: 'Bản nháp bí mật', startSeconds: 20 },
    ]);
    expect(selectVisibleMiniPlayerChapters({ ...payload, draft: [] }, true, MEETING_ID)).toEqual([
      { id: CH_1_ID, title: 'Chương đã chia sẻ', startSeconds: 10 },
    ]);
    // Mismatched meetingId never leaks stale chapters across navigations.
    expect(selectVisibleMiniPlayerChapters(payload, true, OTHER_MEETING_ID)).toEqual([]);
    expect(selectVisibleMiniPlayerChapters(undefined, true, MEETING_ID)).toEqual([]);
  });

  it('normalizes chapters, guards invalid/out-of-range starts, and deduplicates overlapping markers', () => {
    const messy: MiniPlayerChapter[] = [
      { id: 'late', title: 'Chốt giá', startSeconds: 120 },
      { id: 'bad-neg', title: 'Âm', startSeconds: -5 },
      { id: 'bad-nan', title: 'NaN', startSeconds: Number.NaN },
      { id: 'blank', title: '   ', startSeconds: 30 },
      { id: 'early', title: '  Mở đầu  ', startSeconds: 20 },
      { id: 'dup', title: 'Trùng mốc', startSeconds: 20 },
      { id: 'too-close', title: 'Sát cạnh', startSeconds: 21 },
      { id: 'overflow', title: 'Vượt độ dài', startSeconds: 250 },
    ];

    expect(normalizeMiniPlayerChapters(messy, 200)).toEqual([
      { id: 'early', title: 'Mở đầu', startSeconds: 20 },
      { id: 'too-close', title: 'Sát cạnh', startSeconds: 21 },
      { id: 'late', title: 'Chốt giá', startSeconds: 120 },
    ]);

    expect(computeChapterMarkers(messy, 0)).toEqual([]);
    expect(computeChapterMarkers(messy, -10)).toEqual([]);

    // 20s = 10%, 21s = 10.5% (gap 0.5% < 1.5%, suppressed), 120s = 60%.
    expect(CHAPTER_MARKER_MIN_GAP_PERCENT).toBe(1.5);
    expect(computeChapterMarkers(messy, 200)).toEqual([
      { id: 'early', title: 'Mở đầu', startSeconds: 20, percent: 10 },
      { id: 'late', title: 'Chốt giá', startSeconds: 120, percent: 60 },
    ]);
  });

  it('finds active chapter and computes monotonic Prev/Next chapter targets across boundaries', () => {
    expect(findActiveChapterIndex([], 10)).toBe(-1);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, null)).toBe(-1);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, 5)).toBe(-1);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, 10)).toBe(0);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, 59.9)).toBe(0);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, 60)).toBe(1);
    expect(findActiveChapterIndex(SAMPLE_CHAPTERS, 195)).toBe(2);

    // Before first chapter: Prev is null, Next jumps to chapter 0.
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 0, 'prev')).toBeNull();
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 0, 'next')?.id).toBe(CH_1_ID);

    // Inside first chapter: Prev is null, Next jumps to chapter 1.
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 25, 'prev')).toBeNull();
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 25, 'next')?.id).toBe(CH_2_ID);

    // Inside middle chapter: Prev -> chapter 0, Next -> chapter 2.
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 90, 'prev')?.id).toBe(CH_1_ID);
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 90, 'next')?.id).toBe(CH_3_ID);

    // At/after last chapter: Prev -> chapter 1, Next is null.
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 150, 'prev')?.id).toBe(CH_2_ID);
    expect(resolveChapterStepTarget(SAMPLE_CHAPTERS, 150, 'next')).toBeNull();

    // Playback rate stepping clamps cleanly at 1x and 2x.
    expect(stepPlaybackRate(1, 'down')).toBe(1);
    expect(stepPlaybackRate(1, 'up')).toBe(1.25);
    expect(stepPlaybackRate(1.25, 'up')).toBe(1.5);
    expect(stepPlaybackRate(1.5, 'up')).toBe(2);
    expect(stepPlaybackRate(2, 'up')).toBe(2);
    expect(stepPlaybackRate(2, 'down')).toBe(1.5);
  });
});

describe('WCAG 2.1.4 scoped mini-player keyboard shortcut resolver (#9649)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('resolves valid shortcuts inside scope and suppresses outside scope, editable controls, overlays, IME, and modifiers', () => {
    const body = domHarness.installScopedDom();
    const scope = new FakeDomNode(1, 'section');
    const insideButton = new FakeDomNode(1, 'button');
    const insideLink = new FakeDomNode(1, 'a');
    const insideSummary = new FakeDomNode(1, 'summary');
    const insideRange = new FakeDomNode(1, 'input');
    insideRange.setAttribute('type', 'range');
    const insideInput = new FakeDomNode(1, 'input');
    insideInput.setAttribute('type', 'text');
    const insideTextarea = new FakeDomNode(1, 'textarea');
    const insideSelect = new FakeDomNode(1, 'select');
    const insideEditable = new FakeDomNode(1, 'div');
    insideEditable.setAttribute('contenteditable', 'true');
    const insideAudio = new FakeDomNode(1, 'audio');
    const outsideButton = new FakeDomNode(1, 'button');

    scope.appendChild(insideButton);
    scope.appendChild(insideLink);
    scope.appendChild(insideSummary);
    scope.appendChild(insideRange);
    scope.appendChild(insideInput);
    scope.appendChild(insideTextarea);
    scope.appendChild(insideSelect);
    scope.appendChild(insideEditable);
    scope.appendChild(insideAudio);
    body.appendChild(scope);
    body.appendChild(outsideButton);

    const doc = globalThis.document as unknown as Parameters<typeof resolveMiniPlayerShortcut>[1]['document'];

    // Valid keys when section itself holds focus.
    expect(resolveMiniPlayerShortcut({ key: ' ', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'togglePlay' });
    expect(resolveMiniPlayerShortcut({ key: 'j', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: -10 });
    expect(resolveMiniPlayerShortcut({ key: 'L', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: 10 });
    expect(resolveMiniPlayerShortcut({ key: 'ArrowLeft', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: -10 });
    expect(resolveMiniPlayerShortcut({ key: 'ArrowRight', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: 10 });
    expect(resolveMiniPlayerShortcut({ key: '[', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'stepRate', direction: 'down' });
    expect(resolveMiniPlayerShortcut({ key: ']', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'stepRate', direction: 'up' });
    expect(resolveMiniPlayerShortcut({ key: 'p', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'stepChapter', direction: 'prev' });
    expect(resolveMiniPlayerShortcut({ key: 'n', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'stepChapter', direction: 'next' });
    expect(resolveMiniPlayerShortcut({ key: 'f', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'toggleFollow' });

    // P/N are inactive when no chapters exist.
    expect(resolveMiniPlayerShortcut({ key: 'p', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: false })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'n', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: false })).toBeNull();

    // Space suppressed on native interactive controls (button, a, summary, audio); J/L still work on button.
    for (const el of [insideButton, insideLink, insideSummary, insideAudio]) {
      expect(resolveMiniPlayerShortcut({ key: ' ', target: el }, { scopeElement: scope, activeElement: el, document: doc, hasChapters: true })).toBeNull();
    }
    expect(resolveMiniPlayerShortcut({ key: 'j', target: insideButton }, { scopeElement: scope, activeElement: insideButton, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: -10 });
    // Arrow keys suppressed on audio and range input.
    expect(resolveMiniPlayerShortcut({ key: 'ArrowLeft', target: insideAudio }, { scopeElement: scope, activeElement: insideAudio, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'ArrowRight', target: insideRange }, { scopeElement: scope, activeElement: insideRange, document: doc, hasChapters: true })).toBeNull();

    // Suppressed inside all form/editable elements.
    for (const editable of [insideInput, insideRange, insideTextarea, insideSelect, insideEditable]) {
      expect(resolveMiniPlayerShortcut({ key: 'j', target: editable }, { scopeElement: scope, activeElement: editable, document: doc, hasChapters: true })).toBeNull();
      expect(resolveMiniPlayerShortcut({ key: 'f', target: editable }, { scopeElement: scope, activeElement: editable, document: doc, hasChapters: true })).toBeNull();
    }

    // Suppressed outside scope (body or outside button).
    expect(resolveMiniPlayerShortcut({ key: 'j', target: body }, { scopeElement: scope, activeElement: body, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', target: outsideButton }, { scopeElement: scope, activeElement: outsideButton, document: doc, hasChapters: true })).toBeNull();

    // Suppressed during IME composition (standard + Safari keyCode 229) and modifier keys.
    expect(resolveMiniPlayerShortcut({ key: 'j', isComposing: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', keyCode: 229, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', metaKey: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', ctrlKey: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', altKey: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', shiftKey: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    expect(resolveMiniPlayerShortcut({ key: 'j', repeat: true, target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();

    // Suppressed whenever an open dialog/popover/menu is present in the document.
    const dialog = new FakeDomNode(1, 'div');
    dialog.setAttribute('role', 'dialog');
    body.appendChild(dialog);
    expect(resolveMiniPlayerShortcut({ key: 'j', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toBeNull();
    // Closed/hidden overlays do not suppress shortcuts.
    dialog.setAttribute('hidden', '');
    expect(resolveMiniPlayerShortcut({ key: 'j', target: scope }, { scopeElement: scope, activeElement: scope, document: doc, hasChapters: true })).toEqual({ type: 'seekBy', deltaSeconds: -10 });
  });
});

describe('MeetingMiniPlayer mounted chapter markers, readout, stepping, and shortcuts (#9649)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.chaptersGetCalls = 0;
    seedQueries(makeMeetingDetail());
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders chapter tick markers, active chapter readout, Prev/Next buttons, shortcut legend, and syncs transcript highlight', async () => {
    const body = domHarness.installScopedDom();
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    (globalThis as unknown as { matchMedia: (query: string) => { matches: boolean } }).matchMedia = () => ({ matches: true });
    const seekCalls: number[] = [];

    function Harness({ chapters }: { chapters?: readonly MiniPlayerChapter[] }) {
      const scopeRef = useRef<HTMLDivElement | null>(null);
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(null);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);

      return (
        <div>
          <button type="button" data-testid="outside-control">Outside</button>
          <div ref={scopeRef} data-testid="review-scope">
            <audio ref={audioRef} data-testid="test-audio" src="blob:audio" />
            <input type="text" data-testid="inside-text-input" />
            <MeetingMiniPlayer
              shortcutScopeRef={scopeRef}
              chapters={chapters}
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
              <Harness chapters={SAMPLE_CHAPTERS} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const audioNode = container.querySelector('[data-testid="test-audio"]')!;
      const { audio, playCalls, pauseCalls } = attachFakeAudio(audioNode, 200);
      await act(async () => {
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });

      // Three interactive tick markers positioned along the scrub bar (10/200=5%, 60/200=30%, 150/200=75%).
      const markers = container.querySelectorAll('[data-testid="mini-player-chapter-marker"]');
      expect(markers).toHaveLength(3);
      expect(markers[0]?.getAttribute('aria-label')).toContain('Mở đầu & mục tiêu');
      expect(markers[1]?.getAttribute('aria-label')).toContain('Chốt báo giá & chiết khấu');
      expect(markers[2]?.getAttribute('aria-label')).toContain('Phân công việc cần làm');

      // At 0s (before first chapter at 10s): no active chapter readout, Prev disabled, Next enabled.
      expect(container.querySelector('[data-testid="mini-player-active-chapter"]')).toBeNull();
      const prevBtn = container.querySelector('[data-testid="mini-player-prev-chapter"]');
      const nextBtn = container.querySelector('[data-testid="mini-player-next-chapter"]');
      expect(prevBtn?.disabled).toBe(true);
      expect(prevBtn?.getAttribute('aria-disabled')).toBe('true');
      expect(nextBtn?.disabled).toBe(false);

      // Click Next chapter -> jumps to 10s, displays chapter 1 readout, marks marker 0 active, highlights segment 1.
      await act(async () => {
        nextBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(10);
      expect(container.querySelector('[data-testid="mini-player-active-chapter-title"]')?.textContent).toBe('Mở đầu & mục tiêu');
      expect(container.querySelectorAll('[data-testid="mini-player-chapter-marker"]')[0]?.getAttribute('data-active')).toBe('true');
      expect(container.querySelectorAll('[data-testid="transcript-line"]')[0]?.getAttribute('data-active-segment')).toBe('true');
      expect(prevBtn?.disabled).toBe(true);
      expect(nextBtn?.disabled).toBe(false);

      // Click marker 2 (150s) -> jumps directly to last chapter, Next becomes disabled, Prev enabled, segment 3 highlights.
      await act(async () => {
        container.querySelectorAll('[data-testid="mini-player-chapter-marker"]')[2]?.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(seekCalls.at(-1)).toBe(150);
      expect(container.querySelector('[data-testid="mini-player-active-chapter-title"]')?.textContent).toBe('Phân công việc cần làm');
      expect(container.querySelector('[data-testid="mini-player-prev-chapter"]')?.disabled).toBe(false);
      expect(container.querySelector('[data-testid="mini-player-next-chapter"]')?.disabled).toBe(true);
      expect(container.querySelector('[data-testid="mini-player-next-chapter"]')?.getAttribute('aria-disabled')).toBe('true');
      expect(container.querySelectorAll('[data-testid="transcript-line"]')[2]?.getAttribute('data-active-segment')).toBe('true');

      // Click Prev chapter -> steps cleanly back to chapter 2 (60s).
      await act(async () => {
        container.querySelector('[data-testid="mini-player-prev-chapter"]')?.dispatchEvent({
          type: 'click',
          button: 0,
          bubbles: true,
          cancelable: true,
        });
      });
      expect(seekCalls.at(-1)).toBe(60);
      expect(container.querySelector('[data-testid="mini-player-active-chapter-title"]')?.textContent).toBe('Chốt báo giá & chiết khấu');

      // Focus inside mini-player section: test Space, J/L, ArrowLeft/ArrowRight, [/], P/N, F shortcuts.
      const playerSection = container.querySelector('[data-testid="meeting-mini-player"]')!;
      playerSection.focus();

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: ' ', bubbles: true, cancelable: true });
      });
      expect(playCalls).toHaveLength(1);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: ' ', bubbles: true, cancelable: true });
      });
      expect(pauseCalls).toHaveLength(1);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'l', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(70);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'j', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(60);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(70);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(60);

      // ] increases speed from 1x to 1.25x, [ decreases back to 1x and prevents default so shell sidebar is not toggled.
      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: ']', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="playback-rate-1.25"]')?.getAttribute('aria-pressed')).toBe('true');

      let bracketNotPrevented = true;
      await act(async () => {
        bracketNotPrevented = playerSection.dispatchEvent({ type: 'keydown', key: '[', bubbles: true, cancelable: true });
      });
      expect(bracketNotPrevented).toBe(false);
      expect(container.querySelector('[data-testid="playback-rate-1"]')?.getAttribute('aria-pressed')).toBe('true');

      // N/P step next and previous chapters via keyboard.
      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'n', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(150);

      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'p', bubbles: true, cancelable: true });
      });
      expect(seekCalls.at(-1)).toBe(60);

      // F toggles Follow Transcript.
      const followBtn = container.querySelector('[data-testid="mini-player-follow-toggle"]');
      expect(followBtn?.getAttribute('aria-pressed')).toBe('true');
      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'f', bubbles: true, cancelable: true });
      });
      expect(followBtn?.getAttribute('aria-pressed')).toBe('false');

      // Shortcuts strictly suppressed when focus is inside a text input inside scope or outside scope.
      const insideInput = container.querySelector('[data-testid="inside-text-input"]')!;
      insideInput.focus();
      const seeksBeforeInput = seekCalls.length;
      await act(async () => {
        insideInput.dispatchEvent({ type: 'keydown', key: 'l', bubbles: true, cancelable: true });
        insideInput.dispatchEvent({ type: 'keydown', key: 'f', bubbles: true, cancelable: true });
      });
      expect(seekCalls).toHaveLength(seeksBeforeInput);
      expect(followBtn?.getAttribute('aria-pressed')).toBe('false');

      const outsideControl = container.querySelector('[data-testid="outside-control"]')!;
      outsideControl.focus();
      await act(async () => {
        outsideControl.dispatchEvent({ type: 'keydown', key: 'l', bubbles: true, cancelable: true });
      });
      expect(seekCalls).toHaveLength(seeksBeforeInput);

      // Collapsible shortcut legend opens on toggle click and closes on Escape.
      const shortcutsToggle = container.querySelector('[data-testid="mini-player-shortcuts-toggle"]');
      expect(shortcutsToggle?.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).toBeNull();
      await act(async () => {
        shortcutsToggle?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(shortcutsToggle?.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).not.toBeNull();

      playerSection.focus();
      await act(async () => {
        playerSection.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).toBeNull();
    } finally {
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
    }
  });

  it('renders cleanly with zero chapters and disables shortcuts when shortcutsEnabled is false', async () => {
    const body = domHarness.installScopedDom();
    const seekCalls: number[] = [];

    function ZeroChapterHarness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      return (
        <div>
          <audio ref={audioRef} data-testid="test-audio" src="blob:audio" />
          <MeetingMiniPlayer
            chapters={[]}
            shortcutsEnabled={false}
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            currentTimeSeconds={0}
            autoFollow
            isPlaying={false}
            rate={1}
            onTimeChange={() => undefined}
            onPlayingChange={() => undefined}
            onSeekSeconds={(sec) => seekCalls.push(sec)}
            onAutoFollowChange={() => undefined}
            onRateChange={() => undefined}
          />
        </div>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={catalog('en')}>
          <ZeroChapterHarness />
        </IntlProvider>,
      );
    });

    const audioNode = container.querySelector('[data-testid="test-audio"]')!;
    const { audio } = attachFakeAudio(audioNode, 180);
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });

    expect(container.querySelector('[data-testid="mini-player-prev-chapter"]')).toBeNull();
    expect(container.querySelector('[data-testid="mini-player-next-chapter"]')).toBeNull();
    expect(container.querySelector('[data-testid="mini-player-active-chapter"]')).toBeNull();
    expect(container.querySelector('[data-testid="mini-player-chapter-markers"]')).toBeNull();

    const playerSection = container.querySelector('[data-testid="meeting-mini-player"]')!;
    playerSection.focus();
    await act(async () => {
      playerSection.dispatchEvent({ type: 'keydown', key: 'l', bubbles: true, cancelable: true });
      playerSection.dispatchEvent({ type: 'keydown', key: 'n', bubbles: true, cancelable: true });
    });
    expect(seekCalls).toEqual([]);
  });

  it('passes only caller-visible published chapters in MeetingDetailPage without extra chaptersGet RPC calls', async () => {
    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: `/acme/meetings/${MEETING_ID}`,
      search: '',
      hash: '',
    };
    URL.createObjectURL = () => 'blob:mock-audio';
    URL.revokeObjectURL = () => undefined;

    state.client.clear();
    state.chaptersGetCalls = 0;
    seedQueries(makeMeetingDetail({ isRecorder: false }), {
      meetingId: MEETING_ID,
      draft: [{ id: CH_DRAFT_ID, position: 1, title: 'Nháp riêng người ghi', startSeconds: 30, tainted: true }],
      published: [
        { id: CH_1_ID, position: 1, title: 'Phần công khai 1', startSeconds: 10, tainted: false },
        { id: CH_2_ID, position: 2, title: 'Phần công khai 2', startSeconds: 90, tainted: false },
      ],
    });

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

      await act(async () => {
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      const audioNode = container.querySelector('audio');
      expect(audioNode).not.toBeNull();
      const { audio } = attachFakeAudio(audioNode!, 180);
      await act(async () => {
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });

      // Zero extra chaptersGet RPC calls beyond the seeded cache.
      expect(state.chaptersGetCalls).toBe(0);

      // Non-recorder sees ONLY the 2 published chapters, never the draft chapter.
      const markers = container.querySelectorAll('[data-testid="mini-player-chapter-marker"]');
      expect(markers).toHaveLength(2);
      expect(markers.map((m) => m.getAttribute('data-chapter-id'))).toEqual([CH_1_ID, CH_2_ID]);
      expect(container.textContent).not.toContain('Nháp riêng người ghi');
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('MeetingMiniPlayer dual-media sync, ended handling, and live rapid skips (#9958)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
  });

  it('pauses both audio and video on Pause, pauses sibling on Play, and lets ended media restart cleanly', async () => {
    vi.useFakeTimers();
    const body = domHarness.installScopedDom();
    const timeChanges: number[] = [];
    const playingChanges: boolean[] = [];

    function DualMediaHarness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(0);
      const [isPlaying, setIsPlaying] = useState(false);

      return (
        <div>
          <audio ref={audioRef} data-testid="dual-audio" src="blob:audio" />
          <video ref={videoRef} data-testid="dual-video" src="/api/meetings/m1/video/stream?ticket=t1" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource
            currentTimeSeconds={currentTime}
            autoFollow
            isPlaying={isPlaying}
            rate={1}
            onTimeChange={(sec) => {
              timeChanges.push(sec);
              setCurrentTime(sec);
            }}
            onPlayingChange={(playing) => {
              playingChanges.push(playing);
              setIsPlaying(playing);
            }}
            onSeekSeconds={(sec) => {
              if (audioRef.current) audioRef.current.currentTime = sec;
              if (videoRef.current) videoRef.current.currentTime = sec;
              setCurrentTime(sec);
            }}
            onAutoFollowChange={() => undefined}
            onRateChange={() => undefined}
          />
        </div>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <DualMediaHarness />
        </IntlProvider>,
      );
    });

    const { audio, playCalls: audioPlays, pauseCalls: audioPauses } = attachFakeAudio(
      container.querySelector('[data-testid="dual-audio"]')!,
      200,
    );
    const { audio: video, playCalls: videoPlays, pauseCalls: videoPauses } = attachFakeAudio(
      container.querySelector('[data-testid="dual-video"]')!,
      200,
    );

    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      video.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });

    // Starting audio plays audio; starting video natively auto-pauses sibling audio.
    await act(async () => {
      await audio.play();
    });
    expect(audio.paused).toBe(false);
    expect(video.paused).toBe(true);
    expect(audioPauses).toHaveLength(0);

    await act(async () => {
      await video.play();
    });
    expect(audioPauses).toHaveLength(1);
    expect(audio.paused).toBe(true);
    expect(video.paused).toBe(false);
    expect(playingChanges.at(-1)).toBe(true);

    // If both audio and video are playing simultaneously, Pause in the mini-player pauses BOTH.
    audio.paused = false;
    audio.ended = false;
    video.paused = false;
    video.ended = false;
    const playToggle = container.querySelector('[data-testid="mini-player-play-toggle"]')!;
    await act(async () => {
      playToggle.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(audio.paused).toBe(true);
    expect(video.paused).toBe(true);
    expect(audioPauses).toHaveLength(2);
    expect(videoPauses).toHaveLength(1);
    expect(playingChanges.at(-1)).toBe(false);

    // An element in ended === true && paused === false state never blocks Play and is excluded from pickDriver.
    audio.paused = false;
    audio.ended = true;
    audio.currentTime = 200;
    video.paused = false;
    video.ended = false;
    video.currentTime = 77;
    await vi.advanceTimersByTimeAsync(300);
    await act(async () => {
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
      video.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    expect(timeChanges.at(-1)).toBe(77);

    // When both are non-playing (video paused, audio ended with paused === false), clicking Play starts playback.
    video.paused = true;
    const videoPlaysBefore = videoPlays.length;
    const audioPlaysBefore = audioPlays.length;
    const audioPausesBefore = audioPauses.length;
    await act(async () => {
      playToggle.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(audioPauses).toHaveLength(audioPausesBefore);
    expect(videoPlays.length + audioPlays.length).toBe(videoPlaysBefore + audioPlaysBefore + 1);
  });

  it('advances rapid consecutive skips cumulatively from live currentTime and flushes stale throttled updates', async () => {
    vi.useFakeTimers();
    const body = domHarness.installScopedDom();
    const seekCalls: number[] = [];
    const timeChanges: number[] = [];

    function RapidSkipHarness({ staleTimeProp }: { staleTimeProp: number }) {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);

      return (
        <div>
          <audio ref={audioRef} data-testid="skip-audio" src="blob:audio" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            currentTimeSeconds={staleTimeProp}
            autoFollow
            isPlaying
            rate={1}
            onTimeChange={(sec) => {
              timeChanges.push(sec);
            }}
            onPlayingChange={() => undefined}
            onSeekSeconds={(sec) => {
              seekCalls.push(sec);
              if (audioRef.current) audioRef.current.currentTime = sec;
            }}
            onAutoFollowChange={() => undefined}
            onRateChange={() => undefined}
          />
        </div>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <RapidSkipHarness staleTimeProp={10} />
        </IntlProvider>,
      );
    });

    const { audio } = attachFakeAudio(container.querySelector('[data-testid="skip-audio"]')!, 200, 4);
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });

    // Emit initial timeupdate at 10s, then a throttled timeupdate at 12s 50ms later (pending in throttler).
    audio.paused = false;
    audio.currentTime = 10;
    await act(async () => {
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    await vi.advanceTimersByTimeAsync(50);
    audio.currentTime = 12;
    await act(async () => {
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });

    // Even though currentTimeSeconds prop is still throttled at 10, two rapid +10s taps advance cumulatively from live 12 -> 22 -> 32.
    const forwardBtn = container.querySelector('[data-testid="mini-player-forward"]')!;
    const rewindBtn = container.querySelector('[data-testid="mini-player-rewind"]')!;
    await act(async () => {
      forwardBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      forwardBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(seekCalls).toEqual([22, 32]);
    expect(audio.currentTime).toBe(32);

    // Pending stale throttled timeupdate (12s) must have been flushed/cancelled and never overwrite 32s.
    await vi.advanceTimersByTimeAsync(500);
    expect(timeChanges.at(-1)).toBe(32);

    // Two rapid -10s taps step back cumulatively 32 -> 22 -> 12.
    await act(async () => {
      rewindBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      rewindBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(seekCalls).toEqual([22, 32, 22, 12]);

    // When metadata is not loaded (readyState === 0) and live currentTime is 0, fall back to currentTimeSeconds prop.
    audio.readyState = 0;
    audio.currentTime = 0;
    await act(async () => {
      forwardBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(seekCalls.at(-1)).toBe(20);
  });
});

describe('Mini-player bilingual i18n catalog parity (#9649)', () => {
  it('keeps vi and en miniPlayer keys identical, non-empty, and free of em/en dashes', () => {
    const viKeys = Object.keys(viMessages.meetings.detail.miniPlayer).sort();
    const enKeys = Object.keys(en.meetings.detail.miniPlayer).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = viMessages.meetings.detail.miniPlayer[key as keyof typeof viMessages.meetings.detail.miniPlayer];
      const enVal = en.meetings.detail.miniPlayer[key as keyof typeof en.meetings.detail.miniPlayer];
      expect(viVal.trim().length).toBeGreaterThan(0);
      expect(enVal.trim().length).toBeGreaterThan(0);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
