// SPDX-License-Identifier: AGPL-3.0-only
// The meeting video player's ticket handling (#2703): the stream URL, the refresh at 80% of the ticket's life, and the swap on
// a media error that keeps the position and whether it was playing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TICKET_TTL_SECONDS,
  MAX_ERROR_REFRESHES,
  MAX_TICKET_TTL_SECONDS,
  REFRESH_AT_FRACTION,
  createVideoTicketPlayer,
  videoStreamUrl,
  type VideoElementLike,
  type VideoTicket,
} from '../src/lib/video-ticket.ts';

class FakeVideo implements VideoElementLike {
  src = '';
  currentTime = 0;
  paused = true;
  ended = false;
  plays = 0;
  removedListeners = 0;
  private loaded: Array<() => void> = [];
  play() {
    this.plays += 1;
    this.paused = false;
  }
  addEventListener(_type: 'loadedmetadata', listener: () => void) {
    this.loaded.push(listener);
  }
  removeEventListener(_type: 'loadedmetadata', listener: () => void) {
    const idx = this.loaded.indexOf(listener);
    if (idx >= 0) {
      this.loaded.splice(idx, 1);
      this.removedListeners += 1;
    }
  }
  // The browser loading the new source.
  load() {
    const listeners = this.loaded;
    this.loaded = [];
    this.currentTime = 0;
    for (const l of listeners) l();
  }
}

describe('videoStreamUrl', () => {
  it('names the stream route with the ticket in the query, on the API origin', () => {
    expect(videoStreamUrl('m-1', 'v1.a.b', '')).toBe('/api/meetings/m-1/video/stream?ticket=v1.a.b');
    expect(videoStreamUrl('m-1', 'v1.a.b', 'https://api.example.com')).toBe('https://api.example.com/api/meetings/m-1/video/stream?ticket=v1.a.b');
    expect(videoStreamUrl('a/b', 'x y&z', '')).toBe('/api/meetings/a%2Fb/video/stream?ticket=x%20y%26z');
  });
});

describe('createVideoTicketPlayer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(expiresInSeconds = 600) {
    const video = new FakeVideo();
    let n = 0;
    const failures: unknown[] = [];
    const fetchTicket = vi.fn(async () => ({ ticket: `t${++n}`, expiresInSeconds }));
    const player = createVideoTicketPlayer({ fetchTicket, urlFor: (t) => `/s?ticket=${t}`, element: () => video, onFailure: (e) => failures.push(e) });
    return { video, fetchTicket, player, failures };
  }

  it('starts with one ticket and gives the URL to play', async () => {
    const { player, fetchTicket } = setup();
    expect(await player.start()).toBe('/s?ticket=t1');
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    player.stop();
  });

  it('gets a new ticket at 80% of the life of the last, swaps the source and keeps the position and the playing state', async () => {
    const { player, fetchTicket, video } = setup(600);
    video.src = await player.start();
    video.currentTime = 123.5;
    video.paused = false;
    await vi.advanceTimersByTimeAsync(479_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchTicket).toHaveBeenCalledTimes(2);
    expect(video.src).toBe('/s?ticket=t2');
    video.paused = true; // the browser pauses while it swaps
    video.load();
    expect(video.currentTime).toBe(123.5);
    expect(video.plays).toBe(1);
    // And again 80% later.
    await vi.advanceTimersByTimeAsync(481_000);
    expect(video.src).toBe('/s?ticket=t3');
    player.stop();
  });

  it('does not start playing a video that was paused', async () => {
    const { player, video } = setup(100);
    video.src = await player.start();
    video.currentTime = 7;
    video.paused = true;
    await vi.advanceTimersByTimeAsync(81_000);
    video.load();
    expect(video.currentTime).toBe(7);
    expect(video.plays).toBe(0);
    player.stop();
  });

  it('swaps at once on a media error, and gives up after repeated errors with no source loaded between', async () => {
    const { player, video, fetchTicket, failures } = setup();
    video.src = await player.start();
    video.currentTime = 42;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t2');
    video.load();
    expect(video.currentTime).toBe(42);
    player.mediaLoaded();
    for (let i = 0; i < MAX_ERROR_REFRESHES - 1; i++) {
      player.mediaError();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(failures).toHaveLength(0);
    const asked = fetchTicket.mock.calls.length;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTicket.mock.calls.length).toBe(asked);
    expect(failures).toHaveLength(1);
    player.stop();
  });

  it('gives up on a source that loads and then fails again, within the error window', async () => {
    const { player, video, fetchTicket, failures } = setup();
    video.src = await player.start();
    for (let i = 0; i < MAX_ERROR_REFRESHES; i++) {
      player.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      video.load();
      player.mediaLoaded();
    }
    expect(failures).toHaveLength(0);
    const asked = fetchTicket.mock.calls.length;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTicket.mock.calls.length).toBe(asked);
    expect(failures).toHaveLength(1);
    player.stop();
  });

  it('asks once for two errors at the same time, reports a refused ticket and stops its timers on stop()', async () => {
    const video = new FakeVideo();
    const failures: unknown[] = [];
    let release: (() => void) | null = null;
    const fetchTicket = vi.fn(
      () =>
        new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          release = () => resolve({ ticket: 'late', expiresInSeconds: 600 });
        }),
    );
    const player = createVideoTicketPlayer({ fetchTicket, urlFor: (t) => t, element: () => video, onFailure: (e) => failures.push(e) });
    player.mediaError();
    player.mediaError();
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    release!();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('late');
    player.stop();
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);

    const refused = createVideoTicketPlayer({ fetchTicket: async () => Promise.reject(new Error('refused')), urlFor: (t) => t, element: () => video, onFailure: (e) => failures.push(e) });
    refused.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    refused.stop();
  });

  it('schedules zero timers if stop() is called while start() is awaiting fetchTicket()', async () => {
    const video = new FakeVideo();
    let resolveTicket: ((ticket: { ticket: string; expiresInSeconds: number }) => void) | null = null;
    const fetchTicket = vi.fn(
      () =>
        new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          resolveTicket = resolve;
        }),
    );
    const setTimer = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const player = createVideoTicketPlayer({
      fetchTicket,
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: () => undefined,
      setTimer,
      clearTimer,
    });

    const pending = player.start();
    player.stop();
    resolveTicket!({ ticket: 'late-start', expiresInSeconds: 600 });
    expect(await pending).toBe('');
    expect(setTimer).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(fetchTicket).toHaveBeenCalledTimes(1);

    // Starting after stop() is a no-op and does not fetch again.
    expect(await player.start()).toBe('');
    expect(fetchTicket).toHaveBeenCalledTimes(1);
  });

  it('registers loadedmetadata before mutating el.src so synchronous cached loads still restore position and playback', async () => {
    const events: string[] = [];
    let currentSrc = '';
    let listener: (() => void) | null = null;
    let plays = 0;
    const syncVideo: VideoElementLike = {
      get src() {
        return currentSrc;
      },
      set src(value: string) {
        events.push('set-src');
        currentSrc = value;
        syncVideo.currentTime = 0;
        syncVideo.paused = true;
        // Simulate an already-cached source firing loadedmetadata synchronously on src assignment.
        const fn = listener;
        listener = null;
        fn?.();
      },
      currentTime: 0,
      paused: true,
      ended: false,
      play() {
        plays += 1;
        syncVideo.paused = false;
      },
      addEventListener(_type, fn) {
        events.push('add-listener');
        listener = fn;
      },
      removeEventListener(_type, fn) {
        if (listener === fn) listener = null;
      },
    };

    let n = 0;
    const player = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: `t${++n}`, expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => syncVideo,
      onFailure: () => undefined,
    });

    await player.start();
    syncVideo.currentTime = 91.25;
    syncVideo.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);

    expect(events).toEqual(['add-listener', 'set-src']);
    expect(syncVideo.src).toBe('/s?ticket=t2');
    expect(syncVideo.currentTime).toBe(91.25);
    expect(plays).toBe(1);
    player.stop();
  });

  it('removes and ignores superseded loadedmetadata listeners on stop() or a newer refresh', async () => {
    const captured: Array<() => void> = [];
    const video = new FakeVideo();
    const origAdd = video.addEventListener.bind(video);
    video.addEventListener = (type, fn) => {
      captured.push(fn);
      origAdd(type, fn);
    };

    let n = 0;
    const player = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: `t${++n}`, expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: () => undefined,
    });

    video.src = await player.start();
    video.currentTime = 42;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t2');
    expect(captured).toHaveLength(1);

    // A newer refresh supersedes listener #1 before loadedmetadata fires.
    video.currentTime = 88;
    video.paused = true;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t3');
    expect(video.removedListeners).toBe(1);
    expect(captured).toHaveLength(2);

    // Even if listener #1 is invoked directly (e.g. an element without removeEventListener), swapSeq ignores it.
    video.currentTime = 0;
    captured[0]!();
    expect(video.currentTime).toBe(0);
    expect(video.plays).toBe(0);

    // Listener #2 still applies refresh #2's snapshot.
    video.load();
    expect(video.currentTime).toBe(88);
    expect(video.plays).toBe(0);

    // Stopping after a third refresh removes listener #3 and ignores direct invocation.
    video.currentTime = 120;
    video.paused = false;
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(captured).toHaveLength(3);
    player.stop();
    expect(video.removedListeners).toBe(2);

    video.currentTime = 0;
    captured[2]!();
    expect(video.currentTime).toBe(0);
    expect(video.plays).toBe(0);
  });

  it('clamps non-finite, non-positive, fractional, and huge expiresInSeconds values safely', async () => {
    const cases: Array<{ input: number; expectedMs: number }> = [
      { input: Number.NaN, expectedMs: DEFAULT_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
      { input: Number.POSITIVE_INFINITY, expectedMs: DEFAULT_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
      { input: Number.NEGATIVE_INFINITY, expectedMs: DEFAULT_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
      { input: 0, expectedMs: DEFAULT_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
      { input: -5, expectedMs: DEFAULT_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
      { input: 0.25, expectedMs: 1 * REFRESH_AT_FRACTION * 1000 },
      { input: 10_000_000, expectedMs: MAX_TICKET_TTL_SECONDS * REFRESH_AT_FRACTION * 1000 },
    ];

    for (const { input, expectedMs } of cases) {
      const video = new FakeVideo();
      const delays: number[] = [];
      const setTimer = vi.fn((fn: () => void, ms: number) => {
        delays.push(ms);
        return setTimeout(fn, ms);
      });
      const player = createVideoTicketPlayer({
        fetchTicket: async () => ({ ticket: 't-ttl', expiresInSeconds: input }),
        urlFor: (t) => `/s?ticket=${t}`,
        element: () => video,
        onFailure: () => undefined,
        setTimer,
      });
      await player.start();
      expect(delays, `expiresInSeconds=${String(input)}`).toEqual([expectedMs]);
      expect(delays[0]).toBeGreaterThan(0);
      expect(delays[0]).toBeLessThanOrEqual(2_147_483_647);
      player.stop();
    }
  });

  it('rejects malformed tickets in start() and reports onFailure in refresh() without mutating src or leaking timers', async () => {
    const badPayloads: unknown[] = [
      null,
      undefined,
      {},
      { ticket: '', expiresInSeconds: 60 },
      { ticket: '   ', expiresInSeconds: 60 },
      { ticket: 'bad ticket', expiresInSeconds: 60 },
      { ticket: 'bad\nticket', expiresInSeconds: 60 },
      { ticket: 'bad\u0000ticket', expiresInSeconds: 60 },
      { ticket: 'bad\u007fticket', expiresInSeconds: 60 },
    ];

    for (const bad of badPayloads) {
      const video = new FakeVideo();
      video.src = '/s?ticket=initial';
      const setTimer = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
      const failures: unknown[] = [];

      const startPlayer = createVideoTicketPlayer({
        fetchTicket: async () => bad as VideoTicket,
        urlFor: (t) => `/s?ticket=${t}`,
        element: () => video,
        onFailure: (e) => failures.push(e),
        setTimer,
      });
      await expect(startPlayer.start()).rejects.toThrow('VIDEO_TICKET_INVALID');
      expect(setTimer).not.toHaveBeenCalled();
      expect(video.src).toBe('/s?ticket=initial');
      startPlayer.stop();

      const refreshPlayer = createVideoTicketPlayer({
        fetchTicket: async () => bad as VideoTicket,
        urlFor: (t) => `/s?ticket=${t}`,
        element: () => video,
        onFailure: (e) => failures.push(e),
        setTimer,
      });
      refreshPlayer.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      expect(failures).toHaveLength(1);
      expect((failures[0] as Error).message).toBe('VIDEO_TICKET_INVALID');
      expect(setTimer).not.toHaveBeenCalled();
      expect(video.src).toBe('/s?ticket=initial');
      refreshPlayer.stop();
    }
  });

  it('does not leak a timer when urlFor throws in start() or refresh()', async () => {
    const video = new FakeVideo();
    video.src = '/s?ticket=keep';
    const setTimer = vi.fn((fn: () => void, ms: number) => setTimeout(fn, ms));
    const failures: unknown[] = [];

    const player = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: 't-ok', expiresInSeconds: 600 }),
      urlFor: () => {
        throw new Error('BAD_ORIGIN');
      },
      element: () => video,
      onFailure: (e) => failures.push(e),
      setTimer,
    });

    await expect(player.start()).rejects.toThrow('BAD_ORIGIN');
    expect(setTimer).not.toHaveBeenCalled();

    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    expect((failures[0] as Error).message).toBe('BAD_ORIGIN');
    expect(setTimer).not.toHaveBeenCalled();
    expect(video.src).toBe('/s?ticket=keep');
    player.stop();
  });

  it('coalesces concurrent start() calls and prevents a slow start() from overwriting a fresher refresh timer', async () => {
    const video = new FakeVideo();
    let resolveFirst: ((ticket: VideoTicket) => void) | null = null;
    const delays: number[] = [];
    const fetchTicket = vi.fn(
      () =>
        new Promise<VideoTicket>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const setTimer = vi.fn((fn: () => void, ms: number) => {
      delays.push(ms);
      return setTimeout(fn, ms);
    });
    const player = createVideoTicketPlayer({
      fetchTicket,
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: () => undefined,
      setTimer,
    });

    const p1 = player.start();
    const p2 = player.start();
    expect(fetchTicket).toHaveBeenCalledTimes(1);
    resolveFirst!({ ticket: 't-shared', expiresInSeconds: 300 });
    expect(await Promise.all([p1, p2])).toEqual(['/s?ticket=t-shared', '/s?ticket=t-shared']);
    expect(delays).toEqual([240_000]);
    player.stop();

    // Intervening refresh() supersedes a slow in-flight start() and preserves the refresh timer.
    const video2 = new FakeVideo();
    let resolveSlowStart: ((ticket: VideoTicket) => void) | null = null;
    let call = 0;
    const delays2: number[] = [];
    const player2 = createVideoTicketPlayer({
      fetchTicket: vi.fn(() => {
        call += 1;
        if (call === 1) {
          return new Promise<VideoTicket>((resolve) => {
            resolveSlowStart = resolve;
          });
        }
        return Promise.resolve({ ticket: 't-fresh', expiresInSeconds: 600 });
      }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video2,
      onFailure: () => undefined,
      setTimer: (fn, ms) => {
        delays2.push(ms);
        return setTimeout(fn, ms);
      },
    });

    const slowStart = player2.start();
    player2.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video2.src).toBe('/s?ticket=t-fresh');
    expect(delays2).toEqual([480_000]);

    resolveSlowStart!({ ticket: 't-stale', expiresInSeconds: 10 });
    expect(await slowStart).toBe('');
    expect(delays2).toEqual([480_000]);
    player2.stop();
  });

  it('guards onLoadedMetadata against detached elements, non-positive times, and synchronous currentTime/play errors', async () => {
    // 1. Detached element is ignored when loadedmetadata fires late.
    const videoA = new FakeVideo();
    let activeEl: VideoElementLike | null = videoA;
    const playerA = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: 't-detach', expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => activeEl,
      onFailure: () => undefined,
    });
    videoA.currentTime = 55;
    videoA.paused = false;
    playerA.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    activeEl = new FakeVideo();
    videoA.load();
    expect(videoA.currentTime).toBe(0);
    expect(videoA.plays).toBe(0);
    playerA.stop();

    // 2. Non-positive/non-finite currentTime is not assigned back on loadedmetadata.
    for (const initialTime of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      let currentTimeWrites = 0;
      const listeners: Array<() => void> = [];
      const el: VideoElementLike = {
        src: '',
        get currentTime() {
          return initialTime;
        },
        set currentTime(_value: number) {
          currentTimeWrites += 1;
        },
        paused: true,
        ended: false,
        play: () => undefined,
        addEventListener(_type, fn) {
          listeners.push(fn);
        },
        removeEventListener(_type, fn) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      };
      const playerZero = createVideoTicketPlayer({
        fetchTicket: async () => ({ ticket: 't-zero', expiresInSeconds: 600 }),
        urlFor: (t) => `/s?ticket=${t}`,
        element: () => el,
        onFailure: () => undefined,
      });
      playerZero.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      expect(listeners).toHaveLength(1);
      listeners[0]!();
      expect(currentTimeWrites, `initialTime=${String(initialTime)}`).toBe(0);
      playerZero.stop();
    }

    // 3. Synchronous errors in currentTime setter and play() are caught cleanly.
    const throwListeners: Array<() => void> = [];
    let playAttempts = 0;
    const throwingEl: VideoElementLike = {
      src: '',
      get currentTime() {
        return 30;
      },
      set currentTime(_value: number) {
        throw new Error('InvalidStateError');
      },
      paused: false,
      ended: false,
      play() {
        playAttempts += 1;
        throw new Error('NotAllowedError');
      },
      addEventListener(_type, fn) {
        throwListeners.push(fn);
      },
      removeEventListener(_type, fn) {
        const idx = throwListeners.indexOf(fn);
        if (idx >= 0) throwListeners.splice(idx, 1);
      },
    };
    const playerThrow = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: 't-throw', expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => throwingEl,
      onFailure: () => undefined,
    });
    playerThrow.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(throwListeners).toHaveLength(1);
    expect(() => throwListeners[0]!()).not.toThrow();
    expect(playAttempts).toBe(1);
    playerThrow.stop();
  });

  it('handles non-finite and backward-skewed clocks in mediaError() and tears down timers and pending swaps on fatal cap', async () => {
    // 1. Non-finite now() falls back to Date.now() so repeated errors still hit the window cap.
    const videoNonFinite = new FakeVideo();
    const failuresNonFinite: unknown[] = [];
    const playerNonFinite = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: 't-nf', expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => videoNonFinite,
      onFailure: (e) => failuresNonFinite.push(e),
      now: () => Number.NaN,
    });
    for (let i = 0; i < MAX_ERROR_REFRESHES; i += 1) {
      playerNonFinite.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      playerNonFinite.mediaLoaded();
    }
    expect(failuresNonFinite).toHaveLength(0);
    playerNonFinite.mediaError();
    expect(failuresNonFinite).toHaveLength(1);
    expect((failuresNonFinite[0] as Error).message).toBe('VIDEO_TICKET_INVALID');
    playerNonFinite.stop();

    // 2. Backward NTP clock jump discards future-skewed timestamps so the limiter does not wedge.
    let clock = 500_000;
    const videoClock = new FakeVideo();
    const failuresClock: unknown[] = [];
    const playerClock = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: 't-clock', expiresInSeconds: 600 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => videoClock,
      onFailure: (e) => failuresClock.push(e),
      now: () => clock,
    });
    for (let i = 0; i < MAX_ERROR_REFRESHES; i += 1) {
      playerClock.mediaError();
      await vi.advanceTimersByTimeAsync(0);
      playerClock.mediaLoaded();
    }
    // Clock steps backward by 100s: older future-skewed timestamps are pruned rather than wedging the window.
    clock = 400_000;
    playerClock.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(failuresClock).toHaveLength(0);
    playerClock.stop();

    // 3. Fatal cap clears active refresh timer and pending loadedmetadata swap listener before onFailure.
    const videoFatal = new FakeVideo();
    const failuresFatal: unknown[] = [];
    let fetchCount = 0;
    let clearCallsBeforeFatal = 0;
    let removedBeforeFatal = 0;
    let timerClearedBeforeFailure = false;
    const clearTimer = vi.fn((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
    const playerFatal = createVideoTicketPlayer({
      fetchTicket: async () => ({ ticket: `t-${++fetchCount}`, expiresInSeconds: 10 }),
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => videoFatal,
      onFailure: (e) => {
        timerClearedBeforeFailure =
          clearTimer.mock.calls.length === clearCallsBeforeFatal + 1 &&
          videoFatal.removedListeners === removedBeforeFatal + 1;
        failuresFatal.push(e);
      },
      clearTimer,
    });

    await playerFatal.start();
    videoFatal.currentTime = 45;
    videoFatal.paused = false;
    for (let i = 0; i < MAX_ERROR_REFRESHES; i += 1) {
      playerFatal.mediaError();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(failuresFatal).toHaveLength(0);
    const fetchesAtCap = fetchCount;
    clearCallsBeforeFatal = clearTimer.mock.calls.length;
    removedBeforeFatal = videoFatal.removedListeners;

    playerFatal.mediaError();
    expect(failuresFatal).toHaveLength(1);
    expect((failuresFatal[0] as Error).message).toBe('VIDEO_TICKET_INVALID');
    expect(timerClearedBeforeFailure).toBe(true);

    // No background refresh fires after fatal failure, and pending loadedmetadata does not seek/play.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchCount).toBe(fetchesAtCap);
    videoFatal.load();
    expect(videoFatal.currentTime).toBe(0);
    expect(videoFatal.plays).toBe(0);
  });

  it('recovers cleanly without wedging single-flight state when fetchTicket throws synchronously', async () => {
    const video = new FakeVideo();
    const failures: unknown[] = [];
    let attempt = 0;
    const fetchTicket = vi.fn(() => {
      attempt += 1;
      if (attempt === 1 || attempt === 3) {
        throw new Error(`SYNC_FAIL_${attempt}`);
      }
      return Promise.resolve({ ticket: `t-${attempt}`, expiresInSeconds: 600 });
    });
    const player = createVideoTicketPlayer({
      fetchTicket,
      urlFor: (t) => `/s?ticket=${t}`,
      element: () => video,
      onFailure: (e) => failures.push(e),
    });

    // Synchronous throw in start() rejects with the real error and does not wedge future start() calls.
    await expect(player.start()).rejects.toThrow('SYNC_FAIL_1');
    expect(await player.start()).toBe('/s?ticket=t-2');

    // Synchronous throw in refresh() reports via onFailure and does not wedge future refreshes.
    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(failures).toHaveLength(1);
    expect((failures[0] as Error).message).toBe('SYNC_FAIL_3');

    player.mediaError();
    await vi.advanceTimersByTimeAsync(0);
    expect(video.src).toBe('/s?ticket=t-4');
    player.stop();
  });
});
