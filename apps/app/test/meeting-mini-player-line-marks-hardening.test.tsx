// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingMiniPlayer (media/duration resets, Unicode/BiDi/key safety, throttler bounds,
// Escape focus restoration) and MeetingLineMarks (in-flight ref locks, input guards, scoped epoch-fenced invalidation,
// remove anchor clearing, and throwing-getter refusal safety) (#11413).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useRef, useState } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chapters } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch, getCacheEpoch } from '../src/lib/cache-epoch.ts';
import type { PlaybackRate } from '../src/lib/playback.ts';
import type { MiniPlayerChapter } from '../src/components/meeting-mini-player.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_A = '00000000-0000-4000-8000-000000001413';
const MEETING_B = '00000000-0000-4000-8000-000000001414';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  highlightQueryFetches: [] as string[],
  addCalls: [] as Array<{ meetingId: string; startSeconds: number; endSeconds: number }>,
  removeCalls: [] as Array<{ meetingId: string; highlightId: string }>,
  addHandler: null as ((input: { meetingId: string; startSeconds: number; endSeconds: number }) => Promise<unknown>) | null,
  removeHandler: null as ((input: { meetingId: string; highlightId: string }) => Promise<unknown>) | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryKey') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            return meetingId !== undefined ? [...path, { input: { meetingId } }] : path;
          };
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: { meetingId?: string } }) => {
            const meetingId = opts?.input?.meetingId;
            const key = meetingId !== undefined ? [...path, { input: { meetingId } }] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                if (path.join('.') === 'meetings.highlight.list') {
                  state.highlightQueryFetches.push(meetingId ?? '');
                }
                const cached = state.client.getQueryData(key);
                return cached !== undefined ? cached : { meetingId: meetingId ?? '', highlights: [] };
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.highlight.add') {
              const payload = input as { meetingId: string; startSeconds: number; endSeconds: number };
              state.addCalls.push(payload);
              if (state.addHandler) return state.addHandler(payload);
              return { id: `h-${state.addCalls.length}` };
            }
            if (route === 'meetings.highlight.remove') {
              const payload = input as { meetingId: string; highlightId: string };
              state.removeCalls.push(payload);
              if (state.removeHandler) return state.removeHandler(payload);
              return {};
            }
            return {};
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (error: unknown) => {
      if (error && typeof error === 'object') {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string') return `err:${code}`;
      }
      return 'generic-error';
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MAX_TIME_UPDATE_THROTTLE_MS,
  MeetingMiniPlayer,
  TIME_UPDATE_THROTTLE_MS,
  computeChapterMarkers,
  createTimeUpdateThrottler,
  normalizeMiniPlayerChapters,
  selectVisibleMiniPlayerChapters,
} = await import('../src/components/meeting-mini-player.tsx');

const {
  MarkError,
  refreshHighlights,
  refusalOf,
  useHighlights,
  useLineMarks,
} = await import('../src/components/meeting-line-marks.tsx');

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function attachFakeMedia(node: FakeDomNode, duration = 200, readyState = 4) {
  const media = node as unknown as FakeDomNode & {
    paused: boolean;
    ended: boolean;
    readyState: number;
    duration: number;
    currentTime: number;
    play: () => Promise<void>;
    pause: () => void;
  };
  media.paused = true;
  media.ended = false;
  media.readyState = readyState;
  media.duration = duration;
  media.currentTime = 0;
  media.play = async () => {
    media.paused = false;
    media.ended = false;
    media.dispatchEvent({ type: 'play', bubbles: false });
  };
  media.pause = () => {
    media.paused = true;
    media.dispatchEvent({ type: 'pause', bubbles: false });
  };
  return media;
}

describe('MeetingMiniPlayer chapter selection, normalization, and Unicode/key safety (#11413)', () => {
  it('matches meetingId case-insensitively and guards malformed payloads, BiDi/invisible titles, and duplicate IDs', () => {
    const nfdTitle = 'Mo\u031B\u0309 \u202Eđa\u0302\u0300u\u0007\u200B\r\n  cuo\u0323\u0302c ho\u0323p';
    const payload = {
      meetingId: `  ${MEETING_A.toUpperCase()}  `,
      draft: [
        null,
        { id: '  ch-1\u200B ', position: 1, title: nfdTitle, startSeconds: 10, tainted: false },
        { id: 'ch-1', position: 2, title: 'Trùng ID ở mốc sau', startSeconds: 50, tainted: false },
        { id: 'ch-invisible', position: 3, title: '\u200B\u202E\u2066\u2800\u3164\u0000\u0085\uD800', startSeconds: 60, tainted: false },
        { id: 123, position: 4, title: 'Bad ID type', startSeconds: 70, tainted: false },
        { id: 'ch-bad-title', position: 5, title: 999, startSeconds: 80, tainted: false },
        { id: 'ch-bad-time', position: 6, title: 'Bad time', startSeconds: '90', tainted: false },
        { id: 'ch-2', position: 7, title: 'Chốt\u2066 giá\u2069\u{E0001} mới', startSeconds: -0, tainted: false },
      ],
      published: [
        { id: 'pub-1', position: 1, title: 'Chương công khai', startSeconds: 15, tainted: false },
      ],
    } as unknown as Chapters;

    expect(selectVisibleMiniPlayerChapters(payload, true, MEETING_A.toLowerCase())).toEqual([
      { id: 'ch-1', title: 'Mở đầu cuộc họp', startSeconds: 10 },
      { id: 'ch-2', title: 'Chốt giá mới', startSeconds: 0 },
    ]);

    // Non-recorder strictly receives published chapters even when uppercase meetingId matches.
    expect(selectVisibleMiniPlayerChapters(payload, false, MEETING_A)).toEqual([
      { id: 'pub-1', title: 'Chương công khai', startSeconds: 15 },
    ]);

    // Blank, non-string, or mismatched meetingId returns empty.
    expect(selectVisibleMiniPlayerChapters(payload, true, '   ')).toEqual([]);
    expect(selectVisibleMiniPlayerChapters(payload, true, MEETING_B)).toEqual([]);
    expect(selectVisibleMiniPlayerChapters({ meetingId: 123, draft: [], published: [] } as unknown as Chapters, false, '123')).toEqual([]);

    // Non-array draft falls back cleanly to published without crashing.
    const nonArrayDraft = {
      meetingId: MEETING_A,
      draft: 'corrupted',
      published: [{ id: 'pub-1', position: 1, title: 'Công khai', startSeconds: 20, tainted: false }],
    } as unknown as Chapters;
    expect(selectVisibleMiniPlayerChapters(nonArrayDraft, true, MEETING_A)).toEqual([
      { id: 'pub-1', title: 'Công khai', startSeconds: 20 },
    ]);

    // Non-array published returns empty without crashing.
    expect(
      selectVisibleMiniPlayerChapters({ meetingId: MEETING_A, draft: null, published: {} } as unknown as Chapters, false, MEETING_A),
    ).toEqual([]);
  });

  it('hardens normalizeMiniPlayerChapters against non-arrays, non-strings, invisible/BiDi text, and duplicate IDs', () => {
    expect(normalizeMiniPlayerChapters(null as unknown as MiniPlayerChapter[], 200)).toEqual([]);
    expect(normalizeMiniPlayerChapters('bad' as unknown as MiniPlayerChapter[], 200)).toEqual([]);

    const raw = [
      null,
      { id: 'dup-id', title: '  Phần\u202E 2\u0008  ', startSeconds: 80 },
      { id: '  dup-id\u200B ', title: 'Phần 1 sớm hơn', startSeconds: 20 },
      { id: '', title: 'Missing ID', startSeconds: 30 },
      { id: 'only-invisible', title: '\u200B\uFEFF\u202E\u2800\u3164\uFFA0\u034F', startSeconds: 40 },
      { id: 'lone-surrogate', title: 'A\uD800B\uDC00C', startSeconds: 50 },
      { id: 'non-string-title', title: null, startSeconds: 60 },
      { id: 'non-string-id', title: 'Valid', startSeconds: 70 },
    ] as unknown as MiniPlayerChapter[];
    (raw[7] as unknown as { id: unknown }).id = 42;

    // Sorted ascending: 20s ('dup-id') wins over 80s ('dup-id'), lone surrogates stripped cleanly.
    const normalized = normalizeMiniPlayerChapters(raw, 200);
    expect(normalized).toEqual([
      { id: 'dup-id', title: 'Phần 1 sớm hơn', startSeconds: 20 },
      { id: 'lone-surrogate', title: 'ABC', startSeconds: 50 },
    ]);

    expect(computeChapterMarkers(raw, 200).map((m) => m.id)).toEqual(['dup-id', 'lone-surrogate']);
  });
});

describe('createTimeUpdateThrottler bounds, backward clock jumps, and throw isolation (#11413)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('falls back invalid NaN/negative/Infinity intervalMs to TIME_UPDATE_THROTTLE_MS and clamps huge finite values', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));

    for (const invalidInterval of [Number.NaN, -50, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      const emitted: number[] = [];
      const throttler = createTimeUpdateThrottler((sec) => emitted.push(sec), invalidInterval);

      throttler.push(1);
      expect(emitted).toEqual([1]);

      vi.advanceTimersByTime(50);
      throttler.push(2);
      expect(emitted).toEqual([1]);

      vi.advanceTimersByTime(TIME_UPDATE_THROTTLE_MS - 50);
      expect(emitted).toEqual([1, 2]);
    }

    // Huge finite intervalMs is clamped to MAX_TIME_UPDATE_THROTTLE_MS so timers never overflow 32-bit limits.
    const clampedEmitted: number[] = [];
    const clamped = createTimeUpdateThrottler((sec) => clampedEmitted.push(sec), 10_000_000_000);
    clamped.push(5);
    vi.advanceTimersByTime(100);
    clamped.push(6);
    expect(clampedEmitted).toEqual([5]);
    vi.advanceTimersByTime(MAX_TIME_UPDATE_THROTTLE_MS);
    expect(clampedEmitted).toEqual([5, 6]);
  });

  it('handles backward Date.now() jumps immediately without stalling', () => {
    vi.useFakeTimers();
    const baseMs = Date.parse('2026-12-21T10:00:00.000Z');
    vi.setSystemTime(baseMs);

    const emitted: number[] = [];
    const throttler = createTimeUpdateThrottler((sec) => emitted.push(sec), 250);

    throttler.push(10);
    expect(emitted).toEqual([10]);

    // Simulate NTP clock step backward by 1 hour.
    vi.setSystemTime(baseMs - 3_600_000);
    throttler.push(11);
    expect(emitted).toEqual([10, 11]);

    // Subsequent pushes throttle normally from the new clock baseline.
    vi.advanceTimersByTime(50);
    throttler.push(12);
    expect(emitted).toEqual([10, 11]);
    vi.advanceTimersByTime(200);
    expect(emitted).toEqual([10, 11, 12]);
  });

  it('isolates throwing onEmit callbacks across push, deferred timer fire, and flush', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00.000Z'));

    const seen: number[] = [];
    let shouldThrow = true;
    const throttler = createTimeUpdateThrottler((sec) => {
      seen.push(sec);
      if (shouldThrow) throw new Error('listener boom');
    }, 250);

    expect(() => throttler.push(1)).not.toThrow();
    expect(seen).toEqual([1]);

    // Deferred emit also catches throws without breaking future updates.
    vi.advanceTimersByTime(50);
    throttler.push(2);
    expect(() => vi.advanceTimersByTime(250)).not.toThrow();
    expect(seen).toEqual([1, 2]);

    // Flush isolates throws, and subsequent emits work once listener recovers.
    expect(() => throttler.flush(3)).not.toThrow();
    shouldThrow = false;
    throttler.flush(4);
    expect(seen).toEqual([1, 2, 3, 4]);

    // Invalid seconds are ignored and -0 is normalized to 0.
    throttler.push(Number.NaN);
    throttler.push(-1);
    throttler.flush(-0);
    expect(Object.is(seen.at(-1), 0)).toBe(true);
  });
});

describe('MeetingMiniPlayer media resets, shortcutsOpen cleanup, Escape focus, and duplicate-key safety (#11413)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('resets stale duration on emptied, non-finite durationchange, and source switches; resets shortcutsOpen when sources disappear; restores focus on Escape', async () => {
    const body = domHarness.installScopedDom();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    function Harness({
      hasAudio,
      hasVideo,
      chapters,
    }: {
      hasAudio: boolean;
      hasVideo: boolean;
      chapters?: readonly MiniPlayerChapter[];
    }) {
      const scopeRef = useRef<HTMLDivElement | null>(null);
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(0);
      const [isPlaying, setIsPlaying] = useState(false);
      const [autoFollow, setAutoFollow] = useState(true);
      const [rate, setRate] = useState<PlaybackRate>(1);

      return (
        <div ref={scopeRef} data-testid="hardening-scope">
          {hasAudio && <audio ref={audioRef} data-testid="hardening-audio" src="blob:audio" />}
          {hasVideo && <video ref={videoRef} data-testid="hardening-video" src="/api/meetings/m1/video/stream" />}
          <MeetingMiniPlayer
            shortcutScopeRef={scopeRef}
            chapters={chapters}
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource={hasAudio}
            hasVideoSource={hasVideo}
            currentTimeSeconds={currentTime}
            autoFollow={autoFollow}
            isPlaying={isPlaying}
            rate={rate}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={setCurrentTime}
            onAutoFollowChange={setAutoFollow}
            onRateChange={setRate}
          />
          <button type="button" data-testid="transcript-sibling-btn">
            Transcript line
          </button>
        </div>
      );
    }

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const dupAndDirtyChapters: MiniPlayerChapter[] = [
      { id: 'dup', title: '  Intro\u202E\u200B  ', startSeconds: 10 },
      { id: 'dup', title: 'Second with same id', startSeconds: 60 },
      { id: 'clean', title: 'Mo\u031B\u0309 đa\u0302\u0300u', startSeconds: 90 },
    ];

    const renderHarness = async (hasAudio: boolean, hasVideo: boolean) => {
      await act(async () => {
        root.render(
          <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
            <Harness hasAudio={hasAudio} hasVideo={hasVideo} chapters={dupAndDirtyChapters} />
          </IntlProvider>,
        );
      });
    };

    await renderHarness(true, false);

    const audioNode = container.querySelector('[data-testid="hardening-audio"]')!;
    const audio = attachFakeMedia(audioNode, 200);
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });

    // Duplicate chapter IDs were deduplicated and BiDi/NFD titles sanitized with zero React key warnings.
    const markers = container.querySelectorAll('[data-testid="mini-player-chapter-marker"]');
    expect(markers).toHaveLength(2);
    expect(markers.map((m) => m.getAttribute('data-chapter-id'))).toEqual(['dup', 'clean']);
    expect(markers[0]?.getAttribute('aria-label')).toContain('Intro');
    expect(markers[0]?.getAttribute('aria-label')).not.toContain('\u202E');
    expect(markers[1]?.getAttribute('aria-label')).toContain('Mở đầu');
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    const seekInput = container.querySelector('[data-testid="mini-player-seek"]')!;
    const timeReadout = container.querySelector('[data-testid="mini-player-time"]')!;
    expect(seekInput.disabled).toBe(false);
    expect(timeReadout.textContent).toContain('3:20');

    // Non-finite durationchange resets stale duration to 0.
    audio.duration = Number.NaN;
    await act(async () => {
      audio.dispatchEvent({ type: 'durationchange', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-seek"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain(
      en.meetings.detail.miniPlayer.durationUnknown,
    );

    // Reload valid duration, then verify emptied resets duration to 0 even if media.duration has not cleared yet.
    audio.duration = 180;
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain('3:00');

    await act(async () => {
      audio.dispatchEvent({ type: 'emptied', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-seek"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain(
      en.meetings.detail.miniPlayer.durationUnknown,
    );

    // Open shortcuts legend, focus inside mini-player, press Escape -> closes legend and restores focus to toggle button.
    const toggleBtn = container.querySelector('[data-testid="mini-player-shortcuts-toggle"]')!;
    const playerSection = container.querySelector('[data-testid="meeting-mini-player"]')!;
    await act(async () => {
      toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).not.toBeNull();
    playerSection.focus();
    expect(globalThis.document.activeElement).toBe(playerSection);

    await act(async () => {
      playerSection.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).toBeNull();
    expect(globalThis.document.activeElement).toBe(toggleBtn);

    // When focus is on a transcript sibling button outside the mini-player section, Escape closes legend without stealing focus.
    const transcriptSibling = container.querySelector('[data-testid="transcript-sibling-btn"]')!;
    await act(async () => {
      toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).not.toBeNull();
    transcriptSibling.focus();
    expect(globalThis.document.activeElement).toBe(transcriptSibling);
    await act(async () => {
      transcriptSibling.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).toBeNull();
    expect(globalThis.document.activeElement).toBe(transcriptSibling);

    // Re-open shortcuts legend and set duration, then remove all media sources -> resets shortcutsOpen and duration.
    audio.duration = 240;
    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      toggleBtn.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain('4:00');

    await renderHarness(false, false);
    expect(container.querySelector('[data-testid="meeting-mini-player"]')).toBeNull();

    // Switching back to a new media source (video without duration yet) starts with duration 0 and shortcuts legend closed.
    await renderHarness(false, true);
    expect(container.querySelector('[data-testid="mini-player-shortcuts-legend"]')).toBeNull();
    expect(container.querySelector('[data-testid="mini-player-shortcuts-toggle"]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="mini-player-seek"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain(
      en.meetings.detail.miniPlayer.durationUnknown,
    );
  });

  it('does not let an inactive sibling emptied/durationchange wipe out the active playing driver duration', async () => {
    const body = domHarness.installScopedDom();

    function DualHarness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [currentTime, setCurrentTime] = useState<number | null>(0);
      const [isPlaying, setIsPlaying] = useState(false);

      return (
        <div>
          <audio ref={audioRef} data-testid="dual-audio" src="blob:audio" />
          <video ref={videoRef} data-testid="dual-video" src="/api/meetings/m1/video/stream" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource
            currentTimeSeconds={currentTime}
            autoFollow
            isPlaying={isPlaying}
            rate={1}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={setCurrentTime}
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
        <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
          <DualHarness />
        </IntlProvider>,
      );
    });

    const audio = attachFakeMedia(container.querySelector('[data-testid="dual-audio"]')!, 200);
    const video = attachFakeMedia(container.querySelector('[data-testid="dual-video"]')!, Number.NaN);

    await act(async () => {
      audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      await audio.play();
    });
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain('3:20');

    // Inactive video firing durationchange(NaN) or emptied must not clear active audio's 3:20 duration.
    await act(async () => {
      video.dispatchEvent({ type: 'durationchange', bubbles: false });
      video.dispatchEvent({ type: 'emptied', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain('3:20');

    // Routine video ticket refresh (emptied + loadedmetadata while paused) keeps video as active element on Play.
    const audioPlaySpy = vi.spyOn(audio, 'play');
    const videoPlaySpy = vi.spyOn(video, 'play');
    video.duration = 210;
    await act(async () => {
      video.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      await video.play();
    });
    await act(async () => {
      video.pause();
    });
    audioPlaySpy.mockClear();
    videoPlaySpy.mockClear();

    await act(async () => {
      video.dispatchEvent({ type: 'emptied', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain(
      en.meetings.detail.miniPlayer.durationUnknown,
    );

    video.duration = 210;
    await act(async () => {
      video.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
    });
    expect(container.querySelector('[data-testid="mini-player-time"]')?.textContent).toContain('3:30');

    const playToggle = container.querySelector('[data-testid="mini-player-play-toggle"]')!;
    await act(async () => {
      playToggle.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(videoPlaySpy).toHaveBeenCalledTimes(1);
    expect(audioPlaySpy).not.toHaveBeenCalled();
  });
});

function LineMarksHarness({
  meetingId,
  onState,
}: {
  meetingId: string;
  onState: (marks: ReturnType<typeof useLineMarks>) => void;
}) {
  const marks = useLineMarks(meetingId);
  onState(marks);
  return (
    <div>
      <span data-testid="marks-busy">{String(marks.busy)}</span>
      <MarkError error={marks.error} />
    </div>
  );
}

function HighlightsEnabledHarness({ meetingId }: { meetingId: string }) {
  const query = useHighlights(meetingId);
  return <span data-testid="highlights-status">{query.fetchStatus}</span>;
}

describe('MeetingLineMarks in-flight locks, input guards, scoped invalidation, epoch fencing, and refusal safety (#11413)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.highlightQueryFetches.length = 0;
    state.addCalls.length = 0;
    state.removeCalls.length = 0;
    state.addHandler = null;
    state.removeHandler = null;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await domHarness.teardownScopedDom();
    state.client.clear();
  });

  function seedHighlights(
    meetingId: string,
    highlights: Array<{ id: string; startSeconds: number; endSeconds: number; mine: boolean; markedBy: string | null }> = [],
  ) {
    state.client.setQueryData(['meetings', 'highlight', 'list', { input: { meetingId } }], { meetingId, highlights });
  }

  it('scopes refreshHighlights to meetingId, keeps zero-arg backwards-compatible, and respects expectedCacheEpoch', async () => {
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    await refreshHighlights(MEETING_A);
    expect(invalidateSpy).toHaveBeenLastCalledWith({
      queryKey: ['meetings', 'highlight', 'list', { input: { meetingId: MEETING_A } }],
    });

    await refreshHighlights();
    expect(invalidateSpy).toHaveBeenLastCalledWith({
      queryKey: ['meetings', 'highlight'],
    });

    // Blank meetingId is a safe no-op rather than triggering broad invalidation.
    const callsBeforeBlank = invalidateSpy.mock.calls.length;
    await refreshHighlights('   ');
    expect(invalidateSpy.mock.calls.length).toBe(callsBeforeBlank);

    // Epoch mismatch suppresses invalidation after cache epoch bumps.
    const staleEpoch = getCacheEpoch(state.client);
    bumpCacheEpoch(state.client);
    await refreshHighlights(MEETING_A, staleEpoch);
    expect(invalidateSpy.mock.calls.length).toBe(callsBeforeBlank);
  });

  it('gates useHighlights with enabled: trimmedMeetingId.length > 0', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <HighlightsEnabledHarness meetingId="   " />
        </QueryClientProvider>,
      );
      await flushMicrotasks();
    });
    expect(state.highlightQueryFetches).toEqual([]);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <HighlightsEnabledHarness meetingId={`  ${MEETING_A}  `} />
        </QueryClientProvider>,
      );
      await flushMicrotasks();
    });
    expect(state.highlightQueryFetches).toEqual([MEETING_A]);
  });

  it('prevents same-tick duplicate add/remove RPCs via inFlightRef, ignores invalid startSeconds, and clears anchor on remove success', async () => {
    seedHighlights(MEETING_A, [
      { id: 'h-own', startSeconds: 10, endSeconds: 10, mine: true, markedBy: null },
    ]);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let latest!: ReturnType<typeof useLineMarks>;
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
            <LineMarksHarness meetingId={MEETING_A} onState={(m) => (latest = m)} />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Invalid startSeconds are ignored completely.
    await act(async () => {
      latest.click(Number.NaN, false);
      latest.click(-1, false);
      latest.click(Number.POSITIVE_INFINITY, false);
      latest.click(Number.NEGATIVE_INFINITY, true);
      await flushMicrotasks();
    });
    expect(state.addCalls).toEqual([]);
    expect(state.removeCalls).toEqual([]);

    // Same-tick rapid double-click on unmarked line sends at most one highlight.add RPC.
    const deferredAdd = createDeferred<unknown>();
    state.addHandler = () => deferredAdd.promise;
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    await act(async () => {
      latest.click(25, false);
      latest.click(25, false);
      latest.click(30, false);
    });
    expect(state.addCalls).toEqual([{ meetingId: MEETING_A, startSeconds: 25, endSeconds: 25 }]);

    // Resolving releases the lock, updates anchor to 25s, and invalidates ONLY MEETING_A's highlight list key.
    await act(async () => {
      deferredAdd.resolve({ id: 'h-25' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['meetings', 'highlight', 'list', { input: { meetingId: MEETING_A } }],
    });

    // Same-tick rapid double-click on existing own mark (10s) sends at most one highlight.remove RPC.
    const deferredRemove = createDeferred<unknown>();
    state.removeHandler = () => deferredRemove.promise;
    await act(async () => {
      latest.click(10, false);
      latest.click(10, false);
    });
    expect(state.removeCalls).toEqual([{ meetingId: MEETING_A, highlightId: 'h-own' }]);

    await act(async () => {
      deferredRemove.resolve({});
      await flushMicrotasks();
    });

    // After remove succeeds, last.current was cleared so Shift-click at 40s marks single line 40..40 (not 25..40).
    state.addHandler = null;
    await act(async () => {
      latest.click(40, true);
      await flushMicrotasks();
    });
    expect(state.addCalls.at(-1)).toEqual({ meetingId: MEETING_A, startSeconds: 40, endSeconds: 40 });
  });

  it('fences state writes across meeting switch/unmount, scopes invalidations to targetMeetingId, and suppresses invalidations after getCacheEpoch() changes', async () => {
    seedHighlights(MEETING_A, [
      { id: 'h-a-own', startSeconds: 20, endSeconds: 20, mine: true, markedBy: null },
    ]);
    seedHighlights(MEETING_B);

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    let latest!: ReturnType<typeof useLineMarks>;
    const renderMarks = async (meetingId: string) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
              <LineMarksHarness meetingId={meetingId} onState={(m) => (latest = m)} />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderMarks(MEETING_A);

    // 1. In-flight add resolves AFTER cache epoch bumps -> no invalidation, no anchor advance, lock still released.
    const deferredAdd = createDeferred<unknown>();
    state.addHandler = () => deferredAdd.promise;
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');

    await act(async () => {
      latest.click(15, false);
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredAdd.resolve({ id: 'h-stale-epoch' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Lock was cleanly released on settle, and anchor did NOT advance to 15s (so Shift-click at 50s sends 50..50).
    const deferredErr = createDeferred<unknown>();
    state.addHandler = () => deferredErr.promise;
    await act(async () => {
      latest.click(50, true);
    });
    expect(state.addCalls.at(-1)).toEqual({ meetingId: MEETING_A, startSeconds: 50, endSeconds: 50 });

    // 2. In-flight add rejects AFTER queryClient.clear() bumps cache epoch -> error state is suppressed.
    state.client.clear();
    await act(async () => {
      deferredErr.reject({ code: 'HIGHLIGHT_LIMIT' });
      await flushMicrotasks();
    });
    expect(latest.error).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // 3. Meeting A -> Meeting B switch while add is pending (same cache epoch):
    //    Meeting A's commit still invalidates ONLY MEETING_A's cache key, while never advancing MEETING_B's Shift anchor.
    seedHighlights(MEETING_A, [
      { id: 'h-a-own', startSeconds: 20, endSeconds: 20, mine: true, markedBy: null },
    ]);
    seedHighlights(MEETING_B);
    await renderMarks(MEETING_A);
    const deferredSwitchAdd = createDeferred<unknown>();
    state.addHandler = () => deferredSwitchAdd.promise;
    await act(async () => {
      latest.click(12, false);
    });
    await renderMarks(MEETING_B);
    await act(async () => {
      deferredSwitchAdd.resolve({ id: 'h-a-12' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenLastCalledWith({
      queryKey: ['meetings', 'highlight', 'list', { input: { meetingId: MEETING_A } }],
    });

    // Establish anchor on MEETING_B at 30s, switch to MEETING_A, start remove, switch back to MEETING_B:
    // late remove from MEETING_A still invalidates ONLY MEETING_A and must not clear MEETING_B's anchor or lock.
    state.addHandler = null;
    await act(async () => {
      latest.click(30, true);
      await flushMicrotasks();
    });
    expect(state.addCalls.at(-1)).toEqual({ meetingId: MEETING_B, startSeconds: 30, endSeconds: 30 });

    await renderMarks(MEETING_A);
    const deferredSwitchRemove = createDeferred<unknown>();
    state.removeHandler = () => deferredSwitchRemove.promise;
    invalidateSpy.mockClear();
    await act(async () => {
      latest.click(20, false);
    });
    expect(state.removeCalls.at(-1)).toEqual({ meetingId: MEETING_A, highlightId: 'h-a-own' });
    await renderMarks(MEETING_B);
    await act(async () => {
      latest.click(35, false);
      await flushMicrotasks();
    });
    invalidateSpy.mockClear();
    await act(async () => {
      deferredSwitchRemove.resolve({});
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenLastCalledWith({
      queryKey: ['meetings', 'highlight', 'list', { input: { meetingId: MEETING_A } }],
    });
    // MEETING_B's anchor at 35s was preserved (Shift-click at 45s produces 35..45).
    await act(async () => {
      latest.click(45, true);
      await flushMicrotasks();
    });
    expect(state.addCalls.at(-1)).toEqual({ meetingId: MEETING_B, startSeconds: 35, endSeconds: 45 });

    // 4. In-flight add resolves AFTER unmount (same cache epoch) -> still invalidates ONLY MEETING_A's cache key.
    await renderMarks(MEETING_A);
    invalidateSpy.mockClear();
    const deferredUnmount = createDeferred<unknown>();
    state.addHandler = () => deferredUnmount.promise;
    await act(async () => {
      latest.click(60, false);
    });
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);
    await act(async () => {
      deferredUnmount.resolve({ id: 'h-after-unmount' });
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenLastCalledWith({
      queryKey: ['meetings', 'highlight', 'list', { input: { meetingId: MEETING_A } }],
    });
  });

  it('guards refusalOf and MarkError against throwing getters and malformed errors', async () => {
    const throwingError = {};
    Object.defineProperty(throwingError, 'code', {
      get() {
        throw new Error('getter exploded');
      },
    });

    expect(refusalOf(throwingError)).toBeNull();
    expect(refusalOf(null)).toBeNull();
    expect(refusalOf('HIGHLIGHT_LIMIT')).toBeNull();
    expect(refusalOf({ code: 'HIGHLIGHT_LIMIT' })).toBe('HIGHLIGHT_LIMIT');
    expect(refusalOf({ code: 'HIGHLIGHT_NOT_ANCHORED' })).toBe('HIGHLIGHT_NOT_ANCHORED');
    expect(refusalOf({ code: 'OTHER_CODE' })).toBeNull();

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="en" timeZone="UTC" messages={catalog('en')}>
          <MarkError error={throwingError} />
        </IntlProvider>,
      );
    });
    expect(container.textContent).toContain('generic-error');
  });
});
