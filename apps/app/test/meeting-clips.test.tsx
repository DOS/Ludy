// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for bounded Audio/Video Clips (Soundbites) and authorized in-org clip deep-links (#12057):
// highlight anchor-to-clip range resolution, strict ?clip= and ?hl= validation, ADR-0047 in-org link privacy,
// instant raw timeupdate auto-stop & loop before TimeUpdateThrottler, MeetingHighlights 1-click clip actions
// without router dependency, and MeetingDetailPage deep-link priming without unmuted autoplay.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Highlights, MeetingDetail, Transcript } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  DEFAULT_SINGLE_LINE_CLIP_DURATION_SECONDS,
  MAX_CLIP_SECONDS,
  buildInternalClipUrl,
  computeClipProgressPercent,
  evaluateClipPlaybackBound,
  findClipCaptionLine,
  formatClipParam,
  formatClipShareText,
  formatClipTimestamp,
  parseClipParam,
  parseHighlightIdParam,
  resolveHighlightClipRange,
  type ActiveMeetingClip,
} from '../src/lib/meeting-clips.ts';
import {
  buildMeetingDetailTabUrl,
  buildMeetingDetailWithoutClipUrl,
  clearMeetingDetailClipUrl,
  parseMeetingDetailTab,
} from '../src/lib/meeting-detail-tab.ts';
import type { PlaybackRate } from '../src/lib/playback.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012057';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const HL_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HL_2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const SEG_1_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const SEG_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const SEG_3_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb3';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  meetingId: '00000000-0000-4000-8000-000000012057',
  search: {} as { seg?: string; clip?: string; hl?: string },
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
            queryFn: async () => new Promise(() => undefined),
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
    useSearch: () => state.search,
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
const { MeetingMiniPlayer } = await import('../src/components/meeting-mini-player.tsx');
const { MeetingHighlights } = await import('../src/components/meeting-highlights.tsx');

const makeSegment = (
  id: string,
  startSeconds: number,
  endSeconds: number,
  speakerLabel: string,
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

const makeMeetingDetail = (over: Partial<MeetingDetail> = {}): MeetingDetail => ({
  id: MEETING_ID,
  title: 'Họp chốt báo giá quý 4',
  language: 'vi',
  visibility: 'org',
  status: 'ready',
  recorderUserId: RECORDER_ID,
  startedAt: '2026-12-01T02:00:00.000Z',
  endedAt: '2026-12-01T02:30:00.000Z',
  lengthSeconds: 180,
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

function seedMeetingQueries(
  meeting: MeetingDetail,
  segments: Transcript['segments'],
  highlights: Highlights['highlights'],
): void {
  state.meetingId = meeting.id;
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['org', 'get'], {
    role: 'member',
    name: 'Acme',
    members: [{ userId: RECORDER_ID, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' }],
  });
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
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], {
    candidates: [],
    truncated: false,
  });
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    highlights,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: meeting.id }], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    to: 'en',
    parts: [],
  });
}

function attachFakeAudio(node: FakeDomNode, duration = 180) {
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
  audio.readyState = 4;
  audio.duration = duration;
  audio.currentTime = 0;
  audio.play = async () => {
    playCalls.push(audio.currentTime);
    audio.paused = false;
    audio.ended = false;
    audio.dispatchEvent({ type: 'play', bubbles: false });
  };
  audio.pause = () => {
    pauseCalls.push(audio.currentTime);
    audio.paused = true;
    audio.dispatchEvent({ type: 'pause', bubbles: false });
  };
  return { audio, playCalls, pauseCalls };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('meeting-clips pure helpers (#12057)', () => {
  it('resolves highlight anchor ranges via covered segments, nextSegment fallback, +15s fallback, and mediaDuration clamp', () => {
    const segments = [
      { id: 's1', startSeconds: 10, endSeconds: 16, speakerLabel: 'Lan', text: 'Chào mọi người' },
      { id: 's2', startSeconds: 20, endSeconds: 28, speakerLabel: 'Hùng', text: 'Chốt giá 25 triệu' },
      { id: 's3', startSeconds: 30, endSeconds: 30, speakerLabel: 'Lan', text: 'Gửi hợp đồng' },
      { id: 's4', startSeconds: 42, endSeconds: undefined, speakerLabel: 'Hùng', text: 'Kết thúc' },
    ];

    // Single-line highlight (startSeconds === endSeconds) uses covered segment endSeconds.
    expect(resolveHighlightClipRange({ startSeconds: 20, endSeconds: 20 }, segments, 120)).toEqual({
      startSeconds: 20,
      endSeconds: 28,
    });

    // Multi-line highlight spans first covered start to last covered end.
    expect(resolveHighlightClipRange({ startSeconds: 10, endSeconds: 20 }, segments, 120)).toEqual({
      startSeconds: 10,
      endSeconds: 28,
    });

    // Zero-width segment falls back to nextSegment.startSeconds (42).
    expect(resolveHighlightClipRange({ startSeconds: 30, endSeconds: 30 }, segments, 120)).toEqual({
      startSeconds: 30,
      endSeconds: 42,
    });

    // Last segment with no endSeconds and no nextSegment falls back to clipStart + 15.
    expect(resolveHighlightClipRange({ startSeconds: 42, endSeconds: 42 }, segments, 120)).toEqual({
      startSeconds: 42,
      endSeconds: 42 + DEFAULT_SINGLE_LINE_CLIP_DURATION_SECONDS,
    });

    // Clamps cleanly to mediaDuration while preserving minimum 1s duration.
    expect(resolveHighlightClipRange({ startSeconds: 42, endSeconds: 42 }, segments, 50)).toEqual({
      startSeconds: 42,
      endSeconds: 50,
    });
    expect(resolveHighlightClipRange({ startSeconds: 49.6, endSeconds: 49.6 }, [], 50)).toEqual({
      startSeconds: 49,
      endSeconds: 50,
    });

    // Missing transcript lines (deleted/empty) still produce a valid bounded range.
    expect(resolveHighlightClipRange({ startSeconds: 70, endSeconds: 70 }, segments, 120)).toEqual({
      startSeconds: 70,
      endSeconds: 85,
    });
    expect(resolveHighlightClipRange({ startSeconds: 70, endSeconds: 95 }, segments, 120)).toEqual({
      startSeconds: 70,
      endSeconds: 95,
    });

    // Multi-line highlight whose last line is zero-width falls back to nextSegment.startSeconds or lastCovered.startSeconds + 15.
    expect(resolveHighlightClipRange({ startSeconds: 10, endSeconds: 30 }, segments, 120)).toEqual({
      startSeconds: 10,
      endSeconds: 42,
    });
    expect(
      resolveHighlightClipRange(
        { startSeconds: 10, endSeconds: 30 },
        [
          { startSeconds: 10, endSeconds: 16 },
          { startSeconds: 30, endSeconds: 30 },
        ],
        120,
      ),
    ).toEqual({
      startSeconds: 10,
      endSeconds: 45,
    });

    // Overlapping speaker segments use the maximum covered endSeconds so no speech tail is truncated.
    expect(
      resolveHighlightClipRange(
        { startSeconds: 10, endSeconds: 20 },
        [
          { startSeconds: 10, endSeconds: 30 },
          { startSeconds: 20, endSeconds: 25 },
        ],
        120,
      ),
    ).toEqual({
      startSeconds: 10,
      endSeconds: 30,
    });

    // Invalid, negative, NaN, or inverted ranges return null.
    expect(resolveHighlightClipRange(null, segments, 120)).toBeNull();
    expect(resolveHighlightClipRange({ startSeconds: -5, endSeconds: 10 }, segments, 120)).toBeNull();
    expect(resolveHighlightClipRange({ startSeconds: 30, endSeconds: 20 }, segments, 120)).toBeNull();
    expect(resolveHighlightClipRange({ startSeconds: Number.NaN, endSeconds: 20 }, segments, 120)).toBeNull();
  });

  it('strictly validates ?clip= and ?hl= tokens and formats clip query parameters', () => {
    expect(parseClipParam('0-15')).toEqual({ startSeconds: 0, endSeconds: 15 });
    expect(parseClipParam('20-35')).toEqual({ startSeconds: 20, endSeconds: 35 });
    expect(parseClipParam(`0-${MAX_CLIP_SECONDS}`)).toEqual({ startSeconds: 0, endSeconds: MAX_CLIP_SECONDS });

    // Malformed, inverted, zero-length, negative, overflow, and non-string values are rejected.
    for (const bad of [
      '',
      'abc',
      '20',
      '20-20',
      '35-20',
      '-5-10',
      '0-86401',
      '100000-100005',
      ' 20-35 ',
      '20-35\u200B',
      '20.5-35',
      null,
      undefined,
      123,
    ]) {
      expect(parseClipParam(bad)).toBeNull();
    }

    expect(parseHighlightIdParam(HL_1_ID.toUpperCase())).toBe(HL_1_ID);
    expect(parseHighlightIdParam('not-a-uuid')).toBeNull();
    expect(parseHighlightIdParam(`${HL_1_ID}\n`)).toBeNull();
    expect(parseHighlightIdParam(null)).toBeNull();

    expect(formatClipParam(20.2, 28.1)).toBe('20-29');
    expect(formatClipParam(20, 20)).toBe('20-21');
    expect(formatClipParam(86_399, 90_000)).toBe('86399-86400');
    expect(formatClipParam(-1, 10)).toBeNull();
    expect(formatClipTimestamp(65)).toBe('1:05');
    expect(formatClipTimestamp(3665)).toBe('1:01:05');
  });

  it('builds authenticated in-org clip URLs without leaking media tickets or unsafe schemes (ADR-0047)', () => {
    const built = buildInternalClipUrl({
      baseUrl: `https://app.ludy.vn/acme/meetings/${MEETING_ID}?ticket=secret-media-ticket&token=abc#frag`,
      startSeconds: 20,
      endSeconds: 35,
      highlightId: HL_1_ID.toUpperCase(),
    });
    expect(built).toBe(
      `https://app.ludy.vn/acme/meetings/${MEETING_ID}?tab=transcript&clip=20-35&hl=${HL_1_ID}`,
    );
    expect(built).not.toContain('ticket');
    expect(built).not.toContain('token');

    // Relative in-org path works cleanly and omits invalid hl values.
    expect(
      buildInternalClipUrl({
        baseUrl: `/acme/meetings/${MEETING_ID}`,
        startSeconds: 10,
        endSeconds: 25,
        highlightId: 'not-a-uuid',
      }),
    ).toBe(`/acme/meetings/${MEETING_ID}?tab=transcript&clip=10-25`);

    // Rejects javascript:, data:, blob:, and protocol-relative hostnames.
    expect(buildInternalClipUrl({ baseUrl: 'javascript:alert(1)', startSeconds: 10, endSeconds: 20 })).toBe('');
    expect(buildInternalClipUrl({ baseUrl: 'data:text/html,hi', startSeconds: 10, endSeconds: 20 })).toBe('');
    expect(buildInternalClipUrl({ baseUrl: 'blob:https://app.ludy.vn/abc', startSeconds: 10, endSeconds: 20 })).toBe('');
    const protoRelative = buildInternalClipUrl({ baseUrl: '//evil.com/acme/meetings/1', startSeconds: 10, endSeconds: 20 });
    expect(protoRelative.startsWith('/')).toBe(true);
    expect(protoRelative.startsWith('//')).toBe(false);

    // Share text formats cleanly without em dashes.
    const shareText = formatClipShareText({
      url: built,
      startSeconds: 20,
      endSeconds: 35,
      title: 'Họp chốt báo giá',
      excerpt: 'Hùng: Chốt giá 25 triệu',
    });
    expect(shareText).toBe(`[0:20 - 0:35] Họp chốt báo giá\nHùng: Chốt giá 25 triệu\n${built}`);
    expect(shareText).not.toContain('\u2014');
  });

  it('evaluates bounded clip playback stop/loop actions, clip progress, and synced caption lines', () => {
    const stopClip = { startSeconds: 20, endSeconds: 35, loop: false };
    const loopClip = { startSeconds: 20, endSeconds: 35, loop: true };

    expect(evaluateClipPlaybackBound(19.5, stopClip)).toEqual({ action: 'none' });
    expect(evaluateClipPlaybackBound(34.99, stopClip)).toEqual({ action: 'none' });
    expect(evaluateClipPlaybackBound(35, stopClip)).toEqual({ action: 'stop', targetSeconds: 35 });
    expect(evaluateClipPlaybackBound(35.3, stopClip)).toEqual({ action: 'stop', targetSeconds: 35 });

    expect(evaluateClipPlaybackBound(35, loopClip)).toEqual({ action: 'loop', targetSeconds: 20 });
    expect(evaluateClipPlaybackBound(35.4, loopClip)).toEqual({ action: 'loop', targetSeconds: 20 });
    expect(evaluateClipPlaybackBound(Number.NaN, stopClip)).toEqual({ action: 'none' });

    expect(computeClipProgressPercent(20, stopClip)).toBe(0);
    expect(computeClipProgressPercent(27.5, stopClip)).toBe(50);
    expect(computeClipProgressPercent(35, stopClip)).toBe(100);
    expect(computeClipProgressPercent(50, stopClip)).toBe(100);
    expect(computeClipProgressPercent(10, stopClip)).toBe(0);

    const segments = [
      { id: 's1', startSeconds: 10, endSeconds: 18, speakerLabel: 'Lan', text: 'Ngoài clip' },
      { id: 's2', startSeconds: 20, endSeconds: 27, speakerLabel: 'Hùng\u200B', text: 'Chốt giá\n25 triệu' },
      { id: 's3', startSeconds: 28, endSeconds: 35, speakerLabel: 'Lan', text: 'Ký thứ Sáu' },
    ];
    expect(findClipCaptionLine(segments, 22, stopClip)).toEqual({
      speakerLabel: 'Hùng',
      text: 'Chốt giá 25 triệu',
    });
    expect(findClipCaptionLine(segments, 30, stopClip)).toEqual({
      speakerLabel: 'Lan',
      text: 'Ký thứ Sáu',
    });
    // Before clip starts, falls back to first line inside clip.
    expect(findClipCaptionLine(segments, 5, stopClip)).toEqual({
      speakerLabel: 'Hùng',
      text: 'Chốt giá 25 triệu',
    });
  });

  it('handles ?clip= tab precedence and clean clip URL removal in meeting-detail-tab helpers', () => {
    expect(parseMeetingDetailTab('?clip=20-35')).toBe('transcript');
    expect(parseMeetingDetailTab('', undefined, '20-35')).toBe('transcript');
    // Explicit ?tab= always wins over ?clip=.
    expect(parseMeetingDetailTab('?clip=20-35&tab=summary')).toBe('summary');
    // Malformed ?clip= is safely ignored and keeps default 'summary'.
    expect(parseMeetingDetailTab('?clip=invalid')).toBe('summary');
    expect(parseMeetingDetailTab('?clip=35-20')).toBe('summary');

    // Switching back to summary keeps explicit ?tab=summary while valid ?clip= stays in URL.
    expect(
      buildMeetingDetailTabUrl({ pathname: `/acme/meetings/${MEETING_ID}`, search: '?clip=20-35' }, 'summary'),
    ).toBe(`/acme/meetings/${MEETING_ID}?clip=20-35&tab=summary`);

    // Removing clip params strips ?clip= and ?hl= while preserving ?tab=, ?seg=, and hash.
    expect(
      buildMeetingDetailWithoutClipUrl({
        pathname: `/acme/meetings/${MEETING_ID}`,
        search: `?tab=transcript&clip=20-35&hl=${HL_1_ID}&seg=${SEG_1_ID}`,
        hash: '#notes',
      }),
    ).toBe(`/acme/meetings/${MEETING_ID}?tab=transcript&seg=${SEG_1_ID}#notes`);

    const savedWindow = (globalThis as { window?: unknown }).window;
    const replaceCalls: string[] = [];
    const loc = {
      pathname: `/acme/meetings/${MEETING_ID}`,
      search: `?tab=transcript&clip=20-35&hl=${HL_1_ID}`,
      hash: '',
    };
    (globalThis as unknown as {
      window: {
        location: typeof loc;
        history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void };
      };
    }).window = {
      location: loc,
      history: {
        state: null,
        replaceState: (_s, _t, u) => {
          replaceCalls.push(u);
          const idx = u.indexOf('?');
          loc.search = idx >= 0 ? u.slice(idx) : '';
        },
      },
    };
    try {
      clearMeetingDetailClipUrl();
      expect(replaceCalls).toEqual([`/acme/meetings/${MEETING_ID}?tab=transcript`]);
      clearMeetingDetailClipUrl();
      expect(replaceCalls).toHaveLength(1);
    } finally {
      if (savedWindow !== undefined) (globalThis as { window?: unknown }).window = savedWindow;
      else delete (globalThis as { window?: unknown }).window;
    }
  });
});

describe('MeetingMiniPlayer instant bounded clip stop, loop, and Clip Mode strip (#12057)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.useRealTimers();
    await domHarness.teardownScopedDom();
  });

  it('enforces bounded auto-stop and loop on raw timeupdate BEFORE the 250ms throttle window expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T08:00:00.000Z'));

    const body = domHarness.installScopedDom();
    let clearedCount = 0;

    function Harness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(20);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);
      const [activeClip, setActiveClip] = useState<ActiveMeetingClip | null>({
        startSeconds: 20,
        endSeconds: 35,
        highlightId: HL_1_ID,
        label: 'Chốt báo giá',
        loop: false,
      });

      return (
        <div>
          <audio ref={audioRef} data-testid="clip-audio" src="blob:clip-audio" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow}
            isPlaying={isPlaying}
            rate={rate}
            activeClip={activeClip}
            activeClipCaption={{ speakerLabel: 'Hùng', text: 'Chốt giá 25 triệu' }}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={(sec) => {
              if (audioRef.current) audioRef.current.currentTime = sec;
              setCurrentTime(sec);
            }}
            onAutoFollowChange={setAutoFollow}
            onRateChange={setRate}
            onToggleClipLoop={() =>
              setActiveClip((prev) => (prev ? { ...prev, loop: !prev.loop } : null))
            }
            onClearClip={() => {
              clearedCount += 1;
              setActiveClip(null);
            }}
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
          <Harness />
        </IntlProvider>,
      );
    });

    const audioNode = container.querySelector('[data-testid="clip-audio"]')!;
    const { audio, playCalls, pauseCalls } = attachFakeAudio(audioNode, 180);
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });

    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mini-player-clip-range"]')?.textContent).toBe('0:20 - 0:35');
    expect(container.querySelector('[data-testid="mini-player-clip-caption"]')?.textContent).toContain('Hùng: Chốt giá 25 triệu');

    // Start playback.
    await act(async () => {
      audio.currentTime = 20;
      await audio.play();
    });
    expect(playCalls).toHaveLength(1);

    // Emit an in-bounds timeupdate to start the 250ms throttle window.
    await act(async () => {
      audio.currentTime = 34.5;
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    expect(pauseCalls).toHaveLength(0);

    // Only 10ms later (well inside the 250ms throttle window!), hit endSeconds -> MUST stop instantaneously!
    vi.advanceTimersByTime(10);
    await act(async () => {
      audio.currentTime = 35.1;
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    expect(pauseCalls).toHaveLength(1);
    expect(audio.paused).toBe(true);
    expect(audio.currentTime).toBe(35);
    expect(container.querySelector('[data-testid="mini-player-clip-progress"]')?.getAttribute('aria-valuenow')).toBe('100');

    // Toggle loop on, replay from start, and verify raw timeupdate loops back to 20s without pausing!
    const loopBtn = container.querySelector('[data-testid="mini-player-clip-loop"]');
    expect(loopBtn?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      clickNode(loopBtn);
    });
    expect(loopBtn?.getAttribute('aria-pressed')).toBe('true');

    // Clicking Play toggle while at endSeconds seeks back to startSeconds (20) and plays.
    const playToggle = container.querySelector('[data-testid="mini-player-play-toggle"]');
    await act(async () => {
      clickNode(playToggle);
    });
    expect(audio.currentTime).toBe(20);
    expect(audio.paused).toBe(false);

    vi.advanceTimersByTime(10);
    await act(async () => {
      audio.currentTime = 35.2;
      audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(20);
    expect(pauseCalls).toHaveLength(1);

    // Exit clip button clears Clip Mode cleanly.
    const exitBtn = container.querySelector('[data-testid="mini-player-clip-exit"]');
    await act(async () => {
      clickNode(exitBtn);
    });
    expect(clearedCount).toBe(1);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
  });

  it('clears Clip Mode when scrubbing outside clip bounds and avoids infinite loop when clip start >= duration', async () => {
    const body = domHarness.installScopedDom();
    let clearedCount = 0;

    function BoundaryHarness({ initialClip }: { initialClip: ActiveMeetingClip }) {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(initialClip.startSeconds);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);
      const [activeClip, setActiveClip] = useState<ActiveMeetingClip | null>(initialClip);

      return (
        <div>
          <audio ref={audioRef} data-testid="clip-audio-boundary" src="blob:clip-audio-boundary" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow}
            isPlaying={isPlaying}
            rate={rate}
            activeClip={activeClip}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={(sec) => {
              if (audioRef.current) audioRef.current.currentTime = sec;
              setCurrentTime(sec);
            }}
            onAutoFollowChange={setAutoFollow}
            onRateChange={setRate}
            onToggleClipLoop={() =>
              setActiveClip((prev) => (prev ? { ...prev, loop: !prev.loop } : null))
            }
            onClearClip={() => {
              clearedCount += 1;
              setActiveClip(null);
            }}
          />
        </div>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    // Case 1: Deep-link clip startSeconds (200) >= media duration (60) with loop enabled must NOT loop infinitely on ended.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BoundaryHarness initialClip={{ startSeconds: 200, endSeconds: 220, loop: true }} />
        </IntlProvider>,
      );
    });

    const audioNode = container.querySelector('[data-testid="clip-audio-boundary"]')!;
    const { audio, playCalls } = attachFakeAudio(audioNode, 60);
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      audio.currentTime = 60;
      audio.ended = true;
      audio.paused = true;
      audio.dispatchEvent({ type: 'ended', bubbles: false });
    });
    expect(playCalls).toHaveLength(0);

    // Case 2: Seeking outside clip bounds via step forward clears Clip Mode so playback is not trapped.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BoundaryHarness key="case2" initialClip={{ startSeconds: 10, endSeconds: 20, loop: false }} />
        </IntlProvider>,
      );
    });
    const audioNode2 = container.querySelector('[data-testid="clip-audio-boundary"]')!;
    const { audio: audio2 } = attachFakeAudio(audioNode2, 180);
    await act(async () => {
      audio2.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      audio2.currentTime = 18;
      audio2.dispatchEvent({ type: 'seeked', bubbles: false });
    });
    const stepForwardBtn = container.querySelector('[data-testid="mini-player-forward"]');
    await act(async () => {
      clickNode(stepForwardBtn);
    });
    expect(clearedCount).toBe(1);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();

    // Case 3: Native <audio controls> seeking outside clip bounds while PLAYING exits Clip Mode before timeupdate snaps back.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BoundaryHarness key="case3" initialClip={{ startSeconds: 10, endSeconds: 20, loop: false }} />
        </IntlProvider>,
      );
    });
    const audioNode3 = container.querySelector('[data-testid="clip-audio-boundary"]')!;
    const { audio: audio3, pauseCalls: pauseCalls3 } = attachFakeAudio(audioNode3, 180);
    await act(async () => {
      audio3.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      audio3.currentTime = 14;
      await audio3.play();
    });
    await act(async () => {
      audio3.currentTime = 45;
      audio3.dispatchEvent({ type: 'seeking', bubbles: false });
      audio3.dispatchEvent({ type: 'timeupdate', bubbles: false });
    });
    expect(clearedCount).toBe(2);
    expect(audio3.paused).toBe(false);
    expect(audio3.currentTime).toBe(45);
    expect(pauseCalls3).toHaveLength(0);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();

    // Case 4: Native <audio controls> seeking outside clip bounds while PAUSED exits Clip Mode so native play does not jump back to clip start.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BoundaryHarness key="case4" initialClip={{ startSeconds: 10, endSeconds: 20, loop: false }} />
        </IntlProvider>,
      );
    });
    const audioNode4 = container.querySelector('[data-testid="clip-audio-boundary"]')!;
    const { audio: audio4 } = attachFakeAudio(audioNode4, 180);
    await act(async () => {
      audio4.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      audio4.currentTime = 20;
      audio4.paused = true;
    });
    await act(async () => {
      audio4.currentTime = 50;
      audio4.dispatchEvent({ type: 'seeking', bubbles: false });
      await audio4.play();
    });
    expect(clearedCount).toBe(3);
    expect(audio4.currentTime).toBe(50);
    expect(audio4.paused).toBe(false);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();

    // Case 5: Audio played clip first, then late-loaded video starts via native play at 0:00 -> snaps to clip startSeconds (20).
    function DualMediaHarness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(20);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);
      const [activeClip, setActiveClip] = useState<ActiveMeetingClip | null>({
        startSeconds: 20,
        endSeconds: 35,
        loop: false,
      });

      return (
        <div>
          <audio ref={audioRef} data-testid="clip-dual-audio" src="blob:clip-dual-audio" />
          <video ref={videoRef} data-testid="clip-dual-video" src="blob:clip-dual-video" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow}
            isPlaying={isPlaying}
            rate={rate}
            activeClip={activeClip}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={setCurrentTime}
            onAutoFollowChange={setAutoFollow}
            onRateChange={setRate}
            onClearClip={() => setActiveClip(null)}
          />
        </div>
      );
    }

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <DualMediaHarness />
        </IntlProvider>,
      );
    });
    const dualAudioNode = container.querySelector('[data-testid="clip-dual-audio"]')!;
    const dualVideoNode = container.querySelector('[data-testid="clip-dual-video"]')!;
    const { audio: dualAudio } = attachFakeAudio(dualAudioNode, 180);
    const { audio: dualVideo } = attachFakeAudio(dualVideoNode, 180);
    await act(async () => {
      dualAudio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      dualVideo.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      dualAudio.currentTime = 20;
      await dualAudio.play();
      dualAudio.pause();
    });
    // Video starts at 0:00 via native controls while Clip Mode 20..35 is active -> must jump to 20s!
    await act(async () => {
      dualVideo.currentTime = 0;
      await dualVideo.play();
    });
    expect(dualVideo.currentTime).toBe(20);

    // Case 6: Clip whose endSeconds (65) exceeds media duration (50) ends at media end (ended=true).
    // Both mini-player Play toggle and native play() (which implicitly seeks to 0 per HTML spec) must replay from startSeconds (40) without dropping Clip Mode.
    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <BoundaryHarness key="case6" initialClip={{ startSeconds: 40, endSeconds: 65, loop: false }} />
        </IntlProvider>,
      );
    });
    const audioNode6 = container.querySelector('[data-testid="clip-audio-boundary"]')!;
    const { audio: audio6 } = attachFakeAudio(audioNode6, 50);
    // Emulate HTML spec implicit seek-to-0 when play() is invoked while ended at media duration.
    const basePlay6 = audio6.play.bind(audio6);
    audio6.play = () => {
      if (audio6.ended && audio6.currentTime >= audio6.duration) {
        audio6.paused = false;
        audio6.ended = false;
        audio6.currentTime = 0;
        audio6.dispatchEvent({ type: 'seeking', bubbles: false });
      }
      return basePlay6();
    };
    await act(async () => {
      audio6.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      audio6.currentTime = 50;
      audio6.ended = true;
      audio6.paused = true;
      audio6.dispatchEvent({ type: 'ended', bubbles: false });
    });
    // Sub-case 6a: mini-player Play toggle rewinds to 40s before calling play() and keeps Clip Mode active.
    const playToggle6 = container.querySelector('[data-testid="mini-player-play-toggle"]');
    await act(async () => {
      clickNode(playToggle6);
    });
    expect(audio6.currentTime).toBe(40);
    expect(audio6.paused).toBe(false);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).not.toBeNull();

    // Sub-case 6b: ends at 50s again, then native play() triggers HTML spec seek-to-0 -> replays at 40s without exiting Clip Mode.
    await act(async () => {
      audio6.currentTime = 50;
      audio6.ended = true;
      audio6.paused = true;
      audio6.dispatchEvent({ type: 'ended', bubbles: false });
    });
    await act(async () => {
      await audio6.play();
    });
    expect(audio6.currentTime).toBe(40);
    expect(audio6.paused).toBe(false);
    expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).not.toBeNull();
  });
});

describe('MeetingHighlights 1-click clip actions without router dependency (#12057)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
  });
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  it('triggers onPlayClip with resolved bounded range and copies authenticated in-org clip link', async () => {
    const body = domHarness.installScopedDom();
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      },
    });

    seedMeetingQueries(
      makeMeetingDetail(),
      [
        makeSegment(SEG_1_ID, 20, 28, 'Hùng', 'Chốt báo giá 25 triệu'),
        makeSegment(SEG_2_ID, 30, 38, 'Lan', 'Gửi hợp đồng thứ Sáu'),
      ],
      [
        { id: HL_1_ID, startSeconds: 20, endSeconds: 20, mine: true, markedBy: null },
        { id: HL_2_ID, startSeconds: 30, endSeconds: 30, mine: false, markedBy: 'Lan' },
      ],
    );

    const playedClips: ActiveMeetingClip[] = [];
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingHighlights
              meetingId={MEETING_ID}
              isRecorder={false}
              onJump={() => undefined}
              onPlayClip={(clip) => playedClips.push(clip)}
              mediaDurationSeconds={180}
              baseUrl={`https://app.ludy.vn/acme/meetings/${MEETING_ID}`}
              activeHighlightId={HL_1_ID}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const items = container.querySelectorAll('[data-testid="highlight"]');
    expect(items).toHaveLength(2);
    expect(items[0]?.getAttribute('data-active-highlight')).toBe('true');
    expect(items[1]?.getAttribute('data-active-highlight')).toBeNull();

    // WCAG 2.5.3: Play clip button aria-label starts with visible text and has >=44px mobile touch target.
    const playClipBtn = items[0]?.querySelector('[data-testid="highlight-play-clip"]');
    expect(playClipBtn?.textContent).toBe('Phát Clip');
    expect(playClipBtn?.getAttribute('aria-label')).toBe('Phát Clip (0:20 - 0:28)');
    expect(playClipBtn?.getAttribute('class')).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(playClipBtn);
    });
    expect(playedClips).toEqual([
      {
        startSeconds: 20,
        endSeconds: 28,
        highlightId: HL_1_ID,
        label: 'Chốt báo giá 25 triệu',
      },
    ]);

    // Copy internal clip link copies authenticated in-org URL with zero media tickets.
    const copyLinkBtn = items[0]?.querySelector('[data-testid="highlight-copy-clip-link"]');
    expect(copyLinkBtn?.textContent).toBe('Sao chép link Clip nội bộ');
    await act(async () => {
      clickNode(copyLinkBtn);
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(copied).toEqual([
      `https://app.ludy.vn/acme/meetings/${MEETING_ID}?tab=transcript&clip=20-28&hl=${HL_1_ID}`,
    ]);
    expect(copied[0]).not.toContain('ticket');
  });
});

describe('MeetingDetailPage authorized ?clip= and ?hl= deep-link priming without autoplay (#12057)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.search = {};
    state.meetingId = MEETING_ID;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('opens transcript tab, primes player at start without autoplay, plays bounded clip on click, and cleans URL on exit', async () => {
    seedMeetingQueries(
      makeMeetingDetail(),
      [
        makeSegment(SEG_1_ID, 20, 28, 'Hùng', 'Chốt báo giá 25 triệu'),
        makeSegment(SEG_2_ID, 28, 35, 'Lan', 'Xác nhận tiến độ'),
        makeSegment(SEG_3_ID, 40, 50, 'Hùng', 'Kết thúc'),
      ],
      [{ id: HL_1_ID, startSeconds: 20, endSeconds: 28, mine: true, markedBy: null }],
    );

    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;

    // Mock useSearch returning {} while window.location.search holds ?clip=&hl= (tests fallback path).
    state.search = {};
    const loc = {
      origin: 'https://app.ludy.vn',
      pathname: `/acme/meetings/${MEETING_ID}`,
      search: `?clip=20-35&hl=${HL_1_ID}`,
      hash: '',
    };
    const replaceCalls: string[] = [];
    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as {
      history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void };
    }).history = {
      state: null,
      replaceState: (_s, _t, u) => {
        replaceCalls.push(u);
        const idx = u.indexOf('?');
        loc.search = idx >= 0 ? u.slice(idx) : '';
        const params = new URLSearchParams(loc.search);
        const nextSearch: { seg?: string; clip?: string; hl?: string } = {};
        const segVal = params.get('seg');
        const clipVal = params.get('clip');
        const hlVal = params.get('hl');
        if (segVal) nextSearch.seg = segVal;
        if (clipVal) nextSearch.clip = clipVal;
        if (hlVal) nextSearch.hl = hlVal;
        state.search = nextSearch;
      },
    };
    (globalThis as unknown as {
      matchMedia: (query: string) => {
        matches: boolean;
        media: string;
        addEventListener: () => void;
        removeEventListener: () => void;
      };
    }).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    URL.createObjectURL = () => 'blob:mock-clip-audio';
    URL.revokeObjectURL = () => undefined;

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
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      // Opens transcript tab automatically on valid ?clip=.
      expect(
        container.querySelector('[data-testid="meeting-detail-tab-transcript"]')?.getAttribute('aria-selected'),
      ).toBe('true');

      const audioEl = container.querySelector('audio')!;
      const { audio, playCalls, pauseCalls } = attachFakeAudio(audioEl, 180);
      await act(async () => {
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });

      // Primed at start=20, NEVER autoplayed on page load!
      expect(audio.currentTime).toBe(20);
      expect(playCalls).toHaveLength(0);
      expect(audio.paused).toBe(true);

      const clipBar = container.querySelector('[data-testid="mini-player-clip-bar"]');
      expect(clipBar?.getAttribute('data-clip-primed')).toBe('true');
      const clipPlayBtn = container.querySelector('[data-testid="mini-player-clip-play"]');
      expect(clipPlayBtn?.textContent).toBe('Phát Clip');

      // Linked highlight card is emphasized via ?hl=.
      const hlItem = container.querySelector('[data-testid="highlight"]');
      expect(hlItem?.getAttribute('data-active-highlight')).toBe('true');

      // User clicks "Phát Clip" -> starts playback at 20s and auto-stops at 35s.
      await act(async () => {
        clickNode(clipPlayBtn);
      });
      expect(playCalls).toHaveLength(1);
      expect(audio.paused).toBe(false);
      expect(container.querySelector('[data-testid="mini-player-clip-bar"]')?.getAttribute('data-clip-primed')).toBeNull();

      await act(async () => {
        audio.currentTime = 35.1;
        audio.dispatchEvent({ type: 'timeupdate', bubbles: false });
      });
      expect(pauseCalls).toHaveLength(1);
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(35);

      // Clicking "Thoát Clip" clears Clip Mode, removes ?clip= and ?hl= from URL, and stays on Transcript tab even when router search updates.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="mini-player-clip-exit"]'));
      });
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingDetailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
      expect(replaceCalls.at(-1)).toBe(`/acme/meetings/${MEETING_ID}`);
      expect(
        container.querySelector('[data-testid="meeting-detail-tab-transcript"]')?.getAttribute('aria-selected'),
      ).toBe('true');
    } finally {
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

  it('safely ignores malformed ?clip= and ?hl= query params without crashing or hijacking tab', async () => {
    seedMeetingQueries(
      makeMeetingDetail(),
      [makeSegment(SEG_1_ID, 10, 20, 'Lan', 'Nội dung')],
      [],
    );

    const body = domHarness.installScopedDom();
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;

    state.search = { clip: 'not-valid', hl: 'bad-hl' };
    (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
      origin: 'https://app.ludy.vn',
      pathname: `/acme/meetings/${MEETING_ID}`,
      search: '?clip=999-10&hl=<script>',
      hash: '',
    };
    (globalThis as unknown as {
      matchMedia: (query: string) => {
        matches: boolean;
        media: string;
        addEventListener: () => void;
        removeEventListener: () => void;
      };
    }).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    URL.createObjectURL = () => 'blob:mock-clip-audio';
    URL.revokeObjectURL = () => undefined;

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
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });

      expect(
        container.querySelector('[data-testid="meeting-detail-tab-summary"]')?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('i18n parity, SPDX headers, and zero em dashes guard (#12057)', () => {
  it('defines matching vi and en clip keys with zero em dashes across all touched clip files', () => {
    const highlightKeys = ['playClip', 'playClipAria', 'copyClipLink', 'copiedClipLink', 'copiedClipLinkStatus'] as const;
    for (const key of highlightKeys) {
      expect(viMessages.meetings.highlights[key]).toBeTruthy();
      expect(en.meetings.highlights[key]).toBeTruthy();
      expect(viMessages.meetings.highlights[key]).not.toContain('\u2014');
      expect(en.meetings.highlights[key]).not.toContain('\u2014');
    }

    const playerKeys = [
      'clipBadge',
      'clipReadyBanner',
      'clipPlay',
      'clipReplay',
      'clipLoop',
      'clipExit',
      'clipProgressLabel',
      'clipCaptionLabel',
      'clipNoMedia',
      'clipLoadingMedia',
    ] as const;
    for (const key of playerKeys) {
      expect(viMessages.meetings.detail.miniPlayer[key]).toBeTruthy();
      expect(en.meetings.detail.miniPlayer[key]).toBeTruthy();
      expect(viMessages.meetings.detail.miniPlayer[key]).not.toContain('\u2014');
      expect(en.meetings.detail.miniPlayer[key]).not.toContain('\u2014');
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const files = [
      resolve(here, '../src/lib/meeting-clips.ts'),
      resolve(here, '../src/lib/meeting-detail-tab.ts'),
      resolve(here, '../src/components/meeting-mini-player.tsx'),
      resolve(here, '../src/components/meeting-highlights.tsx'),
      resolve(here, '../src/routes/meeting-detail.tsx'),
      resolve(here, '../src/styles/meetings-detail-ux.css'),
      resolve(here, './meeting-clips.test.tsx'),
    ];
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      expect(content).not.toContain('\u2014');
    }

    // MeetingHighlights must never import @tanstack/react-router (tested standalone without router mock).
    const highlightsSrc = readFileSync(resolve(here, '../src/components/meeting-highlights.tsx'), 'utf8');
    expect(highlightsSrc).not.toContain('@tanstack/react-router');
  });
});
